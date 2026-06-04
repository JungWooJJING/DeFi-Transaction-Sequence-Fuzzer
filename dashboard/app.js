const form = document.querySelector("#fuzz-form");
const runButton = document.querySelector("#run-button");
const stopButton = document.querySelector("#stop-button");
const refreshButton = document.querySelector("#refresh-button");
const clearLogsButton = document.querySelector("#clear-logs");
const runStatus = document.querySelector("#run-status");
const reportFile = document.querySelector("#report-file");
const logOutput = document.querySelector("#log-output");
const findingsList = document.querySelector("#findings-list");
const jobsList = document.querySelector("#jobs-list");
const generatedAt = document.querySelector("#generated-at");
const jobCount = document.querySelector("#job-count");

const stats = {
  jobs: document.querySelector("#stat-jobs"),
  findings: document.querySelector("#stat-findings"),
  unique: document.querySelector("#stat-unique"),
  duplicates: document.querySelector("#stat-duplicates"),
  failed: document.querySelector("#stat-failed")
};

let currentReport = null;
let logLines = [];

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function numberValue(id) {
  const input = document.querySelector(`#${id}`);
  if (!input.value) {
    return null;
  }
  return Number(input.value);
}

function boolValue(id) {
  return document.querySelector(`#${id}`).checked;
}

function formConfig() {
  return {
    target: document.querySelector("#target").value,
    workers: numberValue("workers"),
    runs: numberValue("runs"),
    startSeed: numberValue("startSeed"),
    rounds: numberValue("rounds"),
    steps: numberValue("steps"),
    topFindings: numberValue("topFindings"),
    useCorpus: boolValue("useCorpus"),
    saveCorpus: boolValue("saveCorpus"),
    verifySafe: boolValue("verifySafe"),
    traceCoverage: boolValue("traceCoverage"),
    traceCoverageDetail: boolValue("traceCoverageDetail")
  };
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || `request failed: ${response.status}`);
  }
  return data;
}

function setStatus(status) {
  const running = Boolean(status.running);
  runButton.disabled = running;
  stopButton.disabled = !running;
  reportFile.textContent = status.reportFile || "reports/master-worker-latest.json";

  runStatus.className = running ? "status running" : "status idle";
  if (running) {
    runStatus.textContent = status.currentRun?.stopping ? "stopping" : `running #${status.currentRun?.id}`;
    return;
  }

  if (status.lastRun?.exitCode === 0) {
    runStatus.textContent = `done #${status.lastRun.id}`;
    runStatus.className = "status pass";
  } else if (status.lastRun?.exitCode !== null && status.lastRun?.exitCode !== undefined) {
    runStatus.textContent = `failed #${status.lastRun.id}`;
    runStatus.className = "status failed";
  } else if (status.lastRun?.signal) {
    runStatus.textContent = `stopped #${status.lastRun.id}`;
    runStatus.className = "status failed";
  } else {
    runStatus.textContent = "idle";
  }
}

function appendLog(entry) {
  const className = entry.stream === "stderr"
    ? "line-stderr"
    : entry.stream === "system"
      ? "line-system"
      : "";
  const prefix = `[${entry.at.replace("T", " ").replace("Z", "")}] ${entry.stream}`;
  logLines.push(`<span class="${className}">${escapeHtml(prefix)} | ${escapeHtml(entry.line)}</span>`);
  if (logLines.length > 1000) {
    logLines = logLines.slice(logLines.length - 1000);
  }
  logOutput.innerHTML = logLines.join("\n");
  logOutput.scrollTop = logOutput.scrollHeight;
}

function resetStats() {
  stats.jobs.textContent = "-";
  stats.findings.textContent = "-";
  stats.unique.textContent = "-";
  stats.duplicates.textContent = "-";
  stats.failed.textContent = "-";
  generatedAt.textContent = "no report loaded";
  jobCount.textContent = "0 jobs";
}

function riskClass(risk) {
  return String(risk || "unknown").toLowerCase();
}

function statusClass(result) {
  if (!result.ok) {
    return "failed";
  }
  if (result.finding) {
    return "finding";
  }
  return "pass";
}

function statusLabel(result) {
  if (!result.ok) {
    return "failed";
  }
  if (result.finding) {
    return "finding";
  }
  return "pass";
}

