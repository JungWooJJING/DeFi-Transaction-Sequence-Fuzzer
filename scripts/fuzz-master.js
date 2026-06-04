const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { rankFindings } = require("./finding-rank");

const PROJECT_ROOT = path.join(__dirname, "..");
const REPORT_DIR = path.join(__dirname, "..", "reports");
const MASTER_REPORT_FILE = process.env.MASTER_REPORT_FILE || path.join(REPORT_DIR, "master-worker-latest.json");
const WORKER_SCRIPT = "scripts/fuzz-batch-worker.js";

const TARGETS = {
  amm: {
    script: "scripts/fuzz.js",
    reportPrefix: "master-worker-amm"
  },
  balancer: {
    script: "scripts/fuzz-balancer-like.js",
    reportPrefix: "master-worker-balancer"
  }
};

function positiveInt(value, fallback, name) {
  if (value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function nonNegativeInt(value, fallback, name) {
  if (value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return parsed;
}

function parseTargets(value) {
  const raw = value || "all";
  if (raw === "all") {
    return Object.keys(TARGETS);
  }

  const targets = raw.split(",").map((target) => target.trim()).filter(Boolean);
  for (const target of targets) {
    if (!TARGETS[target]) {
      throw new Error(`Unsupported TARGET "${target}". Use one of: all, ${Object.keys(TARGETS).join(", ")}`);
    }
  }
  return [...new Set(targets)];
}

function hardhatCommand() {
  return path.join(PROJECT_ROOT, "node_modules", ".bin", process.platform === "win32" ? "hardhat.cmd" : "hardhat");
}

function outputTail(output, lineCount = 30) {
  const lines = output.trim().split(/\r?\n/).filter(Boolean);
  return lines.slice(Math.max(lines.length - lineCount, 0));
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function buildJobs(targetNames, runsPerTarget, startSeed) {
  const jobs = [];
  for (let run = 0; run < runsPerTarget; run++) {
    const seed = startSeed + run;
    for (const targetName of targetNames) {
      const target = TARGETS[targetName];
      const reportFile = path.join(REPORT_DIR, `${target.reportPrefix}-seed-${seed}.json`);
      jobs.push({
        id: jobs.length + 1,
        targetName,
        script: target.script,
        seed,
        reportFile
      });
    }
  }
  return jobs;
}

function partitionJobs(jobs, workerCount) {
  const activeWorkers = Math.min(workerCount, jobs.length);
  const batches = Array.from({ length: activeWorkers }, () => []);
  for (let index = 0; index < jobs.length; index++) {
    batches[index % activeWorkers].push(jobs[index]);
  }
  return batches;
}

function failedBatchResults(jobs, workerId, error, output) {
  return jobs.map((job) => ({
    ...job,
    workerId,
    ok: false,
    exitCode: null,
    error,
    durationMs: 0,
    reportFile: path.relative(process.cwd(), job.reportFile),
    finding: null,
    outputTail: outputTail(output)
  }));
}

function runWorkerBatch(jobs, workerId) {
  return new Promise((resolve) => {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const jobFile = path.join(REPORT_DIR, `master-worker-${workerId}-jobs.json`);
    const resultFile = path.join(REPORT_DIR, `master-worker-${workerId}-results.json`);
    fs.writeFileSync(jobFile, `${JSON.stringify({ workerId, jobs }, null, 2)}\n`);
    fs.rmSync(resultFile, { force: true });

    const env = {
      ...process.env,
      VERIFY_SAFE: process.env.VERIFY_SAFE || "0",
      WORKER_ID: String(workerId),
      WORKER_JOB_FILE: jobFile,
      WORKER_RESULT_FILE: resultFile
    };

    const startedAt = Date.now();
    console.log(`[worker ${workerId}] start ${jobs.length} job(s)`);

    const child = spawn(hardhatCommand(), ["run", WORKER_SCRIPT], {
      cwd: PROJECT_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });

    child.on("error", (err) => {
      resolve(failedBatchResults(jobs, workerId, err.message, output));
    });

    child.on("close", (exitCode) => {
      const elapsed = Date.now() - startedAt;
      const payload = readJsonIfExists(resultFile);
      if (!payload) {
        const error = `worker exited with ${exitCode} and did not write ${path.relative(process.cwd(), resultFile)}`;
        console.log(`[worker ${workerId}] failed ${jobs.length} job(s)`);
        resolve(failedBatchResults(jobs, workerId, error, output));
        return;
      }

      const results = payload.results.map((result) => ({
        ...result,
        exitCode,
        workerDurationMs: elapsed,
        outputTail: result.ok ? [] : outputTail(output)
      }));
      const failed = results.filter((result) => !result.ok).length;
      const findings = results.filter((result) => result.finding).length;
      const status = failed === 0 ? "done" : "failed";
      console.log(`[worker ${workerId}] ${status} ${results.length} job(s), findings=${findings}, failed=${failed}`);
      resolve(results);
    });
  });
}

async function runQueue(jobs, workerCount) {
  const batches = partitionJobs(jobs, workerCount);
  const workerResults = await Promise.all(
    batches.map((batch, index) => runWorkerBatch(batch, index + 1))
  );
  return workerResults.flat().sort((a, b) => a.id - b.id);
}

function writeMasterReport(config, results) {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const ranking = rankFindings(results, { limit: config.topFindings });
  const report = {
    generatedAt: new Date().toISOString(),
    mode: "master-worker",
    config,
    totals: {
      jobs: results.length,
      completed: results.filter((result) => result.ok).length,
      failed: results.filter((result) => !result.ok).length,
      findings: results.filter((result) => result.finding).length,
      uniqueFindings: ranking.uniqueCount,
      duplicateFindings: ranking.duplicateCount
    },
    ranking: {
      uniqueCount: ranking.uniqueCount,
      duplicateCount: ranking.duplicateCount,
      topFindings: ranking.topFindings
    },
    results
  };

  fs.writeFileSync(MASTER_REPORT_FILE, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

async function main() {
  const targetNames = parseTargets(process.env.TARGET);
  const workerCount = positiveInt(process.env.WORKERS, 2, "WORKERS");
  const runsPerTarget = positiveInt(process.env.RUNS, 2, "RUNS");
  const startSeed = positiveInt(process.env.START_SEED || process.env.SEED, 1337, "START_SEED");
  const jobs = buildJobs(targetNames, runsPerTarget, startSeed);

  const config = {
    targets: targetNames,
    workers: workerCount,
    runsPerTarget,
    startSeed,
    seedRange: `${startSeed}..${startSeed + runsPerTarget - 1}`,
    rounds: process.env.ROUNDS || null,
    steps: process.env.STEPS || null,
    verifySafe: process.env.VERIFY_SAFE || "0",
    traceCoverage: process.env.TRACE_COVERAGE || "0",
    traceCoverageDetail: process.env.TRACE_COVERAGE_DETAIL || "0",
    topFindings: nonNegativeInt(process.env.TOP_FINDINGS, 10, "TOP_FINDINGS")
  };

  console.log("== Master/worker fuzzing ==");
  console.log(`Targets: ${targetNames.join(", ")}`);
  console.log(`Workers: ${Math.min(workerCount, jobs.length)}`);
  console.log(`Runs per target: ${runsPerTarget}`);
  console.log(`Seeds: ${config.seedRange}`);

  const results = await runQueue(jobs, workerCount);
  const report = writeMasterReport(config, results);
  const failed = report.totals.failed;

  console.log("\nSummary:");
  console.log(`- Jobs completed: ${report.totals.completed}/${report.totals.jobs}`);
  console.log(`- Findings: ${report.totals.findings}`);
  console.log(`- Unique findings: ${report.totals.uniqueFindings}`);
  console.log(`- Duplicate findings: ${report.totals.duplicateFindings}`);
  console.log(`- Failed workers: ${failed}`);
  if (report.ranking.topFindings[0]) {
    const top = report.ranking.topFindings[0];
    console.log(`- Top finding: ${top.target} score=${top.score} occurrences=${top.occurrences}`);
  }
  console.log(`- Report: ${path.relative(process.cwd(), MASTER_REPORT_FILE)}`);

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
