const fs = require("fs");
const path = require("path");

const PROJECT_ROOT = path.join(__dirname, "..");
const REPORT_DIR = path.join(PROJECT_ROOT, "reports");
const DEFAULT_MASTER_REPORT = path.join(REPORT_DIR, "master-worker-latest.json");
const DEFAULT_OUTPUT = path.join(REPORT_DIR, "project-evidence.md");

function parseArgs(argv) {
  const args = [...argv];
  let masterReport = process.env.MASTER_REPORT_FILE || DEFAULT_MASTER_REPORT;
  let oneDayReports = process.env.ONE_DAY_REPORT_FILE ? [process.env.ONE_DAY_REPORT_FILE] : latestOneDayReports();
  let output = process.env.EVIDENCE_REPORT_FILE || DEFAULT_OUTPUT;

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--master") {
      masterReport = requireArg(args.shift(), "--master");
    } else if (arg === "--one-day") {
      oneDayReports = [requireArg(args.shift(), "--one-day")];
    } else if (arg === "--out") {
      output = requireArg(args.shift(), "--out");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    masterReport: path.resolve(PROJECT_ROOT, masterReport),
    oneDayReports: oneDayReports.map((report) => path.resolve(PROJECT_ROOT, report)),
    output: path.resolve(PROJECT_ROOT, output)
  };
}

function requireArg(value, flag) {
  if (!value) {
    throw new Error(`${flag} requires a file path`);
  }
  return value;
}

