const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");
const { createTraceCoverage } = require("./trace-coverage");
const { loadCorpus, saveCorpusEntry, shouldUseCorpus } = require("./corpus");

const ROUNDS = Number(process.env.ROUNDS || 30);
const STEPS = Number(process.env.STEPS || 20);
const SEED = Number(process.env.SEED || 1337);

const INITIAL_LIQUIDITY = 1_000_000n;
const ATTACKER_BALANCE = 100_000n;
const MAX_UINT = (1n << 256n) - 1n;
const REPORT_DIR = path.join(__dirname, "..", "reports");
const DEFAULT_REPORT_FILE = path.join(REPORT_DIR, "finding-latest.json");

function makeRng(seed) {
  let state = BigInt(seed || 1);
  return () => {
    state ^= state << 13n;
    state ^= state >> 7n;
    state ^= state << 17n;
    return Number(state & 0xffffffffn);
  };
}

function pick(rng, values) {
  return values[rng() % values.length];
}

function randomAmount(rng) {
  const corpus = [1n, 2n, 3n, 7n, 9n, 10n, 11n, 97n, 999n, 1_000n, 4_096n, 9_999n];
  if (rng() % 4 !== 0) {
    return pick(rng, corpus);
  }
  return BigInt((rng() % 5_000) + 1);
}

async function deployFixture(ammName) {
  await network.provider.send("hardhat_reset");

  const [deployer, attacker] = await ethers.getSigners();
  const MockERC20 = await ethers.getContractFactory("MockERC20");
  const Amm = await ethers.getContractFactory(ammName);

  const tokenA = await MockERC20.deploy("Token A", "TKA");
  const tokenB = await MockERC20.deploy("Token B", "TKB");
  await tokenA.waitForDeployment();
  await tokenB.waitForDeployment();

  const amm = await Amm.deploy(await tokenA.getAddress(), await tokenB.getAddress());
  await amm.waitForDeployment();
  const ammAddress = await amm.getAddress();

  await (await tokenA.mint(deployer.address, INITIAL_LIQUIDITY * 2n)).wait();
  await (await tokenB.mint(deployer.address, INITIAL_LIQUIDITY * 2n)).wait();
  await (await tokenA.mint(attacker.address, ATTACKER_BALANCE)).wait();
  await (await tokenB.mint(attacker.address, ATTACKER_BALANCE)).wait();

  await (await tokenA.approve(ammAddress, MAX_UINT)).wait();
  await (await tokenB.approve(ammAddress, MAX_UINT)).wait();
  await (await tokenA.connect(attacker).approve(ammAddress, MAX_UINT)).wait();
  await (await tokenB.connect(attacker).approve(ammAddress, MAX_UINT)).wait();

  await (await amm.addLiquidity(INITIAL_LIQUIDITY, INITIAL_LIQUIDITY)).wait();

  return { deployer, attacker, tokenA, tokenB, amm, ammAddress };
}

async function readState(fixture) {
  const { deployer, attacker, tokenA, tokenB, amm, ammAddress } = fixture;
  const [
    [reserveA, reserveB],
    actualBalanceA,
    actualBalanceB,
    attackerBalanceA,
    attackerBalanceB,
    totalSupply,
    deployerLp,
    attackerLp
  ] = await Promise.all([
    amm.getReserves(),
    tokenA.balanceOf(ammAddress),
    tokenB.balanceOf(ammAddress),
    tokenA.balanceOf(attacker.address),
    tokenB.balanceOf(attacker.address),
    amm.totalSupply(),
    amm.lpBalanceOf(deployer.address),
    amm.lpBalanceOf(attacker.address)
  ]);

  return {
    reserveA,
    reserveB,
    actualBalanceA,
    actualBalanceB,
    attackerBalanceA,
    attackerBalanceB,
    totalSupply,
    deployerLp,
    attackerLp,
    k: reserveA * reserveB,
    attackerNet: (attackerBalanceA + attackerBalanceB) - (ATTACKER_BALANCE * 2n)
  };
}

