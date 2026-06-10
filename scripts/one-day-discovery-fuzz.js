const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");
const { evaluateInvariants, hasFailure } = require("./lib/invariants");

const ERC20_ABI = [
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)"
];

function usage() {
  console.log("Usage:");
  console.log("  MAINNET_RPC_URL=<archive_rpc_url> CASE=one-day-cases/<case>.json npm run one-day:discover");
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
    throw new Error(`${envName} is required for discovery fuzzing`);
  }
  return rpcUrl;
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

function parseRawAmount(value) {
  if (value === undefined || value === null) return 0n;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string") return BigInt(value);
  throw new Error(`Invalid raw amount: ${value}`);
}

function parseEthAmount(value) {
  if (value === undefined || value === null) return 0n;
  return ethers.parseEther(String(value));
}

function seededRandom(seed) {
  let state = BigInt(seed || 1) & 0xffffffffn;
  return () => {
    state = (1664525n * state + 1013904223n) & 0xffffffffn;
    return Number(state) / 0x100000000;
  };
}

function shuffled(items, random) {
  const output = [...items];
  for (let i = output.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const tmp = output[i];
    output[i] = output[j];
    output[j] = tmp;
  }
  return output;
}

function randomSelector(random) {
  let selector = "0x";
  for (let i = 0; i < 4; i++) {
    selector += Math.floor(random() * 256).toString(16).padStart(2, "0");
  }
  return selector;
}

function buildCandidatePool(discovery, random) {
  const candidates = discovery.candidateSteps.map((step) => ({ ...step }));
  const decoyCount = Number(process.env.DISCOVERY_DECOYS || discovery.randomDecoys || 0);
  if (decoyCount <= 0) {
    return candidates;
  }

  const template = discovery.decoyTemplate || candidates[0];
  const used = new Set(candidates.map((step) => String(step.data || "").slice(0, 10).toLowerCase()));
  for (let i = 0; i < decoyCount; i++) {
    let data = randomSelector(random);
    while (used.has(data.toLowerCase())) {
      data = randomSelector(random);
    }
    used.add(data.toLowerCase());
    candidates.push({
      ...template,
      label: `random decoy selector ${data}`,
      data
    });
  }
  return candidates;
}

function sleep(ms) {
  if (!ms) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    await network.provider.send("hardhat_setBalance", [address, ethers.toBeHex(parseEthAmount(funding.eth || "10"))]);
  }
}

function encodeStepData(step, caseData) {
  if (step.data) return step.data;
  if (!step.abi || !step.function) {
    throw new Error(`Discovery step "${step.label || "unnamed"}" must define data or abi/function/args`);
  }
  const iface = new ethers.Interface(step.abi);
  return iface.encodeFunctionData(step.function, resolveValue(step.args || [], caseData));
}

async function sendStep(step, caseData, index) {
  const from = resolveAddress(step.from, caseData);
  const to = resolveAddress(step.to, caseData);
  const signer = await ethers.getImpersonatedSigner(from);
  const request = {
    to,
    data: encodeStepData(step, caseData),
    value: parseRawAmount(resolveValue(step.value || "0", caseData)),
    gasLimit: Number(step.gasLimit || caseData.discovery?.gasLimit || 10_000_000)
  };
  if (step.gasPrice) {
    request.type = 0;
    request.gasPrice = parseRawAmount(resolveValue(step.gasPrice, caseData));
  } else {
    request.maxFeePerGas = parseRawAmount(resolveValue(step.maxFeePerGas || caseData.network?.maxFeePerGas || "100000000000", caseData));
    request.maxPriorityFeePerGas = parseRawAmount(
      resolveValue(step.maxPriorityFeePerGas || caseData.network?.maxPriorityFeePerGas || "0", caseData)
    );
  }
  const tx = await signer.sendTransaction(request);
  const receipt = await tx.wait();
  return {
    index,
    label: step.label || `step ${index + 1}`,
    hash: tx.hash,
    gasUsed: receipt.gasUsed.toString()
  };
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

async function callErc20(token, fn, args, caseData) {
  const iface = new ethers.Interface(ERC20_ABI);
  const raw = await rawEthCall(token, iface.encodeFunctionData(fn, args), caseData);
  return iface.decodeFunctionResult(fn, raw)[0];
}

async function readTrackedBalance(spec, caseData) {
  const holder = resolveAddress(spec.holder, caseData);
  if (spec.native) {
    return ethers.provider.getBalance(holder);
  }
  return callErc20(resolveAddress(spec.token, caseData), "balanceOf", [holder], caseData);
}

async function readTrackedValue(spec, caseData) {
  const target = resolveAddress(spec.target, caseData);
  const iface = new ethers.Interface(spec.abi);
  const args = resolveValue(spec.args || [], caseData);
  const raw = await rawEthCall(target, iface.encodeFunctionData(spec.function, args), caseData);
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
      result[spec.id] = { label: spec.label || spec.id, symbol: spec.symbol || "units", decimals: Number(spec.decimals ?? 0) };
      continue;
    }
    if (spec.native) {
      result[spec.id] = { label: spec.label || spec.id, symbol: spec.symbol || "ETH", decimals: Number(spec.decimals ?? 18) };
      continue;
    }
    const token = resolveAddress(spec.token, caseData);
    const [symbol, decimals] = await Promise.all([
      spec.symbol ? Promise.resolve(spec.symbol) : callErc20(token, "symbol", [], caseData).catch(() => "TOKEN"),
      spec.decimals !== undefined ? Promise.resolve(spec.decimals) : callErc20(token, "decimals", [], caseData).catch(() => 18)
    ]);
    result[spec.id] = { label: spec.label || spec.id, symbol: String(symbol), decimals: Number(decimals) };
  }
  return result;
}

