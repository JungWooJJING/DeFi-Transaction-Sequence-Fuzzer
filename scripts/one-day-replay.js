const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");
const { evaluateInvariants, hasFailure, countViolations } = require("./lib/invariants");
const { generateVariants, minimizeSequence } = require("./lib/mutations");

// Convention used across one-day cases: invariants are written as *exploit
// signatures*. A PASS means the anomalous/exploit condition was reproduced
// (attacker profited, protocol drained, pool de-pegged, vault insolvent...).
// A variant that flips an invariant to FAIL is therefore a mutation that breaks
// the exploit — that boundary is the sensitivity signal we report.

const ERC20_ABI = [
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)"
];

let sourceProvider;

function usage() {
  console.log("Usage:");
  console.log("  MAINNET_RPC_URL=<archive_rpc_url> CASE=one-day-cases/<case>.json npm run one-day");
  console.log("");
  console.log("Optional:");
  console.log("  FUZZ=1 npm run one-day        Run mutation fuzzing + minimization after base replay");
}

function loadCase() {
  const casePath = process.env.CASE;
  if (!casePath) {
    usage();
    throw new Error("CASE environment variable is required");
  }
  const absolutePath = path.resolve(process.cwd(), casePath);
  return { path: absolutePath, data: JSON.parse(fs.readFileSync(absolutePath, "utf8")) };
}

function requireField(value, name) {
  if (value === undefined || value === null || value === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

function rpcUrlFor(caseData) {
  const envName = caseData.network?.rpcUrlEnv || "MAINNET_RPC_URL";
  const rpcUrl = process.env[envName];
  if (!rpcUrl) {
    throw new Error(`${envName} is required for mainnet fork replay`);
  }
  return rpcUrl;
}

function sourceRpcProvider(caseData) {
  if (!sourceProvider) {
    sourceProvider = new ethers.JsonRpcProvider(rpcUrlFor(caseData));
  }
  return sourceProvider;
}

function resolveReference(value, caseData) {
  if (typeof value !== "string" || !value.startsWith("$")) {
    return value;
  }
  const key = value.slice(1);
  const resolved = caseData.actors?.[key] || caseData.contracts?.[key] || caseData.tokens?.[key];
  if (!resolved) {
    throw new Error(`Unknown case reference: ${value}`);
  }
  return resolved;
}

function resolveValue(value, caseData) {
  if (Array.isArray(value)) {
    return value.map((item) => resolveValue(item, caseData));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveValue(item, caseData)]));
  }
  return resolveReference(value, caseData);
}

function resolveAddress(value, caseData) {
  return ethers.getAddress(resolveReference(requireField(value, "address"), caseData));
}

function parseRawAmount(value, fieldName) {
  if (value === undefined || value === null) return 0n;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "bigint") return value;
  if (typeof value === "string") return BigInt(value);
  throw new Error(`Invalid raw amount for ${fieldName}`);
}

function parseEthAmount(value) {
  if (value === undefined || value === null) return 0n;
  return ethers.parseEther(String(value));
}

function fallbackArchiveCheckAddress(caseData) {
  if (caseData.network?.archiveCheckAddress) return caseData.network.archiveCheckAddress;
  if (caseData.funding?.[0]?.address) return caseData.funding[0].address;
  const firstActor = Object.values(caseData.actors || {})[0];
  if (firstActor) return firstActor;
  return caseData.trackedBalances?.[0]?.holder;
}

async function preflightArchiveRpc(caseData) {
  if (caseData.network?.skipArchivePreflight) {
    console.log("\n== Preflight ==");
    console.log("RPC archive state check skipped by case config");
    return;
  }
  const forkBlockNumber = Number(requireField(caseData.network?.forkBlockNumber, "network.forkBlockNumber"));
  const checkTarget = fallbackArchiveCheckAddress(caseData);
  if (!checkTarget) return;
  const checkAddress = resolveAddress(checkTarget, caseData);
  console.log("\n== Preflight ==");
  console.log(`RPC archive state: checking ${checkAddress} at block ${forkBlockNumber}`);
  await sourceRpcProvider(caseData).getTransactionCount(checkAddress, forkBlockNumber);
  console.log("RPC archive state: OK");
}

