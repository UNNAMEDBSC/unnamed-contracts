// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IShieldAdapterBuy {
    function swap(address tokenIn, address tokenOut, uint256 amountIn,
        uint256 minOut, address recipient, bytes calldata extraData)
        external payable returns (uint256 amountOut);
}
interface IERC20Bal {
    function balanceOf(address) external view returns (uint256);
}

/// @notice Dedicated buyback bucket for the Privacy Curve protocol
/// share (0.3 percentage points). The ShieldRouter buyback bucket is
/// an internal ledger with no external deposit entry -- sending BNB
/// to the router would strand it unaccounted -- so curve buyback
/// shares land here instead. receive() credits the bucket; anyone
/// may executeBuybackBurn() once the bucket reaches BUYBACK_MIN
/// (0.0005 BNB, same as the existing protocol bucket); each batch
/// is capped at BUYBACK_MAX_BATCH 0.1 BNB (1 BNB in = 10 batches
/// over ~5 hours at the 30-minute cron rhythm), buying UNN
/// through the existing flap channel adapter and sending it to DEAD.
/// The 30-minute protocol cron checks and executes. Owner may
/// withdraw the remainder (same calibre as existing buckets).
contract BuybackVault {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant BUYBACK_MIN = 0.0005 ether;
    uint256 public constant BUYBACK_MAX_BATCH = 0.1 ether; // per 30-min batch

    address public immutable owner;
    address public immutable adapter; // flap channel adapter (ch3)
    address public immutable unn;

    uint256 public bucket; // BNB credited, not yet spent
    uint256 public totalReceived;
    uint256 public totalBnbSpent;
    uint256 public totalUnnBurned;
    uint256 private _lock = 1;

    event BuybackCredited(address indexed from, uint256 amount, uint256 bucket);
    event BuybackBurn(uint256 bnbSpent, uint256 unnToDead);
    event OwnerWithdraw(address indexed to, uint256 amount);

    error BelowThreshold(uint256 bucket, uint256 min);
    error OnlyOwner();
    error ZeroAmount();
    error TransferFailed();
    error Reentrant();
    error Slippage(uint256 out, uint256 minOut);

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2; _; _lock = 1;
    }

    constructor(address owner_, address adapter_, address unn_) {
        require(owner_ != address(0) && adapter_ != address(0) && unn_ != address(0), "zero");
        owner = owner_; adapter = adapter_; unn = unn_;
    }

    receive() external payable {
        bucket += msg.value;
        totalReceived += msg.value;
        emit BuybackCredited(msg.sender, msg.value, bucket);
    }

    /// Buy UNN with the whole bucket and send it to DEAD. Anyone may
    /// call (cron checks every 30 minutes); minOut guards slippage.
    function executeBuybackBurn(uint256 minOut)
        external nonReentrant returns (uint256 unnToDead)
    {
        uint256 amount = bucket;
        if (amount < BUYBACK_MIN) revert BelowThreshold(amount, BUYBACK_MIN);
        if (amount > BUYBACK_MAX_BATCH) amount = BUYBACK_MAX_BATCH;
        bucket -= amount;
        totalBnbSpent += amount;
        uint256 before = IERC20Bal(unn).balanceOf(DEAD);
        IShieldAdapterBuy(adapter).swap{value: amount}(
            address(0), unn, amount, minOut, DEAD, "");
        unnToDead = IERC20Bal(unn).balanceOf(DEAD) - before;
        if (unnToDead < minOut) revert Slippage(unnToDead, minOut);
        totalUnnBurned += unnToDead;
        emit BuybackBurn(amount, unnToDead);
    }

    /// Owner may withdraw the unspent remainder (existing-bucket
    /// calibre: ownerWithdrawBuckets equivalent for this vault).
    function ownerWithdraw(address to) external nonReentrant returns (uint256 amount) {
        if (msg.sender != owner) revert OnlyOwner();
        amount = bucket;
        if (amount == 0) revert ZeroAmount();
        bucket = 0;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit OwnerWithdraw(to, amount);
    }
}