function formatAmount(value, metadata, precision = 6) {
  const amount = BigInt(value);
  const sign = amount < 0n ? "-" : "";
  const absolute = amount < 0n ? -amount : amount;
  const decimals = metadata?.decimals ?? 0;
  const symbol = metadata?.symbol || "units";
  const base = 10n ** BigInt(decimals);
  const whole = absolute / base;
  const fraction = absolute % base;
  if (decimals === 0 || fraction === 0n) {
    return `${sign}${whole.toString()} ${symbol}`;
  }
  const padded = fraction.toString().padStart(decimals, "0").slice(0, precision).replace(/0+$/, "");
  return `${sign}${whole.toString()}${padded ? `.${padded}` : ""} ${symbol}`;
}

function signedDelta(before, after, id) {
  return BigInt(after[id] || 0n) - BigInt(before[id] || 0n);
}

function buildBalanceReport(caseData, before, after, metadata) {
  return allObservableSpecs(caseData).map((spec) => {
    const start = BigInt(before[spec.id] || 0n);
    const end = BigInt(after[spec.id] || 0n);
    const delta = end - start;
    const meta = metadata[spec.id] || {};
    return {
      id: spec.id,
      label: meta.label || spec.label || spec.id,
      beforeRaw: start.toString(),
      afterRaw: end.toString(),
      deltaRaw: delta.toString(),
      before: formatAmount(start, meta),
      after: formatAmount(end, meta),
      delta: `${delta >= 0n ? "+" : ""}${formatAmount(delta, meta)}`
    };
  });
}

async function runSequence(caseData, steps, metadata) {
  const snapshot = await network.provider.send("evm_snapshot");
  try {
    const before = await readAllObservations(caseData);
    const receipts = [];
    for (let i = 0; i < steps.length; i++) {
      receipts.push(await sendStep(steps[i], caseData, i));
    }
    const after = await readAllObservations(caseData);
    const checks = evaluateInvariants(caseData.invariants || [], before, after);
    await network.provider.send("evm_revert", [snapshot]);
    return { reverted: false, before, after, checks, receipts, balances: buildBalanceReport(caseData, before, after, metadata) };
  } catch (err) {
    await network.provider.send("evm_revert", [snapshot]);
    return { reverted: true, error: err.shortMessage || err.message || String(err) };
  }
}

function invariantRows(checks, metadata) {
  return checks.map((check) => {
    const meta = metadata[check.observableId] || {};
    return {
      label: check.label,
      ok: check.ok,
      observedRaw: check.observedRaw.toString(),
      observed: formatAmount(check.observedRaw, meta),
      expectedRaw: check.expectedRaw.toString(),
      expected: `${check.relation || ">="} ${formatAmount(check.expectedRaw, meta)}`
    };
  });
}