async function resetToFork(caseData) {
  const forkBlockNumber = requireField(caseData.network?.forkBlockNumber, "network.forkBlockNumber");
  await network.provider.request({
    method: "hardhat_reset",
    params: [{ forking: { jsonRpcUrl: rpcUrlFor(caseData), blockNumber: Number(forkBlockNumber) } }]
  });
}

async function fundAccounts(caseData) {
  for (const funding of caseData.funding || []) {
    const address = resolveAddress(funding.address, caseData);
    const balance = parseEthAmount(funding.eth || "10");
    await network.provider.send("hardhat_setBalance", [address, ethers.toBeHex(balance)]);
  }
}

function encodeStepData(step, caseData) {
  if (step.data) return step.data;
  if (!step.abi || !step.function) {
    throw new Error(`Step "${step.label || "unnamed"}" must define either data or abi/function/args`);
  }
  const iface = new ethers.Interface(step.abi);
  const args = resolveValue(step.args || [], caseData);
  return iface.encodeFunctionData(step.function, args);
}

async function materializeStep(step, caseData) {
  if (!step.txHash) return step;
  const tx = await sourceRpcProvider(caseData).getTransaction(step.txHash);
  if (!tx) throw new Error(`Could not fetch source transaction: ${step.txHash}`);
  // Pre-London blocks (before block 12965000) reject EIP-1559 fields; carry the
  // source tx's legacy gasPrice forward so historical replays just work.
  const isLegacy = tx.type === 0 || (tx.gasPrice != null && tx.maxFeePerGas == null);
  return {
    ...step,
    from: step.from || tx.from,
    to: step.to || tx.to,
    value: step.value || tx.value.toString(),
    data: step.data || tx.data,
    gasLimit: step.gasLimit || tx.gasLimit.toString(),
    gasPrice: step.gasPrice || (isLegacy && tx.gasPrice != null ? tx.gasPrice.toString() : undefined),
    maxFeePerGas: step.maxFeePerGas || (!isLegacy && tx.maxFeePerGas != null ? tx.maxFeePerGas.toString() : undefined),
    maxPriorityFeePerGas:
      step.maxPriorityFeePerGas || (!isLegacy && tx.maxPriorityFeePerGas != null ? tx.maxPriorityFeePerGas.toString() : undefined)
  };
}

async function sendStep(step, caseData, index) {
  const materialized = await materializeStep(step, caseData);
  const from = resolveAddress(materialized.from, caseData);
  const to = materialized.to ? resolveAddress(materialized.to, caseData) : null;
  const signer = await ethers.getImpersonatedSigner(from);
  const value = parseRawAmount(resolveValue(materialized.value || "0", caseData), `transactions[${index}].value`);
  const data = encodeStepData(materialized, caseData);

  const request = to ? { to, value, data } : { value, data };
  if (materialized.gasLimit) {
    request.gasLimit = Number(materialized.gasLimit);
  }
  if (materialized.gasPrice) {
    request.type = 0;
    request.gasPrice = parseRawAmount(resolveValue(materialized.gasPrice, caseData), `transactions[${index}].gasPrice`);
  } else {
    request.maxFeePerGas = parseRawAmount(
      resolveValue(materialized.maxFeePerGas || caseData.network?.maxFeePerGas || "100000000000", caseData),
      `transactions[${index}].maxFeePerGas`
    );
    request.maxPriorityFeePerGas = parseRawAmount(
      resolveValue(materialized.maxPriorityFeePerGas || caseData.network?.maxPriorityFeePerGas || "0", caseData),
      `transactions[${index}].maxPriorityFeePerGas`
    );
  }

  const tx = await signer.sendTransaction(request);
  const receipt = await tx.wait();
  return {
    label: materialized.label || `tx ${index + 1}`,
    sourceTxHash: materialized.txHash || null,
    from,
    to: to || null,
    createdContract: receipt.contractAddress || null,
    value: value.toString(),
    hash: tx.hash,
    gasUsed: receipt.gasUsed
  };
}

// ---- observables: ERC20/native balances + arbitrary view-function reads ----

async function readTrackedBalance(spec, caseData) {
  const holder = resolveAddress(spec.holder, caseData);
  if (spec.native) {
    return ethers.provider.getBalance(holder);
  }
  const token = resolveAddress(spec.token, caseData);
  return callErc20(token, "balanceOf", [holder], caseData);
}

