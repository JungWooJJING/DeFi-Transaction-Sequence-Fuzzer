const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const ROUNDS = Number(process.env.ROUNDS || 50);
const STEPS = Number(process.env.STEPS || 8);
const SEED = Number(process.env.SEED || 2026);

const POOL_LIQUIDITY = 1_000_000n;
const ATTACKER_BALANCE = 20_000n;
const ATTACKER_DEPOSIT = 10_000n;
const MAX_UINT = (1n << 256n) - 1n;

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

  const vault = await Vault.deploy(await tokenA.getAddress(), await tokenB.getAddress());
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
  await (await vault.connect(attacker).deposit(await tokenA.getAddress(), ATTACKER_DEPOSIT)).wait();
  await (await vault.connect(attacker).deposit(await tokenB.getAddress(), ATTACKER_DEPOSIT)).wait();

  return { deployer, attacker, tokenA, tokenB, vault, vaultAddress };
}

async function readState(fixture) {
  const { attacker, tokenA, tokenB, vault, vaultAddress } = fixture;
  const tokenAAddress = await tokenA.getAddress();
  const tokenBAddress = await tokenB.getAddress();
  const [poolA, poolB] = await vault.getPoolBalances();
  const internalA = await vault.internalBalance(attacker.address, tokenAAddress);
  const internalB = await vault.internalBalance(attacker.address, tokenBAddress);
  const actualA = await tokenA.balanceOf(vaultAddress);
  const actualB = await tokenB.balanceOf(vaultAddress);
  const attackerExternalA = await tokenA.balanceOf(attacker.address);
  const attackerExternalB = await tokenB.balanceOf(attacker.address);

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

async function executeBatchAndWithdraw(fixture, steps) {
  const { attacker, vault } = fixture;
  await (await vault.connect(attacker).batchSwap(steps)).wait();
  const beforeWithdraw = await readState(fixture);
  await (await vault.connect(attacker).withdrawAll()).wait();
  const afterWithdraw = await readState(fixture);
  return { beforeWithdraw, afterWithdraw };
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

async function fuzzVault(vaultName, seed) {
  const rng = makeRng(seed);
  let reverts = 0;

  console.log(`\n== Fuzzing ${vaultName} ==`);

  for (let round = 1; round <= ROUNDS; round++) {
    const fixture = await deployFixture(vaultName);
    const initial = await readState(fixture);
    const initialExternalTotal = initial.attackerExternalTotal + ATTACKER_DEPOSIT + ATTACKER_DEPOSIT;
    const steps = generateBatch(rng);

    try {
      const { beforeWithdraw, afterWithdraw } = await executeBatchAndWithdraw(fixture, steps);
      const profit = afterWithdraw.attackerExternalTotal - initialExternalTotal;
      const violations = accountingViolations(beforeWithdraw);

      if (profit > 0n || violations.length > 0) {
        const finding = {
          vault: vaultName,
          seed,
          round,
          steps: steps.map(formatStep),
          profit: profit.toString(),
          violations,
          beforeWithdraw: stringifyBigInts(beforeWithdraw),
          afterWithdraw: stringifyBigInts(afterWithdraw)
        };

        writeFinding(finding);
        printFinding(finding);
        return { ok: false, finding, reverts };
      }
    } catch (err) {
      reverts += 1;
    }
  }

  console.log(`PASS: no profit or accounting violation found in ${ROUNDS} generated batches`);
  console.log(`Reverted generated batches skipped: ${reverts}`);
  return { ok: true, reverts };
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

function writeFinding(finding) {
  const reportDir = path.join(__dirname, "..", "reports");
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportDir, "balancer-like-finding-latest.json"),
    JSON.stringify(stringifyBigInts(finding), null, 2)
  );
}

function printFinding(finding) {
  console.log("\n[FAIL FOUND]");
  console.log(`Vault: ${finding.vault}`);
  console.log(`Seed/Round: ${finding.seed}/${finding.round}`);
  console.log(`Attacker profit after withdraw: ${finding.profit}`);

  if (finding.violations.length > 0) {
    console.log("\nAccounting violation(s):");
    for (const violation of finding.violations) {
      console.log(`- ${violation.name}`);
    }
  }

  console.log("\nBatch swap sequence:");
  finding.steps.forEach((step, idx) => console.log(`${idx + 1}. ${step}`));
  console.log("\nSaved report: reports/balancer-like-finding-latest.json");
}

async function main() {
  const vulnerable = await fuzzVault("VulnerableBalancerLikeVault", SEED);
  const safe = await fuzzVault("SafeBalancerLikeVault", SEED);

  if (!vulnerable.ok && safe.ok) {
    console.log("\nSummary: vulnerable Balancer-like vault failed, safe vault passed.");
    return;
  }

  if (!vulnerable.ok && !safe.ok) {
    process.exitCode = 1;
    console.error("\nSummary: both vaults failed. Check model or invariants.");
    return;
  }

  if (vulnerable.ok) {
    process.exitCode = 1;
    console.error("\nSummary: vulnerable vault did not fail. Increase ROUNDS/STEPS or adjust corpus.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
