// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./MockERC20.sol";

abstract contract BaseBalancerLikeVault {
    struct SwapStep {
        bool aToB;
        uint256 amountIn;
    }

    MockERC20 public immutable tokenA;
    MockERC20 public immutable tokenB;

    uint256 public poolBalanceA;
    uint256 public poolBalanceB;

    mapping(address => mapping(address => uint256)) public internalBalance;

    event PoolSeeded(uint256 amountA, uint256 amountB);
    event Deposited(address indexed user, address indexed token, uint256 amount);
    event Withdrawn(address indexed user, address indexed token, uint256 amount);
    event BatchSwap(address indexed user, uint256 stepCount);

    constructor(address tokenA_, address tokenB_) {
        tokenA = MockERC20(tokenA_);
        tokenB = MockERC20(tokenB_);
    }

    function seedPool(uint256 amountA, uint256 amountB) external {
        require(poolBalanceA == 0 && poolBalanceB == 0, "pool already seeded");
        require(amountA > 0 && amountB > 0, "zero amount");

        tokenA.transferFrom(msg.sender, address(this), amountA);
        tokenB.transferFrom(msg.sender, address(this), amountB);

        poolBalanceA = amountA;
        poolBalanceB = amountB;

        emit PoolSeeded(amountA, amountB);
    }

    function deposit(address token, uint256 amount) external {
        require(token == address(tokenA) || token == address(tokenB), "unsupported token");
        require(amount > 0, "zero amount");

        MockERC20(token).transferFrom(msg.sender, address(this), amount);
        internalBalance[msg.sender][token] += amount;

        emit Deposited(msg.sender, token, amount);
    }

    function withdraw(address token, uint256 amount) external {
        _withdraw(msg.sender, token, amount);
    }

    function withdrawAll() external {
        address tokenAAddress = address(tokenA);
        address tokenBAddress = address(tokenB);

        _withdraw(msg.sender, tokenAAddress, internalBalance[msg.sender][tokenAAddress]);
        _withdraw(msg.sender, tokenBAddress, internalBalance[msg.sender][tokenBAddress]);
    }

    function batchSwap(SwapStep[] calldata steps) external {
        require(steps.length > 0, "empty batch");
        require(steps.length <= 32, "batch too large");

        for (uint256 i = 0; i < steps.length; i++) {
            _swap(steps[i]);
        }

        emit BatchSwap(msg.sender, steps.length);
    }

    function getPoolBalances() external view returns (uint256, uint256) {
        return (poolBalanceA, poolBalanceB);
    }

    function accountedBalance(address token, address user) external view returns (uint256) {
        if (token == address(tokenA)) {
            return poolBalanceA + internalBalance[user][token];
        }
        if (token == address(tokenB)) {
            return poolBalanceB + internalBalance[user][token];
        }
        revert("unsupported token");
    }

    function _withdraw(address user, address token, uint256 amount) internal {
        if (amount == 0) {
            return;
        }

        require(internalBalance[user][token] >= amount, "internal balance");
        internalBalance[user][token] -= amount;
        MockERC20(token).transfer(user, amount);

        emit Withdrawn(user, token, amount);
    }

    function _swap(SwapStep calldata step) internal {
        require(step.amountIn > 0, "zero input");

        address tokenIn = step.aToB ? address(tokenA) : address(tokenB);
        address tokenOut = step.aToB ? address(tokenB) : address(tokenA);
        uint256 reserveIn = step.aToB ? poolBalanceA : poolBalanceB;
        uint256 reserveOut = step.aToB ? poolBalanceB : poolBalanceA;

        require(internalBalance[msg.sender][tokenIn] >= step.amountIn, "internal balance");

        (uint256 poolDebit, uint256 userCredit) = _quote(step.amountIn, reserveIn, reserveOut);
        require(poolDebit > 0 && poolDebit < reserveOut, "bad pool debit");
        require(userCredit > 0 && userCredit < reserveOut, "bad user credit");

        internalBalance[msg.sender][tokenIn] -= step.amountIn;
        internalBalance[msg.sender][tokenOut] += userCredit;

        if (step.aToB) {
            poolBalanceA += step.amountIn;
            poolBalanceB -= poolDebit;
        } else {
            poolBalanceB += step.amountIn;
            poolBalanceA -= poolDebit;
        }
    }

    function _quote(
        uint256 amountIn,
        uint256 reserveIn,
        uint256 reserveOut
    ) internal pure virtual returns (uint256 poolDebit, uint256 userCredit);

    function _floorQuote(
        uint256 amountIn,
        uint256 reserveIn,
        uint256 reserveOut
    ) internal pure returns (uint256 amountOut, uint256 numerator, uint256 denominator) {
        require(reserveIn > 0 && reserveOut > 0, "empty pool");

        uint256 amountInWithFee = amountIn * 997;
        numerator = amountInWithFee * reserveOut;
        denominator = (reserveIn * 1000) + amountInWithFee;
        amountOut = numerator / denominator;
    }
}

contract SafeBalancerLikeVault is BaseBalancerLikeVault {
    constructor(address tokenA_, address tokenB_) BaseBalancerLikeVault(tokenA_, tokenB_) {}

    function _quote(
        uint256 amountIn,
        uint256 reserveIn,
        uint256 reserveOut
    ) internal pure override returns (uint256 poolDebit, uint256 userCredit) {
        (uint256 amountOut,,) = _floorQuote(amountIn, reserveIn, reserveOut);
        return (amountOut, amountOut);
    }
}

contract VulnerableBalancerLikeVault is BaseBalancerLikeVault {
    constructor(address tokenA_, address tokenB_) BaseBalancerLikeVault(tokenA_, tokenB_) {}

    function _quote(
        uint256 amountIn,
        uint256 reserveIn,
        uint256 reserveOut
    ) internal pure override returns (uint256 poolDebit, uint256 userCredit) {
        (uint256 amountOut, uint256 numerator, uint256 denominator) = _floorQuote(amountIn, reserveIn, reserveOut);
        uint256 remainder = numerator % denominator;

        poolDebit = amountOut;
        userCredit = amountOut;

        // Reduced 1-day model: pool accounting uses the rounded-down amount,
        // while the user's internal balance is credited with an over-rounded
        // amount. Repeated batch swaps inflate withdrawable internal balances.
        if (remainder != 0) {
            userCredit += 2;
        }
    }
}