function usesLegacyFeeMarket(caseData) {
  const forkBlock = Number(caseData?.network?.forkBlockNumber || 0);
  return forkBlock > 0 && forkBlock < 12965000;
}

async function rawEthCall(to, data, caseData) {
  const request = { to, data };
  if (usesLegacyFeeMarket(caseData)) {
    request.type = "0x0";
    request.gasPrice = "0x0";
  }
  return network.provider.send("eth_call", [request, "latest"]);
}

async function callErc20(token, fn, args = [], caseData) {
  const iface = new ethers.Interface(ERC20_ABI);
  const data = iface.encodeFunctionData(fn, args);
  const raw = await rawEthCall(token, data, caseData);
  return iface.decodeFunctionResult(fn, raw)[0];
}

// Read a single uint from a protocol view function (totalAssets, totalSupply,
// exchangeRateStored, getReserves index, ...). Enables insolvency / price /
// accounting invariants beyond plain token balances.
async function readTrackedValue(spec, caseData) {
  const target = resolveAddress(spec.target, caseData);
  const iface = new ethers.Interface(spec.abi);
  const args = resolveValue(spec.args || [], caseData);
  const data = iface.encodeFunctionData(spec.function, args);
  const raw = await rawEthCall(target, data, caseData);
  const decoded = iface.decodeFunctionResult(spec.function, raw);
  return BigInt(decoded[Number(spec.outputIndex || 0)]);
}

function allObservableSpecs(caseData) {
  const balances = (caseData.trackedBalances || []).map((spec) => ({ ...spec, kind: "balance" }));
  const values = (caseData.trackedValues || []).map((spec) => ({ ...spec, kind: "value" }));
  return [...balances, ...values];
}

async function readAllObservations(caseData) {
  const result = {};
  for (const spec of allObservableSpecs(caseData)) {
    result[spec.id] = spec.kind === "balance"
      ? await readTrackedBalance(spec, caseData)
      : await readTrackedValue(spec, caseData);
  }
  return result;
}

async function readObservableMetadata(caseData) {
  const result = {};
  for (const spec of allObservableSpecs(caseData)) {
    if (spec.kind === "value") {
      result[spec.id] = { symbol: spec.symbol || "units", decimals: Number(spec.decimals ?? 0), label: spec.label || spec.id };
      continue;
    }
    if (spec.native) {
      result[spec.id] = { symbol: spec.symbol || "ETH", decimals: Number(spec.decimals ?? 18), label: spec.label || spec.id };
      continue;
    }
    const token = resolveAddress(spec.token, caseData);
    const [symbol, decimals] = await Promise.all([
      spec.symbol ? Promise.resolve(spec.symbol) : callErc20(token, "symbol", [], caseData).catch(() => "TOKEN"),
      spec.decimals !== undefined ? Promise.resolve(spec.decimals) : callErc20(token, "decimals", [], caseData).catch(() => 18)
    ]);
    result[spec.id] = { token, symbol: String(symbol), decimals: Number(decimals), label: spec.label || spec.id };
  }
  return result;
}

// ---- formatting ----

