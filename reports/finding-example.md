# Finding Example

퍼저가 invariant violation을 발견하면 아래와 같은 정보를 저장합니다.

```text
[FAIL FOUND]
AMM: VulnerableAMM
Broken invariant:
- internal reserveA != actual tokenA balance

Transaction sequence:
1. swapAForB(7)
2. swapAForB(7)
```

이 finding은 취약 AMM이 반복 swap에서 발생한 rounding dust를 잘못 보정하면서 발생합니다. 실제 ERC20 balance는 정상적으로 증가하지만 내부 reserve가 과하게 차감되므로, `reserve == actual balance` invariant가 깨집니다.
