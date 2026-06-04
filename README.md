# DeFi Transaction Sequence Fuzzer

This project implements a small grammar-based transaction sequence fuzzer for
DeFi smart contracts. The goal is to test whether repeated valid transactions
can break AMM or vault accounting invariants.

It contains two experiment targets:

1. `VulnerableAMM` vs `SafeAMM`
   - A toy constant-product AMM model.
   - Demonstrates reserve/accounting invariant violations after repeated swaps.

2. `VulnerableBalancerLikeVault` vs `SafeBalancerLikeVault`
   - A reduced Balancer-like 1-day model.
   - It is **not** a full Balancer exploit reproduction.
   - It models the core public incident pattern: `batchSwap`, internal balances,
     rounding/precision mismatch, and withdrawal of inflated internal balance.

## Project Structure

```text
contracts/
  MockERC20.sol                 Test ERC20 token
  SafeAMM.sol                   Safe constant-product AMM
  VulnerableAMM.sol             AMM with repeated rounding/accounting bug
  BalancerLikeVaults.sol        Safe and vulnerable Balancer-like vault models

corpus/
  amm/                          Saved AMM reproducer sequences
  balancer/                     Saved Balancer-like batch sequences

scripts/
  deploy.js                     Basic deployment script
  fuzz.js                       AMM transaction sequence fuzzer
  fuzz-balancer-like.js         Balancer-like batchSwap fuzzer
  fuzz-master.js                Master/worker fuzzing orchestrator
  fuzz-batch-worker.js          Batched worker runner used by fuzz-master
  reproduce.js                  Generates regression tests from findings
  report.js                     Generates a static HTML report from master output

test/
  amm.basic.test.js             AMM invariant tests
  balancer-like.test.js         Reduced 1-day model tests

reports/
  finding-example.md            Example AMM finding
  finding-latest.json           Latest AMM fuzzing result
  balancer-like-finding-latest.json
                                Latest Balancer-like fuzzing result
  index.html                    Generated HTML master report
```

## Fuzzing Strategy

This is not raw byte fuzzing. The fuzzer keeps transaction inputs valid at the
smart-contract level and mutates the structure that matters to DeFi logic.

```text
Sequence ::= Tx+
Tx       ::= swapAForB(amount)
           | swapBForA(amount)
           | addLiquidity(amountA, amountB)
           | removeLiquidity(lpAmount)

Batch    ::= SwapStep+
SwapStep ::= A->B(amount)
           | B->A(amount)
```

The fuzzer mutates:

- function type
- amount values
- transaction order
- repeated swap patterns
- batch swap direction and length

The fuzzer does not mutate `v`, `r`, `s` signatures or invalid raw calldata,
because the purpose is to reach DeFi contract logic, not to test Ethereum
transaction parsing.

## Checked Invariants

For AMM contracts:

- `reserveA == tokenA.balanceOf(AMM)`
- `reserveB == tokenB.balanceOf(AMM)`
- `reserveA * reserveB` should not decrease after swaps
- attacker external balance should not increase without a valid source
- LP token supply should match known LP balances

For the Balancer-like vault:

- pool accounting plus user internal balances should not exceed actual vault
  token balances
- repeated `batchSwap` calls should not inflate withdrawable user balances
- attacker external balance after `withdrawAll()` should not exceed the initial
  external plus deposited amount

## Reduced Balancer-like 1-day Model

The `VulnerableBalancerLikeVault` contract models the following simplified
attack path:

```text
1. Attacker deposits TokenA and TokenB into internalBalance
2. Fuzzer generates a batchSwap sequence
3. Pool accounting debits a rounded-down amount
4. User internalBalance is credited with an over-rounded amount
5. Repeated swaps inflate withdrawable internal balances
6. Attacker calls withdrawAll()
7. Checker reports attacker profit or accounting insolvency
```

This is a reduced reproduction of the mechanism, not a reproduction of the full
Balancer V2 codebase, deployment architecture, pool math, or real exploit
transaction.

## Setup

```bash
cd <path>
npm install
npm run compile
```

## Run Tests

```bash
npm test
```

Expected result:

```text
4 passing
```

## Run AMM Fuzzer

```bash
npm run fuzz
```

Expected high-level result:

```text
VulnerableAMM: FAIL FOUND
SafeAMM: PASS
```

The latest AMM finding is written to:

```text
reports/finding-latest.json
```

## Run Balancer-like Fuzzer

```bash
npm run fuzz:balancer
```

Expected high-level result:

```text
VulnerableBalancerLikeVault: FAIL FOUND
SafeBalancerLikeVault: PASS
```

The latest Balancer-like finding is written to:

```text
reports/balancer-like-finding-latest.json
```

You can change fuzzing parameters with environment variables:

```bash
ROUNDS=100 STEPS=12 SEED=2026 npm run fuzz:balancer
```

## Run Master/Worker Fuzzing

The master/worker mode runs multiple fuzzer workers with different seeds and
aggregates their findings into one report. This is the project's master-slave
style execution mode, implemented locally with worker processes. For throughput,
master/worker mode skips the Safe contract verification by default; set
`VERIFY_SAFE=1` when you want every worker to run the Safe comparison too.

```bash
npm run fuzz:master
```

Useful parameters:

```bash
TARGET=amm WORKERS=4 RUNS=20 START_SEED=1000 npm run fuzz:master
TARGET=balancer WORKERS=4 RUNS=20 ROUNDS=100 STEPS=12 npm run fuzz:master
TARGET=all WORKERS=2 RUNS=5 npm run fuzz:master
VERIFY_SAFE=1 TARGET=all WORKERS=2 RUNS=5 npm run fuzz:master
```

Supported `TARGET` values are `amm`, `balancer`, and `all`. The master report is
written to:

```text
reports/master-worker-latest.json
```

The master report deduplicates findings by target, minimized sequence,
violation names, and trace coverage hash. It also ranks findings by risk, profit,
violation count, trace coverage size, and minimized sequence length. The top
ranked entries are written under `ranking.topFindings`.

```bash
TOP_FINDINGS=20 TARGET=all WORKERS=4 RUNS=50 npm run fuzz:master
```

## HTML Report

After a master/worker run, generate a static HTML report with summary metrics,
ranked findings, per-job status, minimized sequences, corpus source, trace
coverage summary, and short job logs.

```bash
npm run report
```

By default, the script reads `reports/master-worker-latest.json` and writes:

```text
reports/index.html
```

To render another master report:

```bash
npm run report -- reports/master-worker-latest.json --out reports/custom-report.html
```

## Corpus Save and Reuse

By default, new findings save their minimized sequence into the corpus. The AMM
fuzzer writes to `corpus/amm/`, and the Balancer-like fuzzer writes to
`corpus/balancer/`.

```bash
npm run fuzz
npm run fuzz:balancer
```

To replay saved corpus entries before random fuzzing:

```bash
USE_CORPUS=1 npm run fuzz
USE_CORPUS=1 npm run fuzz:balancer
USE_CORPUS=1 TARGET=all WORKERS=2 RUNS=5 npm run fuzz:master
```

To disable corpus writes:

```bash
SAVE_CORPUS=0 npm run fuzz
```

To store corpus somewhere else:

```bash
CORPUS_DIR=/tmp/defi-fuzz-corpus USE_CORPUS=1 npm run fuzz
```

## Generate Regression Tests

Finding reports can be turned into replayable Hardhat regression tests. The
generator uses the minimized sequence when it is present, reproduces the finding
on the vulnerable contract, and checks that the same sequence does not break the
Safe contract.

```bash
npm run reproduce -- reports/finding-latest.json
npm run reproduce -- reports/balancer-like-finding-latest.json
```

By default, generated tests are written under `test/`:

```text
test/repro-amm-vulnerable-amm-seed-1337.test.js
test/repro-balancer-vulnerable-balancer-like-vault-seed-2026.test.js
```

To choose the output path:

```bash
npm run reproduce -- reports/finding-latest.json --out test/repro-custom.test.js
```

## EVM Trace Coverage

Set `TRACE_COVERAGE=1` to collect real EVM opcode/PC coverage with Hardhat's
`debug_traceTransaction`. This mode traces successful generated transactions,
summarizes unique `pc:opcode` pairs, opcode counts, call depth, per-transaction
coverage deltas, and writes the summary into the finding report.

```bash
TRACE_COVERAGE=1 VERIFY_SAFE=0 npm run fuzz
TRACE_COVERAGE=1 VERIFY_SAFE=0 npm run fuzz:balancer
TRACE_COVERAGE=1 TARGET=all WORKERS=2 RUNS=5 npm run fuzz:master
```

Trace coverage is slower than normal fuzzing, so it is disabled by default. To
store the full PC/opcode set instead of a compact sample:

```bash
TRACE_COVERAGE=1 TRACE_COVERAGE_DETAIL=1 VERIFY_SAFE=0 npm run fuzz
```

## One-day Replay Mode

For known DeFi one-day cases, the project can replay an exploit sequence on a
Hardhat mainnet fork and check balance-based invariants.

```bash
cp one-day-cases/template.json one-day-cases/my-case.json
# Fill in forkBlockNumber, actors, contract/token addresses, transactions,
# trackedBalances, and invariants.

MAINNET_RPC_URL=https://your-archive-rpc \
CASE=one-day-cases/my-case.json \
npm run one-day
```

The runner performs an archive-state preflight before forking, prints tracked
token balances in human-readable units, and saves a reproducible JSON artifact
under `reports/one-day-<case-name>-latest.json`.

Each transaction can be supplied as raw calldata (`to`, `from`, `value`, `data`),
as an ABI call (`abi`, `function`, `args`), or as a known historical transaction
hash (`txHash`) that the runner fetches from the archive RPC and resends on the
fork.

Optional case fields:

- `network.archiveCheckAddress`: address used for the archive RPC preflight
- `network.maxFeePerGas` / `network.maxPriorityFeePerGas`: replay gas fee
  overrides for local fork execution
- `trackedBalances[].symbol` / `trackedBalances[].decimals`: display overrides
  when token metadata is unavailable

To fuzz around ABI-encoded replay arguments configured in the case file:

```bash
FUZZ=1 MAINNET_RPC_URL=https://your-archive-rpc CASE=one-day-cases/my-case.json npm run one-day
```

This mode requires an archive RPC endpoint and the historical block immediately
before the known exploit. It is intended for replaying and mutating known
exploit sequences, not for running arbitrary untrusted Solidity code.