function addThousands(value) {
  return value.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function compactFraction(fraction, precision) {
  return fraction.slice(0, precision).replace(/0+$/, "");
}

function formatAmount(value, metadata, precision = 6) {
  const amount = BigInt(value);
  const sign = amount < 0n ? "-" : "";
  const absolute = amount < 0n ? -amount : amount;
  const decimals = metadata?.decimals ?? 0;
  const symbol = metadata?.symbol || "units";
  const [whole, fraction = ""] = ethers.formatUnits(absolute, decimals).split(".");
  const compact = compactFraction(fraction, precision);
  const hasHiddenDust = absolute !== 0n && whole === "0" && !compact && /[1-9]/.test(fraction);
  const display = hasHiddenDust
    ? `${sign}<0.${"0".repeat(Math.max(precision - 1, 0))}1`
    : `${sign}${addThousands(whole)}${compact ? `.${compact}` : ""}`;
  return `${display} ${symbol}`;
}

function formatSignedAmount(delta, metadata) {
  const sign = delta >= 0n ? "+" : "";
  return `${sign}${formatAmount(delta, metadata)}`;
}

function formatObserved(check, metadata) {
  if (check.unit === "bps") {
    const meta = metadata[check.observableId];
    return `${Number(check.observedRaw) / 100}% (${meta?.label || check.observableId})`;
  }
  return formatAmount(check.observedRaw, metadata[check.observableId]);
}

function formatExpected(check, metadata) {
  if (check.unit === "bps") {
    return `${check.relation} ${Number(check.expectedRaw) / 100}%`;
  }
  if (check.op) {
    return `${check.relation} (= ${formatAmount(check.expectedRaw, metadata[check.rightId] || metadata[check.observableId])})`;
  }
  return `${check.relation} ${formatAmount(check.expectedRaw, metadata[check.observableId])}`;
}

function printBalances(caseData, before, after, metadata) {
  const specs = allObservableSpecs(caseData);
  if (!specs.length) return;
  console.log("\nTracked observable deltas:");
  for (const spec of specs) {
    const meta = metadata[spec.id];
    const start = before[spec.id];
    const end = after[spec.id];
    console.log(`- ${meta.label}: ${formatAmount(start, meta)} -> ${formatAmount(end, meta)} (${formatSignedAmount(end - start, meta)})`);
  }
}

function printInvariantResults(results, metadata) {
  if (!results.length) {
    console.log("\nInvariant checks: none configured");
    return;
  }
  console.log("\nInvariant checks (PASS = exploit signature reproduced):");
  for (const check of results) {
    console.log(`- ${check.ok ? "PASS" : "FAIL"} ${check.label}: observed ${formatObserved(check, metadata)}, expected ${formatExpected(check, metadata)}`);
  }
}

function rawStringMap(values) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.toString()]));
}

// ---- replay core ----

async function executeTransactions(caseData, transactions) {
  const receipts = [];
  for (let index = 0; index < transactions.length; index++) {
    const step = transactions[index];
    const label = step.label || `tx ${index + 1}`;
    console.log(`  ${index + 1}. ${label}`);
    receipts.push(await sendStep(step, caseData, index));
  }
  return receipts;
}

async function runReplay(caseData, transactions, { verbose = true } = {}) {
  const before = await readAllObservations(caseData);
  const receipts = verbose
    ? await executeTransactions(caseData, transactions)
    : await (async () => {
        const out = [];
        for (let i = 0; i < transactions.length; i++) out.push(await sendStep(transactions[i], caseData, i));
        return out;
      })();
  const after = await readAllObservations(caseData);
  const checks = evaluateInvariants(caseData.invariants || [], before, after);
  return { before, after, receipts, checks };
}

// ---- fuzz engine ----

function keyInvariantLabels(caseData) {
  const configured = caseData.fuzz?.keyInvariants;
  if (configured && configured.length) return configured;
  return (caseData.invariants || []).map((inv) => inv.label || inv.type);
}

function signatureReproduced(checks, keyLabels) {
  const keyChecks = checks.filter((c) => keyLabels.includes(c.label));
  const set = keyChecks.length ? keyChecks : checks;
  return set.length > 0 && set.every((c) => c.ok);
}

function objectiveDelta(caseData, before, after) {
  const id = caseData.fuzz?.objective;
  if (!id || !(id in before)) return null;
  return after[id] - before[id];
}

async function runVariant(caseData, transactions, baseSnapshotRef) {
  await network.provider.send("evm_revert", [baseSnapshotRef.id]);
  baseSnapshotRef.id = await network.provider.send("evm_snapshot");
  return runReplay(caseData, transactions, { verbose: false });
}

// A mutated variant can revert (access control, broken invariants between
// steps, empty sequence...). A revert simply means the exploit did not
// reproduce, so we capture it instead of aborting the whole run.
async function safeRunVariant(caseData, transactions, baseSnapshotRef) {
  try {
    const result = await runVariant(caseData, transactions, baseSnapshotRef);
    return { ...result, reverted: false };
  } catch (err) {
    return { before: {}, after: {}, receipts: [], checks: [], reverted: true, revertReason: err.shortMessage || err.message };
  }
}