function latestOneDayReports() {
  if (!fs.existsSync(REPORT_DIR)) {
    return [];
  }
  const candidates = fs.readdirSync(REPORT_DIR)
    .filter((name) => /^one-day-.*-latest\.json$/.test(name))
    .filter((name) => !name.endsWith("-fuzz-latest.json"))
    .map((name) => path.join(REPORT_DIR, name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  return candidates;
}

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function relativePath(filePath) {
  if (!filePath) {
    return "n/a";
  }
  return path.relative(PROJECT_ROOT, filePath);
}

function table(headers, rows) {
  const safeRows = rows.length > 0 ? rows : [headers.map(() => "-")];
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...safeRows.map((row) => `| ${row.map(cell).join(" | ")} |`)
  ].join("\n");
}

function cell(value) {
  return String(value ?? "-")
    .replace(/\r?\n/g, "<br>")
    .replace(/\|/g, "\\|");
}

function compactList(items) {
  const values = items || [];
  if (values.length === 0) {
    return "-";
  }
  return values.join("<br>");
}

function traceText(traceCoverage) {
  if (!traceCoverage?.enabled) {
    return "disabled";
  }
  return [
    `tx=${traceCoverage.tracedTransactions ?? "-"}`,
    `pc/op=${traceCoverage.uniquePcOps ?? "-"}`,
    `opcodes=${traceCoverage.uniqueOpcodes ?? "-"}`,
    `hash=${traceCoverage.coverageHash || "-"}`
  ].join("<br>");
}

function corpusText(corpus) {
  if (!corpus) {
    return "-";
  }
  if (corpus.reused) {
    return `reused: ${corpus.file}`;
  }
  if (corpus.saved) {
    return `saved: ${corpus.file}`;
  }
  return JSON.stringify(corpus);
}

function invariantSummary(oneDay) {
  if (!oneDay?.invariants?.length) {
    return "0/0";
  }
  const passing = oneDay.invariants.filter((invariant) => invariant.ok).length;
  return `${passing}/${oneDay.invariants.length}`;
}

function invariantTotals(oneDays) {
  const invariants = oneDays.flatMap((oneDay) => oneDay.invariants || []);
  if (invariants.length === 0) {
    return "0/0";
  }
  const passing = invariants.filter((invariant) => invariant.ok).length;
  return `${passing}/${invariants.length}`;
}

function topFindingRows(master) {
  return (master?.ranking?.topFindings || []).map((finding, index) => [
    index + 1,
    finding.target || finding.targetName || "unknown",
    finding.risk || "UNKNOWN",
    finding.score ?? "-",
    finding.occurrences ?? 1,
    compactList(finding.minimized),
    compactList(finding.violations),
    traceText(finding.traceCoverage),
    corpusText(finding.corpus)
  ]);
}

function jobRows(master) {
  return (master?.results || []).map((result) => [
    result.id,
    result.targetName,
    result.seed,
    result.ok ? (result.finding ? "finding" : "pass") : "failed",
    result.durationMs,
    result.finding?.risk || "-",
    result.reportFile || "-"
  ]);
}

function balanceRows(oneDay) {
  return (oneDay?.balances || []).map((balance) => [
    balance.label || balance.id,
    balance.before,
    balance.after,
    balance.delta
  ]);
}

function invariantRows(oneDay) {
  return (oneDay?.invariants || []).map((invariant) => [
    invariant.ok ? "PASS" : "FAIL",
    invariant.label,
    invariant.observed,
    invariant.expected
  ]);
}

function txRows(oneDay) {
  return (oneDay?.transactions || []).map((tx) => [
    tx.index,
    tx.hash,
    tx.to || "-",
    tx.createdContract || "-",
    tx.gasUsed
  ]);
}

function sourceTxRows(oneDay) {
  return (oneDay?.sourceTransactions || []).map((tx) => [
    tx.label || "-",
    tx.txHash || "-",
    tx.from || "-",
    tx.to || "-",
    tx.createdContract || "-"
  ]);
}

function keyBalanceDelta(oneDay) {
  const balances = oneDay?.balances || [];
  const invariantIds = new Set((oneDay?.invariants || []).map((invariant) => invariant.observableId).filter(Boolean));
  const byInvariantId = balances.find((balance) => invariantIds.has(balance.id));
  if (byInvariantId) {
    return `${byInvariantId.label || byInvariantId.id}: ${byInvariantId.delta}`;
  }
  const invariantText = (oneDay?.invariants || [])
    .map((invariant) => `${invariant.label || ""} ${invariant.observed || ""} ${invariant.expected || ""}`)
    .join(" ")
    .toLowerCase();
  const byInvariantText = balances.find((balance) => {
    const symbol = String(balance.symbol || "").toLowerCase();
    const label = String(balance.label || "").toLowerCase();
    return (symbol && invariantText.includes(symbol)) || (label && invariantText.includes(label));
  });
  if (byInvariantText) {
    return `${byInvariantText.label || byInvariantText.id}: ${byInvariantText.delta}`;
  }
  const nonZero = balances.find((balance) => {
    if (balance.deltaRaw !== undefined) {
      return BigInt(balance.deltaRaw) !== 0n;
    }
    return balance.delta && !String(balance.delta).startsWith("0 ");
  });
  const picked = nonZero || balances[0];
  if (!picked) {
    return "-";
  }
  return `${picked.label || picked.id}: ${picked.delta}`;
}

function oneDaySummaryRows(oneDays, files) {
  return oneDays.map((oneDay, index) => [
    oneDay.case?.name || "-",
    oneDay.case?.forkBlockNumber || "-",
    (oneDay.sourceTransactions || []).map((tx) => tx.txHash).filter(Boolean).join("<br>") || "-",
    invariantSummary(oneDay),
    keyBalanceDelta(oneDay),
    relativePath(files.oneDayReports[index])
  ]);
}

function oneDayClaim(oneDays) {
  if (!oneDays.length) {
    return "No one-day replay report was found.";
  }
  const caseNames = oneDays.map((oneDay) => oneDay.case?.name || "unknown case").join(", ");
  return [
    `${oneDays.length} historical exploit case(s) were replayed on Ethereum mainnet forks: ${caseNames}.`,
    `Invariant checks passed: ${invariantTotals(oneDays)}.`
  ].filter(Boolean).join(" ");
}

function fuzzClaim(master) {
  if (!master) {
    return "No master fuzz report was found.";
  }
  const totals = master.totals || {};
  return [
    `Master/worker fuzzing completed ${totals.completed ?? 0}/${totals.jobs ?? 0} jobs.`,
    `It reported ${totals.findings ?? 0} findings, ${totals.uniqueFindings ?? master.ranking?.uniqueCount ?? 0} unique, and ${totals.duplicateFindings ?? master.ranking?.duplicateCount ?? 0} duplicates.`,
    `Top findings are ranked by risk, profit magnitude, violation count, trace coverage size, and minimized length.`
  ].join(" ");
}

function renderOneDayDetail(oneDay, reportFile) {
  const oneDayCase = oneDay?.case || {};
  return `### ${oneDayCase.name || "One-day replay"}

Source report: \`${relativePath(reportFile)}\`

| Metric | Value |
| --- | --- |
| Fork block | ${oneDayCase.forkBlockNumber || "-"} |
| RPC env | ${oneDayCase.rpcUrlEnv || "-"} |
| Invariants passed | ${invariantSummary(oneDay)} |

#### Source Transactions

${table(
  ["Label", "Historical tx hash", "From", "To", "Created contract"],
  sourceTxRows(oneDay)
)}

#### Replayed Transactions

${table(
  ["Index", "Fork tx hash", "To", "Created contract", "Gas used"],
  txRows(oneDay)
)}

#### Balance Deltas

${table(
  ["Tracked balance", "Before", "After", "Delta"],
  balanceRows(oneDay)
)}

#### Invariant Checks

${table(
  ["Status", "Invariant", "Observed", "Expected"],
  invariantRows(oneDay)
)}`;
}

function renderReport(master, oneDays, files) {
  const masterTotals = master?.totals || {};
  const masterConfig = master?.config || {};
  const generatedAt = new Date().toISOString();
  const oneDayCaseNames = oneDays.map((oneDay) => oneDay.case?.name).filter(Boolean).join(", ") || "-";

  return `# DeFi Sequence Fuzzer Evidence Report

Generated at: ${generatedAt}

## Executive Summary

- ${fuzzClaim(master)}
- ${oneDayClaim(oneDays)}
- The project demonstrates three practical capabilities: invariant-guided sequence fuzzing, reproducible minimized corpus findings, and historical mainnet fork replay for real 1-day cases.

## Effectiveness Claims

| Claim | Evidence | Scope |
| --- | --- | --- |
| Finds DeFi accounting bugs from valid transaction sequences | ${masterTotals.findings ?? 0} findings across ${(masterConfig.targets || []).join(", ") || "-"} targets | Local AMM and Balancer-like models |
| Reduces findings into replayable sequences | Top findings include minimized sequences of ${(master?.ranking?.topFindings || []).map((f) => f.minimizedLength).join(", ") || "-"} step(s) | Corpus/reproducer workflow |
| Reuses known findings for fast regression | Corpus source is recorded per finding | Local fuzz loop |
| Collects real EVM coverage when enabled | Trace coverage fields record tx count, unique pc/op pairs, opcodes, and coverage hash | Hardhat debug_traceTransaction |
| Replays real 1-day exploits on historical state | ${oneDayCaseNames} | Requires archive RPC |

## Master/Worker Fuzzing Result

Source report: \`${relativePath(files.masterReport)}\`

| Metric | Value |
| --- | --- |
| Generated at | ${master?.generatedAt || "-"} |
| Targets | ${(masterConfig.targets || []).join(", ") || "-"} |
| Workers | ${masterConfig.workers ?? "-"} |
| Runs per target | ${masterConfig.runsPerTarget ?? "-"} |
| Seed range | ${masterConfig.seedRange || "-"} |
| Jobs completed | ${masterTotals.completed ?? 0}/${masterTotals.jobs ?? 0} |
| Failed jobs | ${masterTotals.failed ?? 0} |
| Findings | ${masterTotals.findings ?? 0} |
| Unique findings | ${masterTotals.uniqueFindings ?? master?.ranking?.uniqueCount ?? 0} |
| Duplicate findings | ${masterTotals.duplicateFindings ?? master?.ranking?.duplicateCount ?? 0} |
| Trace coverage | ${masterConfig.traceCoverage || "0"} |
| Safe verification | ${masterConfig.verifySafe || "0"} |

### Top Findings

${table(
  ["Rank", "Target", "Risk", "Score", "Occurrences", "Minimized sequence", "Violations", "Trace coverage", "Corpus"],
  topFindingRows(master)
)}

### Job Results

${table(
  ["Job", "Target", "Seed", "Status", "Duration ms", "Risk", "Report"],
  jobRows(master)
)}

## Real 1-day Replay Results

${table(
  ["Case", "Fork block", "Historical tx", "Invariants", "Key balance delta", "Report"],
  oneDaySummaryRows(oneDays, files)
)}

${oneDays.map((oneDay, index) => renderOneDayDetail(oneDay, files.oneDayReports[index])).join("\n\n")}

## What This Proves

- The fuzzer can exercise protocol-level transaction sequences instead of invalid calldata noise.
- Findings are actionable because they are minimized, stored in corpus, and convertible into regression tests.
- The replay runner can execute a real historical exploit transaction against mainnet state and verify measurable financial effects.
- The coverage path can attach opcode/PC coverage hashes to findings, which helps compare whether new runs reach different EVM execution paths.

## Limitations

- The current real 1-day mode is replay-oriented. It does not automatically discover arbitrary historical exploits without a case file.
- A real 1-day replay needs an archive RPC that serves state at the historical fork block.
- Source-level branch coverage is intentionally not in the fuzz loop because it would require heavier tooling such as solidity-coverage.
- The local AMM and Balancer-like contracts are reduced models for fuzzing workflow validation, not exact production protocol replicas.

## Reproduction Commands

\`\`\`bash
TRACE_COVERAGE=1 USE_CORPUS=1 TOP_FINDINGS=5 TARGET=all WORKERS=2 RUNS=1 npm run fuzz:master

MAINNET_RPC_URL=https://eth.drpc.org \\
CASE=one-day-cases/euler-dai-2023.json \\
npm run one-day

MAINNET_RPC_URL=https://eth.drpc.org \\
CASE=one-day-cases/cream-2021.json \\
npm run one-day

MAINNET_RPC_URL=https://eth.drpc.org \\
CASE=one-day-cases/beanstalk-2022.json \\
npm run one-day

MAINNET_RPC_URL=https://eth.drpc.org \\
CASE=one-day-cases/harvest-2020.json \\
npm run one-day

npm run evidence
\`\`\`
`;
}

function main() {
  const files = parseArgs(process.argv.slice(2));
  const master = readJsonIfExists(files.masterReport);
  const oneDays = files.oneDayReports.map((report) => readJsonIfExists(report)).filter(Boolean);
  if (!master) {
    throw new Error(`master report not found: ${relativePath(files.masterReport)}`);
  }
  if (oneDays.length === 0) {
    throw new Error("one-day reports not found");
  }

  fs.mkdirSync(path.dirname(files.output), { recursive: true });
  fs.writeFileSync(files.output, renderReport(master, oneDays, files));
  console.log(`Evidence report written: ${relativePath(files.output)}`);
}

main();