function checkInvariants(before, after, op) {
  const violations = [];

  if (after.reserveA !== after.actualBalanceA) {
    violations.push({
      name: "internal reserveA != actual tokenA balance",
      expected: after.actualBalanceA.toString(),
      actual: after.reserveA.toString()
    });
  }

  if (after.reserveB !== after.actualBalanceB) {
    violations.push({
      name: "internal reserveB != actual tokenB balance",
      expected: after.actualBalanceB.toString(),
      actual: after.reserveB.toString()
    });
  }

  if (op.type.startsWith("swap") && after.k < before.k) {
    violations.push({
      name: "reserveA * reserveB decreased after swap",
      previousK: before.k.toString(),
      currentK: after.k.toString()
    });
  }

  if (after.attackerNet > 0n) {
    violations.push({
      name: "attacker profit > 0",
      profit: after.attackerNet.toString()
    });
  }

  if (after.deployerLp + after.attackerLp !== after.totalSupply) {
    violations.push({
      name: "LP token totalSupply != known LP balances",
      totalSupply: after.totalSupply.toString(),
      knownBalances: (after.deployerLp + after.attackerLp).toString()
    });
  }

  return violations;
}

function generateOperation(rng, state) {
  const roll = rng() % 100;

  if (roll < 45) {
    return { type: "swapAForB", amount: randomAmount(rng) };
  }
  if (roll < 90) {
    return { type: "swapBForA", amount: randomAmount(rng) };
  }
  if (roll < 97) {
    const amount = randomAmount(rng);
    return { type: "addLiquidity", amountA: amount, amountB: amount };
  }

  if (state.attackerLp > 0n) {
    const amount = (state.attackerLp / 2n) || 1n;
    return { type: "removeLiquidity", liquidity: amount };
  }

  return { type: "swapAForB", amount: randomAmount(rng) };
}

async function executeOperation(fixture, op) {
  const { attacker, amm } = fixture;

  if (op.type === "swapAForB") {
    const tx = await amm.connect(attacker).swapAForB(op.amount);
    const receipt = await tx.wait();
    return { hash: tx.hash, gasUsed: receipt.gasUsed };
  }

  if (op.type === "swapBForA") {
    const tx = await amm.connect(attacker).swapBForA(op.amount);
    const receipt = await tx.wait();
    return { hash: tx.hash, gasUsed: receipt.gasUsed };
  }

  if (op.type === "addLiquidity") {
    const tx = await amm.connect(attacker).addLiquidity(op.amountA, op.amountB);
    const receipt = await tx.wait();
    return { hash: tx.hash, gasUsed: receipt.gasUsed };
  }

  if (op.type === "removeLiquidity") {
    const tx = await amm.connect(attacker).removeLiquidity(op.liquidity);
    const receipt = await tx.wait();
    return { hash: tx.hash, gasUsed: receipt.gasUsed };
  }

  throw new Error(`unknown operation: ${op.type}`);
}

function formatOperation(op) {
  if (op.type === "swapAForB" || op.type === "swapBForA") {
    return `${op.type}(${op.amount})`;
  }
  if (op.type === "addLiquidity") {
    return `${op.type}(${op.amountA}, ${op.amountB})`;
  }
  return `${op.type}(${op.liquidity})`;
}

function parseOperation(text) {
  const match = /^([A-Za-z0-9_]+)\((.*)\)$/.exec(String(text).trim());
  if (!match) {
    throw new Error(`invalid AMM corpus operation: ${text}`);
  }

  const type = match[1];
  const args = match[2].split(",").map((value) => value.trim()).filter(Boolean);
  if (type === "swapAForB" || type === "swapBForA") {
    if (args.length !== 1) {
      throw new Error(`${type} expects 1 argument`);
    }
    return { type, amount: BigInt(args[0]) };
  }

  if (type === "addLiquidity") {
    if (args.length !== 2) {
      throw new Error("addLiquidity expects 2 arguments");
    }
    return { type, amountA: BigInt(args[0]), amountB: BigInt(args[1]) };
  }

  if (type === "removeLiquidity") {
    if (args.length !== 1) {
      throw new Error("removeLiquidity expects 1 argument");
    }
    return { type, liquidity: BigInt(args[0]) };
  }

  throw new Error(`unsupported AMM corpus operation: ${type}`);
}

function summarizeState(state) {
  return {
    reserveA: state.reserveA,
    reserveB: state.reserveB,
    actualBalanceA: state.actualBalanceA,
    actualBalanceB: state.actualBalanceB,
    reserveAGap: state.actualBalanceA - state.reserveA,
    reserveBGap: state.actualBalanceB - state.reserveB,
    attackerBalanceA: state.attackerBalanceA,
    attackerBalanceB: state.attackerBalanceB,
    attackerNet: state.attackerNet,
    totalSupply: state.totalSupply,
    deployerLp: state.deployerLp,
    attackerLp: state.attackerLp,
    k: state.k
  };
}

