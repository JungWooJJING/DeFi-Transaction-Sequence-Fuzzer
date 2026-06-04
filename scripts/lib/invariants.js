"use strict";

// Pure invariant evaluation. No RPC, no ethers — operates on plain maps of
// observable id -> bigint, so it is unit-testable without a fork.
//
// An "observable" is anything we sampled before and after the replay: an ERC20
// balance, a native balance, or the return value of a protocol view function
// (totalAssets, exchangeRateStored, getReserves, ...). The orchestrator builds
// the before/after maps; this module only reasons about the numbers.

const BPS = 10000n;

function toBigInt(value, name) {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    return BigInt(value);
  }
  if (typeof value === "string") {
    return BigInt(value);
  }
  throw new Error(`Invalid integer for ${name}: ${value}`);
}

function requireObservable(map, id, name) {
  if (!(id in map)) {
    throw new Error(`Invariant references unknown observable: ${id} (${name})`);
  }
  return map[id];
}

// Each evaluator returns a normalized result the reporter knows how to format:
//   { ok, type, label, observableId, observedRaw, unit, relation, expectedRaw,
//     leftId?, rightId?, leftRaw?, rightRaw?, op? }
// unit is "token" (format with observable decimals) or "bps" (percent change).

function evalSingle(invariant, before, after) {
  const id = invariant.balance || invariant.value;
  if (!id) {
    throw new Error(`Invariant "${invariant.label || invariant.type}" needs a "balance"/"value" field`);
  }
  const start = requireObservable(before, id, "before");
  const end = requireObservable(after, id, "after");
  const delta = end - start;

  switch (invariant.type) {
    case "balanceDeltaGte": {
      const min = toBigInt(invariant.min, "min");
      return { ok: delta >= min, observableId: id, observedRaw: delta, unit: "token", relation: "delta >=", expectedRaw: min };
    }
    case "balanceDeltaLte": {
      const max = toBigInt(invariant.max, "max");
      return { ok: delta <= max, observableId: id, observedRaw: delta, unit: "token", relation: "delta <=", expectedRaw: max };
    }
    case "balanceGte": {
      const min = toBigInt(invariant.min, "min");
      return { ok: end >= min, observableId: id, observedRaw: end, unit: "token", relation: "balance >=", expectedRaw: min };
    }
    case "balanceLte": {
      const max = toBigInt(invariant.max, "max");
      return { ok: end <= max, observableId: id, observedRaw: end, unit: "token", relation: "balance <=", expectedRaw: max };
    }
    default:
      return null;
  }
}

// Compare two observables' AFTER values: insolvency (totalAssets < totalSupply),
// debt > collateral, reserve/accounting mismatch, etc.
function evalCompare(invariant, _before, after) {
  const ops = { "<": (a, b) => a < b, "<=": (a, b) => a <= b, ">": (a, b) => a > b, ">=": (a, b) => a >= b };
  const op = invariant.op;
  if (!ops[op]) {
    throw new Error(`compareValues needs op in <, <=, >, >= (got ${op})`);
  }
  const leftId = invariant.left;
  const rightId = invariant.right;
  const leftRaw = requireObservable(after, leftId, "after.left");
  const rightRaw = requireObservable(after, rightId, "after.right");
  return {
    ok: ops[op](leftRaw, rightRaw),
    observableId: leftId,
    observedRaw: leftRaw,
    unit: "token",
    relation: `${leftId} ${op} ${rightId}`,
    expectedRaw: rightRaw,
    leftId,
    rightId,
    leftRaw,
    rightRaw,
    op
  };
}

// Detect a sharp move in an observable: |after/before - 1| >= minPct.
// Use this for exchange-rate / pool-price / shares-per-asset spikes.
function evalRatioChange(invariant, before, after) {
  const id = invariant.value || invariant.balance;
  const start = requireObservable(before, id, "before");
  const end = requireObservable(after, id, "after");
  if (start === 0n) {
    // Going from zero to non-zero is an unbounded move; treat as a violation.
    return {
      ok: end === 0n,
      observableId: id,
      observedRaw: end === 0n ? 0n : BPS * 1000n,
      unit: "bps",
      relation: "abs change% >=",
      expectedRaw: toBigInt(invariant.minPct, "minPct") * 100n
    };
  }
  const diff = end - start;
  const absDiff = diff < 0n ? -diff : diff;
  const changeBps = (absDiff * BPS) / (start < 0n ? -start : start);
  const minBps = toBigInt(invariant.minPct, "minPct") * 100n; // percent -> bps
  return {
    ok: changeBps >= minBps,
    observableId: id,
    observedRaw: changeBps,
    unit: "bps",
    relation: "abs change% >=",
    expectedRaw: minBps
  };
}

function checkInvariant(invariant, before, after) {
  if (!invariant || !invariant.type) {
    throw new Error("Invariant must have a type");
  }
  let result;
  switch (invariant.type) {
    case "compareValues":
      result = evalCompare(invariant, before, after);
      break;
    case "ratioChangePctGte":
      result = evalRatioChange(invariant, before, after);
      break;
    default:
      result = evalSingle(invariant, before, after);
  }
  if (!result) {
    throw new Error(`Unsupported invariant type: ${invariant.type}`);
  }
  return {
    label: invariant.label || `${invariant.type}:${invariant.balance || invariant.value || invariant.left}`,
    type: invariant.type,
    ...result
  };
}

function evaluateInvariants(invariants, before, after) {
  return (invariants || []).map((invariant) => checkInvariant(invariant, before, after));
}

function hasFailure(results) {
  return results.some((result) => !result.ok);
}

function countViolations(results) {
  return results.filter((result) => !result.ok).length;
}

module.exports = {
  checkInvariant,
  evaluateInvariants,
  hasFailure,
  countViolations,
  BPS
};
