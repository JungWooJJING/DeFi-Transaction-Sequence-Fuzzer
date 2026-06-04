const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");
const { rankFindings } = require("./finding-rank");

const PROJECT_ROOT = path.join(__dirname, "..");
const DASHBOARD_DIR = path.join(PROJECT_ROOT, "dashboard");
const REPORT_DIR = path.join(PROJECT_ROOT, "reports");
const MASTER_REPORT_FILE = path.join(REPORT_DIR, "master-worker-latest.json");
const FUZZ_MASTER_SCRIPT = path.join(PROJECT_ROOT, "scripts", "fuzz-master.js");
const PORT = parsePort(process.env.PORT || "8765");
const MAX_LOG_LINES = 1000;
const SSE_KEEPALIVE_MS = 15000;

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

let currentRun = null;
let lastRun = null;
let runCounter = 0;
let logs = [];
const clients = new Set();

function parsePort(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error("PORT must be a valid TCP port");
  }
  return parsed;
}

function intInRange(value, fallback, name, min, max) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function optionalIntInRange(value, name, min, max) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  return intInRange(value, null, name, min, max);
}

function boolValue(value, fallback = false) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  if (typeof value === "boolean") {
    return value;
  }
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function validateConfig(payload = {}) {
  const target = String(payload.target || "all");
  if (!["all", "amm", "balancer"].includes(target)) {
    throw new Error("target must be all, amm, or balancer");
  }

  const config = {
    target,
    workers: intInRange(payload.workers, 2, "workers", 1, 16),
    runs: intInRange(payload.runs, 1, "runs", 1, 100000),
    startSeed: intInRange(payload.startSeed, 1337, "startSeed", 1, 2147483647),
    rounds: optionalIntInRange(payload.rounds, "rounds", 1, 100000),
    steps: optionalIntInRange(payload.steps, "steps", 1, 100000),
    topFindings: intInRange(payload.topFindings, 10, "topFindings", 0, 1000),
    useCorpus: boolValue(payload.useCorpus, true),
    saveCorpus: boolValue(payload.saveCorpus, true),
    verifySafe: boolValue(payload.verifySafe, false),
    traceCoverage: boolValue(payload.traceCoverage, false),
    traceCoverageDetail: boolValue(payload.traceCoverageDetail, false)
  };

  return config;
}

function configToEnv(config) {
  const env = {
    TARGET: config.target,
    WORKERS: String(config.workers),
    RUNS: String(config.runs),
    START_SEED: String(config.startSeed),
    TOP_FINDINGS: String(config.topFindings),
    VERIFY_SAFE: config.verifySafe ? "1" : "0",
    TRACE_COVERAGE: config.traceCoverage ? "1" : "0",
    TRACE_COVERAGE_DETAIL: config.traceCoverageDetail ? "1" : "0"
  };

  if (config.rounds !== null) {
    env.ROUNDS = String(config.rounds);
  }
  if (config.steps !== null) {
    env.STEPS = String(config.steps);
  }
  if (config.useCorpus) {
    env.USE_CORPUS = "1";
  }
  if (!config.saveCorpus) {
    env.SAVE_CORPUS = "0";
  }

  return env;
}

