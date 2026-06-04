const fs = require("fs");
const path = require("path");
const { rankFindings } = require("./finding-rank");

const PROJECT_ROOT = path.join(__dirname, "..");
const REPORT_DIR = path.join(PROJECT_ROOT, "reports");
const DEFAULT_MASTER_REPORT = path.join(REPORT_DIR, "master-worker-latest.json");
const DEFAULT_HTML_REPORT = path.join(REPORT_DIR, "index.html");

function parseArgs(argv) {
  const args = [...argv];
  let input = process.env.MASTER_REPORT_FILE || DEFAULT_MASTER_REPORT;
  let output = process.env.REPORT_HTML_FILE || DEFAULT_HTML_REPORT;

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--out") {
      output = args.shift();
      if (!output) {
        throw new Error("--out requires a file path");
      }
      continue;
    }
    input = arg;
  }

  return {
    input: path.resolve(PROJECT_ROOT, input),
    output: path.resolve(PROJECT_ROOT, output)
  };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function relativePath(filePath) {
  if (!filePath) {
    return "";
  }
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(PROJECT_ROOT, filePath);
  return path.relative(PROJECT_ROOT, resolved);
}

function formatMs(value) {
  const ms = Number(value || 0);
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)}s`;
  }
  return `${ms}ms`;
}

function formatValue(value) {
  if (Array.isArray(value)) {
    return value.join(", ");
  }
  if (value === null || value === undefined || value === "") {
    return "-";
  }
  return String(value);
}

function displayTopLimit(report) {
  const envValue = Number(process.env.TOP_FINDINGS || 0);
  if (Number.isInteger(envValue) && envValue > 0) {
    return envValue;
  }
  const configured = Number(report.config?.topFindings || 0);
  return configured > 0 ? configured : 10;
}

function mergedRanking(report) {
  const computed = rankFindings(report.results || [], { limit: displayTopLimit(report) });
  const savedTopFindings = report.ranking?.topFindings || [];
  return {
    uniqueCount: report.ranking?.uniqueCount ?? computed.uniqueCount,
    duplicateCount: report.ranking?.duplicateCount ?? computed.duplicateCount,
    topFindings: savedTopFindings.length > 0 ? savedTopFindings : computed.topFindings
  };
}

function riskClass(risk) {
  return String(risk || "unknown").toLowerCase();
}

function sequenceList(items) {
  const values = items || [];
  if (values.length === 0) {
    return "<p class=\"muted\">No minimized sequence.</p>";
  }
  return `<ol class="sequence">${values.map((item) => `<li><code>${escapeHtml(item)}</code></li>`).join("")}</ol>`;
}

function pillList(items, className = "") {
  const values = items || [];
  if (values.length === 0) {
    return "<span class=\"muted\">-</span>";
  }
  return values.map((item) => `<span class="pill ${className}">${escapeHtml(item)}</span>`).join("");
}

function traceSummary(traceCoverage) {
  if (!traceCoverage?.enabled) {
    return "<span class=\"muted\">disabled</span>";
  }

  const fields = [
    `tx=${traceCoverage.tracedTransactions ?? "-"}`,
    `pc/op=${traceCoverage.uniquePcOps ?? "-"}`,
    `opcodes=${traceCoverage.uniqueOpcodes ?? "-"}`,
    `hash=${traceCoverage.coverageHash || "-"}`
  ];
  return fields.map((field) => `<span class="pill trace">${escapeHtml(field)}</span>`).join("");
}

function corpusSummary(corpus) {
  if (!corpus) {
    return "<span class=\"muted\">-</span>";
  }
  if (corpus.reused) {
    return `<span class="pill corpus">reused</span> <code>${escapeHtml(corpus.file)}</code>`;
  }
  if (corpus.saved) {
    return `<span class="pill corpus">saved</span> <code>${escapeHtml(corpus.file)}</code>`;
  }
  return `<code>${escapeHtml(JSON.stringify(corpus))}</code>`;
}

function findingCard(finding, index) {
  return `
    <article class="finding">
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
        <div><span>Minimized</span><strong>${escapeHtml(finding.minimizedLength ?? finding.minimized?.length ?? 0)} step(s)</strong></div>
        <div><span>Profit</span><strong>${escapeHtml(finding.profitRaw ?? finding.profit ?? "-")}</strong></div>
      </div>
      <div class="subsection">
        <h4>Violations</h4>
        <div class="pills">${pillList(finding.violations, "violation")}</div>
      </div>
      <div class="subsection">
        <h4>Trace Coverage</h4>
        <div class="pills">${traceSummary(finding.traceCoverage)}</div>
      </div>
      <div class="subsection">
        <h4>Corpus</h4>
        <p>${corpusSummary(finding.corpus)}</p>
      </div>
      <details>
        <summary>Minimized sequence</summary>
        ${sequenceList(finding.minimized)}
      </details>
      <details>
        <summary>Report files</summary>
        <pre>${escapeHtml((finding.reportFiles || [finding.reportFile]).filter(Boolean).join("\n"))}</pre>
      </details>
    </article>
  `;
}

function resultStatus(result) {
  if (!result.ok) {
    return { label: "failed", className: "failed" };
  }
  if (result.finding) {
    return { label: "finding", className: "finding-status" };
  }
  return { label: "pass", className: "passed" };
}

function resultLog(result) {
  const lines = [];
  if (Array.isArray(result.log) && result.log.length > 0) {
    lines.push(...result.log);
  } else {
    const status = resultStatus(result).label;
    lines.push(`[worker ${result.workerId ?? "-"}] job=${result.id ?? "-"} target=${result.targetName ?? "-"} seed=${result.seed ?? "-"}`);
    lines.push(`status=${status} durationMs=${result.durationMs ?? 0}`);
    if (result.reportFile) {
      lines.push(`report=${result.reportFile}`);
    }
    if (result.error) {
      lines.push(`error=${result.error}`);
    }
    if (result.finding) {
      lines.push(`finding.target=${result.finding.target || "unknown"}`);
      lines.push(`finding.risk=${result.finding.risk || "UNKNOWN"}`);
      lines.push(`finding.minimizedLength=${(result.finding.minimized || []).length}`);
    }
  }

  if (Array.isArray(result.outputTail) && result.outputTail.length > 0) {
    lines.push("");
    lines.push(...result.outputTail);
  }

  return lines.join("\n");
}

function resultRow(result) {
  const status = resultStatus(result);
  const finding = result.finding;
  return `
    <details class="job" ${!result.ok || finding ? "open" : ""}>
      <summary>
        <span>#${escapeHtml(result.id)} ${escapeHtml(result.targetName)} seed=${escapeHtml(result.seed)}</span>
        <span class="status ${status.className}">${status.label}</span>
      </summary>
      <div class="job-body">
        <div class="meta-grid compact">
          <div><span>Worker</span><strong>${escapeHtml(result.workerId ?? "-")}</strong></div>
          <div><span>Duration</span><strong>${escapeHtml(formatMs(result.durationMs))}</strong></div>
          <div><span>Exit</span><strong>${escapeHtml(result.exitCode ?? "-")}</strong></div>
          <div><span>Report</span><strong>${escapeHtml(result.reportFile || "-")}</strong></div>
        </div>
        ${finding ? `
          <div class="subsection">
            <h4>Finding</h4>
            <p><span class="risk ${riskClass(finding.risk)}">${escapeHtml(finding.risk || "UNKNOWN")}</span> ${escapeHtml(finding.target || "unknown target")}</p>
            <p>${escapeHtml(finding.summary || "")}</p>
            <div class="pills">${pillList(finding.violations, "violation")}</div>
            ${sequenceList(finding.minimized)}
          </div>
          <div class="subsection">
            <h4>Trace Coverage</h4>
            <div class="pills">${traceSummary(finding.traceCoverage)}</div>
          </div>
          <div class="subsection">
            <h4>Corpus</h4>
            <p>${corpusSummary(finding.corpus)}</p>
          </div>
        ` : ""}
        <div class="subsection">
          <h4>Log</h4>
          <pre>${escapeHtml(resultLog(result))}</pre>
        </div>
      </div>
    </details>
  `;
}

function configRows(config) {
  return Object.entries(config || {})
    .map(([key, value]) => `
      <tr>
        <th>${escapeHtml(key)}</th>
        <td>${escapeHtml(formatValue(value))}</td>
      </tr>
    `)
    .join("");
}

function renderHtml(report, inputFile) {
  const ranking = mergedRanking(report);
  const totals = report.totals || {};
  const results = report.results || [];
  const generated = new Date().toISOString();

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Fuzzing Report</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f5f7f9;
      --panel: #ffffff;
      --text: #17202a;
      --muted: #667085;
      --line: #d8dee6;
      --accent: #1769aa;
      --good: #237a57;
      --warn: #b54708;
      --bad: #b42318;
      --code: #101828;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      line-height: 1.5;
    }
    header {
      border-bottom: 1px solid var(--line);
      background: var(--panel);
    }
    main, .header-inner {
      width: min(1180px, calc(100% - 32px));
      margin: 0 auto;
    }
    .header-inner {
      padding: 28px 0 24px;
    }
    h1, h2, h3, h4, p {
      margin: 0;
    }
    h1 {
      font-size: 30px;
      font-weight: 720;
    }
    h2 {
      margin: 28px 0 12px;
      font-size: 20px;
    }
    h3 {
      font-size: 18px;
    }
    h4 {
      margin-bottom: 6px;
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
    }
    code, pre {
      font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
    }
    code {
      color: var(--code);
      overflow-wrap: anywhere;
    }
    pre {
      overflow: auto;
      margin: 0;
      padding: 12px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: #0f172a;
      color: #e5edf7;
      font-size: 12px;
      white-space: pre-wrap;
    }
    .muted, .eyebrow {
      color: var(--muted);
    }
    .eyebrow {
      margin-bottom: 4px;
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
    }
    .stats {
      display: grid;
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 10px;
      margin-top: 18px;
    }
    .stat, .finding, .job, .config {
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel);
    }
    .stat {
      padding: 14px;
    }
    .stat span, .meta-grid span {
      display: block;
      color: var(--muted);
      font-size: 12px;
      font-weight: 650;
    }
    .stat strong {
      display: block;
      margin-top: 4px;
      font-size: 24px;
    }
    .section-list {
      display: grid;
      gap: 12px;
    }
    .finding {
      padding: 16px;
    }
    .finding-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
      margin-top: 14px;
    }
    .meta-grid > div {
      min-width: 0;
      padding: 10px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: #fbfcfe;
    }
    .meta-grid strong {
      display: block;
      margin-top: 2px;
      overflow-wrap: anywhere;
      font-size: 13px;
    }
    .compact {
      grid-template-columns: repeat(4, minmax(0, 1fr));
      margin-top: 0;
    }
    .subsection {
      margin-top: 14px;
    }
    .pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .pill, .risk, .status {
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      border-radius: 999px;
      padding: 3px 8px;
      font-size: 12px;
      font-weight: 700;
      white-space: nowrap;
    }
    .pill {
      border: 1px solid var(--line);
      background: #f8fafc;
    }
    .trace { color: var(--accent); }
    .corpus { color: var(--good); }
    .violation { color: var(--bad); }
    .risk.high, .risk.critical, .status.failed {
      background: #fee4e2;
      color: var(--bad);
    }
    .risk.medium, .status.finding-status {
      background: #fef0c7;
      color: var(--warn);
    }
    .risk.low, .status.passed {
      background: #dcfae6;
      color: var(--good);
    }
    details {
      margin-top: 12px;
    }
    summary {
      cursor: pointer;
      font-weight: 700;
    }
    .sequence {
      margin: 8px 0 0 22px;
      padding: 0;
    }
    .sequence li {
      margin: 4px 0;
      padding-left: 4px;
    }
    .job {
      overflow: hidden;
    }
    .job > summary {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 14px;
      border-bottom: 1px solid transparent;
      list-style-position: inside;
    }
    .job[open] > summary {
      border-bottom-color: var(--line);
    }
    .job-body {
      padding: 14px;
    }
    .config {
      overflow: hidden;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th, td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--line);
      text-align: left;
      vertical-align: top;
      font-size: 13px;
    }
    th {
      width: 210px;
      color: var(--muted);
      font-weight: 700;
    }
    tr:last-child th, tr:last-child td {
      border-bottom: 0;
    }
    footer {
      margin: 32px 0;
      color: var(--muted);
      font-size: 12px;
    }
    @media (max-width: 860px) {
      .stats, .meta-grid, .compact {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
      .finding-head {
        display: block;
      }
      .finding-head .risk {
        margin-top: 10px;
      }
    }
    @media (max-width: 560px) {
      main, .header-inner {
        width: min(100% - 20px, 1180px);
      }
      .stats, .meta-grid, .compact {
        grid-template-columns: 1fr;
      }
      .job > summary {
        align-items: flex-start;
        flex-direction: column;
      }
      th {
        width: 120px;
      }
    }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <p class="eyebrow">${escapeHtml(report.mode || "fuzzing")}</p>
      <h1>Fuzzing Report</h1>
      <p class="muted">Source: <code>${escapeHtml(relativePath(inputFile))}</code> | Report generated: ${escapeHtml(generated)} | Fuzz generated: ${escapeHtml(report.generatedAt || "-")}</p>
      <section class="stats" aria-label="summary">
        <div class="stat"><span>Jobs</span><strong>${escapeHtml(totals.completed ?? 0)}/${escapeHtml(totals.jobs ?? 0)}</strong></div>
        <div class="stat"><span>Failed</span><strong>${escapeHtml(totals.failed ?? 0)}</strong></div>
        <div class="stat"><span>Findings</span><strong>${escapeHtml(totals.findings ?? 0)}</strong></div>
        <div class="stat"><span>Unique</span><strong>${escapeHtml(ranking.uniqueCount ?? totals.uniqueFindings ?? 0)}</strong></div>
        <div class="stat"><span>Duplicates</span><strong>${escapeHtml(ranking.duplicateCount ?? totals.duplicateFindings ?? 0)}</strong></div>
        <div class="stat"><span>Targets</span><strong>${escapeHtml((report.config?.targets || []).join(", ") || "-")}</strong></div>
      </section>
    </div>
  </header>
  <main>
    <h2>Top Findings</h2>
    <section class="section-list">
      ${ranking.topFindings.length > 0 ? ranking.topFindings.map(findingCard).join("") : "<p class=\"muted\">No findings to rank.</p>"}
    </section>

    <h2>Job Logs</h2>
    <section class="section-list">
      ${results.length > 0 ? results.map(resultRow).join("") : "<p class=\"muted\">No job results.</p>"}
    </section>

    <h2>Config</h2>
    <section class="config">
      <table>
        <tbody>
          ${configRows(report.config)}
        </tbody>
      </table>
    </section>

    <footer>
      Generated by <code>scripts/report.js</code>. Re-run with <code>npm run report</code>.
    </footer>
  </main>
</body>
</html>
`;
}

function main() {
  const { input, output } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(input)) {
    throw new Error(`report not found: ${relativePath(input)}`);
  }

  const report = JSON.parse(fs.readFileSync(input, "utf8"));
  const html = renderHtml(report, input);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, html);
  console.log(`HTML report written: ${relativePath(output)}`);
}

main();
