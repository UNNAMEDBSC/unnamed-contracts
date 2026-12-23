// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice One DEX channel behind the ShieldRouter channel registry.
/// tokenIn/tokenOut use address(0) for native BNB. The adapter pulls
/// tokenIn from msg.sender (the ShieldRouter, which approves it) or
/// receives BNB as msg.value, executes on its venue, and delivers the
/// output to `recipient`. Implementations must measure actual received
/// amounts by balance delta (tax tokens) and revert below minOut.
/// extraData is venue-specific (e.g. Pancake V3 fee tier) and is bound
/// into the user's proof via routeHash, so a relayer cannot change it.
interface IShieldAdapter {
    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        bytes calldata extraData
    ) external payable returns (uint256 amountOut);
}

interface IERC20Shield {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}
