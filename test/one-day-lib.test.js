const { expect } = require("chai");
const { evaluateInvariants, checkInvariant, countViolations } = require("../scripts/lib/invariants");
const { generateVariants, minimizeSequence, scaleValue } = require("../scripts/lib/mutations");

describe("one-day invariants lib", () => {
  const before = { attackerDai: 0n, vaultDai: 10_000_000n, totalAssets: 10_000_000n, totalSupply: 10_000_000n, price: 1_000_000n };
  const after = { attackerDai: 8_800_000n, vaultDai: 1_200_000n, totalAssets: 1_200_000n, totalSupply: 10_000_000n, price: 1_500_000n };

  it("balanceDeltaGte detects attacker profit (signature reproduced)", () => {
    const r = checkInvariant({ type: "balanceDeltaGte", balance: "attackerDai", min: "8000000" }, before, after);
    expect(r.ok).to.equal(true);
    expect(r.observedRaw).to.equal(8_800_000n);
  });

  it("balanceDeltaGte fails when profit below threshold", () => {
    const r = checkInvariant({ type: "balanceDeltaGte", balance: "attackerDai", min: "9000000" }, before, after);
    expect(r.ok).to.equal(false);
  });

  it("balanceDeltaLte detects protocol drain", () => {
    const r = checkInvariant({ type: "balanceDeltaLte", balance: "vaultDai", max: "-1" }, before, after);
    expect(r.ok).to.equal(true);
  });

  it("compareValues detects insolvency (totalAssets < totalSupply)", () => {
    const r = checkInvariant({ type: "compareValues", left: "totalAssets", right: "totalSupply", op: "<" }, before, after);
    expect(r.ok).to.equal(true);
    expect(r.leftRaw).to.equal(1_200_000n);
    expect(r.rightRaw).to.equal(10_000_000n);
  });

  it("compareValues stays solvent at the base block", () => {
    const r = checkInvariant({ type: "compareValues", left: "totalAssets", right: "totalSupply", op: "<" }, before, before);
    expect(r.ok).to.equal(false);
  });

  it("ratioChangePctGte detects a 50% price spike", () => {
    const r = checkInvariant({ type: "ratioChangePctGte", value: "price", minPct: "40" }, before, after);
    expect(r.ok).to.equal(true);
    expect(r.observedRaw).to.equal(5000n); // 50% in bps
  });

  it("ratioChangePctGte ignores small moves", () => {
    const stable = { price: 1_010_000n };
    const r = checkInvariant({ type: "ratioChangePctGte", value: "price", minPct: "40" }, before, stable);
    expect(r.ok).to.equal(false);
  });

  it("evaluateInvariants + countViolations aggregate a suite", () => {
    const suite = [
      { type: "balanceDeltaGte", balance: "attackerDai", min: "8000000", label: "profit" },
      { type: "balanceDeltaGte", balance: "attackerDai", min: "99000000", label: "impossible" }
    ];
    const results = evaluateInvariants(suite, before, after);
    expect(results).to.have.length(2);
    expect(countViolations(results)).to.equal(1);
  });
});

describe("one-day mutations lib", () => {
  const baseTx = [
    { label: "flashloan", function: "flashLoan", args: ["1000000000000000000"] },
    { label: "donate", function: "donate", args: ["500000000000000000"] },
    { label: "liquidate", function: "liquidate", args: [["0xaaa", "0xbbb"]] }
  ];

  it("scaleValue uses integer math for fractional factors", () => {
    expect(scaleValue("1000000000000000000", 0.5)).to.equal("500000000000000000");
    expect(scaleValue("1000000000000000000", 10)).to.equal("10000000000000000000");
    expect(scaleValue("3", 2)).to.equal("6");
  });

  it("scaleArg generates one variant per factor without mutating the base", () => {
    const variants = generateVariants(baseTx, { mutations: [{ operator: "scaleArg", txIndex: 0, argPath: [0], factors: [0.5, 2] }] });
    expect(variants).to.have.length(2);
    expect(variants[0].transactions[0].args[0]).to.equal("500000000000000000");
    expect(variants[1].transactions[0].args[0]).to.equal("2000000000000000000");
    expect(baseTx[0].args[0]).to.equal("1000000000000000000"); // untouched
  });

  it("setField swaps an actor/receiver", () => {
    const variants = generateVariants(baseTx, { mutations: [{ operator: "setField", txIndex: 1, field: "from", values: ["0xdead"] }] });
    expect(variants[0].transactions[1].from).to.equal("0xdead");
  });

  it("arrayLength truncates and extends array args", () => {
    const variants = generateVariants(baseTx, { mutations: [{ operator: "arrayLength", txIndex: 2, argPath: [0], lengths: [1, 4] }] });
    expect(variants[0].transactions[2].args[0]).to.deep.equal(["0xaaa"]);
    expect(variants[1].transactions[2].args[0]).to.deep.equal(["0xaaa", "0xbbb", "0xbbb", "0xbbb"]);
  });

  it("dropStep yields one variant per removed step", () => {
    const variants = generateVariants(baseTx, { mutations: [{ operator: "dropStep" }] });
    expect(variants).to.have.length(3);
    expect(variants[0].transactions).to.have.length(2);
    expect(variants[0].transactions.map((t) => t.label)).to.deep.equal(["donate", "liquidate"]);
  });

  it("shuffleSteps does bounded adjacent swaps", () => {
    const variants = generateVariants(baseTx, { mutations: [{ operator: "shuffleSteps" }] });
    expect(variants).to.have.length(2);
    expect(variants[0].transactions.map((t) => t.label)).to.deep.equal(["donate", "flashloan", "liquidate"]);
  });

  it("maxVariants caps the explosion", () => {
    const variants = generateVariants(baseTx, {
      maxVariants: 3,
      mutations: [{ operator: "scaleArg", txIndex: 0, argPath: [0], factors: [0.1, 0.5, 2, 5, 10] }]
    });
    expect(variants).to.have.length(3);
  });
});

describe("one-day minimization (ddmin-lite)", () => {
  it("keeps only the steps the oracle says are essential", async () => {
    const base = [{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }];
    // The exploit "reproduces" iff both b and d are present.
    const oracle = async (txs) => {
      const labels = txs.map((t) => t.label);
      return labels.includes("b") && labels.includes("d");
    };
    const result = await minimizeSequence(base, oracle);
    expect(result.transactions.map((t) => t.label).sort()).to.deep.equal(["b", "d"]);
    expect(result.droppedIndices).to.have.length(2);
  });

  it("returns all steps when each is essential", async () => {
    const base = [{ label: "a" }, { label: "b" }];
    const oracle = async (txs) => txs.length === 2;
    const result = await minimizeSequence(base, oracle);
    expect(result.keptIndices).to.deep.equal([0, 1]);
  });
});