function explainViolation(violation) {
  if (violation.name === "internal reserveA != actual tokenA balance") {
    const difference = BigInt(violation.expected) - BigInt(violation.actual);
    return {
      title: "Token A accounting drift",
      plainLanguage: "The AMM's internal Token A reserve no longer matches the Token A actually held by the contract.",
      whyItMatters: "AMM swap pricing and LP accounting rely on reserve values. If the reserve is wrong, later swaps can use a corrupted price basis.",
      difference: difference.toString()
    };
  }

  if (violation.name === "internal reserveB != actual tokenB balance") {
    const difference = BigInt(violation.expected) - BigInt(violation.actual);
    return {
      title: "Token B accounting drift",
      plainLanguage: "The AMM's internal Token B reserve no longer matches the Token B actually held by the contract.",
      whyItMatters: "AMM swap pricing and LP accounting rely on reserve values. If the reserve is wrong, later swaps can use a corrupted price basis.",
      difference: difference.toString()
    };
  }

  if (violation.name === "reserveA * reserveB decreased after swap") {
    const decrease = BigInt(violation.previousK) - BigInt(violation.currentK);
    return {
      title: "Constant-product invariant decreased",
      plainLanguage: "The pool's reserve product became smaller after a swap.",
      whyItMatters: "In this simplified AMM model, a swap should not reduce the pool invariant. A decrease is a strong signal that accounting is inconsistent.",
      difference: decrease.toString()
    };
  }

  if (violation.name === "attacker profit > 0") {
    return {
      title: "Attacker balance increased",
      plainLanguage: "The attacker ended with more combined token balance than the initial baseline.",
      whyItMatters: "This suggests the sequence may have extracted value from the pool in the simplified model.",
      difference: violation.profit
    };
  }

  return {
    title: violation.name,
    plainLanguage: "A configured AMM invariant was violated.",
    whyItMatters: "Invariant violations identify states that should not be reachable under the model.",
    difference: ""
  };
}

function riskLevel(violations) {
  if (violations.some((violation) => violation.name === "attacker profit > 0")) {
    return "HIGH";
  }
  if (violations.some((violation) => violation.name.includes("actual token"))) {
    return "HIGH";
  }
  return "MEDIUM";
}

async function replayOperations(ammName, operations, options = {}) {
  const fixture = await deployFixture(ammName);
  const traceCoverage = createTraceCoverage(network, options);
  let state = await readState(fixture);
  const timeline = [];

  for (let index = 0; index < operations.length; index++) {
    const op = operations[index];
    const before = state;

    try {
      const receipt = await executeOperation(fixture, op);
      await traceCoverage.traceReceipt(receipt, formatOperation(op));
    } catch (err) {
      return {
        reproduced: false,
        revertedAt: index + 1,
        error: err.message,
        timeline,
        traceCoverage: traceCoverage.summary()
      };
    }

    state = await readState(fixture);
    const violations = checkInvariants(before, state, op);
    timeline.push({
      step: index + 1,
      operation: formatOperation(op),
      before: summarizeState(before),
      after: summarizeState(state),
      violations
    });

    if (violations.length > 0) {
      return {
        reproduced: true,
        step: index + 1,
        operation: formatOperation(op),
        violations,
        state,
        timeline,
        traceCoverage: traceCoverage.summary()
      };
    }
  }

  return {
    reproduced: false,
    state,
    timeline,
    traceCoverage: traceCoverage.summary()
  };
}

async function minimizeSequence(ammName, operations) {
  let current = [...operations];
  let changed = true;

  while (changed) {
    changed = false;

    for (let index = 0; index < current.length; index++) {
      const candidate = current.slice(0, index).concat(current.slice(index + 1));
      if (candidate.length === 0) {
        continue;
      }

      const result = await replayOperations(ammName, candidate);
      if (result.reproduced) {
        current = candidate;
        changed = true;
        break;
      }
    }
  }

  const reproduction = await replayOperations(ammName, current);
  return {
    originalLength: operations.length,
    minimizedLength: current.length,
    reducedBy: operations.length - current.length,
    sequence: current.map(formatOperation),
    reproduction
  };
}

