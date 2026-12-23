// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./IShieldAdapter.sol";

// DEX channel adapters for the ShieldRouter registry. Main channels:
// PancakeSwap V2 and V3 (any BSC token with a Pancake pool, including
// launchpad coins after migration). flap Portal is one more channel
// for curve-stage flap coins. All adapters account by balance delta.

interface IPancakeV2Router {
    function WETH() external view returns (address);
    function swapExactETHForTokensSupportingFeeOnTransferTokens(
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external payable;
    function swapExactTokensForETHSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory);
}

contract PancakeV2Adapter is IShieldAdapter {
    IPancakeV2Router public immutable router;
    address public immutable wbnb;

    error BadPair();
    error ValueMismatch();
    error SlippageExceeded(uint256 amountOut, uint256 minOut);
    error TransferFailed();

    constructor(address router_) {
        router = IPancakeV2Router(router_);
        wbnb = IPancakeV2Router(router_).WETH();
    }

    receive() external payable {}

    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        bytes calldata
    ) external payable returns (uint256 amountOut) {
        if (tokenIn == address(0)) {
            if (msg.value != amountIn || tokenOut == address(0)) revert ValueMismatch();
            address[] memory path = new address[](2);
            path[0] = wbnb;
            path[1] = tokenOut;
            uint256 balBefore = IERC20Shield(tokenOut).balanceOf(recipient);
            router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: amountIn}(
                minOut, path, recipient, block.timestamp
            );
            amountOut = IERC20Shield(tokenOut).balanceOf(recipient) - balBefore;
        } else if (tokenOut == address(0)) {
            if (msg.value != 0) revert ValueMismatch();
            uint256 received = _pull(tokenIn, amountIn);
            address[] memory path = new address[](2);
            path[0] = tokenIn;
            path[1] = wbnb;
            _approve(tokenIn, address(router), received);
            uint256 balBefore = recipient.balance;
            router.swapExactTokensForETHSupportingFeeOnTransferTokens(
                received, minOut, path, recipient, block.timestamp
            );
            _approve(tokenIn, address(router), 0);
            amountOut = recipient.balance - balBefore;
        } else {
            if (msg.value != 0 || tokenIn == tokenOut) revert BadPair();
            uint256 received = _pull(tokenIn, amountIn);
            address[] memory path = new address[](3);
            path[0] = tokenIn;
            path[1] = wbnb;
            path[2] = tokenOut;
            _approve(tokenIn, address(router), received);
            uint256 balBefore = IERC20Shield(tokenOut).balanceOf(recipient);
            router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
                received, minOut, path, recipient, block.timestamp
            );
            _approve(tokenIn, address(router), 0);
            amountOut = IERC20Shield(tokenOut).balanceOf(recipient) - balBefore;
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

interface IPancakeV3Router {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
    function multicall(bytes[] calldata data) external payable returns (bytes[] memory results);
    function unwrapWETH9(uint256 amountMinimum, address recipient) external payable;
    function refundETH() external payable;
}

