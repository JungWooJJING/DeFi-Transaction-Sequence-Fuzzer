const crypto = require("crypto");

const RISK_SCORE = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1
};

function bigintFrom(value) {
  if (value === undefined || value === null || value === "") {
    return 0n;
  }
  try {
    return BigInt(value);
  } catch (_err) {
    return 0n;
  }
}

function numberFrom(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizedFinding(result) {
  const finding = result.finding;
  if (!finding) {
    return null;
  }

  const minimized = finding.minimized || [];
  const violations = finding.violations || [];
  const traceCoverage = finding.traceCoverage || { enabled: false };
  const profit = bigintFrom(finding.profit);

  return {
    resultId: result.id,
    targetName: result.targetName,
    seed: result.seed,
    reportFile: result.reportFile,
    workerId: result.workerId,
    durationMs: result.durationMs,
    target: finding.target,
    risk: finding.risk || "UNKNOWN",
    summary: finding.summary || "",
    minimized,
    minimizedLength: minimized.length,
    profitRaw: profit.toString(),
    profitMagnitude: profit < 0n ? (-profit).toString() : profit.toString(),
    violationCount: violations.length,
    violations,
    corpus: finding.corpus || null,
    traceCoverage: {
      enabled: traceCoverage.enabled === true,
      tracedTransactions: numberFrom(traceCoverage.tracedTransactions),
      uniquePcOps: numberFrom(traceCoverage.uniquePcOps),
      uniqueOpcodes: numberFrom(traceCoverage.uniqueOpcodes),
      coverageHash: traceCoverage.coverageHash || null
    }
  };
}

function dedupKey(finding) {
  const payload = [
    finding.target,
    finding.minimized.join("|"),
    finding.violations.join("|"),
    finding.traceCoverage.coverageHash || "no-coverage"
  ].join("\n");
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function scoreFinding(finding) {
  const riskScore = RISK_SCORE[finding.risk] || 0;
  const profit = bigintFrom(finding.profitMagnitude);
  const profitBucket = profit === 0n ? 0 : String(profit).length;
  const coverageScore = Math.min(finding.traceCoverage.uniquePcOps, 10000) / 1000;
  const lengthPenalty = finding.minimizedLength || 100;

  return Number((
    (riskScore * 1000) +
    (profitBucket * 100) +
    (finding.violationCount * 50) +
    coverageScore -
    lengthPenalty
  ).toFixed(3));
}

function compareFindings(a, b) {
  if (b.score !== a.score) {
    return b.score - a.score;
  }
  if (a.minimizedLength !== b.minimizedLength) {
    return a.minimizedLength - b.minimizedLength;
  }
  if (b.traceCoverage.uniquePcOps !== a.traceCoverage.uniquePcOps) {
    return b.traceCoverage.uniquePcOps - a.traceCoverage.uniquePcOps;
  }
  return a.dedupKey.localeCompare(b.dedupKey);
}

function rankFindings(results, options = {}) {
  const limit = numberFrom(options.limit || process.env.TOP_FINDINGS || 10);
  const groups = new Map();

  for (const result of results) {
    const finding = normalizedFinding(result);
    if (!finding) {
      continue;
    }

    const key = dedupKey(finding);
    const scored = {
      ...finding,
      dedupKey: key,
      score: scoreFinding(finding)
    };

    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        ...scored,
        occurrences: 1,
        seeds: [finding.seed],
        reportFiles: [finding.reportFile],
        resultIds: [finding.resultId]
      });
      continue;
    }

    group.occurrences += 1;
    group.seeds.push(finding.seed);
    group.reportFiles.push(finding.reportFile);
    group.resultIds.push(finding.resultId);

    if (compareFindings(scored, group) < 0) {
      Object.assign(group, {
        ...scored,
        occurrences: group.occurrences,
        seeds: group.seeds,
        reportFiles: group.reportFiles,
        resultIds: group.resultIds
      });
    }
  }

  const uniqueFindings = [...groups.values()]
    .map((finding) => ({
      ...finding,
      seeds: [...new Set(finding.seeds)].sort((a, b) => Number(a) - Number(b)),
      reportFiles: [...new Set(finding.reportFiles)],
      resultIds: [...new Set(finding.resultIds)]
    }))
    .sort(compareFindings);

  return {
    uniqueCount: uniqueFindings.length,
    duplicateCount: [...groups.values()].reduce((total, finding) => total + finding.occurrences - 1, 0),
    topFindings: uniqueFindings.slice(0, Math.max(limit, 0)),
    allFindings: uniqueFindings
  };
}

module.exports = {
  rankFindings
};
