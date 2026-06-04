const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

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
  console.log("  FUZZ=1 npm run one-day   Run the case's fuzz-around mutations after replay");
}

function loadCase() {
  const casePath = process.env.CASE;
  if (!casePath) {
    usage();
    throw new Error("CASE environment variable is required");
  }

  const absolutePath = path.resolve(process.cwd(), casePath);
  return {
    path: absolutePath,
    data: JSON.parse(fs.readFileSync(absolutePath, "utf8"))
  };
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
  if (value === undefined || value === null) {
    return 0n;
  }
  if (typeof value === "number") {
    return BigInt(value);
  }
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string" && value.startsWith("0x")) {
    return BigInt(value);
  }
  if (typeof value === "string") {
    return BigInt(value);
  }
  throw new Error(`Invalid raw amount for ${fieldName}`);
}

function parseEthAmount(value, fieldName) {
  if (value === undefined || value === null) {
    return 0n;
  }
  return ethers.parseEther(String(value));
}

function fallbackArchiveCheckAddress(caseData) {
  if (caseData.network?.archiveCheckAddress) {
    return caseData.network.archiveCheckAddress;
  }
  if (caseData.funding?.[0]?.address) {
    return caseData.funding[0].address;
  }
  const firstActor = Object.values(caseData.actors || {})[0];
  if (firstActor) {
    return firstActor;
  }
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
  if (!checkTarget) {
    return;
  }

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
    params: [
      {
        forking: {
          jsonRpcUrl: rpcUrlFor(caseData),
          blockNumber: Number(forkBlockNumber)
        }
      }
    ]
  });
}

async function fundAccounts(caseData) {
  for (const funding of caseData.funding || []) {
    const address = resolveAddress(funding.address, caseData);
    const balance = parseEthAmount(funding.eth || "10", "funding.eth");
    await network.provider.send("hardhat_setBalance", [address, ethers.toBeHex(balance)]);
  }
}

function encodeStepData(step, caseData) {
  if (step.data) {
    return step.data;
  }

  if (!step.abi || !step.function) {
    throw new Error(`Step "${step.label || "unnamed"}" must define either data or abi/function/args`);
  }

  const iface = new ethers.Interface(step.abi);
  const args = resolveValue(step.args || [], caseData);
  return iface.encodeFunctionData(step.function, args);
}

async function materializeStep(step, caseData) {
  if (!step.txHash) {
    return step;
  }

  const tx = await sourceRpcProvider(caseData).getTransaction(step.txHash);
  if (!tx) {
    throw new Error(`Could not fetch source transaction: ${step.txHash}`);
  }
  if (!tx.to) {
    throw new Error(`Contract-creation source transactions are not supported: ${step.txHash}`);
  }

  return {
    ...step,
    from: step.from || tx.from,
    to: step.to || tx.to,
    value: step.value || tx.value.toString(),
    data: step.data || tx.data,
    gasLimit: step.gasLimit || tx.gasLimit.toString()
  };
}