function reportPathFor(casePath) {
  const name = path.basename(casePath, path.extname(casePath));
  return path.join(process.cwd(), "reports", `one-day-discovery-${name}-latest.json`);
}

async function main() {
  const { path: casePath, data: caseData } = loadCase();
  const discovery = caseData.discovery;
  if (!discovery?.candidateSteps?.length) {
    throw new Error("case.discovery.candidateSteps is required");
  }

  const seed = Number(process.env.SEED || discovery.seed || 20230313);
  const maxSteps = Number(process.env.STEPS || discovery.maxSteps || 1);
  const objective = discovery.objective || caseData.fuzz?.objective || caseData.trackedBalances?.[0]?.id;
  const metadataRandom = seededRandom(seed);
  const candidates = shuffled(buildCandidatePool(discovery, metadataRandom), metadataRandom);
  const rounds = Number(process.env.ROUNDS || discovery.rounds || candidates.length);
  const stopOnFind = !["0", "false", "no"].includes(String(process.env.STOP_ON_FIND ?? discovery.stopOnFind ?? "1").toLowerCase());
  const delayMs = Number(process.env.DISCOVERY_DELAY_MS || discovery.delayMs || 0);

  console.log("== Semi-blind One-day Discovery Fuzz ==");
  console.log(`Case: ${caseData.name || path.basename(casePath)}`);
  console.log(`Fork block: ${caseData.network?.forkBlockNumber}`);
  console.log(`Seed: ${seed}`);
  console.log(`Rounds: ${rounds}, max steps: ${maxSteps}, candidates: ${candidates.length}`);
  console.log(`Stop on find: ${stopOnFind ? "yes" : "no"}${delayMs ? `, delay: ${delayMs}ms/round` : ""}`);
  console.log("Historical tx hash: not used");

  await resetToFork(caseData);
  await fundAccounts(caseData);
  const metadata = await readObservableMetadata(caseData);
  const records = [];
  let finding = null;

  for (let round = 0; round < rounds; round++) {
    const sequence = [];
    const stepCount = Math.max(1, Math.min(maxSteps, discovery.fixedStepCount || 1));
    for (let i = 0; i < stepCount; i++) {
      sequence.push(candidates[(round + i) % candidates.length]);
    }
    const result = await runSequence(caseData, sequence, metadata);
    const ok = !result.reverted && !hasFailure(result.checks);
    const objectiveDelta = result.reverted ? null : signedDelta(result.before, result.after, objective);
    const label = sequence.map((step) => step.label || step.data || step.function).join(" -> ");
    const status = result.reverted ? "REVERTED" : ok ? "REPRODUCES" : "NO_MATCH";
    console.log(`Round ${round + 1}/${rounds}: ${label}: ${status}${objectiveDelta !== null ? ` objective=${formatAmount(objectiveDelta, metadata[objective])}` : ""}`);

    const record = {
      round: round + 1,
      sequence: sequence.map((step) => ({ label: step.label || null, to: resolveAddress(step.to, caseData), data: encodeStepData(step, caseData) })),
      status,
      reverted: result.reverted,
      error: result.error || null,
      objectiveDeltaRaw: objectiveDelta === null ? null : objectiveDelta.toString(),
      receipts: result.receipts || [],
      balances: result.balances || [],
      invariants: result.checks ? invariantRows(result.checks, metadata) : []
    };
    records.push(record);
    if (ok && !finding) {
      finding = record;
      if (stopOnFind) {
        break;
      }
    }
    await sleep(delayMs);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    case: {
      name: caseData.name || path.basename(casePath),
      file: casePath,
      forkBlockNumber: caseData.network?.forkBlockNumber,
      mode: "semi-blind targeted discovery",
      note: "Historical transaction hash is not used; configured candidate actions are fuzzed on a mainnet fork."
    },
    config: {
      seed,
      rounds,
      maxSteps,
      objective,
      candidates: candidates.length,
      stopOnFind,
      delayMs
    },
    found: Boolean(finding),
    finding,
    attempts: records
  };

  const reportPath = reportPathFor(casePath);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nDiscovery result: ${finding ? "FOUND" : "NOT FOUND"}`);
  console.log(`Saved report:\n- ${path.relative(process.cwd(), reportPath)}`);
}

main().catch((err) => {
  console.error(err.stack || err.message || String(err));
  process.exitCode = 1;
});