async function replayCorpus(ammName, seed, options = {}) {
  if (!shouldUseCorpus(options)) {
    return null;
  }

  const entries = loadCorpus("amm", options).filter((entry) => entry.target === ammName && entry.sequence?.length);
  for (const entry of entries) {
    const operations = entry.sequence.map(parseOperation);
    const reproduction = await replayOperations(ammName, operations, options);
    if (!reproduction.reproduced) {
      continue;
    }

    return {
      amm: ammName,
      seed,
      corpusSeed: entry.seed,
      source: "corpus",
      corpus: {
        reused: true,
        file: entry.file
      },
      round: entry.round ?? "corpus",
      risk: entry.risk || riskLevel(reproduction.violations),
      summary: "AMM corpus sequence reproduced an invariant violation.",
      sequence: operations.map(formatOperation),
      minimized: {
        originalLength: operations.length,
        minimizedLength: operations.length,
        reducedBy: 0,
        sequence: operations.map(formatOperation),
        reproduction
      },
      step: reproduction.step,
      operation: reproduction.operation,
      violations: reproduction.violations,
      explanations: reproduction.violations.map(explainViolation),
      timeline: reproduction.timeline,
      traceCoverage: reproduction.traceCoverage,
      state: stringifyBigInts(reproduction.state)
    };
  }

  return null;
}

function saveFindingToCorpus(finding, options = {}) {
  return saveCorpusEntry({
    kind: "amm",
    target: finding.amm,
    seed: finding.seed,
    round: finding.round,
    risk: finding.risk,
    summary: finding.summary,
    sequence: finding.minimized?.sequence || finding.sequence,
    violations: (finding.minimized?.reproduction?.violations || finding.violations || []).map((violation) => violation.name),
    traceCoverage: finding.traceCoverage,
    source: "amm-fuzzer"
  }, options);
}

async function fuzzContract(ammName, seed, options = {}) {
  const rng = makeRng(seed);
  let reverts = 0;
  const traceCoverage = createTraceCoverage(network, options);

  if (options.verbose !== false) {
    console.log(`\n== Fuzzing ${ammName} ==`);
  }

  const corpusFinding = await replayCorpus(ammName, seed, options);
  if (corpusFinding) {
    writeFinding(corpusFinding, options.reportFile);
    if (options.verbose !== false) {
      printFinding(corpusFinding, options.reportFile);
    }
    return { ok: false, finding: corpusFinding, reverts, corpusHit: true };
  }

  const fixture = await deployFixture(ammName);
  let cleanSnapshot = await network.provider.send("evm_snapshot");

  for (let round = 1; round <= ROUNDS; round++) {
    await network.provider.send("evm_revert", [cleanSnapshot]);
    cleanSnapshot = await network.provider.send("evm_snapshot");

    let state = await readState(fixture);
    const sequence = [];
    const operations = [];
    const timeline = [];

    for (let step = 1; step <= STEPS; step++) {
      const op = generateOperation(rng, state);
      const before = state;
      let receipt;

      try {
        receipt = await executeOperation(fixture, op);
      } catch (err) {
        reverts += 1;
        continue;
      }

      await traceCoverage.traceReceipt(receipt, formatOperation(op));
      sequence.push(formatOperation(op));
      operations.push(op);
      state = await readState(fixture);
      const violations = checkInvariants(before, state, op);
      timeline.push({
        step,
        operation: formatOperation(op),
        before: summarizeState(before),
        after: summarizeState(state),
        violations
      });

      if (violations.length > 0) {
        const minimized = await minimizeSequence(ammName, operations);
        const finding = {
          amm: ammName,
          seed,
          rounds: ROUNDS,
          stepsPerRound: STEPS,
          round,
          step,
          operation: formatOperation(op),
          risk: riskLevel(violations),
          summary: "AMM internal accounting diverged from actual token balances after a generated transaction sequence.",
          sequence,
          minimized,
          violations,
          explanations: violations.map(explainViolation),
          timeline,
          traceCoverage: traceCoverage.summary(),
          state: stringifyBigInts(state)
        };
        finding.corpus = saveFindingToCorpus(finding, options);

        writeFinding(finding, options.reportFile);
        if (options.verbose !== false) {
          printFinding(finding, options.reportFile);
        }
        return { ok: false, finding, reverts };
      }
    }
  }

  if (options.verbose !== false) {
    console.log(`PASS: no invariant violations found in ${ROUNDS} rounds x ${STEPS} steps`);
    console.log(`Reverted generated operations skipped: ${reverts}`);
    printTraceCoverage(traceCoverage.summary());
  }
  return { ok: true, reverts, traceCoverage: traceCoverage.summary() };
}