async function sendStep(step, caseData, index) {
  const materialized = await materializeStep(step, caseData);
  const from = resolveAddress(materialized.from, caseData);
  const to = resolveAddress(materialized.to, caseData);
  const signer = await ethers.getImpersonatedSigner(from);
  const value = parseRawAmount(resolveValue(materialized.value || "0", caseData), `transactions[${index}].value`);
  const data = encodeStepData(materialized, caseData);

  const request = { to, value, data };
  if (materialized.gasLimit) {
    request.gasLimit = Number(materialized.gasLimit);
  }
  if (materialized.gasPrice) {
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
  return { hash: tx.hash, gasUsed: receipt.gasUsed };
}

async function readTrackedBalance(spec, caseData) {
  const holder = resolveAddress(spec.holder, caseData);

  if (spec.native) {
    return ethers.provider.getBalance(holder);
  }

  const token = resolveAddress(spec.token, caseData);
  const contract = new ethers.Contract(token, ERC20_ABI, ethers.provider);
  return contract.balanceOf(holder);
}

async function readTrackedMetadata(caseData) {
  const result = {};
  for (const spec of caseData.trackedBalances || []) {
    if (spec.native) {
      result[spec.id] = {
        symbol: spec.symbol || "ETH",
        decimals: Number(spec.decimals ?? 18)
      };
      continue;
    }

    const token = resolveAddress(spec.token, caseData);
    const contract = new ethers.Contract(token, ERC20_ABI, ethers.provider);
    const [symbol, decimals] = await Promise.all([
      spec.symbol ? Promise.resolve(spec.symbol) : contract.symbol().catch(() => "TOKEN"),
      spec.decimals !== undefined ? Promise.resolve(spec.decimals) : contract.decimals().catch(() => 18)
    ]);
    result[spec.id] = {
      token,
      symbol,
      decimals: Number(decimals)
    };
  }
  return result;
}

async function readAllBalances(caseData) {
  const result = {};
  for (const spec of caseData.trackedBalances || []) {
    result[spec.id] = await readTrackedBalance(spec, caseData);
  }
  return result;
}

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

function formatInvariantExpected(result, metadata) {
  if (result.expectedValue === undefined) {
    return result.expected;
  }
  return `${result.expectedRelation} ${formatAmount(result.expectedValue, metadata)}`;
}

function printBalances(caseData, before, after, metadata) {
  if (!caseData.trackedBalances?.length) {
    return;
  }

  console.log("\nTracked balance deltas:");
  for (const spec of caseData.trackedBalances) {
    const start = before[spec.id];
    const end = after[spec.id];
    const meta = metadata[spec.id];
    console.log(`- ${spec.label || spec.id}: ${formatAmount(start, meta)} -> ${formatAmount(end, meta)} (${formatSignedAmount(end - start, meta)})`);
  }
}

function checkInvariant(invariant, before, after) {
  const id = requireField(invariant.balance, "invariant.balance");
  if (!(id in before) || !(id in after)) {
    throw new Error(`Invariant references unknown tracked balance: ${id}`);
  }

  const start = before[id];
  const end = after[id];
  const delta = end - start;

  if (invariant.type === "balanceDeltaGte") {
    const min = parseRawAmount(invariant.min, "invariant.min");
    return {
      ok: delta >= min,
      balance: id,
      observed: delta,
      expected: `delta >= ${min}`,
      expectedRelation: "delta >=",
      expectedValue: min
    };
  }

  if (invariant.type === "balanceDeltaLte") {
    const max = parseRawAmount(invariant.max, "invariant.max");
    return {
      ok: delta <= max,
      balance: id,
      observed: delta,
      expected: `delta <= ${max}`,
      expectedRelation: "delta <=",
      expectedValue: max
    };
  }

  if (invariant.type === "balanceGte") {
    const min = parseRawAmount(invariant.min, "invariant.min");
    return {
      ok: end >= min,
      balance: id,
      observed: end,
      expected: `balance >= ${min}`,
      expectedRelation: "balance >=",
      expectedValue: min
    };
  }

  if (invariant.type === "balanceLte") {
    const max = parseRawAmount(invariant.max, "invariant.max");
    return {
      ok: end <= max,
      balance: id,
      observed: end,
      expected: `balance <= ${max}`,
      expectedRelation: "balance <=",
      expectedValue: max
    };
  }

  throw new Error(`Unsupported invariant type: ${invariant.type}`);
}

function evaluateInvariants(caseData, before, after) {
  return (caseData.invariants || []).map((invariant) => {
    const result = checkInvariant(invariant, before, after);
    return {
      label: invariant.label || `${invariant.type}:${invariant.balance}`,
      ...result
    };
  });
}

function printInvariantResults(results, metadata) {
  if (!results.length) {
    console.log("\nInvariant checks: none configured");
    return;
  }

  console.log("\nInvariant checks:");
  for (const result of results) {
    const meta = metadata[result.balance];
    const observed = formatAmount(result.observed, meta);
    const expected = formatInvariantExpected(result, meta);
    console.log(`- ${result.ok ? "PASS" : "FAIL"} ${result.label}: observed ${observed}, expected ${expected}`);
  }
}

function rawStringMap(values) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.toString()]));
}

