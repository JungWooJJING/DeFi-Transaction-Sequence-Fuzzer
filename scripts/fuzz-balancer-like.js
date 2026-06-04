const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");
const { createTraceCoverage } = require("./trace-coverage");
const { loadCorpus, saveCorpusEntry, shouldUseCorpus } = require("./corpus");

const ROUNDS = Number(process.env.ROUNDS || 50);
const STEPS = Number(process.env.STEPS || 8);
const SEED = Number(process.env.SEED || 2026);

const POOL_LIQUIDITY = 1_000_000n;
const ATTACKER_BALANCE = 20_000n;
const ATTACKER_DEPOSIT = 10_000n;
const MAX_UINT = (1n << 256n) - 1n;
const REPORT_DIR = path.join(__dirname, "..", "reports");
const DEFAULT_REPORT_FILE = path.join(REPORT_DIR, "balancer-like-finding-latest.json");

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
  const corpus = [3n, 7n, 11n, 31n, 97n, 101n, 313n, 997n];
  if (rng() % 5 !== 0) {
    return pick(rng, corpus);
  }
  return BigInt((rng() % 1_000) + 1);
}

async function deployFixture(vaultName) {
  await network.provider.send("hardhat_reset");

  const [deployer, attacker] = await ethers.getSigners();
  const MockERC20 = await ethers.getContractFactory("MockERC20");
  const Vault = await ethers.getContractFactory(vaultName);

  const tokenA = await MockERC20.deploy("Token A", "TKA");
  const tokenB = await MockERC20.deploy("Token B", "TKB");
  await tokenA.waitForDeployment();
  await tokenB.waitForDeployment();
  const tokenAAddress = await tokenA.getAddress();
  const tokenBAddress = await tokenB.getAddress();

  const vault = await Vault.deploy(tokenAAddress, tokenBAddress);
  await vault.waitForDeployment();
  const vaultAddress = await vault.getAddress();

  await (await tokenA.mint(deployer.address, POOL_LIQUIDITY)).wait();
  await (await tokenB.mint(deployer.address, POOL_LIQUIDITY)).wait();
  await (await tokenA.mint(attacker.address, ATTACKER_BALANCE)).wait();
  await (await tokenB.mint(attacker.address, ATTACKER_BALANCE)).wait();

  await (await tokenA.approve(vaultAddress, MAX_UINT)).wait();
  await (await tokenB.approve(vaultAddress, MAX_UINT)).wait();
  await (await tokenA.connect(attacker).approve(vaultAddress, MAX_UINT)).wait();
  await (await tokenB.connect(attacker).approve(vaultAddress, MAX_UINT)).wait();

  await (await vault.seedPool(POOL_LIQUIDITY, POOL_LIQUIDITY)).wait();
  await (await vault.connect(attacker).deposit(tokenAAddress, ATTACKER_DEPOSIT)).wait();
  await (await vault.connect(attacker).deposit(tokenBAddress, ATTACKER_DEPOSIT)).wait();

  return { deployer, attacker, tokenA, tokenB, tokenAAddress, tokenBAddress, vault, vaultAddress };
}

async function readState(fixture) {
  const { attacker, tokenA, tokenB, tokenAAddress, tokenBAddress, vault, vaultAddress } = fixture;
  const [
    [poolA, poolB],
    internalA,
    internalB,
    actualA,
    actualB,
    attackerExternalA,
    attackerExternalB
  ] = await Promise.all([
    vault.getPoolBalances(),
    vault.internalBalance(attacker.address, tokenAAddress),
    vault.internalBalance(attacker.address, tokenBAddress),
    tokenA.balanceOf(vaultAddress),
    tokenB.balanceOf(vaultAddress),
    tokenA.balanceOf(attacker.address),
    tokenB.balanceOf(attacker.address)
  ]);

  return {
    poolA,
    poolB,
    internalA,
    internalB,
    actualA,
    actualB,
    accountedA: poolA + internalA,
    accountedB: poolB + internalB,
    attackerExternalA,
    attackerExternalB,
    attackerExternalTotal: attackerExternalA + attackerExternalB
  };
}

function generateBatch(rng) {
  const steps = [];
  let aToB = (rng() % 2) === 0;

  for (let i = 0; i < STEPS; i++) {
    // Alternate directions most of the time so the attacker can keep enough
    // internal balance on both sides while accumulating rounding credit.
    if (i > 0 && rng() % 100 < 80) {
      aToB = !aToB;
    } else {
      aToB = (rng() % 2) === 0;
    }

    steps.push({ aToB, amountIn: randomAmount(rng) });
  }

  return steps;
}

