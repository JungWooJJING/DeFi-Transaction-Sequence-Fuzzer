"use strict";

// Pure mutation + minimization logic. Given a base transaction sequence and a
// fuzz config, it produces a bounded list of *variant* sequences. It never
// touches RPC, so the orchestrator runs each variant on a fork snapshot and the
// generator stays unit-testable.

function clone(transactions) {
  return JSON.parse(JSON.stringify(transactions));
}

function getByPath(root, pathParts) {
  let cursor = root;
  for (const part of pathParts) {
    if (cursor == null) {
      return undefined;
    }
    cursor = cursor[part];
  }
  return cursor;
}

function setByPath(root, pathParts, value) {
  let cursor = root;
  for (let i = 0; i < pathParts.length - 1; i++) {
    cursor = cursor[pathParts[i]];
  }
  cursor[pathParts[pathParts.length - 1]] = value;
}

function asBigInt(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string") return BigInt(value);
  throw new Error(`Cannot scale non-integer arg: ${value}`);
}

// Scale a numeric arg by a rational factor (e.g. 0.5, 2, 10) using integer math
// so we never lose precision on 18-decimal token amounts.
function scaleValue(value, factor) {
  const base = asBigInt(value);
  // factor like 0.5 -> num=1 den=2 ; 10 -> num=10 den=1
  const [whole, frac = ""] = String(factor).split(".");
  const den = 10n ** BigInt(frac.length);
  const num = BigInt(whole + frac);
  return ((base * num) / den).toString();
}

function argLabel(argPath) {
  return Array.isArray(argPath) ? argPath.join(".") : String(argPath);
}

function normalizePath(mutation) {
  if (mutation.argPath) return mutation.argPath;
  if (mutation.argIndex !== undefined) return [Number(mutation.argIndex)];
  return [0];
}

// --- operator implementations: each returns an array of variant objects ---
// variant = { operator, label, txIndex, transactions }

function opSetArg(mutation, base) {
  const txIndex = Number(mutation.txIndex || 0);
  const path = normalizePath(mutation);
  return (mutation.values || []).map((value) => {
    const transactions = clone(base);
    setByPath(transactions[txIndex].args, path, value);
    return { operator: "setArg", txIndex, label: `tx${txIndex + 1} arg[${argLabel(path)}] = ${value}`, transactions };
  });
}

function opScaleArg(mutation, base) {
  const txIndex = Number(mutation.txIndex || 0);
  const path = normalizePath(mutation);
  const factors = mutation.factors || [0.5, 2, 10];
  return factors.map((factor) => {
    const transactions = clone(base);
    const current = getByPath(transactions[txIndex].args, path);
    const scaled = scaleValue(current, factor);
    setByPath(transactions[txIndex].args, path, scaled);
    return { operator: "scaleArg", txIndex, label: `tx${txIndex + 1} arg[${argLabel(path)}] x${factor} = ${scaled}`, transactions };
  });
}

// Change a top-level step field (from / to / value) — actor / receiver swaps.
function opSetField(mutation, base) {
  const txIndex = Number(mutation.txIndex || 0);
  const field = mutation.field || "from";
  return (mutation.values || []).map((value) => {
    const transactions = clone(base);
    transactions[txIndex][field] = value;
    return { operator: "setField", txIndex, label: `tx${txIndex + 1} ${field} = ${value}`, transactions };
  });
}

// Resize an array arg: truncate, or extend by repeating the last element.
function opArrayLength(mutation, base) {
  const txIndex = Number(mutation.txIndex || 0);
  const path = normalizePath(mutation);
  return (mutation.lengths || []).map((rawLen) => {
    const length = Number(rawLen);
    const transactions = clone(base);
    const arr = getByPath(transactions[txIndex].args, path);
    if (!Array.isArray(arr)) {
      throw new Error(`arrayLength target tx${txIndex + 1} arg[${argLabel(path)}] is not an array`);
    }
    let next;
    if (length <= arr.length) {
      next = arr.slice(0, length);
    } else {
      next = arr.slice();
      const fill = arr.length ? arr[arr.length - 1] : 0;
      while (next.length < length) next.push(fill);
    }
    setByPath(transactions[txIndex].args, path, next);
    return { operator: "arrayLength", txIndex, label: `tx${txIndex + 1} arg[${argLabel(path)}].length = ${length}`, transactions };
  });
}

// Drop one step at a time (sequence minimization probes).
function opDropStep(_mutation, base) {
  return base.map((_, dropIndex) => {
    const transactions = base.filter((_, i) => i !== dropIndex).map((step) => clone([step])[0]);
    return { operator: "dropStep", txIndex: dropIndex, label: `drop tx${dropIndex + 1}`, transactions };
  });
}

// A bounded set of adjacent-swap reorderings (full permutations explode).
function opShuffleSteps(mutation, base) {
  const max = Number(mutation.max || base.length - 1);
  const variants = [];
  for (let i = 0; i < base.length - 1 && variants.length < max; i++) {
    const transactions = clone(base);
    const tmp = transactions[i];
    transactions[i] = transactions[i + 1];
    transactions[i + 1] = tmp;
    variants.push({ operator: "shuffleSteps", txIndex: i, label: `swap tx${i + 1}<->tx${i + 2}`, transactions });
  }
  return variants;
}

const OPERATORS = {
  setArg: opSetArg,
  scaleArg: opScaleArg,
  setField: opSetField,
  arrayLength: opArrayLength,
  dropStep: opDropStep,
  shuffleSteps: opShuffleSteps
};

// Build all variants from a fuzz config, capped by maxVariants for performance.
function generateVariants(baseTransactions, fuzzConfig) {
  const base = clone(baseTransactions);
  const mutations = (fuzzConfig && fuzzConfig.mutations) || [];
  const maxVariants = Number((fuzzConfig && fuzzConfig.maxVariants) || 200);
  const variants = [];
  for (const mutation of mutations) {
    const op = mutation.operator || "setArg";
    const impl = OPERATORS[op];
    if (!impl) {
      throw new Error(`Unknown mutation operator: ${op}`);
    }
    for (const variant of impl(mutation, base)) {
      if (variants.length >= maxVariants) {
        return variants;
      }
      variants.push(variant);
    }
  }
  return variants;
}

// Delta-debugging-lite: greedily drop steps while the oracle still reports the
// target condition (e.g. "the key invariant is still violated"). Deterministic,
// O(n^2) replays worst case. `oracle(transactions) -> Promise<bool>`.
async function minimizeSequence(baseTransactions, oracle) {
  let kept = baseTransactions.map((_, i) => i);
  let changed = true;
  let trials = 0;
  while (changed) {
    changed = false;
    for (const index of [...kept]) {
      const candidate = kept.filter((i) => i !== index);
      if (candidate.length === 0) continue;
      const transactions = candidate.map((i) => clone([baseTransactions[i]])[0]);
      trials += 1;
      // eslint-disable-next-line no-await-in-loop
      const stillHolds = await oracle(transactions);
      if (stillHolds) {
        kept = candidate;
        changed = true;
      }
    }
  }
  return {
    keptIndices: kept,
    droppedIndices: baseTransactions.map((_, i) => i).filter((i) => !kept.includes(i)),
    transactions: kept.map((i) => clone([baseTransactions[i]])[0]),
    trials
  };
}

module.exports = {
  generateVariants,
  minimizeSequence,
  scaleValue,
  setByPath,
  getByPath,
  clone
};