function buildBalanceReport(caseData, before, after, metadata) {
  return (caseData.trackedBalances || []).map((spec) => {
    const meta = metadata[spec.id] || {};
    const start = before[spec.id];
    const end = after[spec.id];
    const delta = end - start;
    return {
      id: spec.id,
      label: spec.label || spec.id,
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
  return checks.map((check) => {
    const meta = metadata[check.balance] || {};
    return {
      label: check.label,
      ok: check.ok,
      balance: check.balance,
      observedRaw: check.observed.toString(),
      observed: formatAmount(check.observed, meta),
      expectedRaw: check.expected,
      expected: formatInvariantExpected(check, meta)
    };
  });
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
    sourceTransactions: (caseData.transactions || []).map((step) => ({
      label: step.label,
      txHash: step.txHash || null,
      to: step.to || null,
      from: step.from || null
    })),
    balances: buildBalanceReport(caseData, replay.before, replay.after, metadata),
    invariants: buildInvariantReport(replay.checks, metadata),
    transactions: replay.receipts.map((receipt, index) => ({
      index: index + 1,
      hash: receipt.hash,
      gasUsed: receipt.gasUsed.toString()
    })),
    rawBalances: {
      before: rawStringMap(replay.before),
      after: rawStringMap(replay.after)
    }
  };
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return reportPath;
}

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

async function runReplay(caseData, transactions) {
  const before = await readAllBalances(caseData);
  const receipts = await executeTransactions(caseData, transactions);
  const after = await readAllBalances(caseData);
  const checks = evaluateInvariants(caseData, before, after);
  return { before, after, receipts, checks };
}

function hasFailure(checks) {
  return checks.some((check) => !check.ok);
}

function cloneTransactions(transactions) {
  return JSON.parse(JSON.stringify(transactions));
}

function setByPath(target, pathParts, value) {
  let cursor = target;
  for (let index = 0; index < pathParts.length - 1; index++) {
    cursor = cursor[pathParts[index]];
  }
  cursor[pathParts[pathParts.length - 1]] = value;
}

async function runFuzzAround(caseData, baseSnapshot, metadata) {
  const fuzz = caseData.fuzz;
  if (!fuzz?.mutations?.length) {
    console.log("\nFuzz-around: no mutations configured");
    return;
  }

  const enabled = process.env.FUZZ === "1" || fuzz.enabled === true;
  if (!enabled) {
    console.log("\nFuzz-around skipped. Set FUZZ=1 or fuzz.enabled=true in the case file.");
    return;
  }

  console.log("\n== Fuzz-around mutations ==");
  let snapshot = baseSnapshot;
  let variants = 0;
  let failingVariants = 0;

  for (const mutation of fuzz.mutations) {
    const values = mutation.values || [];
    for (const value of values) {
      await network.provider.send("evm_revert", [snapshot]);
      snapshot = await network.provider.send("evm_snapshot");

      const transactions = cloneTransactions(caseData.transactions || []);
      const txIndex = Number(mutation.txIndex || 0);
      const argPath = mutation.argPath || [Number(mutation.argIndex || 0)];
      if (!transactions[txIndex]?.args) {
        throw new Error(`Mutation target transactions[${txIndex}].args does not exist`);
      }

      setByPath(transactions[txIndex].args, argPath, value);
      variants += 1;

      console.log(`\nVariant ${variants}: tx ${txIndex + 1} arg ${argPath.join(".")} = ${value}`);
      const result = await runReplay(caseData, transactions);
      printBalances(caseData, result.before, result.after, metadata);
      printInvariantResults(result.checks, metadata);

      if (hasFailure(result.checks)) {
        failingVariants += 1;
      }
    }
  }

  console.log(`\nFuzz-around summary: ${failingVariants}/${variants} variants violated at least one invariant.`);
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
  const metadata = await readTrackedMetadata(caseData);

  let snapshot = await network.provider.send("evm_snapshot");

  console.log("\n== Replay ==");
  const replay = await runReplay(caseData, caseData.transactions || []);
  printBalances(caseData, replay.before, replay.after, metadata);
  printInvariantResults(replay.checks, metadata);

  console.log("\nTransactions:");
  replay.receipts.forEach((receipt, index) => {
    console.log(`- ${index + 1}: ${receipt.hash} gas=${receipt.gasUsed}`);
  });

  const reportPath = writeReplayReport(casePath, caseData, replay, metadata);
  console.log("\nSaved report:");
  console.log(`- ${path.relative(process.cwd(), reportPath)}`);

  await runFuzzAround(caseData, snapshot, metadata);
}

function isArchiveStateError(message) {
  return /historical state|state at block|pruned|missing trie node/i.test(message);
}

main().catch((err) => {
  const message = err.message || String(err);
  console.error(message);
  if (isArchiveStateError(message)) {
    console.error("Archive RPC required: this replay needs Ethereum state from the configured historical fork block.");
  }
  process.exitCode = 1;
});
