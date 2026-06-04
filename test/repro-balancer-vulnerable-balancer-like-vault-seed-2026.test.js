const { expect } = require("chai");
const { ethers } = require("hardhat");

// Auto-generated from reports/balancer-like-finding-latest.json
const POOL_LIQUIDITY = 1_000_000n;
const ATTACKER_BALANCE = 20_000n;
const ATTACKER_DEPOSIT = 10_000n;
const MAX_UINT = (1n << 256n) - 1n;
const STEPS = [
  { aToB: false, amountIn: 3n }
];
const EXPECTED_VIOLATIONS = [
  "accounted TokenA claims exceed actual vault balance"
];

async function deployFixture(vaultName) {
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

  await tokenA.mint(deployer.address, POOL_LIQUIDITY);
  await tokenB.mint(deployer.address, POOL_LIQUIDITY);
  await tokenA.mint(attacker.address, ATTACKER_BALANCE);
  await tokenB.mint(attacker.address, ATTACKER_BALANCE);

  await tokenA.approve(vaultAddress, MAX_UINT);
  await tokenB.approve(vaultAddress, MAX_UINT);
  await tokenA.connect(attacker).approve(vaultAddress, MAX_UINT);
  await tokenB.connect(attacker).approve(vaultAddress, MAX_UINT);

  await vault.seedPool(POOL_LIQUIDITY, POOL_LIQUIDITY);
  await vault.connect(attacker).deposit(tokenAAddress, ATTACKER_DEPOSIT);
  await vault.connect(attacker).deposit(tokenBAddress, ATTACKER_DEPOSIT);

  return { attacker, tokenA, tokenB, tokenAAddress, tokenBAddress, vault, vaultAddress };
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
    attackerExternalTotal: attackerExternalA + attackerExternalB
  };
}

function accountingViolations(state) {
  const violations = [];
  if (state.accountedA > state.actualA) {
    violations.push("accounted TokenA claims exceed actual vault balance");
  }
  if (state.accountedB > state.actualB) {
    violations.push("accounted TokenB claims exceed actual vault balance");
  }
  return violations;
}

async function replay(vaultName) {
  const fixture = await deployFixture(vaultName);
  const initial = await readState(fixture);
  const initialExternalTotal = initial.attackerExternalTotal + ATTACKER_DEPOSIT + ATTACKER_DEPOSIT;

  await fixture.vault.connect(fixture.attacker).batchSwap(STEPS);
  const beforeWithdraw = await readState(fixture);
  await fixture.vault.connect(fixture.attacker).withdrawAll();
  const afterWithdraw = await readState(fixture);

  return {
    profit: afterWithdraw.attackerExternalTotal - initialExternalTotal,
    violations: accountingViolations(beforeWithdraw)
  };
}

describe("Generated Balancer-like finding regression", function () {
  it("reproduces the finding on VulnerableBalancerLikeVault", async function () {
    const result = await replay("VulnerableBalancerLikeVault");
    expect(result.profit > 0n || result.violations.length > 0).to.equal(true);
    for (const name of EXPECTED_VIOLATIONS) {
      expect(result.violations).to.include(name);
    }
  });

  it("does not reproduce the finding on SafeBalancerLikeVault", async function () {
    const result = await replay("SafeBalancerLikeVault");
    expect(result.profit).to.be.lte(0n);
    expect(result.violations).to.deep.equal([]);
  });
});