function stringifyBigInts(value) {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(stringifyBigInts);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stringifyBigInts(v)]));
  }
  return value;
}

function reportFileFor(reportFile) {
  return reportFile || process.env.REPORT_FILE || DEFAULT_REPORT_FILE;
}

function writeFinding(finding, reportFile) {
  const destination = reportFileFor(reportFile);
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(
    destination,
    JSON.stringify(stringifyBigInts(finding), null, 2)
  );
}

function shouldVerifySafe() {
  return !["0", "false", "no"].includes(String(process.env.VERIFY_SAFE || "1").toLowerCase());
}

function printFinding(finding, reportFile) {
  const destination = reportFileFor(reportFile);
  console.log("\n[FAIL FOUND]");
  console.log(`AMM: ${finding.amm}`);
  console.log(`Risk: ${finding.risk}`);
  console.log(`Seed/Round/Step: ${finding.seed}/${finding.round ?? "corpus"}/${finding.step}`);
  console.log(`Operation: ${finding.operation}`);
  if (finding.corpus?.reused) {
    console.log(`Corpus source: ${finding.corpus.file}`);
  }
  console.log("\nBroken invariant(s):");
  for (const violation of finding.violations) {
    console.log(`- ${violation.name}`);
  }
  console.log("\nPlain-language summary:");
  for (const explanation of finding.explanations) {
    console.log(`- ${explanation.title}: ${explanation.plainLanguage}`);
  }
  console.log("\nTransaction sequence:");
  finding.sequence.forEach((op, idx) => console.log(`${idx + 1}. ${op}`));
  console.log("\nMinimized PoC:");
  finding.minimized.sequence.forEach((op, idx) => console.log(`${idx + 1}. ${op}`));
  console.log(`\nReduced sequence length: ${finding.minimized.originalLength} -> ${finding.minimized.minimizedLength}`);
  printTraceCoverage(finding.traceCoverage);
  if (finding.corpus?.saved) {
    console.log("\nSaved corpus:");
    console.log(`- ${finding.corpus.file}`);
  }
  console.log("\nSaved report:");
  console.log(`- ${path.relative(process.cwd(), destination)}`);
}

function printTraceCoverage(traceCoverage) {
  if (!traceCoverage?.enabled) {
    return;
  }

  console.log("\nEVM trace coverage:");
  console.log(`- traced transactions: ${traceCoverage.tracedTransactions}/${traceCoverage.transactions}`);
  console.log(`- unique PC/op pairs: ${traceCoverage.uniquePcOps}`);
  console.log(`- unique opcodes: ${traceCoverage.uniqueOpcodes}`);
  console.log(`- coverage hash: ${traceCoverage.coverageHash}`);
}

async function runAmmFuzzer(seed = SEED, options = {}) {
  const verifySafe = options.verifySafe ?? shouldVerifySafe();
  const vulnerable = await fuzzContract("VulnerableAMM", seed, options);

  if (!verifySafe) {
    if (!vulnerable.ok) {
      return {
        ok: true,
        finding: vulnerable.finding,
        vulnerable,
        safe: null,
        summary: "vulnerable AMM failed. Safe AMM verification skipped by VERIFY_SAFE=0."
      };
    }

    return {
      ok: false,
      finding: null,
      vulnerable,
      safe: null,
      error: "vulnerable AMM did not fail. Increase ROUNDS/STEPS or adjust corpus."
    };
  }

  const safe = await fuzzContract("SafeAMM", seed, options);

  if (!vulnerable.ok && safe.ok) {
    return {
      ok: true,
      finding: vulnerable.finding,
      vulnerable,
      safe,
      summary: "vulnerable AMM failed, safe AMM passed."
    };
  }

  if (!vulnerable.ok && !safe.ok) {
    return {
      ok: false,
      finding: vulnerable.finding,
      vulnerable,
      safe,
      error: "both AMMs failed. Check invariant definitions."
    };
  }

  return {
    ok: false,
    finding: null,
    vulnerable,
    safe,
    error: "vulnerable AMM did not fail. Increase ROUNDS/STEPS or adjust corpus."
  };
}

async function main() {
  const result = await runAmmFuzzer(SEED);
  if (result.ok) {
    console.log(`\nSummary: ${result.summary}`);
  } else {
    process.exitCode = 1;
    console.error(`\nSummary: ${result.error}`);
  }
}

if (process.env.FUZZ_MODULE_ONLY !== "1") {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = {
  fuzzContract,
  runAmmFuzzer
};
