# DeFi Sequence Fuzzer Evidence Report

Generated at: 2026-06-04T06:34:58.943Z

## Executive Summary

- Master/worker fuzzing completed 2/2 jobs. It reported 2 findings, 2 unique, and 0 duplicates. Top findings are ranked by risk, profit magnitude, violation count, trace coverage size, and minimized length.
- Euler Finance DAI one-day replay was replayed on an Ethereum mainnet fork at block 16817995. The tracked exploit balance changed by +8,877,507.348306 DAI. Invariant checks passed: 2/2.
- The project demonstrates three practical capabilities: invariant-guided sequence fuzzing, reproducible minimized corpus findings, and historical mainnet fork replay for a real 1-day case.

## Effectiveness Claims

| Claim | Evidence | Scope |
| --- | --- | --- |
| Finds DeFi accounting bugs from valid transaction sequences | 2 findings across amm, balancer targets | Local AMM and Balancer-like models |
| Reduces findings into replayable sequences | Top findings include minimized sequences of 1, 2 step(s) | Corpus/reproducer workflow |
| Reuses known findings for fast regression | Corpus source is recorded per finding | Local fuzz loop |
| Collects real EVM coverage when enabled | Trace coverage fields record tx count, unique pc/op pairs, opcodes, and coverage hash | Hardhat debug_traceTransaction |
| Replays a real 1-day exploit on historical state | Euler Finance DAI one-day replay at fork block 16817995 | Requires archive RPC |

## Master/Worker Fuzzing Result

Source report: `reports/master-worker-latest.json`

| Metric | Value |
| --- | --- |
| Generated at | 2026-06-04T06:34:01.218Z |
| Targets | amm, balancer |
| Workers | 2 |
| Runs per target | 1 |
| Seed range | 1337..1337 |
| Jobs completed | 2/2 |
| Failed jobs | 0 |
| Findings | 2 |
| Unique findings | 2 |
| Duplicate findings | 0 |
| Trace coverage | 1 |
| Safe verification | 0 |

### Top Findings

| Rank | Target | Risk | Score | Occurrences | Minimized sequence | Violations | Trace coverage | Corpus |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | VulnerableBalancerLikeVault | HIGH | 3150.311 | 1 | B->A(3) | accounted TokenA claims exceed actual vault balance | tx=2<br>pc/op=1311<br>opcodes=58<br>hash=7aefecdf72a58dd0710ea7c91e2ccfc107bd67e383341df678373bb29d78cad7 | reused: corpus/balancer/vulnerable-balancer-like-vault-seed-2026-d9f5ca77c31d.json |
| 2 | VulnerableAMM | HIGH | 3098.971 | 1 | swapAForB(97)<br>swapAForB(4096) | internal reserveA != actual tokenA balance<br>reserveA * reserveB decreased after swap | tx=2<br>pc/op=971<br>opcodes=51<br>hash=6335154e1202df572ba66b659c7f29c4d27df2595beacad50a4165adf6c86495 | reused: corpus/amm/vulnerable-amm-seed-1337-fbd2a2cb8f64.json |

### Job Results

| Job | Target | Seed | Status | Duration ms | Risk | Report |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | amm | 1337 | finding | 302 | HIGH | reports/master-worker-amm-seed-1337.json |
| 2 | balancer | 1337 | finding | 302 | HIGH | reports/master-worker-balancer-seed-1337.json |

## Real 1-day Replay Result

Source report: `reports/one-day-euler-dai-2023-latest.json`

| Metric | Value |
| --- | --- |
| Case | Euler Finance DAI one-day replay |
| Fork block | 16817995 |
| RPC env | MAINNET_RPC_URL |
| Invariants passed | 2/2 |

### Source Transactions

| Label | Historical tx hash | From | To |
| --- | --- | --- | --- |
| Euler DAI exploit tx | 0xc310a0affe2169d1f6feec1c63dbc7f7c62a887fa48795d327d4d2da2d6b111d | 0x5F259D0b76665c337c6104145894F4D1D2758B8c | 0xeBC29199C817Dc47BA12E3F86102564D640CBf99 |

### Replayed Transactions

| Index | Fork tx hash | Gas used |
| --- | --- | --- |
| 1 | 0x8bbb22cec7cf3ec0b67cc2f63f108c1d62ac82bb31a0baf92f227d2951e0f99e | 1950303 |

### Balance Deltas

| Tracked balance | Before | After | Delta |
| --- | --- | --- | --- |
| Euler exploit contract DAI | 0 DAI | 8,877,507.348306 DAI | +8,877,507.348306 DAI |
| Aave aDAI contract DAI | 357,402,133.375135 DAI | 357,429,133.375135 DAI | +27,000 DAI |

### Invariant Checks

| Status | Invariant | Observed | Expected |
| --- | --- | --- | --- |
| PASS | exploit contract receives at least 8.8M DAI net | 8,877,507.348306 DAI | delta >= 8,800,000 DAI |
| PASS | Aave receives flash-loan premium in DAI | 27,000 DAI | delta >= 27,000 DAI |

## What This Proves

- The fuzzer can exercise protocol-level transaction sequences instead of invalid calldata noise.
- Findings are actionable because they are minimized, stored in corpus, and convertible into regression tests.
- The replay runner can execute a real historical exploit transaction against mainnet state and verify measurable financial effects.
- The coverage path can attach opcode/PC coverage hashes to findings, which helps compare whether new runs reach different EVM execution paths.

## Limitations

- The current real 1-day mode is replay-oriented. It does not automatically discover arbitrary historical exploits without a case file.
- A real 1-day replay needs an archive RPC that serves state at the historical fork block.
- Source-level branch coverage is intentionally not in the fuzz loop because it would require heavier tooling such as solidity-coverage.
- The local AMM and Balancer-like contracts are reduced models for fuzzing workflow validation, not exact production protocol replicas.

## Reproduction Commands

```bash
TRACE_COVERAGE=1 USE_CORPUS=1 TOP_FINDINGS=5 TARGET=all WORKERS=2 RUNS=1 npm run fuzz:master

MAINNET_RPC_URL=https://eth.drpc.org \
CASE=one-day-cases/euler-dai-2023.json \
npm run one-day

npm run evidence
```
