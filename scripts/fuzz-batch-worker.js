const fs = require("fs");
const path = require("path");

process.env.FUZZ_MODULE_ONLY = "1";

const { runAmmFuzzer } = require("./fuzz");
const { runBalancerFuzzer } = require("./fuzz-balancer-like");

const RUNNERS = {
  amm: runAmmFuzzer,
  balancer: runBalancerFuzzer
};

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function summarizeFinding(finding) {
  if (!finding) {
    return null;
  }

  return {
    target: finding.amm || finding.vault || "unknown",
    risk: finding.risk,
    summary: finding.summary,
    minimized:
      finding.minimized?.sequence ||
      finding.minimized?.steps ||
      [],
    profit: finding.profit || null,
    violations: (finding.violations || []).map((violation) => violation.name),
    corpus: finding.corpus || null,
    traceCoverage: finding.traceCoverage?.enabled
      ? {
          enabled: true,
          tracedTransactions: finding.traceCoverage.tracedTransactions,
          uniquePcOps: finding.traceCoverage.uniquePcOps,
          uniqueOpcodes: finding.traceCoverage.uniqueOpcodes,
          coverageHash: finding.traceCoverage.coverageHash
        }
      : { enabled: false }
  };
}

function shouldVerifySafe() {
  return !["0", "false", "no"].includes(String(process.env.VERIFY_SAFE || "0").toLowerCase());
}

function shouldTraceCoverage() {
  return !["0", "false", "no"].includes(String(process.env.TRACE_COVERAGE || "0").toLowerCase());
}

function buildJobLog(job, workerId, durationMs, result) {
  const status = result.finding ? "finding" : result.ok ? "pass" : "failed";
  const lines = [
    `[worker ${workerId}] job=${job.id} target=${job.targetName} seed=${job.seed}`,
    `status=${status} durationMs=${durationMs}`,
    `report=${path.relative(process.cwd(), job.reportFile)}`
  ];

  if (result.error) {
    lines.push(`error=${result.error}`);
  }

  if (result.finding) {
    lines.push(`finding.target=${result.finding.target}`);
    lines.push(`finding.risk=${result.finding.risk}`);
    lines.push(`finding.minimizedLength=${result.finding.minimized.length}`);
    if (result.finding.corpus?.reused) {
      lines.push(`corpus.reused=${result.finding.corpus.file}`);
    } else if (result.finding.corpus?.saved) {
      lines.push(`corpus.saved=${result.finding.corpus.file}`);
    }
    if (result.finding.traceCoverage?.enabled) {
      lines.push(`trace.uniquePcOps=${result.finding.traceCoverage.uniquePcOps}`);
      lines.push(`trace.coverageHash=${result.finding.traceCoverage.coverageHash}`);
    }
  }

  return lines;
}

async function runJob(job, workerId) {
  const runner = RUNNERS[job.targetName];
  if (!runner) {
    return {
      ...job,
      workerId,
      ok: false,
      error: `unsupported target: ${job.targetName}`,
      finding: null,
      durationMs: 0
    };
  }

  const startedAt = Date.now();
  try {
    fs.rmSync(job.reportFile, { force: true });
    const result = await runner(job.seed, {
      reportFile: job.reportFile,
      verifySafe: shouldVerifySafe(),
      traceCoverage: shouldTraceCoverage(),
      verbose: false
    });

    const durationMs = Date.now() - startedAt;
    const jobResult = {
      ...job,
      workerId,
      ok: result.ok,
      error: result.ok ? null : result.error,
      durationMs,
      reportFile: path.relative(process.cwd(), job.reportFile),
      finding: summarizeFinding(result.finding)
    };
    jobResult.log = buildJobLog(job, workerId, durationMs, jobResult);
    return jobResult;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const jobResult = {
      ...job,
      workerId,
      ok: false,
      error: err.message || String(err),
      durationMs,
      reportFile: path.relative(process.cwd(), job.reportFile),
      finding: null
    };
    jobResult.log = buildJobLog(job, workerId, durationMs, jobResult);
    return jobResult;
  }
}

async function main() {
  const workerId = Number(process.env.WORKER_ID || 1);
  const jobFile = requireEnv("WORKER_JOB_FILE");
  const resultFile = requireEnv("WORKER_RESULT_FILE");
  const payload = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  const jobs = payload.jobs || [];
  const results = [];

  for (const job of jobs) {
    results.push(await runJob(job, workerId));
  }

  fs.writeFileSync(
    resultFile,
    `${JSON.stringify({ workerId, results }, null, 2)}\n`
  );
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