function jsonResponse(res, statusCode, payload) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function textResponse(res, statusCode, message) {
  res.writeHead(statusCode, { "content-type": "text/plain; charset=utf-8" });
  res.end(message);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
      if (body.length > 1024 * 1024) {
        reject(new Error("request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (_err) {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function appendLog(line, stream = "system") {
  const text = String(line).replace(/\r/g, "");
  for (const part of text.split("\n")) {
    if (!part) {
      continue;
    }
    const entry = {
      at: new Date().toISOString(),
      stream,
      line: part
    };
    logs.push(entry);
    if (logs.length > MAX_LOG_LINES) {
      logs = logs.slice(logs.length - MAX_LOG_LINES);
    }
    broadcast("log", entry);
  }
}

function broadcast(type, payload) {
  const message = `data: ${JSON.stringify({ type, payload, at: new Date().toISOString() })}\n\n`;
  for (const res of clients) {
    res.write(message);
  }
}

function readMasterReport() {
  if (!fs.existsSync(MASTER_REPORT_FILE)) {
    return null;
  }
  try {
    const report = JSON.parse(fs.readFileSync(MASTER_REPORT_FILE, "utf8"));
    const ranking = rankFindings(report.results || [], {
      limit: Number(report.config?.topFindings || 10)
    });
    if (!report.ranking?.topFindings?.length && ranking.topFindings.length > 0) {
      report.ranking = {
        uniqueCount: report.ranking?.uniqueCount ?? ranking.uniqueCount,
        duplicateCount: report.ranking?.duplicateCount ?? ranking.duplicateCount,
        topFindings: ranking.topFindings
      };
    }
    return report;
  } catch (_err) {
    return null;
  }
}

function statusPayload() {
  return {
    running: Boolean(currentRun),
    currentRun: currentRun
      ? {
          id: currentRun.id,
          startedAt: currentRun.startedAt,
          stopping: currentRun.stopping,
          config: currentRun.config
        }
      : null,
    lastRun,
    reportExists: fs.existsSync(MASTER_REPORT_FILE),
    reportFile: path.relative(PROJECT_ROOT, MASTER_REPORT_FILE),
    logCount: logs.length
  };
}

function startFuzzRun(config) {
  if (currentRun) {
    throw new Error("a fuzz run is already active");
  }

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const run = {
    id: ++runCounter,
    startedAt: new Date().toISOString(),
    stopping: false,
    config,
    child: null
  };
  currentRun = run;
  lastRun = {
    id: run.id,
    startedAt: run.startedAt,
    finishedAt: null,
    exitCode: null,
    signal: null,
    config
  };

  logs = [];
  appendLog(`[dashboard] starting run ${run.id}`, "system");
  appendLog(`[dashboard] config ${JSON.stringify(config)}`, "system");
  broadcast("status", statusPayload());

  const child = spawn(process.execPath, [FUZZ_MASTER_SCRIPT], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      ...configToEnv(config)
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  run.child = child;

  child.stdout.on("data", (chunk) => appendLog(chunk.toString(), "stdout"));
  child.stderr.on("data", (chunk) => appendLog(chunk.toString(), "stderr"));
  child.on("error", (err) => {
    appendLog(`[dashboard] failed to start fuzz-master: ${err.message}`, "stderr");
  });
  child.on("close", (exitCode, signal) => {
    appendLog(`[dashboard] run ${run.id} finished exit=${exitCode ?? "-"} signal=${signal ?? "-"}`, "system");
    lastRun = {
      id: run.id,
      startedAt: run.startedAt,
      finishedAt: new Date().toISOString(),
      exitCode,
      signal,
      config
    };
    currentRun = null;
    broadcast("status", statusPayload());
    const report = readMasterReport();
    if (report) {
      broadcast("report", report);
    }
  });
}

function stopFuzzRun() {
  if (!currentRun) {
    throw new Error("no fuzz run is active");
  }

  currentRun.stopping = true;
  appendLog(`[dashboard] stopping run ${currentRun.id}`, "system");
  broadcast("status", statusPayload());
  currentRun.child.kill("SIGTERM");

  const child = currentRun.child;
  setTimeout(() => {
    if (currentRun?.child === child) {
      appendLog(`[dashboard] force stopping run ${currentRun.id}`, "system");
      child.kill("SIGKILL");
    }
  }, 3000).unref();
}

function handleEvents(req, res) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive"
  });
  clients.add(res);
  res.write(`data: ${JSON.stringify({ type: "status", payload: statusPayload(), at: new Date().toISOString() })}\n\n`);
  for (const entry of logs.slice(-200)) {
    res.write(`data: ${JSON.stringify({ type: "log", payload: entry, at: new Date().toISOString() })}\n\n`);
  }
  const report = readMasterReport();
  if (report) {
    res.write(`data: ${JSON.stringify({ type: "report", payload: report, at: new Date().toISOString() })}\n\n`);
  }

  const timer = setInterval(() => {
    res.write(`: keepalive ${Date.now()}\n\n`);
  }, SSE_KEEPALIVE_MS);

  req.on("close", () => {
    clearInterval(timer);
    clients.delete(res);
  });
}

function serveStatic(pathname, res) {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.resolve(DASHBOARD_DIR, relative);
  if (!filePath.startsWith(`${DASHBOARD_DIR}${path.sep}`) && filePath !== path.join(DASHBOARD_DIR, "index.html")) {
    textResponse(res, 403, "forbidden");
    return;
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    textResponse(res, 404, "not found");
    return;
  }

  const ext = path.extname(filePath);
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  res.writeHead(200, { "content-type": contentType });
  fs.createReadStream(filePath).pipe(res);
}

async function handleApi(req, res, pathname) {
  try {
    if (req.method === "GET" && pathname === "/api/status") {
      jsonResponse(res, 200, statusPayload());
      return;
    }

    if (req.method === "GET" && pathname === "/api/report") {
      const report = readMasterReport();
      jsonResponse(res, 200, {
        exists: Boolean(report),
        report
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/logs") {
      jsonResponse(res, 200, { logs });
      return;
    }

    if (req.method === "POST" && pathname === "/api/run") {
      const body = await readRequestBody(req);
      const config = validateConfig(body);
      startFuzzRun(config);
      jsonResponse(res, 202, { ok: true, status: statusPayload() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/stop") {
      stopFuzzRun();
      jsonResponse(res, 202, { ok: true, status: statusPayload() });
      return;
    }

    jsonResponse(res, 404, { error: "not found" });
  } catch (err) {
    jsonResponse(res, 400, { error: err.message || String(err) });
  }
}

const server = http.createServer((req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = parsed.pathname;

  if (req.method === "GET" && pathname === "/api/events") {
    handleEvents(req, res);
    return;
  }

  if (pathname.startsWith("/api/")) {
    handleApi(req, res, pathname);
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    textResponse(res, 405, "method not allowed");
    return;
  }

  serveStatic(pathname, res);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Try: PORT=${PORT + 1} npm run dashboard`);
  } else if (err.code === "EPERM") {
    console.error(`Permission denied while opening 127.0.0.1:${PORT}. Try another port or run outside a restricted sandbox.`);
  } else {
    console.error(err.message || err);
  }
  process.exitCode = 1;
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Fuzz dashboard: http://127.0.0.1:${PORT}`);
});