function formatStep(step) {
  return `${step.aToB ? "A->B" : "B->A"}(${step.amountIn})`;
}

function parseStep(text) {
  const match = /^(A->B|B->A)\((.*)\)$/.exec(String(text).trim());
  if (!match) {
    throw new Error(`invalid Balancer-like corpus step: ${text}`);
  }

  return {
    aToB: match[1] === "A->B",
    amountIn: BigInt(match[2].trim())
  };
}

async function executeBatchAndWithdraw(fixture, steps) {
  const { attacker, vault } = fixture;
  const batchTx = await vault.connect(attacker).batchSwap(steps);
  const batchReceipt = await batchTx.wait();
  const beforeWithdraw = await readState(fixture);
  const withdrawTx = await vault.connect(attacker).withdrawAll();
  const withdrawReceipt = await withdrawTx.wait();
  const afterWithdraw = await readState(fixture);
  return {
    beforeWithdraw,
    afterWithdraw,
    receipts: [
      { hash: batchTx.hash, gasUsed: batchReceipt.gasUsed, label: "batchSwap" },
      { hash: withdrawTx.hash, gasUsed: withdrawReceipt.gasUsed, label: "withdrawAll" }
    ]
  };
}

function accountingViolations(state) {
  const violations = [];

  if (state.accountedA > state.actualA) {
    violations.push({
      name: "accounted TokenA claims exceed actual vault balance",
      accounted: state.accountedA.toString(),
      actual: state.actualA.toString()
    });
  }

  if (state.accountedB > state.actualB) {
    violations.push({
      name: "accounted TokenB claims exceed actual vault balance",
      accounted: state.accountedB.toString(),
      actual: state.actualB.toString()
    });
  }

  return violations;
}

function summarizeState(state) {
  return {
    poolA: state.poolA,
    poolB: state.poolB,
    internalA: state.internalA,
    internalB: state.internalB,
    actualA: state.actualA,
    actualB: state.actualB,
    accountedA: state.accountedA,
    accountedB: state.accountedB,
    insolvencyA: state.accountedA - state.actualA,
    insolvencyB: state.accountedB - state.actualB,
    attackerExternalA: state.attackerExternalA,
    attackerExternalB: state.attackerExternalB,
    attackerExternalTotal: state.attackerExternalTotal
  };
}

function explainViolation(violation) {
  if (violation.name === "accounted TokenA claims exceed actual vault balance") {
    const difference = BigInt(violation.accounted) - BigInt(violation.actual);
    return {
      title: "Token A vault insolvency",
      plainLanguage: "The vault recorded more Token A claims than the Token A it actually held.",
      whyItMatters: "If internal balances exceed real token balances, users can withdraw value that the pool accounting did not actually reserve.",
      difference: difference.toString()
    };
  }

  if (violation.name === "accounted TokenB claims exceed actual vault balance") {
    const difference = BigInt(violation.accounted) - BigInt(violation.actual);
    return {
      title: "Token B vault insolvency",
      plainLanguage: "The vault recorded more Token B claims than the Token B it actually held.",
      whyItMatters: "If internal balances exceed real token balances, users can withdraw value that the pool accounting did not actually reserve.",
      difference: difference.toString()
    };
  }

  return {
    title: violation.name,
    plainLanguage: "A configured vault accounting invariant was violated.",
    whyItMatters: "Invariant violations identify states that should not be reachable under the model.",
    difference: ""
  };
}

function riskLevel(profit, violations) {
  if (profit > 0n || violations.length > 0) {
    return "HIGH";
  }
  return "MEDIUM";
}