async function runFuzzAround(caseData, baseSnapshotRef, metadata, casePath) {
  const fuzz = caseData.fuzz;
  const enabled = process.env.FUZZ === "1" || fuzz?.enabled === true;
  if (!enabled) {
    console.log("\nFuzz-around skipped. Set FUZZ=1 or fuzz.enabled=true in the case file.");
    return null;
  }
  if (!fuzz?.mutations?.length) {
    console.log("\nFuzz-around: no mutations configured");
    return null;
  }

  console.log("\n== Fuzz-around mutations ==");
  const variants = generateVariants(caseData.transactions || [], fuzz);
  const keyLabels = keyInvariantLabels(caseData);
  const records = [];
  let reproducing = 0;
  let broken = 0;
  let best = null;

  for (let i = 0; i < variants.length; i++) {
    const variant = variants[i];
    const result = await safeRunVariant(caseData, variant.transactions, baseSnapshotRef);
    const violations = countViolations(result.checks);
    const stillReproduces = !result.reverted && signatureReproduced(result.checks, keyLabels);
    const objDelta = result.reverted ? null : objectiveDelta(caseData, result.before, result.after);
    if (stillReproduces) reproducing += 1;
    else broken += 1;

    const status = result.reverted ? "REVERTED" : stillReproduces ? "REPRODUCES" : "BROKEN";
    const objStr = objDelta === null ? "" : ` objective=${formatSignedAmount(objDelta, metadata[caseData.fuzz.objective])}`;
    console.log(`Variant ${i + 1}/${variants.length} [${variant.operator}] ${variant.label}: ${status} (${violations} invariant fail)${objStr}`);

    records.push({
      index: i + 1,
      operator: variant.operator,
      label: variant.label,
      stillReproduces,
      reverted: result.reverted,
      revertReason: result.revertReason || null,
      invariantFailures: violations,
      objectiveDeltaRaw: objDelta === null ? null : objDelta.toString(),
      invariants: result.checks.map((c) => ({ label: c.label, ok: c.ok }))
    });

    if (stillReproduces && objDelta !== null && (best === null || objDelta > best.objDelta)) {
      best = { objDelta, record: records[records.length - 1] };
    }
  }

  console.log(`\nFuzz summary: ${variants.length} variants -> ${reproducing} still reproduce, ${broken} break the exploit signature.`);
  if (best) {
    console.log(`Best variant: ${best.record.label} (objective ${formatSignedAmount(best.objDelta, metadata[caseData.fuzz.objective])})`);
  }

  // ---- minimization: smallest subsequence that still reproduces ----
  let minimized = null;
  if (fuzz.minimize !== false && (caseData.transactions || []).length > 1) {
    console.log("\n== Minimization ==");
    const targetLabels = fuzz.minimizeTarget ? [fuzz.minimizeTarget] : keyLabels;
    const oracle = async (txs) => {
      const result = await safeRunVariant(caseData, txs, baseSnapshotRef);
      return !result.reverted && signatureReproduced(result.checks, targetLabels);
    };
    const min = await minimizeSequence(caseData.transactions || [], oracle);
    minimized = {
      originalSteps: (caseData.transactions || []).length,
      keptIndices: min.keptIndices,
      droppedIndices: min.droppedIndices,
      trials: min.trials,
      steps: min.transactions.map((step, i) => step.label || `step ${i + 1}`)
    };
    console.log(`Original steps: ${minimized.originalSteps}, minimized to ${min.keptIndices.length} (dropped ${min.droppedIndices.length}) in ${min.trials} trials`);
    console.log(`Minimized sequence: ${minimized.steps.join(" -> ") || "(none)"}`);
  }

  const fuzzReport = {
    generatedAt: new Date().toISOString(),
    case: caseData.name || path.basename(casePath),
    objective: caseData.fuzz?.objective || null,
    keyInvariants: keyLabels,
    summary: {
      variants: variants.length,
      reproducing,
      broken,
      best: best ? { label: best.record.label, objectiveDeltaRaw: best.objDelta.toString() } : null
    },
    variants: records,
    minimized
  };
  const fuzzPath = path.join(process.cwd(), "reports", `one-day-${path.basename(casePath, path.extname(casePath))}-fuzz-latest.json`);
  fs.mkdirSync(path.dirname(fuzzPath), { recursive: true });
  fs.writeFileSync(fuzzPath, `${JSON.stringify(fuzzReport, null, 2)}\n`);
  console.log(`\nSaved fuzz report:\n- ${path.relative(process.cwd(), fuzzPath)}`);
  return fuzzReport;
}

// ---- base replay report ----

