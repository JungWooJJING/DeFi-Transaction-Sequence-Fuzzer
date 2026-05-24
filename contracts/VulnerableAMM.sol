// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./MockERC20.sol";

contract VulnerableAMM {
    MockERC20 public immutable tokenA;
    MockERC20 public immutable tokenB;

    uint256 public reserveA;
    uint256 public reserveB;
    uint256 public totalSupply;

    mapping(address => uint256) public lpBalanceOf;

    uint256 private constant PRECISION_BUCKET = 10;
    uint256 public pendingDustA;
    uint256 public pendingDustB;

    event AddLiquidity(address indexed provider, uint256 amountA, uint256 amountB, uint256 liquidity);
    event RemoveLiquidity(address indexed provider, uint256 amountA, uint256 amountB, uint256 liquidity);
    event Swap(address indexed trader, address indexed tokenIn, uint256 amountIn, uint256 amountOut);

    constructor(address tokenA_, address tokenB_) {
        tokenA = MockERC20(tokenA_);
        tokenB = MockERC20(tokenB_);
    }

    function addLiquidity(uint256 amountA, uint256 amountB) external returns (uint256 liquidity) {
        require(amountA > 0 && amountB > 0, "zero amount");

        tokenA.transferFrom(msg.sender, address(this), amountA);
        tokenB.transferFrom(msg.sender, address(this), amountB);

        if (totalSupply == 0) {
            liquidity = sqrt(amountA * amountB);
        } else {
            uint256 liquidityA = (amountA * totalSupply) / reserveA;
            uint256 liquidityB = (amountB * totalSupply) / reserveB;
            liquidity = min(liquidityA, liquidityB);
        }

        require(liquidity > 0, "zero liquidity");
        lpBalanceOf[msg.sender] += liquidity;
        totalSupply += liquidity;

        _sync();
        emit AddLiquidity(msg.sender, amountA, amountB, liquidity);
    }

    function removeLiquidity(uint256 liquidity) external returns (uint256 amountA, uint256 amountB) {
        require(liquidity > 0, "zero liquidity");
        require(lpBalanceOf[msg.sender] >= liquidity, "lp balance");

        amountA = (liquidity * reserveA) / totalSupply;
        amountB = (liquidity * reserveB) / totalSupply;
        require(amountA > 0 && amountB > 0, "zero output");

        lpBalanceOf[msg.sender] -= liquidity;
        totalSupply -= liquidity;

        tokenA.transfer(msg.sender, amountA);
        tokenB.transfer(msg.sender, amountB);

        _sync();
        emit RemoveLiquidity(msg.sender, amountA, amountB, liquidity);
    }

    function swapAForB(uint256 amountAIn) external returns (uint256 amountBOut) {
        amountBOut = _getAmountOut(amountAIn, reserveA, reserveB);

        tokenA.transferFrom(msg.sender, address(this), amountAIn);
        tokenB.transfer(msg.sender, amountBOut);

        // Intentional bug: rounding dust is tracked separately and later
        // over-corrected. A single swap can look fine, but repeated non-aligned
        // swaps make internal reserves diverge from actual token balances.
        reserveA += amountAIn;
        pendingDustA += amountAIn % PRECISION_BUCKET;
        if (pendingDustA >= PRECISION_BUCKET) {
            reserveA -= pendingDustA;
            pendingDustA = 0;
        }
        reserveB -= amountBOut;

        emit Swap(msg.sender, address(tokenA), amountAIn, amountBOut);
    }

    function swapBForA(uint256 amountBIn) external returns (uint256 amountAOut) {
        amountAOut = _getAmountOut(amountBIn, reserveB, reserveA);

        tokenB.transferFrom(msg.sender, address(this), amountBIn);
        tokenA.transfer(msg.sender, amountAOut);

        reserveB += amountBIn;
        pendingDustB += amountBIn % PRECISION_BUCKET;
        if (pendingDustB >= PRECISION_BUCKET) {
            reserveB -= pendingDustB;
            pendingDustB = 0;
        }
        reserveA -= amountAOut;

        emit Swap(msg.sender, address(tokenB), amountBIn, amountAOut);
    }

    function getReserves() external view returns (uint256, uint256) {
        return (reserveA, reserveB);
    }

    function _getAmountOut(
        uint256 amountIn,
        uint256 reserveIn,
        uint256 reserveOut
    ) internal pure returns (uint256 amountOut) {
        require(amountIn > 0, "zero input");
        require(reserveIn > 0 && reserveOut > 0, "empty reserve");

        uint256 amountInWithFee = amountIn * 997;
        amountOut = (amountInWithFee * reserveOut) / ((reserveIn * 1000) + amountInWithFee);
        require(amountOut > 0 && amountOut < reserveOut, "bad output");
    }

    function _sync() internal {
        reserveA = tokenA.balanceOf(address(this));
        reserveB = tokenB.balanceOf(address(this));
    }

    function sqrt(uint256 x) internal pure returns (uint256 y) {
        if (x == 0) {
            return 0;
        }

        uint256 z = (x + 1) / 2;
        y = x;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        }
    }

    function min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