async function replayBatch(vaultName, steps, options = {}) {
  const fixture = await deployFixture(vaultName);
  const traceCoverage = createTraceCoverage(network, options);
  const initial = await readState(fixture);
  const initialExternalTotal = initial.attackerExternalTotal + ATTACKER_DEPOSIT + ATTACKER_DEPOSIT;

  try {
    const { beforeWithdraw, afterWithdraw, receipts } = await executeBatchAndWithdraw(fixture, steps);
    await traceCoverage.traceReceipts(receipts);
    const profit = afterWithdraw.attackerExternalTotal - initialExternalTotal;
    const violations = accountingViolations(beforeWithdraw);

    return {
      reproduced: profit > 0n || violations.length > 0,
      profit,
      violations,
      traceCoverage: traceCoverage.summary(),
      initial: summarizeState(initial),
      beforeWithdraw: summarizeState(beforeWithdraw),
      afterWithdraw: summarizeState(afterWithdraw)
    };
  } catch (err) {
    return {
      reproduced: false,
      error: err.message,
      traceCoverage: traceCoverage.summary(),
      initial: summarizeState(initial)
    };
  }
}

async function minimizeBatch(vaultName, steps) {
  let current = [...steps];
  let changed = true;

  while (changed) {
    changed = false;

    for (let index = 0; index < current.length; index++) {
      const candidate = current.slice(0, index).concat(current.slice(index + 1));
      if (candidate.length === 0) {
        continue;
      }

      const result = await replayBatch(vaultName, candidate);
      if (result.reproduced) {
        current = candidate;
        changed = true;
        break;
      }
    }
  }

  const reproduction = await replayBatch(vaultName, current);
  return {
    originalLength: steps.length,
    minimizedLength: current.length,
    reducedBy: steps.length - current.length,
    steps: current.map(formatStep),
    reproduction
  };
}

async function replayCorpus(vaultName, seed, options = {}) {
  if (!shouldUseCorpus(options)) {
    return null;
  }

  const entries = loadCorpus("balancer", options).filter((entry) => entry.target === vaultName && entry.steps?.length);
  for (const entry of entries) {
    const steps = entry.steps.map(parseStep);
    const reproduction = await replayBatch(vaultName, steps, options);
    if (!reproduction.reproduced) {
      continue;
    }

    return {
      vault: vaultName,
      seed,
      corpusSeed: entry.seed,
      source: "corpus",
      corpus: {
        reused: true,
        file: entry.file
      },
      round: entry.round ?? "corpus",
      risk: entry.risk || riskLevel(reproduction.profit, reproduction.violations),
      summary: "Balancer-like corpus batch reproduced a profit or accounting violation.",
      steps: steps.map(formatStep),
      minimized: {
        originalLength: steps.length,
        minimizedLength: steps.length,
        reducedBy: 0,
        steps: steps.map(formatStep),
        reproduction
      },
      profit: reproduction.profit.toString(),
      violations: reproduction.violations,
      explanations: reproduction.violations.map(explainViolation),
      initial: reproduction.initial,
      traceCoverage: reproduction.traceCoverage,
      beforeWithdraw: reproduction.beforeWithdraw,
      afterWithdraw: reproduction.afterWithdraw
    };
  }

  return null;
}

function saveFindingToCorpus(finding, options = {}) {
  return saveCorpusEntry({
    kind: "balancer",
    target: finding.vault,
    seed: finding.seed,
    round: finding.round,
    risk: finding.risk,
    summary: finding.summary,
    steps: finding.minimized?.steps || finding.steps,
    violations: (finding.minimized?.reproduction?.violations || finding.violations || []).map((violation) => violation.name),
    traceCoverage: finding.traceCoverage,
    source: "balancer-like-fuzzer"
  }, options);
}

