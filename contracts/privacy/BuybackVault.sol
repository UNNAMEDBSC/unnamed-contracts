// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IShieldRouterDeposit {
    function deposit(uint256 ownerId, uint256 blinding) external payable returns (uint256 commitment);
}

/// @title UNNAMED privacy buyback-burn vault
/// @notice BNB sent here is batched into the UNNAMED ShieldRouter
/// privacy pool as notes owned by `noteOwnerId`.
/// A keeper holding the note secret generates ZK proofs off-chain to
/// (1) privacy-buy UNN inside the pool and (2) withdraw the UNN note
/// to the DEAD address. v2 (owner request 2026-12-21): the owner CAN
/// withdraw BNB that has not yet been deposited into the pool via
/// `ownerWithdraw`. Notes already inside the pool are unaffected.
/// This is disclosed publicly; the vault is not trustless custody.
/// @dev Trust note: whoever holds the note secret can spend the pool
/// notes anywhere, not only on buyback-burn. The contract constrains
/// funding (caps/interval/pause); spend discipline is keeper trust,
/// publicly auditable via ShieldRouter Trade/Unwrap events and the
/// DEAD balance. `recordBurn` counters are keeper-attested only.
contract BuybackVault {
    uint256 public constant FIELD_R =
        52435875175126190479447740508185965837690552500527637822603658699938581184513;

    IShieldRouterDeposit public immutable router;
    /// @notice Poseidon hash of the keeper-held note secret. Fixed at
    /// deploy so a third-party depositor cannot redirect notes.
    uint256 public immutable noteOwnerId;

    address public owner;
    address public keeper;
    bool public paused;

    uint256 public maxBatch; // max BNB per pool deposit
    uint256 public minBatch; // min BNB to trigger a deposit
    uint256 public minInterval; // seconds between deposits
    uint256 public lastDepositAt;

    uint256 public totalReceived;
    uint256 public totalWithdrawnByOwner;
    uint256 public totalDepositedToPool;
    uint256 public depositCount;
    // Keeper-attested (not contract-verified) burn accounting.
    uint256 public attestedBnbSpent;
    uint256 public attestedUnnBurned;
    uint256 public attestedBurnCount;

    uint256 private _guard;

    event Funded(address indexed from, uint256 amount, uint256 totalReceived);
    event DepositedToPool(
        uint256 indexed batchId, uint256 amount, uint256 commitment, uint256 blinding, address indexed caller
    );
    event BurnAttested(
        uint256 indexed batchId, uint256 bnbSpent, uint256 unnBurned, bytes32 tradeTx, bytes32 withdrawTx
    );
    event OwnerWithdrawn(address indexed to, uint256 amount, uint256 remaining);
    event PausedSet(bool paused);
    event ParamsSet(uint256 maxBatch, uint256 minBatch, uint256 minInterval);
    event KeeperSet(address keeper);
    event OwnerSet(address owner);

    error NotOwner();
    error NotKeeper();
    error Paused();
    error ZeroAmount();
    error BelowMin(uint256 available, uint256 minBatch);
    error TooSoon(uint256 nextAt);
    error BadParams();
    error FieldOverflow();
    error Reentrant();
    error ZeroAddress();
    error InsufficientBalance(uint256 available, uint256 requested);
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }
    modifier nonReentrant() {
        if (_guard != 0) revert Reentrant();
        _guard = 1;
        _;
        _guard = 0;
    }

    constructor(
        address router_,
        uint256 noteOwnerId_,
        address keeper_,
        uint256 maxBatch_,
        uint256 minBatch_,
        uint256 minInterval_
    ) {
        if (router_ == address(0) || keeper_ == address(0)) revert BadParams();
        if (noteOwnerId_ == 0 || noteOwnerId_ >= FIELD_R) revert FieldOverflow();
        _checkParams(maxBatch_, minBatch_);
        router = IShieldRouterDeposit(router_);
        noteOwnerId = noteOwnerId_;
        owner = msg.sender;
        keeper = keeper_;
        maxBatch = maxBatch_;
        minBatch = minBatch_;
        minInterval = minInterval_;
        emit KeeperSet(keeper_);
        emit ParamsSet(maxBatch_, minBatch_, minInterval_);
    }

    receive() external payable {
        if (msg.value == 0) revert ZeroAmount();
        totalReceived += msg.value;
        emit Funded(msg.sender, msg.value, totalReceived);
    }

    function available() public view returns (uint256) {
        return address(this).balance;
    }

    function nextDepositAt() public view returns (uint256) {
        return lastDepositAt == 0 ? 0 : lastDepositAt + minInterval;
    }

    /// @notice Move one batch into the privacy pool. Keeper-only so the
    /// blinding is always known to the note-secret holder; the blinding
    /// is also emitted (it is public in deposit calldata anyway) so a
    /// lost keeper DB can be rebuilt from events + the secret.
    /// amount == 0 means "as much as allowed" (min(balance, maxBatch)).
    function depositToPool(uint256 amount, uint256 blinding)
        external
        nonReentrant
        returns (uint256 commitment)
    {
        if (msg.sender != keeper) revert NotKeeper();
        if (paused) revert Paused();
        if (blinding >= FIELD_R) revert FieldOverflow();
        uint256 bal = address(this).balance;
        if (amount == 0) amount = bal < maxBatch ? bal : maxBatch;
        if (amount > maxBatch) amount = maxBatch;
        if (amount > bal) amount = bal;
        if (amount < minBatch) revert BelowMin(bal, minBatch);
        uint256 nextAt = nextDepositAt();
        if (block.timestamp < nextAt) revert TooSoon(nextAt);

        lastDepositAt = block.timestamp;
        totalDepositedToPool += amount;
        uint256 batchId = ++depositCount;
        commitment = router.deposit{value: amount}(noteOwnerId, blinding);
        emit DepositedToPool(batchId, amount, commitment, blinding, msg.sender);
    }

    /// @notice Keeper attests a completed privacy buy + withdraw-to-DEAD
    /// for public accounting. NOT verified on-chain; verify against
    /// ShieldRouter events / DEAD balance.
    function recordBurn(uint256 batchId, uint256 bnbSpent, uint256 unnBurned, bytes32 tradeTx, bytes32 withdrawTx)
        external
    {
        if (msg.sender != keeper) revert NotKeeper();
        attestedBnbSpent += bnbSpent;
        attestedUnnBurned += unnBurned;
        attestedBurnCount += 1;
        emit BurnAttested(batchId, bnbSpent, unnBurned, tradeTx, withdrawTx);
    }

    /// @notice Owner withdraws BNB not yet deposited into the pool.
    /// amount == 0 withdraws the whole available balance. Notes
    /// already inside the privacy pool are not touched.
    function ownerWithdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 bal = address(this).balance;
        if (amount == 0) amount = bal;
        if (amount == 0) revert ZeroAmount();
        if (amount > bal) revert InsufficientBalance(bal, amount);
        totalWithdrawnByOwner += amount;
        emit OwnerWithdrawn(to, amount, bal - amount);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // --- owner: pause / params / keeper ---
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function setParams(uint256 maxBatch_, uint256 minBatch_, uint256 minInterval_) external onlyOwner {
        _checkParams(maxBatch_, minBatch_);
        maxBatch = maxBatch_;
        minBatch = minBatch_;
        minInterval = minInterval_;
        emit ParamsSet(maxBatch_, minBatch_, minInterval_);
    }

    function setKeeper(address keeper_) external onlyOwner {
        if (keeper_ == address(0)) revert BadParams();
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    function setOwner(address owner_) external onlyOwner {
        if (owner_ == address(0)) revert BadParams();
        owner = owner_;
        emit OwnerSet(owner_);
    }

    function _checkParams(uint256 maxBatch_, uint256 minBatch_) internal pure {
        if (maxBatch_ == 0 || minBatch_ == 0 || minBatch_ > maxBatch_) revert BadParams();
    }
}
