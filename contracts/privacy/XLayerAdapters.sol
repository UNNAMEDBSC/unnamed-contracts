// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import "./IShieldAdapter.sol";
import "./Adapters.sol";
import "./UniswapV3Adapter.sol";

// X Layer multi-hop: venue 0=V2,1=V3,2=flap,3=V4
interface IV4PoolManager {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}
contract UniswapV4Adapter is IShieldAdapter {
    IV4PoolManager public immutable pm;
    error BadPair(); error ValueMismatch(); error SlippageExceeded(uint256,uint256); error TransferFailed();
    bool private _inUnlock;
    constructor(address pm_) { pm = IV4PoolManager(pm_); }
    receive() external payable {}
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address recipient, bytes calldata extraData)
        external payable returns (uint256 amountOut) {
        IV4PoolManager.PoolKey memory key = abi.decode(extraData, (IV4PoolManager.PoolKey));
        bool zeroForOne;
        if (tokenIn == key.currency0 && tokenOut == key.currency1) zeroForOne = true;
        else if (tokenIn == key.currency1 && tokenOut == key.currency0) zeroForOne = false;
        else revert BadPair();
        if (tokenIn == address(0)) { if (msg.value != amountIn) revert ValueMismatch(); }
        else {
            if (msg.value != 0) revert ValueMismatch();
            uint256 b = IERC20Shield(tokenIn).balanceOf(address(this));
            if (!IERC20Shield(tokenIn).transferFrom(msg.sender, address(this), amountIn)) revert TransferFailed();
            amountIn = IERC20Shield(tokenIn).balanceOf(address(this)) - b;
        }
        _inUnlock = true;
        bytes memory res = pm.unlock(abi.encode(key, zeroForOne, amountIn, minOut, recipient));
        _inUnlock = false;
        amountOut = abi.decode(res, (uint256));
        if (amountOut < minOut) revert SlippageExceeded(amountOut, minOut);
    }
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm) && _inUnlock, "cb");
        (IV4PoolManager.PoolKey memory key, bool zfo, uint256 amountIn, uint256 minOut, address recipient) =
            abi.decode(data, (IV4PoolManager.PoolKey, bool, uint256, uint256, address));
        int256 delta = pm.swap(key, IV4PoolManager.SwapParams({
            zeroForOne: zfo, amountSpecified: -int256(amountIn),
            sqrtPriceLimitX96: zfo ? 4295128740 : 1461446703485210103287273052203988822378723970341
        }), "");
        int128 d0 = int128(delta >> 128); int128 d1 = int128(delta);
        address curIn = zfo ? key.currency0 : key.currency1;
        address curOut = zfo ? key.currency1 : key.currency0;
        int128 dIn = zfo ? d0 : d1; int128 dOut = zfo ? d1 : d0;
        require(dIn < 0 && uint256(uint128(-dIn)) == amountIn, "partial");
        require(dOut > 0, "no out");
        uint256 amountOut = uint256(uint128(dOut));
        require(amountOut >= minOut, "minOut");
        if (curIn == address(0)) pm.settle{value: amountIn}();
        else { pm.sync(curIn); require(IERC20Shield(curIn).transfer(address(pm), amountIn), "settle"); pm.settle(); }
        pm.take(curOut, recipient, amountOut);
        return abi.encode(amountOut);
    }
}

