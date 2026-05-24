const { expect } = require("chai");
const { ethers } = require("hardhat");

const INITIAL_LIQUIDITY = 1_000_000n;
const ATTACKER_BALANCE = 100_000n;
const MAX_UINT = (1n << 256n) - 1n;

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

  return { attacker, tokenA, tokenB, amm, ammAddress };
}

async function reservesMatchBalances(fixture) {
  const { tokenA, tokenB, amm, ammAddress } = fixture;
  const [reserveA, reserveB] = await amm.getReserves();
  const balanceA = await tokenA.balanceOf(ammAddress);
  const balanceB = await tokenB.balanceOf(ammAddress);

  return reserveA === balanceA && reserveB === balanceB;
}

describe("AMM invariant examples", function () {
  it("SafeAMM keeps internal reserves in sync with ERC20 balances", async function () {
    const fixture = await deployFixture("SafeAMM");

    await fixture.amm.connect(fixture.attacker).swapAForB(7n);
    await fixture.amm.connect(fixture.attacker).swapBForA(11n);

    expect(await reservesMatchBalances(fixture)).to.equal(true);
  });

  it("VulnerableAMM loses reserve/balance consistency after repeated non-bucketed swaps", async function () {
    const fixture = await deployFixture("VulnerableAMM");

    await fixture.amm.connect(fixture.attacker).swapAForB(7n);
    expect(await reservesMatchBalances(fixture)).to.equal(true);

    await fixture.amm.connect(fixture.attacker).swapAForB(7n);

    expect(await reservesMatchBalances(fixture)).to.equal(false);
  });
});
