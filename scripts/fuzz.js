const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const ROUNDS = Number(process.env.ROUNDS || 30);
const STEPS = Number(process.env.STEPS || 20);
const SEED = Number(process.env.SEED || 1337);

const INITIAL_LIQUIDITY = 1_000_000n;
const ATTACKER_BALANCE = 100_000n;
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
  const [reserveA, reserveB] = await amm.getReserves();
  const actualBalanceA = await tokenA.balanceOf(ammAddress);
  const actualBalanceB = await tokenB.balanceOf(ammAddress);
  const attackerBalanceA = await tokenA.balanceOf(attacker.address);
  const attackerBalanceB = await tokenB.balanceOf(attacker.address);
  const totalSupply = await amm.totalSupply();
  const deployerLp = await amm.lpBalanceOf(deployer.address);
  const attackerLp = await amm.lpBalanceOf(attacker.address);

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
    await (await amm.connect(attacker).swapAForB(op.amount)).wait();
    return;
  }

  if (op.type === "swapBForA") {
    await (await amm.connect(attacker).swapBForA(op.amount)).wait();
    return;
  }

  if (op.type === "addLiquidity") {
    await (await amm.connect(attacker).addLiquidity(op.amountA, op.amountB)).wait();
    return;
  }

  if (op.type === "removeLiquidity") {
    await (await amm.connect(attacker).removeLiquidity(op.liquidity)).wait();
    return;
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

async function fuzzContract(ammName, seed) {
  const rng = makeRng(seed);
  let reverts = 0;

  console.log(`\n== Fuzzing ${ammName} ==`);

  for (let round = 1; round <= ROUNDS; round++) {
    const fixture = await deployFixture(ammName);
    let state = await readState(fixture);
    const sequence = [];

    for (let step = 1; step <= STEPS; step++) {
      const op = generateOperation(rng, state);
      const before = state;

      try {
        await executeOperation(fixture, op);
      } catch (err) {
        reverts += 1;
        continue;
      }

      sequence.push(formatOperation(op));
      state = await readState(fixture);
      const violations = checkInvariants(before, state, op);

      if (violations.length > 0) {
        const finding = {
          amm: ammName,
          seed,
          round,
          step,
          operation: formatOperation(op),
          sequence,
          violations,
          state: stringifyBigInts(state)
        };

        writeFinding(finding);
        printFinding(finding);
        return { ok: false, finding, reverts };
      }
    }
  }

  console.log(`PASS: no invariant violations found in ${ROUNDS} rounds x ${STEPS} steps`);
  console.log(`Reverted generated operations skipped: ${reverts}`);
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
    path.join(reportDir, "finding-latest.json"),
    JSON.stringify(stringifyBigInts(finding), null, 2)
  );
}

function printFinding(finding) {
  console.log("\n[FAIL FOUND]");
  console.log(`AMM: ${finding.amm}`);
  console.log(`Seed/Round/Step: ${finding.seed}/${finding.round}/${finding.step}`);
  console.log(`Operation: ${finding.operation}`);
  console.log("\nBroken invariant(s):");
  for (const violation of finding.violations) {
    console.log(`- ${violation.name}`);
  }
  console.log("\nTransaction sequence:");
  finding.sequence.forEach((op, idx) => console.log(`${idx + 1}. ${op}`));
  console.log("\nSaved report: reports/finding-latest.json");
}

async function main() {
  const vulnerable = await fuzzContract("VulnerableAMM", SEED);
  const safe = await fuzzContract("SafeAMM", SEED);

  if (!vulnerable.ok && safe.ok) {
    console.log("\nSummary: vulnerable AMM failed, safe AMM passed.");
    return;
  }

  if (!vulnerable.ok && !safe.ok) {
    process.exitCode = 1;
    console.error("\nSummary: both AMMs failed. Check invariant definitions.");
    return;
  }

  if (vulnerable.ok) {
    process.exitCode = 1;
    console.error("\nSummary: vulnerable AMM did not fail. Increase ROUNDS/STEPS or adjust corpus.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
