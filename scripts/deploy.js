const { ethers } = require("hardhat");

const INITIAL_LIQUIDITY = 1_000_000n;
const MAX_UINT = (1n << 256n) - 1n;

async function main() {
  const [deployer] = await ethers.getSigners();

  const MockERC20 = await ethers.getContractFactory("MockERC20");
  const VulnerableAMM = await ethers.getContractFactory("VulnerableAMM");
  const SafeAMM = await ethers.getContractFactory("SafeAMM");

  const tokenA = await MockERC20.deploy("Token A", "TKA");
  const tokenB = await MockERC20.deploy("Token B", "TKB");
  await tokenA.waitForDeployment();
  await tokenB.waitForDeployment();

  const vulnerable = await VulnerableAMM.deploy(await tokenA.getAddress(), await tokenB.getAddress());
  const safe = await SafeAMM.deploy(await tokenA.getAddress(), await tokenB.getAddress());
  await vulnerable.waitForDeployment();
  await safe.waitForDeployment();

  await (await tokenA.mint(deployer.address, INITIAL_LIQUIDITY * 4n)).wait();
  await (await tokenB.mint(deployer.address, INITIAL_LIQUIDITY * 4n)).wait();

  await (await tokenA.approve(await vulnerable.getAddress(), MAX_UINT)).wait();
  await (await tokenB.approve(await vulnerable.getAddress(), MAX_UINT)).wait();
  await (await tokenA.approve(await safe.getAddress(), MAX_UINT)).wait();
  await (await tokenB.approve(await safe.getAddress(), MAX_UINT)).wait();

  await (await vulnerable.addLiquidity(INITIAL_LIQUIDITY, INITIAL_LIQUIDITY)).wait();
  await (await safe.addLiquidity(INITIAL_LIQUIDITY, INITIAL_LIQUIDITY)).wait();

  console.log("Deployer:", deployer.address);
  console.log("TokenA:", await tokenA.getAddress());
  console.log("TokenB:", await tokenB.getAddress());
  console.log("VulnerableAMM:", await vulnerable.getAddress());
  console.log("SafeAMM:", await safe.getAddress());
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
