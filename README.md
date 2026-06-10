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
  dashboard.js                  Local dashboard server for fuzz runs and logs
  project-evidence.js           Aggregates fuzzing and one-day replay evidence

dashboard/
  index.html                    Browser UI for configuring and running fuzzing
  app.js                        Dashboard client logic
  styles.css                    Dashboard styles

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

## Interactive Dashboard

The dashboard runs a local Node server. Use it when you want to configure
master/worker fuzzing from the browser, start or stop a run, watch live logs,
and view the latest ranked findings without leaving the page.

```bash
npm run dashboard
```

Then open:

```text
http://127.0.0.1:8765
```

To use another port:

```bash
PORT=8766 npm run dashboard
```

## Evidence Report

For project evaluation or presentation, aggregate the latest master/worker fuzz
report and all latest real one-day replay reports into a single Markdown evidence
artifact.

```bash
npm run evidence
```

The generated report is written to:

```text
reports/project-evidence.md
```

Recommended evidence refresh:

```bash
TRACE_COVERAGE=1 USE_CORPUS=1 TOP_FINDINGS=5 TARGET=all WORKERS=2 RUNS=1 npm run fuzz:master
MAINNET_RPC_URL=https://eth.drpc.org CASE=one-day-cases/euler-dai-2023.json npm run one-day
MAINNET_RPC_URL=https://eth.drpc.org CASE=one-day-cases/cream-2021.json npm run one-day
MAINNET_RPC_URL=https://eth.drpc.org CASE=one-day-cases/beanstalk-2022.json npm run one-day
MAINNET_RPC_URL=https://eth.drpc.org CASE=one-day-cases/harvest-2020.json npm run one-day
npm run evidence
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

### Measured cases

The bundled cases were replayed on a mainnet fork (public archive RPC
`https://eth.drpc.org`). Invariant thresholds are calibrated from the observed
on-chain replay, so a `PASS` means the historical exploit reproduced on real
state at the historical block:

| case | fork block | reproduced | observed signature |
| --- | --- | --- | --- |
| `beanstalk-2022.json` | 14602789 | ✅ PASS | attacker `+24,829 ETH` via setup tx + contract creation tx |
| `euler-dai-2023.json` | 16817995 | ✅ PASS | exploit contract `+8,877,507 DAI`; Aave premium `+27,000 DAI` |
| `cream-2021.json` | 13499797 | ✅ PASS | exploit contract `+1,690,399 USDC`; attacker `+2,758 ETH` |
| `harvest-2020.json` | 11129513 | ✅ PASS | exploit contract `+1,023,360 USDT`; `+60,319 USDC` |

The actor-swap fuzz probe (`from = decoy`) on reproduced cases returns
`REVERTED`, confirming each exploit is bound to its original sender.

Each transaction can be supplied as raw calldata (`to`, `from`, `value`, `data`),
as an ABI call (`abi`, `function`, `args`), or as a known historical transaction
hash (`txHash`) that the runner fetches from the archive RPC and resends on the
fork. Contract-creation transactions (`to == null`) and legacy pre-London
transactions are supported.

### Observables and invariants

Invariants in a one-day case are written as **exploit signatures**: a `PASS`
means the anomalous/exploit condition was reproduced (attacker profited,
protocol drained, pool de-pegged, vault insolvent). A variant that flips an
invariant to `FAIL` is therefore a mutation that *breaks* the exploit — that
boundary is the sensitivity signal the fuzzer reports.

Two kinds of observable can be sampled before/after the replay:

- `trackedBalances[]`: ERC20 (`token` + `holder`) or `native` balances.
- `trackedValues[]`: the return of any view function (`target`, `abi`,
  `function`, `args`, optional `outputIndex`) — `totalAssets`, `totalSupply`,
  `exchangeRateStored`, `getReserves`, bad-debt accounting, etc.

Invariant types:

| type | fields | fires when |
| --- | --- | --- |
| `balanceDeltaGte` / `balanceDeltaLte` | `balance`, `min`/`max` | observable delta crosses a bound (attacker profit, protocol drain) |
| `balanceGte` / `balanceLte` | `balance`, `min`/`max` | absolute level crosses a bound |
| `compareValues` | `left`, `right`, `op` (`<` `<=` `>` `>=`) | two observables compare a certain way after replay (insolvency `totalAssets < totalSupply`, `debt > collateral`, reserve/accounting mismatch) |
| `ratioChangePctGte` | `value`, `minPct` | an observable moves by ≥ `minPct`% (exchange-rate / pool-price / shares-per-asset spike) |

### Mutation fuzzing and minimization

```bash
FUZZ=1 MAINNET_RPC_URL=https://your-archive-rpc CASE=one-day-cases/my-case.json npm run one-day
```