async function fuzzVault(vaultName, seed, options = {}) {
  const rng = makeRng(seed);
  let reverts = 0;
  const traceCoverage = createTraceCoverage(network, options);

  if (options.verbose !== false) {
    console.log(`\n== Fuzzing ${vaultName} ==`);
  }

  const corpusFinding = await replayCorpus(vaultName, seed, options);
  if (corpusFinding) {
    writeFinding(corpusFinding, options.reportFile);
    if (options.verbose !== false) {
      printFinding(corpusFinding, options.reportFile);
    }
    return { ok: false, finding: corpusFinding, reverts, corpusHit: true };
  }

  const fixture = await deployFixture(vaultName);
  let cleanSnapshot = await network.provider.send("evm_snapshot");

  for (let round = 1; round <= ROUNDS; round++) {
    await network.provider.send("evm_revert", [cleanSnapshot]);
    cleanSnapshot = await network.provider.send("evm_snapshot");

    const initial = await readState(fixture);
    const initialExternalTotal = initial.attackerExternalTotal + ATTACKER_DEPOSIT + ATTACKER_DEPOSIT;
    const steps = generateBatch(rng);

    try {
      const { beforeWithdraw, afterWithdraw, receipts } = await executeBatchAndWithdraw(fixture, steps);
      await traceCoverage.traceReceipts(receipts);
      const profit = afterWithdraw.attackerExternalTotal - initialExternalTotal;
      const violations = accountingViolations(beforeWithdraw);

      if (profit > 0n || violations.length > 0) {
        const minimized = await minimizeBatch(vaultName, steps);
        const finding = {
          vault: vaultName,
          seed,
          rounds: ROUNDS,
          stepsPerBatch: STEPS,
          round,
          steps: steps.map(formatStep),
          risk: riskLevel(profit, violations),
          summary: "Vault internal accounting created withdrawable claims that exceeded actual token balances.",
          minimized,
          profit: profit.toString(),
          violations,
          explanations: violations.map(explainViolation),
          initial: summarizeState(initial),
          traceCoverage: traceCoverage.summary(),
          beforeWithdraw: stringifyBigInts(beforeWithdraw),
          afterWithdraw: stringifyBigInts(afterWithdraw)
        };
        finding.corpus = saveFindingToCorpus(finding, options);

        writeFinding(finding, options.reportFile);
        if (options.verbose !== false) {
          printFinding(finding, options.reportFile);
        }
        return { ok: false, finding, reverts };
      }
    } catch (err) {
      reverts += 1;
    }
  }

  if (options.verbose !== false) {
    console.log(`PASS: no profit or accounting violation found in ${ROUNDS} generated batches`);
    console.log(`Reverted generated batches skipped: ${reverts}`);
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
  console.log(`Vault: ${finding.vault}`);
  console.log(`Risk: ${finding.risk}`);
  console.log(`Seed/Round: ${finding.seed}/${finding.round ?? "corpus"}`);
  console.log(`Attacker profit after withdraw: ${finding.profit}`);
  if (finding.corpus?.reused) {
    console.log(`Corpus source: ${finding.corpus.file}`);
  }

  if (finding.violations.length > 0) {
    console.log("\nAccounting violation(s):");
    for (const violation of finding.violations) {
      console.log(`- ${violation.name}`);
    }
  }

  console.log("\nPlain-language summary:");
  for (const explanation of finding.explanations) {
    console.log(`- ${explanation.title}: ${explanation.plainLanguage}`);
  }

  console.log("\nBatch swap sequence:");
  finding.steps.forEach((step, idx) => console.log(`${idx + 1}. ${step}`));

  console.log("\nMinimized batch:");
  finding.minimized.steps.forEach((step, idx) => console.log(`${idx + 1}. ${step}`));
  console.log(`Minimized profit after withdraw: ${finding.minimized.reproduction.profit}`);
  console.log(`\nReduced batch length: ${finding.minimized.originalLength} -> ${finding.minimized.minimizedLength}`);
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

async function runBalancerFuzzer(seed = SEED, options = {}) {
  const verifySafe = options.verifySafe ?? shouldVerifySafe();
  const vulnerable = await fuzzVault("VulnerableBalancerLikeVault", seed, options);

  if (!verifySafe) {
    if (!vulnerable.ok) {
      return {
        ok: true,
        finding: vulnerable.finding,
        vulnerable,
        safe: null,
        summary: "vulnerable Balancer-like vault failed. Safe vault verification skipped by VERIFY_SAFE=0."
      };
    }

    return {
      ok: false,
      finding: null,
      vulnerable,
      safe: null,
      error: "vulnerable vault did not fail. Increase ROUNDS/STEPS or adjust corpus."
    };
  }

  const safe = await fuzzVault("SafeBalancerLikeVault", seed, options);

  if (!vulnerable.ok && safe.ok) {
    return {
      ok: true,
      finding: vulnerable.finding,
      vulnerable,
      safe,
      summary: "vulnerable Balancer-like vault failed, safe vault passed."
    };
  }

  if (!vulnerable.ok && !safe.ok) {
    return {
      ok: false,
      finding: vulnerable.finding,
      vulnerable,
      safe,
      error: "both vaults failed. Check model or invariants."
    };
  }

  return {
    ok: false,
    finding: null,
    vulnerable,
    safe,
    error: "vulnerable vault did not fail. Increase ROUNDS/STEPS or adjust corpus."
  };
}

async function main() {
  const result = await runBalancerFuzzer(SEED);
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
  fuzzVault,
  runBalancerFuzzer
};