function buildBalanceReport(caseData, before, after, metadata) {
  return allObservableSpecs(caseData).map((spec) => {
    const meta = metadata[spec.id] || {};
    const start = before[spec.id];
    const end = after[spec.id];
    const delta = end - start;
    return {
      id: spec.id,
      label: meta.label || spec.id,
      kind: spec.kind,
      symbol: meta.symbol,
      decimals: meta.decimals,
      beforeRaw: start.toString(),
      afterRaw: end.toString(),
      deltaRaw: delta.toString(),
      before: formatAmount(start, meta),
      after: formatAmount(end, meta),
      delta: formatSignedAmount(delta, meta)
    };
  });
}

function buildInvariantReport(checks, metadata) {
  return checks.map((check) => ({
    label: check.label,
    type: check.type,
    observableId: check.observableId || null,
    ok: check.ok,
    observed: formatObserved(check, metadata),
    observedRaw: check.observedRaw.toString(),
    expected: formatExpected(check, metadata),
    expectedRaw: check.expectedRaw.toString()
  }));
}

function reportPathFor(casePath) {
  const name = path.basename(casePath, path.extname(casePath));
  return path.join(process.cwd(), "reports", `one-day-${name}-latest.json`);
}

function writeReplayReport(casePath, caseData, replay, metadata) {
  const reportPath = reportPathFor(casePath);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    case: {
      name: caseData.name || path.basename(casePath),
      file: casePath,
      forkBlockNumber: caseData.network.forkBlockNumber,
      rpcUrlEnv: caseData.network.rpcUrlEnv || "MAINNET_RPC_URL"
    },
    sourceTransactions: replay.receipts.map((r) => ({
      label: r.label,
      txHash: r.sourceTxHash,
      to: r.to,
      from: r.from,
      createdContract: r.createdContract
    })),
    balances: buildBalanceReport(caseData, replay.before, replay.after, metadata),
    invariants: buildInvariantReport(replay.checks, metadata),
    transactions: replay.receipts.map((r, i) => ({
      index: i + 1,
      hash: r.hash,
      from: r.from,
      to: r.to,
      createdContract: r.createdContract,
      value: r.value,
      gasUsed: r.gasUsed.toString()
    })),
    rawBalances: { before: rawStringMap(replay.before), after: rawStringMap(replay.after) }
  };
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return reportPath;
}

async function main() {
  const { path: casePath, data: caseData } = loadCase();
  requireField(caseData.network, "network");
  requireField(caseData.transactions, "transactions");

  console.log("== One-day Replay Mode ==");
  console.log(`Case: ${caseData.name || path.basename(casePath)}`);
  console.log(`File: ${casePath}`);
  console.log(`Fork block: ${caseData.network.forkBlockNumber}`);

  await preflightArchiveRpc(caseData);
  await resetToFork(caseData);
  await fundAccounts(caseData);
  const metadata = await readObservableMetadata(caseData);

  const baseSnapshotRef = { id: await network.provider.send("evm_snapshot") };

  console.log("\n== Replay ==");
  const replay = await runReplay(caseData, caseData.transactions || []);
  printBalances(caseData, replay.before, replay.after, metadata);
  printInvariantResults(replay.checks, metadata);
  if (hasFailure(replay.checks)) {
    console.log("\nNote: base replay did not fully reproduce the exploit signature (some invariants FAIL).");
  }

  console.log("\nTransactions:");
  replay.receipts.forEach((r, i) => console.log(`- ${i + 1}: ${r.hash} gas=${r.gasUsed}`));

  const reportPath = writeReplayReport(casePath, caseData, replay, metadata);
  console.log("\nSaved report:");
  console.log(`- ${path.relative(process.cwd(), reportPath)}`);

  await runFuzzAround(caseData, baseSnapshotRef, metadata, casePath);
}

function isArchiveStateError(message) {
  return /historical state|state at block|pruned|missing trie node/i.test(message);
}

main().catch((err) => {
  const message = err.message || String(err);
  console.error(message);
  if (process.env.DEBUG_STACK === "1" && err.stack) {
    console.error(err.stack);
  }
  if (isArchiveStateError(message)) {
    console.error("Archive RPC required: this replay needs Ethereum state from the configured historical fork block.");
  }
  process.exitCode = 1;
});