The fuzzer reads `fuzz.mutations[]` and generates bounded variant sequences
(capped by `fuzz.maxVariants`). Each variant runs on a fresh fork snapshot, and
the result is recorded as `REPRODUCES`, `BROKEN`, or `REVERTED`. Mutation
operators:

- `scaleArg` — multiply a numeric arg by rational `factors` (e.g. `0.5`, `2`,
  `10`) using integer math (no precision loss on 18-decimal amounts).
- `setArg` — set an arg to explicit `values` (supports `$ref` resolution).
- `setField` — change a step's `from` / `to` / `value` (actor / receiver swap).
- `arrayLength` — truncate or extend an array arg.
- `dropStep` — remove one step at a time.
- `shuffleSteps` — bounded adjacent reorderings.

After the sweep, the runner **minimizes** the sequence (delta-debugging-lite):
it greedily drops steps while the target invariant still reproduces, yielding
the smallest sufficient sub-sequence. Set `fuzz.objective` (an observable id) to
rank the strongest reproducing variant, and `fuzz.minimizeTarget` /
`fuzz.keyInvariants` to choose which invariant must hold. A structured artifact
is saved to `reports/one-day-<case-name>-fuzz-latest.json`.

Optional case fields:

- `network.archiveCheckAddress`: address used for the archive RPC preflight
- `network.maxFeePerGas` / `network.maxPriorityFeePerGas`: replay gas fee
  overrides for local fork execution
- `trackedBalances[].symbol` / `trackedBalances[].decimals` and
  `trackedValues[].symbol` / `decimals`: display overrides

### Semi-blind targeted discovery

For a bounded "not just replay" experiment, a case can define
`discovery.candidateSteps[]`. The discovery runner does **not** use the
historical transaction hash. Instead, it fuzzes the configured candidate action
grammar on the historical fork and checks whether any candidate reproduces the
exploit signature.

```bash
MAINNET_RPC_URL=https://your-archive-rpc \
CASE=one-day-cases/euler-dai-2023.json \
npm run one-day:discover
```

Euler, Cream, and Harvest demonstrate this mode with candidate calls to the
known exploit contract. In a successful run, the runner tries multiple
candidate calls, rejects reverted/no-match candidates, and finds the call that
reproduces the exploit invariant. The result is saved to
`reports/one-day-discovery-<case-name>-latest.json`.

Beanstalk is intentionally not a selector-level discovery case: its exploit is a
two-step setup plus contract-creation bytecode flow. It is still replayed as a
real 1-day case, but treating the full creation bytecode as a "candidate" would
mostly collapse back into calldata replay rather than meaningful selector/action
discovery.

This is **semi-blind**, not full mainnet-wide exploit discovery: the protocol,
fork block, target contract, action grammar, and invariant are supplied; the
historical exploit transaction hash is not.

For demo pacing, expand the candidate space with random decoy selectors and keep
running after the first match:

```bash
ROUNDS=420 \
DISCOVERY_DECOYS=400 \
STOP_ON_FIND=0 \
DISCOVERY_DELAY_MS=150 \
MAINNET_RPC_URL=https://your-archive-rpc \
CASE=one-day-cases/euler-dai-2023.json \
npm run one-day:discover
```

This still executes real candidate calls on the fork. The delay is only a
presentation pacing knob; omit `DISCOVERY_DELAY_MS` for raw speed.

This mode requires an archive RPC endpoint and the historical block immediately
before the known exploit. It replays and mutates known exploit sequences; it
does not run arbitrary untrusted Solidity.

### Scope and honest limitations

This is **not a zero-day discovery tool**. Its demonstrated value is:

1. **Discrimination** — under fuzzing the harness distinguishes vulnerable from
   safe/patched implementations (see the synthetic `VERIFY_SAFE=1` runs).
2. **Grounding** — the same declarative invariant language reproduces real
   mainnet incidents on a historical fork.
3. **Exploration** — around a reproduced exploit it sweeps the input
   neighborhood (scale/actor/array/order) and minimizes the sequence to its
   essential steps, so the claim is "we explored the exploit's input space,"
   not merely "we pressed replay."

Known limits, stated plainly:

- **Archive RPC is unavoidable** — historical state is required; the preflight
  checks for it and fails with a clear message otherwise.
- **Opaque attacker contracts cannot be arg-fuzzed** — a single exploit `txHash`
  that calls an unverified attacker contract has no decodable ABI, so only
  step-level mutations (`setField`/`dropStep`/`shuffleSteps`) apply. Full
  arg/array/scale fuzzing requires expressing the case as structured
  `abi/function/args` steps against known protocol contracts (see
  `one-day-cases/template.json`).
