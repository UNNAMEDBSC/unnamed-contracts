// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./IShieldAdapter.sol";

/// @notice Uniswap V3 SwapRouter02 (X Layer, chain 196).
/// NOTE the interface differs from PancakeSwap V3's router:
/// ExactInputSingleParams has NO deadline field (selector 0x04e45aaf,
/// vs Pancake's 0x414bf389). Reusing PancakeV3Adapter against
/// SwapRouter02 would revert on every trade.
interface IUniswapV3Router02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
    function multicall(bytes[] calldata data) external payable returns (bytes[] memory results);
    function unwrapWETH9(uint256 amountMinimum, address recipient) external payable;
    function refundETH() external payable;
    function WETH9() external view returns (address);
}

/// @notice Uniswap V3 channel for X Layer (native OKB <-> token).
/// extraData = abi.encode(uint24 feeTier), feeTier one of the standard
/// Uniswap tiers 100 / 500 / 3000 / 10000, bound into the user's proof
/// via routeHash (keccak256(extraData)) exactly like PancakeV3Adapter,
/// so a relayer cannot change the pool. tokenIn/tokenOut use
/// address(0) for native OKB. Amounts are accounted by balance delta
/// (tax tokens) and revert below minOut. That assumes `recipient`
/// holds the output for the duration of the call (the ShieldRouter
/// does); a recipient that forwards native OKB on receive (e.g. an
/// EIP-7702 sweeper delegation) under-reports and the trade reverts
/// atomically below minOut rather than mis-crediting.
///
/// X Layer mainnet (chain 196) deployment parameters, verified
/// read-only 2026-12-26:
///   SwapRouter02 0x4f0c28f5926afda16bf2506d5d9e57ea190f9bca
///     (factory() = 0x4B2ab38DBF28D31D467aA8993f6c2585981D6804,
///      WETH9() = WOKB below; feeAmountTickSpacing 100/500/3000/10000
///      = 1/10/60/200)
///   WOKB         0xe538905cf8410324e03A5A23C1c177a474D59b2b (18 dp)
contract UniswapV3Adapter is IShieldAdapter {
    IUniswapV3Router02 public immutable router;
    address public immutable wokb;

    error BadPair();
    error BadFeeTier(uint24 feeTier);
    error ValueMismatch();
    error WokbMismatch(address routerWeth9, address wokb);
    error SlippageExceeded(uint256 amountOut, uint256 minOut);
    error TransferFailed();

    constructor(address router_, address wokb_) {
        if (router_ == address(0) || wokb_ == address(0)) revert BadPair();
        // A mismatched wrapped-native would make the router try to
        // transferFrom instead of wrapping msg.value on buys; fail at
        // deploy time instead of at first trade.
        address routerWeth9 = IUniswapV3Router02(router_).WETH9();
        if (routerWeth9 != wokb_) revert WokbMismatch(routerWeth9, wokb_);
        router = IUniswapV3Router02(router_);
        wokb = wokb_;
    }

    receive() external payable {}

    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        bytes calldata extraData
    ) external payable returns (uint256 amountOut) {
        uint24 feeTier = abi.decode(extraData, (uint24));
        if (feeTier != 100 && feeTier != 500 && feeTier != 3000 && feeTier != 10000) {
            revert BadFeeTier(feeTier);
        }
        if (tokenIn == address(0)) {
            // Buy: native OKB -> token. Router wraps msg.value because
            // tokenIn == WETH9, output goes straight to recipient.
            if (msg.value != amountIn || tokenOut == address(0) || tokenOut == wokb) revert ValueMismatch();
            uint256 balBefore = IERC20Shield(tokenOut).balanceOf(recipient);
            router.exactInputSingle{value: amountIn}(
                IUniswapV3Router02.ExactInputSingleParams({
                    tokenIn: wokb,
                    tokenOut: tokenOut,
                    fee: feeTier,
                    recipient: recipient,
                    amountIn: amountIn,
                    amountOutMinimum: minOut,
                    sqrtPriceLimitX96: 0
                })
            );
            amountOut = IERC20Shield(tokenOut).balanceOf(recipient) - balBefore;
        } else if (tokenOut == address(0)) {
            // Sell: token -> native OKB. Swap output (WOKB) stays in the
            // router, then unwrapWETH9 sends native OKB to recipient,
            // in one multicall. NOTE: SwapRouter02 spells "the router
            // itself" as ADDRESS_THIS = address(2); address(0) is NOT
            // special-cased (unlike Pancake V3) and would send the WOKB
            // to the zero address, failing the unwrap. Verified on an
            // X Layer mainnet fork.
            if (msg.value != 0 || tokenIn == wokb) revert ValueMismatch();
            uint256 received = _pull(tokenIn, amountIn);
            _approve(tokenIn, address(router), received);
            bytes[] memory calls = new bytes[](2);
            calls[0] = abi.encodeCall(
                IUniswapV3Router02.exactInputSingle,
                IUniswapV3Router02.ExactInputSingleParams({
                    tokenIn: tokenIn,
                    tokenOut: wokb,
                    fee: feeTier,
                    recipient: address(2), // ADDRESS_THIS: router holds WOKB, unwrap next
                    amountIn: received,
                    amountOutMinimum: minOut,
                    sqrtPriceLimitX96: 0
                })
            );
            calls[1] = abi.encodeCall(IUniswapV3Router02.unwrapWETH9, (minOut, recipient));
            uint256 balBefore = recipient.balance;
            router.multicall(calls);
            _approve(tokenIn, address(router), 0);
            amountOut = recipient.balance - balBefore;
        } else {
            revert BadPair(); // V1 trades are native <-> token only
        }
        if (amountOut < minOut) revert SlippageExceeded(amountOut, minOut);
    }

    function _pull(address token, uint256 amount) internal returns (uint256 received) {
        uint256 balBefore = IERC20Shield(token).balanceOf(address(this));
        if (!IERC20Shield(token).transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        received = IERC20Shield(token).balanceOf(address(this)) - balBefore;
        if (received == 0) revert TransferFailed();
    }

    function _approve(address token, address spender, uint256 amount) internal {
        IERC20Shield(token).approve(spender, 0);
        if (amount != 0 && !IERC20Shield(token).approve(spender, amount)) revert TransferFailed();
    }
}
