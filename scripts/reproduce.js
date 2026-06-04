const fs = require("fs");
const path = require("path");

const DEFAULT_AMM_REPORT = path.join("reports", "finding-latest.json");

function usage() {
  console.log("Usage:");
  console.log("  npm run reproduce -- <finding-report.json> [--out test/repro-name.test.js]");
  console.log("");
  console.log("Examples:");
  console.log("  npm run reproduce -- reports/finding-latest.json");
  console.log("  npm run reproduce -- reports/balancer-like-finding-latest.json");
}

function parseArgs(argv) {
  const args = [...argv];
  if (args.includes("--help") || args.includes("-h")) {
    usage();
    process.exit(0);
  }

  let reportPath = null;
  let outPath = null;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--out") {
      outPath = args[index + 1];
      index += 1;
      continue;
    }
    if (!reportPath) {
      reportPath = arg;
      continue;
    }
    throw new Error(`unexpected argument: ${arg}`);
  }

  return {
    reportPath: reportPath || DEFAULT_AMM_REPORT,
    outPath
  };
}

function loadFinding(reportPath) {
  const absolutePath = path.resolve(process.cwd(), reportPath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`finding report not found: ${reportPath}`);
  }

  return {
    absolutePath,
    relativePath: path.relative(process.cwd(), absolutePath),
    data: JSON.parse(fs.readFileSync(absolutePath, "utf8"))
  };
}

function slug(value) {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function bigintLiteral(value) {
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`invalid uint amount: ${value}`);
  }
  return `${text}n`;
}

function parseAmmOperation(text) {
  const match = /^([A-Za-z0-9_]+)\((.*)\)$/.exec(text.trim());
  if (!match) {
    throw new Error(`invalid AMM operation: ${text}`);
  }

  const type = match[1];
  const args = match[2].split(",").map((value) => value.trim()).filter(Boolean);
  if (type === "swapAForB" || type === "swapBForA") {
    if (args.length !== 1) {
      throw new Error(`${type} expects 1 argument`);
    }
    return { type, amount: args[0] };
  }

  if (type === "addLiquidity") {
    if (args.length !== 2) {
      throw new Error("addLiquidity expects 2 arguments");
    }
    return { type, amountA: args[0], amountB: args[1] };
  }

  if (type === "removeLiquidity") {
    if (args.length !== 1) {
      throw new Error("removeLiquidity expects 1 argument");
    }
    return { type, liquidity: args[0] };
  }

  throw new Error(`unsupported AMM operation: ${type}`);
}

function parseBalancerStep(text) {
  const match = /^(A->B|B->A)\((.*)\)$/.exec(text.trim());
  if (!match) {
    throw new Error(`invalid Balancer-like step: ${text}`);
  }

  return {
    aToB: match[1] === "A->B",
    amountIn: match[2].trim()
  };
}

function jsArray(items, formatter) {
  return `[\n${items.map((item) => `  ${formatter(item)}`).join(",\n")}\n]`;
}

function ammOperationLiteral(op) {
  if (op.type === "swapAForB" || op.type === "swapBForA") {
    return `{ type: "${op.type}", amount: ${bigintLiteral(op.amount)} }`;
  }
  if (op.type === "addLiquidity") {
    return `{ type: "${op.type}", amountA: ${bigintLiteral(op.amountA)}, amountB: ${bigintLiteral(op.amountB)} }`;
  }
  return `{ type: "${op.type}", liquidity: ${bigintLiteral(op.liquidity)} }`;
}

function balancerStepLiteral(step) {
  return `{ aToB: ${step.aToB}, amountIn: ${bigintLiteral(step.amountIn)} }`;
}

function violationNames(finding) {
  const violations = finding.minimized?.reproduction?.violations || finding.violations || [];
  return violations.map((violation) => violation.name);
}

function defaultOutPath(kind, target, seed) {
  return path.join("test", `repro-${kind}-${slug(target)}-seed-${seed}.test.js`);
}

function ammTemplate({ finding, sourceReport, operations }) {
  const vulnerableName = finding.amm || "VulnerableAMM";
  const expectedViolations = violationNames(finding);
  return `const { expect } = require("chai");
const { ethers } = require("hardhat");

// Auto-generated from ${sourceReport}
const INITIAL_LIQUIDITY = 1_000_000n;
const ATTACKER_BALANCE = 100_000n;
const MAX_UINT = (1n << 256n) - 1n;
const OPERATIONS = ${jsArray(operations, ammOperationLiteral)};
const EXPECTED_VIOLATIONS = ${JSON.stringify(expectedViolations, null, 2)};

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
    throw new Error(\`unknown operation: \${op.type}\`);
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
  it("reproduces the finding on ${vulnerableName}", async function () {
    const violations = await replay("${vulnerableName}");
    for (const name of EXPECTED_VIOLATIONS) {
      expect(violations).to.include(name);
    }
  });

  it("does not reproduce the finding on SafeAMM", async function () {
    const violations = await replay("SafeAMM");
    expect(violations).to.deep.equal([]);
  });
});
`;
}

function balancerTemplate({ finding, sourceReport, steps }) {
  const vulnerableName = finding.vault || "VulnerableBalancerLikeVault";
  const expectedViolations = violationNames(finding);
  return `const { expect } = require("chai");
const { ethers } = require("hardhat");

// Auto-generated from ${sourceReport}
const POOL_LIQUIDITY = 1_000_000n;
const ATTACKER_BALANCE = 20_000n;
const ATTACKER_DEPOSIT = 10_000n;
const MAX_UINT = (1n << 256n) - 1n;
const STEPS = ${jsArray(steps, balancerStepLiteral)};
const EXPECTED_VIOLATIONS = ${JSON.stringify(expectedViolations, null, 2)};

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
  it("reproduces the finding on ${vulnerableName}", async function () {
    const result = await replay("${vulnerableName}");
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
`;
}

function buildTest(finding, sourceReport) {
  if (finding.amm) {
    const rawSequence = finding.minimized?.sequence || finding.sequence;
    if (!Array.isArray(rawSequence) || rawSequence.length === 0) {
      throw new Error("AMM finding report does not contain a sequence");
    }
    return {
      kind: "amm",
      target: finding.amm,
      seed: finding.seed || "unknown",
      content: ammTemplate({
        finding,
        sourceReport,
        operations: rawSequence.map(parseAmmOperation)
      })
    };
  }

  if (finding.vault) {
    const rawSteps = finding.minimized?.steps || finding.steps;
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      throw new Error("Balancer-like finding report does not contain steps");
    }
    return {
      kind: "balancer",
      target: finding.vault,
      seed: finding.seed || "unknown",
      content: balancerTemplate({
        finding,
        sourceReport,
        steps: rawSteps.map(parseBalancerStep)
      })
    };
  }

  throw new Error("unsupported report format: expected an AMM or Balancer-like finding report");
}

function main() {
  const { reportPath, outPath } = parseArgs(process.argv.slice(2));
  const report = loadFinding(reportPath);
  const test = buildTest(report.data, report.relativePath);
  const destination = path.resolve(process.cwd(), outPath || defaultOutPath(test.kind, test.target, test.seed));

  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, test.content);

  console.log("Generated regression test:");
  console.log(`- ${path.relative(process.cwd(), destination)}`);
}

main();
