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

scripts/
  deploy.js                     Basic deployment script
  fuzz.js                       AMM transaction sequence fuzzer
  fuzz-balancer-like.js         Balancer-like batchSwap fuzzer

test/
  amm.basic.test.js             AMM invariant tests
  balancer-like.test.js         Reduced 1-day model tests

reports/
  finding-example.md            Example AMM finding
  finding-latest.json           Latest AMM fuzzing result
  balancer-like-finding-latest.json
                                Latest Balancer-like fuzzing result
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
cd /Users/jungwoojjing/school/blockchain/project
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

## Presentation Summary

Use this phrasing for the project:

> This project does not fully reproduce the real Balancer exploit. Instead, it
> implements a reduced Balancer-like model based on the public incident pattern:
> repeated batch swaps, rounding/precision mismatch, internal balance inflation,
> and withdrawal. A custom transaction sequence fuzzer then detects the
> invariant violation and the profitable sequence.