/// @notice PancakeSwap V3 channel. extraData = abi.encode(uint24 feeTier)
/// (100 / 500 / 2500 / 10000). Bound into the proof via routeHash.
contract PancakeV3Adapter is IShieldAdapter {
    IPancakeV3Router public immutable router;
    address public immutable wbnb;

    error BadPair();
    error ValueMismatch();
    error SlippageExceeded(uint256 amountOut, uint256 minOut);
    error TransferFailed();

    constructor(address router_, address wbnb_) {
        router = IPancakeV3Router(router_);
        wbnb = wbnb_;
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
        if (tokenIn == address(0)) {
            if (msg.value != amountIn || tokenOut == address(0)) revert ValueMismatch();
            uint256 balBefore = IERC20Shield(tokenOut).balanceOf(recipient);
            router.exactInputSingle{value: amountIn}(
                IPancakeV3Router.ExactInputSingleParams({
                    tokenIn: wbnb,
                    tokenOut: tokenOut,
                    fee: feeTier,
                    recipient: recipient,
                    deadline: block.timestamp,
                    amountIn: amountIn,
                    amountOutMinimum: minOut,
                    sqrtPriceLimitX96: 0
                })
            );
            amountOut = IERC20Shield(tokenOut).balanceOf(recipient) - balBefore;
        } else if (tokenOut == address(0)) {
            if (msg.value != 0) revert ValueMismatch();
            uint256 received = _pull(tokenIn, amountIn);
            _approve(tokenIn, address(router), received);
            bytes[] memory calls = new bytes[](2);
            calls[0] = abi.encodeCall(
                IPancakeV3Router.exactInputSingle,
                IPancakeV3Router.ExactInputSingleParams({
                    tokenIn: tokenIn,
                    tokenOut: wbnb,
                    fee: feeTier,
                    recipient: address(0), // router holds WBNB, unwrap next
                    deadline: block.timestamp,
                    amountIn: received,
                    amountOutMinimum: minOut,
                    sqrtPriceLimitX96: 0
                })
            );
            calls[1] = abi.encodeCall(IPancakeV3Router.unwrapWETH9, (minOut, recipient));
            uint256 balBefore = recipient.balance;
            router.multicall(calls);
            _approve(tokenIn, address(router), 0);
            amountOut = recipient.balance - balBefore;
        } else {
            revert BadPair(); // V1 trades are BNB <-> token only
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

interface IFlapPortal {
    struct ExactInputParams {
        address inputToken;
        address outputToken;
        uint256 inputAmount;
        uint256 minOutputAmount;
        bytes permitData;
    }

    function swapExactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice flap Portal channel (curve-stage flap coins). The Portal has
/// no recipient parameter: output goes to the caller (this adapter),
/// which forwards the balance delta to `recipient`. A tax token that
/// taxes plain transfers therefore takes an extra hop on buys; the
/// ShieldRouter credits only what actually arrives. Coins with a
/// tx.origin buy cap / gate cannot be bought through a relayer (origin
/// is the relayer) and must be excluded in the UI.
contract FlapPortalAdapter is IShieldAdapter {
    IFlapPortal public immutable portal;

    error BadPair();
    error ValueMismatch();
    error SlippageExceeded(uint256 amountOut, uint256 minOut);
    error TransferFailed();

    constructor(address portal_) {
        portal = IFlapPortal(portal_);
    }

    receive() external payable {}

    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        bytes calldata
    ) external payable returns (uint256 amountOut) {
        if (tokenIn == address(0)) {
            if (msg.value != amountIn || tokenOut == address(0)) revert ValueMismatch();
            uint256 balBefore = IERC20Shield(tokenOut).balanceOf(address(this));
            portal.swapExactInput{value: amountIn}(
                IFlapPortal.ExactInputParams({
                    inputToken: address(0),
                    outputToken: tokenOut,
                    inputAmount: amountIn,
                    minOutputAmount: minOut,
                    permitData: ""
                })
            );
            uint256 received = IERC20Shield(tokenOut).balanceOf(address(this)) - balBefore;
            uint256 recipBefore = IERC20Shield(tokenOut).balanceOf(recipient);
            if (!IERC20Shield(tokenOut).transfer(recipient, received)) revert TransferFailed();
            amountOut = IERC20Shield(tokenOut).balanceOf(recipient) - recipBefore;
        } else if (tokenOut == address(0)) {
            if (msg.value != 0) revert ValueMismatch();
            uint256 received = _pull(tokenIn, amountIn);
            _approve(tokenIn, address(portal), received);
            uint256 balBefore = address(this).balance;
            portal.swapExactInput(
                IFlapPortal.ExactInputParams({
                    inputToken: tokenIn,
                    outputToken: address(0),
                    inputAmount: received,
                    minOutputAmount: minOut,
                    permitData: ""
                })
            );
            _approve(tokenIn, address(portal), 0);
            amountOut = address(this).balance - balBefore;
            (bool ok,) = recipient.call{value: amountOut}("");
            if (!ok) revert TransferFailed();
        } else {
            revert BadPair();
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

/// @notice Multi-hop channel (channel 4) for non-BNB-paired coins —
/// e.g. flap "coin-stock" memes paired with a stock token (POPMARTB
/// etc.) or USDT. extraData = abi.encode(Hop[]) and is bound into the
/// user's proof via routeHash, so the relayer cannot change the path.
/// Hops execute sequentially, each measured by balance delta (tax
/// tokens); intermediate hops use minOut=0 and the final amountOut is
/// checked against the proof-bound minOut, which is the real guard.
/// venue: 0 = PancakeSwap V2, 1 = PancakeSwap V3, 2 = flap Portal.
/// tokenIn/tokenOut use address(0) for native BNB (first hop in on a
/// buy, last hop out on a sell); intermediates are ERC20s.
contract MultiHopAdapter is IShieldAdapter {
    struct Hop {
        uint8 venue;
        address tokenIn;
        address tokenOut;
        uint24 fee; // V3 fee tier; ignored otherwise
    }

    IPancakeV2Router public immutable v2Router;
    IPancakeV3Router public immutable v3Router;
    IFlapPortal public immutable portal;
    address public immutable wbnb;

    error BadPath();
    error ValueMismatch();
    error SlippageExceeded(uint256 amountOut, uint256 minOut);
    error TransferFailed();

    constructor(address v2Router_, address v3Router_, address portal_) {
        v2Router = IPancakeV2Router(v2Router_);
        v3Router = IPancakeV3Router(v3Router_);
        portal = IFlapPortal(portal_);
        wbnb = IPancakeV2Router(v2Router_).WETH();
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
        Hop[] memory hops = abi.decode(extraData, (Hop[]));
        uint256 n = hops.length;
        if (n < 2 || n > 5) revert BadPath();
        if (hops[0].tokenIn != tokenIn || hops[n - 1].tokenOut != tokenOut) revert BadPath();
        if (tokenIn == address(0)) {
            if (msg.value != amountIn || tokenOut == address(0)) revert ValueMismatch();
        } else if (msg.value != 0 || tokenOut == tokenIn) revert ValueMismatch();

        uint256 amount = amountIn;
        for (uint256 i = 0; i < n; i++) {
            Hop memory h = hops[i];
            if (h.venue > 2 || h.tokenIn == h.tokenOut) revert BadPath();
            if (i > 0 && h.tokenIn != hops[i - 1].tokenOut) revert BadPath();
            if (i > 0 && h.tokenIn == address(0)) revert BadPath();
            if (i < n - 1 && h.tokenOut == address(0)) revert BadPath();
            bool last = i == n - 1;
            address dest = last ? recipient : address(this);
            if (i == 0 && tokenIn != address(0)) amount = _pull(tokenIn, amountIn);
            amount = _hop(h, amount, dest);
            if (amount == 0) revert TransferFailed();
        }
        amountOut = amount;
        if (amountOut < minOut) revert SlippageExceeded(amountOut, minOut);
    }

    function _hop(Hop memory h, uint256 amount, address dest) internal returns (uint256 out) {
        if (h.venue == 0) return _hopV2(h, amount, dest);
        if (h.venue == 1) return _hopV3(h, amount, dest);
        return _hopFlap(h, amount, dest);
    }

    function _hopV2(Hop memory h, uint256 amount, address dest) internal returns (uint256 out) {
        address[] memory path = new address[](2);
        if (h.tokenIn == address(0)) {
            path[0] = wbnb;
            path[1] = h.tokenOut;
            uint256 before = IERC20Shield(h.tokenOut).balanceOf(dest);
            v2Router.swapExactETHForTokensSupportingFeeOnTransferTokens{value: amount}(
                0, path, dest, block.timestamp
            );
            out = IERC20Shield(h.tokenOut).balanceOf(dest) - before;
        } else if (h.tokenOut == address(0)) {
            path[0] = h.tokenIn;
            path[1] = wbnb;
            _approve(h.tokenIn, address(v2Router), amount);
            uint256 before = dest.balance;
            v2Router.swapExactTokensForETHSupportingFeeOnTransferTokens(
                amount, 0, path, dest, block.timestamp
            );
            _approve(h.tokenIn, address(v2Router), 0);
            out = dest.balance - before;
        } else {
            path[0] = h.tokenIn;
            path[1] = h.tokenOut;
            _approve(h.tokenIn, address(v2Router), amount);
            uint256 before = IERC20Shield(h.tokenOut).balanceOf(dest);
            v2Router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
                amount, 0, path, dest, block.timestamp
            );
            _approve(h.tokenIn, address(v2Router), 0);
            out = IERC20Shield(h.tokenOut).balanceOf(dest) - before;
        }
    }

    function _hopV3(Hop memory h, uint256 amount, address dest) internal returns (uint256 out) {
        if (h.tokenIn == address(0)) {
            uint256 before = IERC20Shield(h.tokenOut).balanceOf(dest);
            v3Router.exactInputSingle{value: amount}(
                IPancakeV3Router.ExactInputSingleParams({
                    tokenIn: wbnb, tokenOut: h.tokenOut, fee: h.fee,
                    recipient: dest, deadline: block.timestamp,
                    amountIn: amount, amountOutMinimum: 0, sqrtPriceLimitX96: 0
                })
            );
            out = IERC20Shield(h.tokenOut).balanceOf(dest) - before;
        } else if (h.tokenOut == address(0)) {
            _approve(h.tokenIn, address(v3Router), amount);
            bytes[] memory calls = new bytes[](2);
            calls[0] = abi.encodeCall(
                IPancakeV3Router.exactInputSingle,
                IPancakeV3Router.ExactInputSingleParams({
                    tokenIn: h.tokenIn, tokenOut: wbnb, fee: h.fee,
                    recipient: address(0), deadline: block.timestamp,
                    amountIn: amount, amountOutMinimum: 0, sqrtPriceLimitX96: 0
                })
            );
            calls[1] = abi.encodeCall(IPancakeV3Router.unwrapWETH9, (0, dest));
            uint256 before = dest.balance;
            v3Router.multicall(calls);
            _approve(h.tokenIn, address(v3Router), 0);
            out = dest.balance - before;
        } else {
            _approve(h.tokenIn, address(v3Router), amount);
            uint256 before = IERC20Shield(h.tokenOut).balanceOf(dest);
            v3Router.exactInputSingle(
                IPancakeV3Router.ExactInputSingleParams({
                    tokenIn: h.tokenIn, tokenOut: h.tokenOut, fee: h.fee,
                    recipient: dest, deadline: block.timestamp,
                    amountIn: amount, amountOutMinimum: 0, sqrtPriceLimitX96: 0
                })
            );
            _approve(h.tokenIn, address(v3Router), 0);
            out = IERC20Shield(h.tokenOut).balanceOf(dest) - before;
        }
    }

    function _hopFlap(Hop memory h, uint256 amount, address dest) internal returns (uint256 out) {
        // Portal has no recipient param: output lands here, then forward
        // the delta when this is the final hop (dest != address(this)).
        if (h.tokenIn == address(0)) {
            uint256 before = IERC20Shield(h.tokenOut).balanceOf(address(this));
            portal.swapExactInput{value: amount}(
                IFlapPortal.ExactInputParams({
                    inputToken: address(0), outputToken: h.tokenOut,
                    inputAmount: amount, minOutputAmount: 0, permitData: ""
                })
            );
            out = IERC20Shield(h.tokenOut).balanceOf(address(this)) - before;
        } else if (h.tokenOut == address(0)) {
            _approve(h.tokenIn, address(portal), amount);
            uint256 before = address(this).balance;
            portal.swapExactInput(
                IFlapPortal.ExactInputParams({
                    inputToken: h.tokenIn, outputToken: address(0),
                    inputAmount: amount, minOutputAmount: 0, permitData: ""
                })
            );
            _approve(h.tokenIn, address(portal), 0);
            out = address(this).balance - before;
        } else {
            _approve(h.tokenIn, address(portal), amount);
            uint256 before = IERC20Shield(h.tokenOut).balanceOf(address(this));
            portal.swapExactInput(
                IFlapPortal.ExactInputParams({
                    inputToken: h.tokenIn, outputToken: h.tokenOut,
                    inputAmount: amount, minOutputAmount: 0, permitData: ""
                })
            );
            _approve(h.tokenIn, address(portal), 0);
            out = IERC20Shield(h.tokenOut).balanceOf(address(this)) - before;
        }
        if (dest != address(this)) {
            if (h.tokenOut == address(0)) {
                (bool ok,) = dest.call{value: out}("");
                if (!ok) revert TransferFailed();
            } else {
                uint256 before = IERC20Shield(h.tokenOut).balanceOf(dest);
                if (!IERC20Shield(h.tokenOut).transfer(dest, out)) revert TransferFailed();
                out = IERC20Shield(h.tokenOut).balanceOf(dest) - before;
            }
        }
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