function formatMs(value) {
  const ms = Number(value || 0);
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)}s`;
  }
  return `${ms}ms`;
}

function pillList(items, className) {
  const values = items || [];
  if (values.length === 0) {
    return `<span class="muted">-</span>`;
  }
  return values.map((item) => `<span class="pill ${className}">${escapeHtml(item)}</span>`).join("");
}

function tracePills(traceCoverage) {
  if (!traceCoverage?.enabled) {
    return `<span class="muted">trace disabled</span>`;
  }
  return [
    `tx=${traceCoverage.tracedTransactions ?? "-"}`,
    `pc/op=${traceCoverage.uniquePcOps ?? "-"}`,
    `opcodes=${traceCoverage.uniqueOpcodes ?? "-"}`,
    `hash=${traceCoverage.coverageHash || "-"}`
  ].map((item) => `<span class="pill trace">${escapeHtml(item)}</span>`).join("");
}

function corpusLine(corpus) {
  if (!corpus) {
    return `<span class="muted">no corpus</span>`;
  }
  if (corpus.reused) {
    return `<span class="pill corpus">reused</span> <code>${escapeHtml(corpus.file)}</code>`;
  }
  if (corpus.saved) {
    return `<span class="pill corpus">saved</span> <code>${escapeHtml(corpus.file)}</code>`;
  }
  return `<code>${escapeHtml(JSON.stringify(corpus))}</code>`;
}

function sequenceList(items) {
  const values = items || [];
  if (values.length === 0) {
    return `<p class="muted">No minimized sequence.</p>`;
  }
  return `<ol class="sequence">${values.map((item) => `<li><code>${escapeHtml(item)}</code></li>`).join("")}</ol>`;
}

function findingCard(finding, index) {
  return `
    <article class="finding-card">
      <div class="finding-head">
        <div>
          <p class="eyebrow">#${index + 1} score ${escapeHtml(finding.score ?? "-")}</p>
          <h3>${escapeHtml(finding.target || finding.targetName || "unknown target")}</h3>
          <p>${escapeHtml(finding.summary || "No summary.")}</p>
        </div>
        <span class="risk ${riskClass(finding.risk)}">${escapeHtml(finding.risk || "UNKNOWN")}</span>
      </div>
      <div class="meta-grid">
        <div><span>Occurrences</span><strong>${escapeHtml(finding.occurrences ?? 1)}</strong></div>
        <div><span>Seeds</span><strong>${escapeHtml((finding.seeds || [finding.seed]).join(", "))}</strong></div>
        <div><span>Minimized</span><strong>${escapeHtml(finding.minimizedLength ?? finding.minimized?.length ?? 0)}</strong></div>
        <div><span>Profit</span><strong>${escapeHtml(finding.profitRaw ?? finding.profit ?? "-")}</strong></div>
      </div>
      <div class="pills">${pillList(finding.violations, "violation")}</div>
      <div class="pills">${tracePills(finding.traceCoverage)}</div>
      <p class="pills">${corpusLine(finding.corpus)}</p>
      <details>
        <summary>Minimized sequence</summary>
        ${sequenceList(finding.minimized)}
      </details>
    </article>
  `;
}

function jobLog(result) {
  const lines = [];
  if (Array.isArray(result.log) && result.log.length > 0) {
    lines.push(...result.log);
  } else {
    lines.push(`[worker ${result.workerId ?? "-"}] job=${result.id ?? "-"} target=${result.targetName ?? "-"} seed=${result.seed ?? "-"}`);
    lines.push(`status=${statusLabel(result)} durationMs=${result.durationMs ?? 0}`);
    if (result.error) {
      lines.push(`error=${result.error}`);
    }
  }
  if (Array.isArray(result.outputTail) && result.outputTail.length > 0) {
    lines.push("");
    lines.push(...result.outputTail);
  }
  return lines.join("\n");
}

function jobCard(result) {
  const finding = result.finding;
  return `
    <article class="job-card">
      <div class="job-summary">
        <div>
          <h3>#${escapeHtml(result.id)} ${escapeHtml(result.targetName)} seed=${escapeHtml(result.seed)}</h3>
          <p>${escapeHtml(result.reportFile || "-")}</p>
        </div>
        <span class="status ${statusClass(result)}">${statusLabel(result)}</span>
      </div>
      <div class="job-body">
        <div class="meta-grid">
          <div><span>Worker</span><strong>${escapeHtml(result.workerId ?? "-")}</strong></div>
          <div><span>Duration</span><strong>${escapeHtml(formatMs(result.durationMs))}</strong></div>
          <div><span>Exit</span><strong>${escapeHtml(result.exitCode ?? "-")}</strong></div>
          <div><span>Risk</span><strong>${escapeHtml(finding?.risk || "-")}</strong></div>
        </div>
        ${finding ? `
          <div class="pills">${pillList(finding.violations, "violation")}</div>
          <div class="pills">${tracePills(finding.traceCoverage)}</div>
          <p class="pills">${corpusLine(finding.corpus)}</p>
          <details>
            <summary>Minimized sequence</summary>
            ${sequenceList(finding.minimized)}
          </details>
        ` : ""}
        <details>
          <summary>Log</summary>
          <pre class="job-log">${escapeHtml(jobLog(result))}</pre>
        </details>
      </div>
    </article>
  `;
}

function renderReport(report) {
  currentReport = report;
  if (!report) {
    resetStats();
    findingsList.className = "stack empty";
    findingsList.textContent = "No report loaded.";
    jobsList.className = "stack empty";
    jobsList.textContent = "No job results loaded.";
    return;
  }

  const totals = report.totals || {};
  const ranking = report.ranking || {};
  const results = report.results || [];
  const topFindings = ranking.topFindings || [];

  stats.jobs.textContent = `${totals.completed ?? 0}/${totals.jobs ?? 0}`;
  stats.findings.textContent = String(totals.findings ?? 0);
  stats.unique.textContent = String(ranking.uniqueCount ?? totals.uniqueFindings ?? 0);
  stats.duplicates.textContent = String(ranking.duplicateCount ?? totals.duplicateFindings ?? 0);
  stats.failed.textContent = String(totals.failed ?? 0);
  generatedAt.textContent = report.generatedAt ? `generated ${report.generatedAt}` : "generated time unknown";
  jobCount.textContent = `${results.length} jobs`;

  findingsList.className = topFindings.length > 0 ? "stack" : "stack empty";
  findingsList.innerHTML = topFindings.length > 0
    ? topFindings.map(findingCard).join("")
    : "No ranked findings.";

  jobsList.className = results.length > 0 ? "stack" : "stack empty";
  jobsList.innerHTML = results.length > 0
    ? results.map(jobCard).join("")
    : "No job results.";
}

async function refreshReport() {
  const data = await api("/api/report");
  renderReport(data.report);
}

async function loadInitialState() {
  resetStats();
  const status = await api("/api/status");
  setStatus(status);
  await refreshReport();
}

function connectEvents() {
  const source = new EventSource("/api/events");
  source.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "status") {
      setStatus(message.payload);
    }
    if (message.type === "log") {
      appendLog(message.payload);
    }
    if (message.type === "report") {
      renderReport(message.payload);
    }
  };
  source.onerror = () => {
    runStatus.textContent = "disconnected";
    runStatus.className = "status error";
  };
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    logLines = [];
    logOutput.textContent = "";
    const result = await api("/api/run", {
      method: "POST",
      body: JSON.stringify(formConfig())
    });
    setStatus(result.status);
  } catch (err) {
    appendLog({
      at: new Date().toISOString(),
      stream: "stderr",
      line: err.message || String(err)
    });
  }
});

stopButton.addEventListener("click", async () => {
  try {
    const result = await api("/api/stop", { method: "POST", body: "{}" });
    setStatus(result.status);
  } catch (err) {
    appendLog({
      at: new Date().toISOString(),
      stream: "stderr",
      line: err.message || String(err)
    });
  }
});

refreshButton.addEventListener("click", async () => {
  try {
    await refreshReport();
  } catch (err) {
    appendLog({
      at: new Date().toISOString(),
      stream: "stderr",
      line: err.message || String(err)
    });
  }
});

clearLogsButton.addEventListener("click", () => {
  logLines = [];
  logOutput.textContent = "";
});

connectEvents();
loadInitialState().catch((err) => {
  appendLog({
    at: new Date().toISOString(),
    stream: "stderr",
    line: err.message || String(err)
  });
});