contract MultiHopXAdapter is IShieldAdapter {
    struct Hop { uint8 venue; address tokenIn; address tokenOut; bytes extra; }
    address[4] public subs; // 0 V2,1 V3,2 flap,3 V4
    error BadPath(); error ValueMismatch(); error SlippageExceeded(uint256,uint256); error TransferFailed();
    constructor(address v2, address v3, address flap, address v4) { subs = [v2, v3, flap, v4]; }
    receive() external payable {}
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address recipient, bytes calldata extraData)
        external payable returns (uint256 amountOut) {
        Hop[] memory hops = abi.decode(extraData, (Hop[]));
        uint256 n = hops.length;
        if (n < 2 || n > 5) revert BadPath();
        if (hops[0].tokenIn != tokenIn || hops[n-1].tokenOut != tokenOut) revert BadPath();
        if (tokenIn == address(0)) { if (msg.value != amountIn) revert ValueMismatch(); }
        else {
            if (msg.value != 0) revert ValueMismatch();
            uint256 b = IERC20Shield(tokenIn).balanceOf(address(this));
            if (!IERC20Shield(tokenIn).transferFrom(msg.sender, address(this), amountIn)) revert TransferFailed();
            amountIn = IERC20Shield(tokenIn).balanceOf(address(this)) - b;
        }
        uint256 amount = amountIn;
        for (uint256 i = 0; i < n; i++) {
            Hop memory h = hops[i];
            if (h.venue > 3 || h.tokenIn == h.tokenOut) revert BadPath();
            if (i > 0 && h.tokenIn != hops[i-1].tokenOut) revert BadPath();
            address dest = i == n-1 ? recipient : address(this);
            address sub = subs[h.venue];
            if (h.tokenIn == address(0)) {
                amount = IShieldAdapter(sub).swap{value: amount}(h.tokenIn, h.tokenOut, amount, 0, dest, h.extra);
            } else {
                IERC20Shield(h.tokenIn).approve(sub, 0);
                if (!IERC20Shield(h.tokenIn).approve(sub, amount)) revert TransferFailed();
                amount = IShieldAdapter(sub).swap(h.tokenIn, h.tokenOut, amount, 0, dest, h.extra);
                IERC20Shield(h.tokenIn).approve(sub, 0);
            }
            if (amount == 0) revert TransferFailed();
        }
        amountOut = amount;
        if (amountOut < minOut) revert SlippageExceeded(amountOut, minOut);
    }
}

// V3 adapter supporting token<->token legs (for multi-hop), plus native.
contract UniswapV3AdapterX is IShieldAdapter {
    IUniswapV3Router02 public immutable router;
    address public immutable wokb;
    error ValueMismatch(); error SlippageExceeded(uint256,uint256); error TransferFailed();
    constructor(address router_, address wokb_) { router = IUniswapV3Router02(router_); wokb = wokb_; }
    receive() external payable {}
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address recipient, bytes calldata extraData)
        external payable returns (uint256 amountOut) {
        uint24 fee = abi.decode(extraData, (uint24));
        if (tokenIn == address(0)) {
            if (msg.value != amountIn) revert ValueMismatch();
            uint256 b = IERC20Shield(tokenOut).balanceOf(recipient);
            router.exactInputSingle{value: amountIn}(IUniswapV3Router02.ExactInputSingleParams(
                wokb, tokenOut, fee, recipient, amountIn, minOut, 0));
            amountOut = IERC20Shield(tokenOut).balanceOf(recipient) - b;
        } else if (tokenOut == address(0)) {
            if (msg.value != 0) revert ValueMismatch();
            uint256 received = _pull(tokenIn, amountIn);
            _approve(tokenIn, address(router), received);
            bytes[] memory calls = new bytes[](2);
            calls[0] = abi.encodeCall(IUniswapV3Router02.exactInputSingle,
                IUniswapV3Router02.ExactInputSingleParams(tokenIn, wokb, fee, address(2), received, minOut, 0));
            calls[1] = abi.encodeCall(IUniswapV3Router02.unwrapWETH9, (minOut, recipient));
            uint256 b = recipient.balance;
            router.multicall(calls);
            _approve(tokenIn, address(router), 0);
            amountOut = recipient.balance - b;
        } else {
            if (msg.value != 0) revert ValueMismatch();
            uint256 received = _pull(tokenIn, amountIn);
            _approve(tokenIn, address(router), received);
            uint256 b = IERC20Shield(tokenOut).balanceOf(recipient);
            router.exactInputSingle(IUniswapV3Router02.ExactInputSingleParams(
                tokenIn, tokenOut, fee, recipient, received, minOut, 0));
            _approve(tokenIn, address(router), 0);
            amountOut = IERC20Shield(tokenOut).balanceOf(recipient) - b;
        }
        if (amountOut < minOut) revert SlippageExceeded(amountOut, minOut);
    }
    function _pull(address token, uint256 amount) internal returns (uint256 received) {
        uint256 b = IERC20Shield(token).balanceOf(address(this));
        if (!IERC20Shield(token).transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        received = IERC20Shield(token).balanceOf(address(this)) - b;
        if (received == 0) revert TransferFailed();
    }
    function _approve(address token, address spender, uint256 amount) internal {
        IERC20Shield(token).approve(spender, 0);
        if (amount != 0 && !IERC20Shield(token).approve(spender, amount)) revert TransferFailed();
    }
}
