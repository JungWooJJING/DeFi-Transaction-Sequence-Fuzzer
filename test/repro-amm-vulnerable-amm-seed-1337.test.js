const { expect } = require("chai");
const { ethers } = require("hardhat");

// Auto-generated from reports/finding-latest.json
const INITIAL_LIQUIDITY = 1_000_000n;
const ATTACKER_BALANCE = 100_000n;
const MAX_UINT = (1n << 256n) - 1n;
const OPERATIONS = [
  { type: "swapAForB", amount: 97n },
  { type: "swapAForB", amount: 4096n }
];
const EXPECTED_VIOLATIONS = [
  "internal reserveA != actual tokenA balance",
  "reserveA * reserveB decreased after swap"
];

async function deployFixture(ammName) {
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

  await tokenA.mint(deployer.address, INITIAL_LIQUIDITY * 2n);
  await tokenB.mint(deployer.address, INITIAL_LIQUIDITY * 2n);
  await tokenA.mint(attacker.address, ATTACKER_BALANCE);
  await tokenB.mint(attacker.address, ATTACKER_BALANCE);

  await tokenA.approve(ammAddress, MAX_UINT);
  await tokenB.approve(ammAddress, MAX_UINT);
  await tokenA.connect(attacker).approve(ammAddress, MAX_UINT);
  await tokenB.connect(attacker).approve(ammAddress, MAX_UINT);

  await amm.addLiquidity(INITIAL_LIQUIDITY, INITIAL_LIQUIDITY);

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
    violations.push("internal reserveA != actual tokenA balance");
  }
  if (after.reserveB !== after.actualBalanceB) {
    violations.push("internal reserveB != actual tokenB balance");
  }
  if (op.type.startsWith("swap") && after.k < before.k) {
    violations.push("reserveA * reserveB decreased after swap");
  }
  if (after.attackerNet > 0n) {
    violations.push("attacker profit > 0");
  }
  if (after.deployerLp + after.attackerLp !== after.totalSupply) {
    violations.push("LP token totalSupply != known LP balances");
  }

  return violations;
}

async function executeOperation(fixture, op) {
  const { attacker, amm } = fixture;
  if (op.type === "swapAForB") {
    await amm.connect(attacker).swapAForB(op.amount);
  } else if (op.type === "swapBForA") {
    await amm.connect(attacker).swapBForA(op.amount);
  } else if (op.type === "addLiquidity") {
    await amm.connect(attacker).addLiquidity(op.amountA, op.amountB);
  } else if (op.type === "removeLiquidity") {
    await amm.connect(attacker).removeLiquidity(op.liquidity);
  } else {
    throw new Error(`unknown operation: ${op.type}`);
  }
}

async function replay(ammName) {
  const fixture = await deployFixture(ammName);
  let state = await readState(fixture);
  let violations = [];

  for (const op of OPERATIONS) {
    const before = state;
    await executeOperation(fixture, op);
    state = await readState(fixture);
    violations = checkInvariants(before, state, op);
    if (violations.length > 0) {
      break;
    }
  }

  return violations;
}

describe("Generated AMM finding regression", function () {
  it("reproduces the finding on VulnerableAMM", async function () {
    const violations = await replay("VulnerableAMM");
    for (const name of EXPECTED_VIOLATIONS) {
      expect(violations).to.include(name);
    }
  });

  it("does not reproduce the finding on SafeAMM", async function () {
    const violations = await replay("SafeAMM");
    expect(violations).to.deep.equal([]);
  });
});
