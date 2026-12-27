// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./IShieldAdapter.sol";

interface IShieldNoteDeposit {
    function deposit(uint256 ownerId, uint256 blinding) external payable returns (uint256);
}

/// @notice PancakeSwap V2 router surface used only to convert between
/// BNB (the privacy pool's asset) and a non-BNB quote asset inside
/// subscribe / exit / creator-fee flush. Path is always the direct
/// [WBNB, quote] pair; quote assets without a liquid direct pair
/// cannot use the privacy conversion path (public subscribe still
/// works). Exact-input on subscribe (see FlapPrivacyPresale notes).
interface IPancakeV2RouterQuote {
    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        payable
        returns (uint256[] memory amounts);
    function swapExactTokensForETH(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

/// @notice flap Portal newTokenV7 surface (flap official docs).
/// No-tax coin: tokenVersion TOKEN_V3_PERMIT (7), migrator
/// PCS_INFINITY_CL (3), dexThresh FOUR_FIFTHS (1), buy/sell tax 0,
/// commissionReceiver 0, single DIVIDEND fee config at 10000 bps
/// (dividendToken = quoteToken = address(0), minimumShareBalance
/// 10,000 tokens). Verified 2026-12-22 against the live testnet and
/// mainnet Portals (eth_call + testnet fork): MARKETING_OR_VAULT
/// mode reverts NewTokenV7RuleViolation(8) on both, DIVIDEND with
/// minimumShareBalance < 10,000 ether reverts
/// MinimumShareBalanceTooLow(), dexThresh other than FOUR_FIFTHS
/// reverts InvalidDexThresholdType. If the call reverts or returns
/// no token, launch() reverts as a whole and presale funds stay
/// put (retryable, refundable after the grace).
interface IFlapPortalV7 {
    struct FeeConfig {
        uint8 feeType; // NONE=0, MARKETING_OR_VAULT=1, DIVIDEND=2
        uint16 bps;
        address marketingAddress;
        address dividendToken;
        uint256 minimumShareBalance;
    }

    struct NewTokenV7Params {
        string name;
        string symbol;
        string meta;
        uint8 dexThresh; // FOUR_FIFTHS = 1
        bytes32 salt;
        uint8 migratorType; // PCS_INFINITY_CL = 3
        address quoteToken; // address(0) = BNB
        uint256 quoteAmt;
        bytes permitData;
        bytes32 extensionID;
        bytes extensionData;
        uint8 dexId;
        uint16 buyTaxRate;
        uint16 sellTaxRate;
        uint64 taxDuration;
        uint64 antiFarmerDuration;
        address commissionReceiver;
        uint8 tokenVersion; // TOKEN_V3_PERMIT = 7
        FeeConfig[4] feeConfigs;
    }

    function newTokenV7(NewTokenV7Params calldata params) external payable returns (address token);
}

/// @notice Per-project presale share token. 1 share = 1 wei of net BNB
/// credited to the presale pool (after protocol 1% and creator 0.2%).
/// Mint/burn only by the presale adapter; no tax, no pause, no owner
/// powers beyond that. EIP-2612 permit lets a relayer pull shares
/// from a fresh unwrap address that holds no gas money (see the
/// redemption path in FlapPrivacyPresale).
contract PresaleShareToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    address public immutable presale;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => uint256) public nonces;

    bytes32 public constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    bytes32 private immutable _domainSeparator;
    uint256 private immutable _chainId;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    error OnlyPresale();
    error PermitExpired();
    error BadSignature();

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
        presale = msg.sender;
        _chainId = block.chainid;
        _domainSeparator = _computeDomainSeparator();
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == _chainId ? _domainSeparator : _computeDomainSeparator();
    }

    function _computeDomainSeparator() internal view returns (bytes32) {
        return keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256(bytes(name)),
            keccak256(bytes("1")),
            block.chainid,
            address(this)
        ));
    }

    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
    {
        if (block.timestamp > deadline) revert PermitExpired();
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, nonces[owner]++, deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
        address signer = ecrecover(digest, v, r, s);
        if (signer == address(0) || signer != owner) revert BadSignature();
        allowance[owner][spender] = value;
        emit Approval(owner, spender, value);
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != presale) revert OnlyPresale();
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function burn(address from, uint256 amount) external {
        if (msg.sender != presale) revert OnlyPresale();
        balanceOf[from] -= amount;
        totalSupply -= amount;
        emit Transfer(from, address(0), amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        require(to != address(0), "zero to");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/// @notice UNNAMED privacy presale -> flap launch (flap route, v1).
/// Registered as a new ShieldRouter channel. Flow:
///
/// 1. Create (free, params locked forever): name/symbol/meta/salt/
///    target/deadline/dexId + creator note params (ownerId+blinding).
///    The creator is unnamed: creation is broadcast by a relayer and
///    the meta JSON's creator field must be this contract's address
///    (enforced by the frontend; the contract locks the meta string).
///    A per-project share token is deployed. No owner, no admin, no
///    withdrawal power anywhere in this contract: BNB can only leave
///    as (a) exit/refund to share burners, (b) the flap atomic first
///    buy at launch, (c) creator-fee privacy note flush after launch,
///    (d) the 1% public-exit fee to the immutable feeRecipient.
///
/// 2. Subscribe = ShieldRouter buy of the share token on this channel.
///    Router takes protocol 1% of the gross BNB note spent and sends
///    the net 99% here. Creator 0.2% of gross (= net * 20 / 9900) is
///    cut from the net and accumulated; the rest enters the pool and
///    shares are minted 1:1 with pool wei to the router, which
///    credits the subscriber's anonymous share note. No anti-snipe.
///    Subscribe bounds (user decision 2026-12-23, v1; ZK redemption
///    is phase 2, v1 redemption is split + random delay):
///      * Minimum subscribe 0.01 BNB GROSS (the BNB note amount spent,
///        before protocol 1% and creator 0.2%; pool credit at the
///        minimum is 0.00988 BNB). The adapter only sees the net 99%
///        after the router fee, so the on-chain check is
///        netIn >= 0.0099 BNB, which is gross >= 0.01 up to 1 wei of
///        router-fee rounding (gross 0.01 - 1 wei nets the same).
///        Sole exception: a subscribe that fills the pool exactly
///        (BNB projects) or fills/overshoots it (non-BNB privacy
///        path, exact-input) may be below the minimum, so the last
///        exact-fill tranche is never blocked by the minimum.
///      * Share-note denomination cap 1.0 BNB: one subscribe mints
///        one share note (ShieldRouter mints a single output note per
///        trade; the adapter cannot split it), so a single subscribe
///        is capped at pool credit <= 1.0 BNB, enforced as
///        netIn <= MAX_SUBSCRIBE_NET_BNB (the largest net whose pool
///        credit is exactly 1.0 BNB). Larger subscribers split into
///        multiple subscribes (frontend queue, random intervals), so
///        every share note is <= 1.0 BNB. No exception at the cap:
///        a final fill above 1.0 pool must be split first.
///      * Small subscribes (gross < 0.05 BNB) emit SmallSubscribed.
///        The small-amount batch window itself lives in the
///        frontend/relayer queue (see BATCH_* constants): the
///        contract cannot batch proof trades, and a pre-generated
///        proof cannot be held for a long window anyway (ShieldRouter
///        keeps only the last 64 roots), so batching is intent
///        queueing + fresh proving at trigger + shuffled submission.
///    Hard cap: a subscribe that would push the pool over target
///    reverts (no partial fill, no excess to refund); the UI sizes
///    the final subscribe to `remaining()` exactly (see quote views).
///
/// 3. Exit before launch = ShieldRouter sell of shares. Adapter
///    returns gross = shares (1:1 pool wei); the router's standard 1%
///    sell fee is the exit fee, so the user nets 99% of pool credit.
///    Entry protocol 1% + creator 0.2% are sunk. Once the pool is
///    full, exits lock (anti-grief) until launch or until
///    fullAt + LAUNCH_GRACE passes unlaunched, when refund exits
///    reopen. After the deadline unfilled, refund exits return the
///    full pool credit PLUS the unflushed creator-fee pending
///    redistributed pro-rata (creator earns nothing on a failed
///    raise). "Full refund" boundary: the adapter returns 100% of
///    pool credit (+ creator pending) as gross, but the ShieldRouter
///    1% sell fee cannot be waived by any adapter, so the credited
///    BNB note is 99% of that gross. Creator fees are only flushable
///    after a successful launch, precisely so they can be refunded
///    on failure.
///
/// 4. Launch: anyone calls launch() once pool == target (and within
///    fullAt + LAUNCH_GRACE). The whole pool is quoteAmt in an atomic
///    Portal.newTokenV7 first buy (no-tax TOKEN_V3_PERMIT coin,
///    FOUR_FIFTHS threshold, PCS Infinity CL migrator, DIVIDEND fee
///    config). The bought flap tokens land here and
///    are measured by balance delta. If the Portal call reverts, the
///    whole launch reverts: funds untouched, retryable until the
///    grace expires, then refundable. After launch, external trading
///    happens on the existing privacy channels (Pancake/flap) with no
///    presale creator/protocol fee on top of the pool's own 1%.
///
/// 5. Redemption (share -> flap privacy note). A share note cannot be
///    verified inside an adapter, and ShieldRouter buy only accepts
///    BNB in / token out, so redemption rides the buy path:
///      a. user unwraps the share note to a FRESH one-time address
///         (unwrap is free, recipient proof-bound);
///      b. user signs an EIP-2612 permit (shareHolder -> this
///         contract) off-chain; the fresh address needs no gas money
///         and no funding transaction that could link it;
///      c. user makes a ShieldRouter buy of the flap token on THIS
///         channel spending dust BNB (<= MAX_REDEEM_DUST, burned to
///         DEAD; router takes its 1% of the dust), with extraData =
///         abi.encode(projectId, shareHolder, shareAmount,
///         permitDeadline, v, r, s), bound into the proof via
///         routeHash so the relayer cannot alter it;
///      d. adapter permits + pulls + burns the shares and delivers
///         flapTotal * shareAmount / sharesAtLaunch flap tokens to
///         the router, which credits the user's fresh flap note.
///    Privacy boundary (honest): subscriber identity and the link
///    between subscription and redemption stay hidden (notes at both
///    ends, fresh unwrap address, relayer-submitted permit). What is
///    public, as with every pool trade: single-trade amounts and
///    times. An observer sees address X unwrap S shares and S shares
///    burn in a redemption crediting F flap tokens to an unnamed
///    note; redeeming in chunks at varied times weakens amount
///    correlation but does not erase it. Later sells of the flap
///    note are as anonymous as any pool position. One redemption is
///    capped at 1.0 BNB-equivalent of shares (same denomination cap
///    as subscribe; see maxRedeemShares), so a large holder must
///    redeem in split tranches — the v1 split + random-delay queue
///    is enforced at the cap, not merely suggested. Small
///    redemptions (< 0.05 BNB-equivalent) emit SmallRedeemed for
///    the batch-window indexer. There is no minimum redemption,
///    exit, or refund: dust is never trapped by the subscribe
///    minimum. claimPublic/exitPublic are uncapped (public ERC20
///    shares are not notes; the cap binds note minting only).
///    Fallback: claimPublic() burns shares held by msg.sender and
///    sends flap tokens to a chosen public address (fully public
///    link; only for channel-disabled emergencies / custodial use).
///    exitPublic() is the pre-launch equivalent (burn public shares,
///    BNB back minus a 1% fee to feeRecipient, mirroring the router
///    exit fee so it is not a fee bypass).
///
/// Non-BNB quote assets (2026-12-22 extension). The creator picks the
/// flap bottom-pool asset at creation (quoteToken, address(0) = BNB,
/// locked forever); the presale raises THAT asset and launch() passes
/// it as Portal quoteToken with dividendToken == quoteToken (the
/// Portal reverts DividendTokenMustEqualQuoteToken otherwise, and
/// QuoteTokenNotAllowed for assets outside flap's allowlist — both
/// verified live on the testnet Portal). Shares stay 1:1 with pool
/// wei of the quote asset; target is denominated in quote wei and
/// must be given explicitly (graduation quoteAmt is asset-specific,
/// e.g. ~16.21 BNB vs ~10.1k USDT; no default). Two subscribe paths:
///
/// A. Privacy path (ShieldRouter buy of shares, as for BNB): the pool
///    asset is BNB, so the subscriber still spends a BNB note
///    (protocol 1% on gross BNB by the router). The adapter spends
///    the whole net BNB exact-input on Pancake V2 [WBNB, quote];
///    shares are minted 1:1 with the pool slice of the quote actually
///    received (creator 0.2% cut in quote, same 98.8 : 0.2 split),
///    and the trade's minAmountOut is the subscriber's price guard.
///    Exact-input (not exact-output) because unspent BNB cannot be
///    re-deposited as a note inside the router's nonReentrant trade.
///    Consequence: the final subscribe may overshoot the target
///    instead of filling it to the wei. Overshoot is not lost:
///    launch() sends the whole pool as quoteAmt, the Portal refunds
///    any excess above the graduation requirement in quote, and that
///    refund is paid pro-rata to redeemers (launchRefund); below
///    graduation the overshoot simply buys more curve tokens
///    pro-rata. State Full / launch therefore trigger at
///    poolRaised >= target for non-BNB projects (BNB projects still
///    fill exactly and can never overshoot).
///    flushCreatorFees sells the creator's quote back to BNB into
///    the creator's privacy note (minBnbOut guards the flush).
///    Exit (sell shares) sells the quote slice back to BNB; the
///    router's 1% on BNB gross is the exit fee. Identity privacy is
///    the same level as the BNB presale (amounts/times public), with
///    two honest caveats: the conversion swap is a public Pancake
///    trade of a visible size (sandwichable on thin quote pairs —
///    exact-output + max-spend caps the damage to a revert), and the
///    exit BNB amount floats with the quote/BNB price plus Pancake
///    fee/slippage, it is not a fixed BNB refund.
/// B. Public path (subscribePublic): pay the quote ERC20 directly
///    from a public address; protocol 1% and creator 0.2% are cut in
///    quote, shares are minted to a public address. This is NOT
///    private: subscriber address and amount are on chain and the
///    shares are a public ERC20 until redeemed (claimPublic, or
///    transfer to a fresh address + permit redeem — the transfer
///    graph still links them). It exists for holders who already
///    hold the quote asset publicly and for custodial (TG) pooling,
///    where the server knows the ledger and only the pooled address
///    is public. exitPublic returns quote minus 1%.
///
/// Subscribe bounds for non-BNB projects: the privacy path still
/// spends a BNB note, so the 0.01 BNB gross minimum and the 1.0 BNB
/// denomination cap apply exactly, in BNB, with no oracle. The
/// public path pays quote, so its minimum is the per-project
/// `minSubscribeQuote` (gross quote). Creation takes an explicit
/// `minSubscribeQuote` field: the frontend fills the 0.01
/// BNB-equivalent in quote at creation-time spot. 0 selects the
/// default ceil(target / 1621), which is the same equivalent when
/// the target is sized to the ~16.21 BNB graduation quoteAmt
/// (16.21 / 0.01 = 1621); the explicit field exists for targets
/// that are not graduation-sized, where the ratio would misprice
/// the minimum and the redemption cap derived from it. Explicit
/// values are bounded (target/162100 <= min <= target/10) so a
/// creator cannot set a dust minimum or a whale-only minimum, and
/// the locked value is stored on the project and visible before
/// subscribing (frontend/indexer should flag projects whose
/// minimum deviates far from spot). It does not track the
/// quote/BNB price afterwards (the privacy path minimum does, by
/// construction). Exact-fill below the minimum is allowed on the
/// public path too. The denomination cap does not bind the public
/// path (no note is minted); redeeming those shares through the
/// privacy path is still capped per redemption.
///
/// Tax-on-transfer / rebasing quote assets are unsupported: every
/// quote movement is measured by balance delta and a shortfall
/// reverts (QuoteTaxUnsupported) instead of silently under-filling
/// the pool. Only flap-allowlisted standard ERC20s should be used.
///
/// Target sizing: DEFAULT_TARGET is the quoteAmt for the atomic buy.
/// Fork-calibrated 2026-12-22 on BOTH the testnet and mainnet
/// Portals: the atomic buy graduates (exactly 800M of 1B tokens,
/// Infinity CL pool created) iff quoteAmt >=
/// 16.200592218321386548 BNB; the Portal refunds any excess above
/// that to the caller (this contract) in the same tx. 16.2 exactly
/// does NOT graduate (799,991,888.88 tokens, curve stage). Default
/// 16.21 leaves a small buffer; the ~0.0094 BNB refund is recorded
/// as launchRefund and paid pro-rata to redeemers (see _redeem).
/// Target is a per-project creation parameter (0 = default),
/// locked at creation, visible to every subscriber before they
/// subscribe.
contract FlapPrivacyPresale is IShieldAdapter {
    uint256 internal constant CREATOR_BPS = 20; // 0.2% of gross subscribe
    uint256 internal constant DEFAULT_TARGET = 16.21 ether;
    uint256 internal constant MIN_TARGET = 0.01 ether;
    uint256 internal constant MAX_TARGET = 64 ether;
    // Non-BNB targets are quote-wei denominated and asset-specific
    // (decimals vary: XAUT 6, most others 18), so bounds are wide;
    // the frontend must size the target from flap's curve params.
    uint256 internal constant MIN_TARGET_QUOTE = 1e6;
    uint256 internal constant MAX_TARGET_QUOTE = 1e27;
    uint256 internal constant PROTOCOL_BPS = 100; // 1%, public path (router takes it on privacy path)
    uint256 internal constant DEFAULT_DURATION = 7 days;
    uint256 internal constant MIN_DURATION = 1 hours;
    uint256 internal constant MAX_DURATION = 30 days;
    uint256 internal constant LAUNCH_GRACE = 3 days;
    uint256 internal constant MAX_REDEEM_DUST = 0.001 ether;
    uint256 internal constant PUBLIC_EXIT_FEE_BPS = 100; // mirrors router 1%
    // Subscribe bounds (2026-12-23 v1 decision). Minimum is GROSS
    // BNB note spent; the adapter sees net of the router's 1%, so
    // the enforced threshold is the net equivalent.
    uint256 public constant MIN_SUBSCRIBE_GROSS_BNB = 0.01 ether;
    uint256 internal constant MIN_SUBSCRIBE_NET_BNB = 0.0099 ether; // 0.01 gross net of router 1%
    // Denomination cap: one subscribe = one share note <= 1.0 BNB
    // pool credit. Largest netIn whose pool credit is exactly
    // 1.0 ether (poolIn = netIn - netIn*20/9900).
    uint256 internal constant MAX_SHARE_NOTE_POOL_BNB = 1 ether;
    uint256 internal constant MAX_SUBSCRIBE_NET_BNB = 1_002_024_291_497_975_708;
    // Small-amount batch window parameters. Advisory values for the
    // frontend/relayer queue (mirrored in frontend config); NOT
    // enforced on chain — see contract notes. Internal constants
    // (no getters) for contract-size headroom: deployed size is
    // 24,521 of the 24,576-byte limit.
    // Small = gross < 0.05 BNB; queue triggers at 10 intents or
    // 24h, whichever first (exact-fill / deadline-urgent intents
    // bypass with a warning). Self-custodial intents must be
    // re-proven at trigger (root history is only 64 deep); TG
    // custodial intents can be proven server-side at trigger.
    uint256 internal constant SMALL_SUBSCRIBE_GROSS_BNB = 0.05 ether;
    uint256 internal constant SMALL_SUBSCRIBE_NET_BNB = 0.0495 ether; // 0.05 gross net of router 1%
    uint256 internal constant BATCH_TRIGGER_COUNT = 10;
    uint256 internal constant BATCH_MAX_WAIT = 24 hours;
    uint256 internal constant FIELD_R =
        52435875175126190479447740508185965837690552500527637822603658699938581184513;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    address public immutable shield;
    IFlapPortalV7 public immutable portal;
    address public immutable feeRecipient; // public-path protocol/exit fees
    IPancakeV2RouterQuote public immutable pancakeRouter; // 0 = conversion path disabled
    address public immutable wbnb;

    struct Project {
        string name;
        string symbol;
        string meta;
        bytes32 salt;
        uint8 dexId;
        address quoteToken; // address(0) = BNB; flap bottom-pool asset, locked
        uint256 target; // quoteAmt to raise into the pool (net of fees, quote wei)
        uint256 minSubscribeQuote; // public-path minimum, GROSS quote; BNB projects: 0.01 ether
        uint256 poolRaised;
        uint256 creatorPending;
        uint256 creatorOwnerId;
        uint256 creatorBlinding;
        uint256 deadline;
        uint256 fullAt; // 0 until pool == target
        address shareToken;
        address flapToken; // 0 until launched
        uint256 flapTotal; // flap tokens received at launch
        uint256 flapRemaining;
        uint256 sharesAtLaunch;
        uint256 quoteAmtUsed;
        bool launched;
        bool refundSnapshotted;
        uint256 refundTotal; // pool + creatorPending at snapshot
        uint256 refundShares; // totalSupply at snapshot
        uint256 refundPaid;
        uint256 launchRefund; // excess quoteAmt refunded by Portal at launch
        uint256 launchRefundRemaining;
    }

    uint256 public projectCount;
    mapping(uint256 => Project) internal _projects;
    mapping(address => uint256) public projectByShareToken;
    mapping(address => uint256) public projectByFlapToken;

    uint256 private _guard;

    event ProjectCreated(
        uint256 indexed projectId, address indexed shareToken, string name, string symbol,
        address quoteToken, uint256 target, uint256 deadline
    );
    event Subscribed(uint256 indexed projectId, uint256 netIn, uint256 poolIn, uint256 creatorFee, uint256 poolRaised);
    /// Small subscribe (gross < 0.05 BNB): batch-window indexer signal.
    event SmallSubscribed(uint256 indexed projectId, uint256 netIn, uint256 poolIn);
    /// Small redemption (< 0.05 BNB-equivalent shares): batch signal.
    event SmallRedeemed(uint256 indexed projectId, address indexed shareHolder, uint256 shares);
    event SubscribedPublic(
        uint256 indexed projectId, address indexed payer, address indexed recipient,
        uint256 grossQuote, uint256 protocolFee, uint256 poolIn, uint256 creatorFee, uint256 poolRaised
    );
    event Exited(uint256 indexed projectId, uint256 shares, uint256 grossOut, bool refundMode);
    event Launched(uint256 indexed projectId, address indexed flapToken, uint256 quoteAmt, uint256 flapReceived);
    event Redeemed(uint256 indexed projectId, address indexed shareHolder, uint256 shares, uint256 flapOut);
    event ClaimedPublic(uint256 indexed projectId, address indexed holder, address indexed to, uint256 shares, uint256 flapOut);
    event CreatorFeesFlushed(uint256 indexed projectId, uint256 quoteAmount, uint256 bnbNoteAmount);
    event RefundSnapshotted(uint256 indexed projectId, uint256 refundTotal, uint256 refundShares);

    error BadParams();
    error UnknownProject();
    error UnknownToken();
    error ValueMismatch();
    error Slippage(uint256 out, uint256 minOut);
    error SubscriptionClosed();
    error ExceedsTarget(uint256 poolAfter, uint256 target);
    error ExitLocked();
    error NotFull();
    error AlreadyLaunched();
    error LaunchWindowClosed();
    error LaunchFailed();
    error NotLaunched();
    error DustTooLarge(uint256 amountIn);
    error ZeroAmount();
    error TransferFailed();
    error Reentrant();
    error ConversionUnavailable();
    error QuoteTaxUnsupported(uint256 expected, uint256 received);
    error BelowMinSubscribe();
    error BelowMinSubscribePublic();
    error AboveNoteCap();
    error RedeemAboveNoteCap();
    error OnlyShield();

    modifier nonReentrant() {
        if (_guard != 0) revert Reentrant();
        _guard = 1;
        _;
        _guard = 0;
    }

    constructor(address shield_, address portal_, address feeRecipient_, address pancakeRouter_, address wbnb_) {
        if (shield_ == address(0) || portal_ == address(0) || feeRecipient_ == address(0)) revert BadParams();
        if ((pancakeRouter_ == address(0)) != (wbnb_ == address(0))) revert BadParams();
        shield = shield_;
        portal = IFlapPortalV7(portal_);
        feeRecipient = feeRecipient_;
        pancakeRouter = IPancakeV2RouterQuote(pancakeRouter_);
        wbnb = wbnb_;
    }

    receive() external payable {}

    // ------------------------------------------------------------------
    // Creation (free; params immutable; creator unnamed)
    // ------------------------------------------------------------------

    struct CreateParams {
        string name;
        string symbol;
        string meta;
        bytes32 salt;
        uint8 dexId;
        address quoteToken; // address(0) = BNB; else flap-allowlisted ERC20 bottom-pool asset
        uint256 targetQuote; // pool target in quote wei; 0 = DEFAULT_TARGET (BNB only)
        uint256 minSubscribeQuote; // non-BNB public-path minimum, gross quote; 0 = ceil(target/1621); must be 0 for BNB
        uint256 duration; // seconds; 0 = DEFAULT_DURATION
        uint256 creatorOwnerId;
        uint256 creatorBlinding;
    }

    function createProject(CreateParams calldata cp)
        external
        nonReentrant
        returns (uint256 projectId, address shareToken)
    {
        if (bytes(cp.name).length == 0 || bytes(cp.name).length > 64) revert BadParams();
        if (bytes(cp.symbol).length == 0 || bytes(cp.symbol).length > 16) revert BadParams();
        if (bytes(cp.meta).length == 0 || bytes(cp.meta).length > 256) revert BadParams();
        if (cp.creatorOwnerId >= FIELD_R || cp.creatorBlinding >= FIELD_R) revert BadParams();
        uint256 target;
        uint256 minSubscribeQuote;
        if (cp.quoteToken == address(0)) {
            // BNB minimum is the fixed 0.01 BNB gross; no override.
            if (cp.minSubscribeQuote != 0) revert BadParams();
            target = cp.targetQuote == 0 ? DEFAULT_TARGET : cp.targetQuote;
            if (target < MIN_TARGET || target > MAX_TARGET) revert BadParams();
            minSubscribeQuote = MIN_SUBSCRIBE_GROSS_BNB;
        } else {
            // No default: graduation quoteAmt depends on the asset's
            // flap curve; the creator/frontend must size it.
            if (cp.quoteToken.code.length == 0 || cp.targetQuote == 0) revert BadParams();
            target = cp.targetQuote;
            if (target < MIN_TARGET_QUOTE || target > MAX_TARGET_QUOTE) revert BadParams();
            if (cp.minSubscribeQuote == 0) {
                minSubscribeQuote = (target + 1_620) / 1_621;
            } else {
                // Explicit 0.01 BNB-equivalent at creation spot,
                // bounded against dust / whale-only minima.
                if (cp.minSubscribeQuote > target / 10) revert BadParams();
                if (cp.minSubscribeQuote * 162_100 < target) revert BadParams();
                minSubscribeQuote = cp.minSubscribeQuote;
            }
        }
        uint256 dur = cp.duration == 0 ? DEFAULT_DURATION : cp.duration;
        if (dur < MIN_DURATION || dur > MAX_DURATION) revert BadParams();

        projectId = ++projectCount;
        shareToken = address(new PresaleShareToken(
            string(abi.encodePacked("UNNAMED Presale Share: ", cp.symbol)),
            string(abi.encodePacked("u", cp.symbol))
        ));

        Project storage p = _projects[projectId];
        p.name = cp.name;
        p.symbol = cp.symbol;
        p.meta = cp.meta;
        p.salt = cp.salt;
        p.dexId = cp.dexId;
        p.quoteToken = cp.quoteToken;
        p.target = target;
        p.minSubscribeQuote = minSubscribeQuote;
        p.creatorOwnerId = cp.creatorOwnerId;
        p.creatorBlinding = cp.creatorBlinding;
        p.deadline = block.timestamp + dur;
        p.shareToken = shareToken;
        projectByShareToken[shareToken] = projectId;

        emit ProjectCreated(projectId, shareToken, cp.name, cp.symbol, cp.quoteToken, target, p.deadline);
    }

    // ------------------------------------------------------------------
    // Views / quotes
    // ------------------------------------------------------------------

    enum State { Open, Full, Launched, Expired }

    function stateOf(uint256 projectId) public view returns (State) {
        Project storage p = _project(projectId);
        if (p.launched) return State.Launched;
        if (p.poolRaised >= p.target) {
            return block.timestamp <= p.fullAt + LAUNCH_GRACE ? State.Full : State.Expired;
        }
        return block.timestamp <= p.deadline ? State.Open : State.Expired;
    }

    function getProject(uint256 projectId) external view returns (Project memory) {
        return _project(projectId);
    }

    function remaining(uint256 projectId) external view returns (uint256) {
        Project storage p = _project(projectId);
        return p.launched || p.poolRaised >= p.target ? 0 : p.target - p.poolRaised;
    }

    /// Creator 0.2% of gross; router already took protocol 1%, so
    /// net = gross * 99% and creator = net * 20 / 9900.
    function creatorFeeFromNet(uint256 netIn) internal pure returns (uint256) {
        return (netIn * CREATOR_BPS) / 9_900;
    }

    function quoteSubscribe(uint256 netIn) public pure returns (uint256 poolIn, uint256 creatorFee) {
        creatorFee = creatorFeeFromNet(netIn);
        poolIn = netIn - creatorFee;
    }

    /// Non-BNB privacy path: total quote to exact-output buy so that
    /// poolIn lands in the pool and the rest is the creator 0.2%
    /// (same 98.8 : 0.2 split of the post-protocol amount).
    function quoteForPool(uint256 poolIn) public pure returns (uint256 quoteTotal, uint256 creatorFee) {
        quoteTotal = (poolIn * 9_900 + 9_879) / 9_880; // ceil
        creatorFee = quoteTotal - poolIn;
    }

    /// Public path: split of a gross quote payment.
    function quoteSubscribePublic(uint256 grossQuote)
        public
        pure
        returns (uint256 poolIn, uint256 creatorFee, uint256 protocolFee)
    {
        protocolFee = (grossQuote * PROTOCOL_BPS) / 10_000;
        creatorFee = (grossQuote * CREATOR_BPS) / 10_000;
        poolIn = grossQuote - protocolFee - creatorFee;
    }

    /// Gross quote-asset amount for burning `shares` right now
    /// (before the 1% exit fee; on the privacy path this quote slice
    /// is sold to BNB and the router takes 1% of the BNB gross).
    /// 0 if exits are locked.
    function quoteExitGross(uint256 projectId, uint256 shares) external view returns (uint256) {
        Project storage p = _project(projectId);
        State s = stateOf(projectId);
        if (s == State.Open) return shares;
        if (s == State.Expired) {
            if (p.refundSnapshotted) return (shares * p.refundTotal) / p.refundShares;
            uint256 supply = PresaleShareToken(p.shareToken).totalSupply();
            if (supply == 0) return 0;
            return (shares * (p.poolRaised + p.creatorPending)) / supply;
        }
        return 0;
    }

    function quoteRedeem(uint256 projectId, uint256 shares) external view returns (uint256) {
        Project storage p = _project(projectId);
        if (!p.launched || p.sharesAtLaunch == 0) return 0;
        return (p.flapTotal * shares) / p.sharesAtLaunch;
    }

    /// Per-redemption share cap (1.0 BNB-equivalent denomination).
    /// BNB projects: 1.0 ether of shares. Non-BNB: 100x the pool
    /// slice of the minimum public subscribe (min = 0.01 BNB-equiv,
    /// cap = 1.0 BNB-equiv, both at creation-time sizing).
    function maxRedeemShares(uint256 projectId) public view returns (uint256) {
        Project storage p = _project(projectId);
        if (p.quoteToken == address(0)) return MAX_SHARE_NOTE_POOL_BNB;
        (uint256 minPool,,) = quoteSubscribePublic(p.minSubscribeQuote);
        return minPool * 100;
    }

    // ------------------------------------------------------------------
    // ShieldRouter channel: subscribe / exit / redeem
    // ------------------------------------------------------------------

    /// ShieldRouter channel entry (subscribe / exit / redeem). Only
    /// the immutable ShieldRouter may call it: the redemption permit
    /// in extraData does not bind the recipient, so a direct public
    /// swap() would let a mempool observer copy a victim's permit
    /// and redeem the shares to their own address. Inside the
    /// router the whole trade (incl. extraData) is proof-bound via
    /// routeHash and the output is credited as the spender's note,
    /// so the permit can only ever pay the note that spent the dust.
    /// Public paths (subscribePublic / exitPublic / claimPublic)
    /// stay permissionless; they burn msg.sender's own shares.
    function swap(
        address tokenIn, address tokenOut, uint256 amountIn,
        uint256 minOut, address recipient, bytes calldata extraData
    ) external payable nonReentrant returns (uint256 amountOut) {
        if (msg.sender != shield) revert OnlyShield();
        if (tokenIn == address(0)) {
            if (msg.value != amountIn || tokenOut == address(0)) revert ValueMismatch();
            uint256 pid = projectByShareToken[tokenOut];
            if (pid != 0) {
                amountOut = _subscribe(pid, amountIn, recipient, minOut);
            } else {
                pid = projectByFlapToken[tokenOut];
                if (pid == 0) revert UnknownToken();
                amountOut = _redeem(pid, amountIn, recipient, extraData);
            }
        } else {
            if (msg.value != 0 || tokenOut != address(0)) revert ValueMismatch();
            uint256 pid = projectByShareToken[tokenIn];
            if (pid == 0) revert UnknownToken();
            amountOut = _exit(pid, amountIn, recipient, minOut);
        }
        if (amountOut < minOut) revert Slippage(amountOut, minOut);
    }

    function _subscribe(uint256 projectId, uint256 netIn, address recipient, uint256 minShares)
        internal
        returns (uint256 shares)
    {
        Project storage p = _projects[projectId];
        if (stateOf(projectId) != State.Open) revert SubscriptionClosed();
        if (netIn == 0) revert ZeroAmount();
        // Denomination cap, no exception: one subscribe mints one
        // share note, capped at 1.0 BNB pool credit (see constants).
        // Checked before any conversion so an over-cap non-BNB
        // subscribe never touches Pancake.
        if (netIn > MAX_SUBSCRIBE_NET_BNB) revert AboveNoteCap();
        uint256 poolIn;
        uint256 creatorFee;
        if (p.quoteToken == address(0)) {
            (poolIn, creatorFee) = quoteSubscribe(netIn);
            if (poolIn == 0) revert ZeroAmount();
            if (p.poolRaised + poolIn > p.target) revert ExceedsTarget(p.poolRaised + poolIn, p.target);
            // Minimum 0.01 BNB gross (netIn >= 0.0099), except an
            // exact fill of the remaining pool.
            if (netIn < MIN_SUBSCRIBE_NET_BNB && p.poolRaised + poolIn != p.target) {
                revert BelowMinSubscribe();
            }
        } else {
            // Exact-input conversion; overshoot past target is allowed
            // and settled via launchRefund / pro-rata curve tokens.
            (uint256 minQuoteTotal,) = quoteForPool(minShares);
            uint256 received = _buyQuoteExactInput(p.quoteToken, netIn, minQuoteTotal);
            (poolIn, creatorFee) = quoteSubscribe(received);
            if (poolIn == 0) revert ZeroAmount();
            // Same BNB minimum (the note spent is BNB); exception is
            // a fill/overshoot of the remaining pool, the non-BNB
            // analogue of exact fill. Revert unwinds the conversion.
            if (netIn < MIN_SUBSCRIBE_NET_BNB && p.poolRaised + poolIn < p.target) {
                revert BelowMinSubscribe();
            }
        }
        p.poolRaised += poolIn;
        p.creatorPending += creatorFee;
        if (p.poolRaised >= p.target && p.fullAt == 0) p.fullAt = block.timestamp;
        shares = poolIn; // 1 share = 1 wei pool credit (quote wei)
        PresaleShareToken(p.shareToken).mint(recipient, shares);
        emit Subscribed(projectId, netIn, poolIn, creatorFee, p.poolRaised);
        if (netIn < SMALL_SUBSCRIBE_NET_BNB) emit SmallSubscribed(projectId, netIn, poolIn);
    }

    /// Spend the whole `bnbIn` (received via the router) on quoteToken
    /// over the direct Pancake V2 pair; return quote actually received
    /// (balance delta). A tax-on-transfer quote delivers less than the
    /// pair sent and is caught by the caller's minShares guard; it is
    /// still unsupported (pool accounting assumes standard ERC20).
    function _buyQuoteExactInput(address quoteToken, uint256 bnbIn, uint256 minQuoteOut)
        internal
        returns (uint256 received)
    {
        if (address(pancakeRouter) == address(0)) revert ConversionUnavailable();
        address[] memory path = new address[](2);
        path[0] = wbnb;
        path[1] = quoteToken;
        uint256 quoteBefore = IERC20Shield(quoteToken).balanceOf(address(this));
        pancakeRouter.swapExactETHForTokens{value: bnbIn}(minQuoteOut, path, address(this), block.timestamp);
        received = IERC20Shield(quoteToken).balanceOf(address(this)) - quoteBefore;
        if (received < minQuoteOut) revert Slippage(received, minQuoteOut);
    }

    /// Sell `quoteAmount` of quoteToken to BNB, deliver to `to`,
    /// return BNB delivered. minBnbOut is enforced on the measured
    /// delta, not just the router quote.
    function _sellQuoteForBnb(address quoteToken, uint256 quoteAmount, uint256 minBnbOut, address to)
        internal
        returns (uint256 bnbOut)
    {
        if (address(pancakeRouter) == address(0)) revert ConversionUnavailable();
        address[] memory path = new address[](2);
        path[0] = quoteToken;
        path[1] = wbnb;
        _approve(quoteToken, address(pancakeRouter), quoteAmount);
        uint256 bnbBefore = address(this).balance;
        pancakeRouter.swapExactTokensForETH(quoteAmount, minBnbOut, path, address(this), block.timestamp);
        _approve(quoteToken, address(pancakeRouter), 0);
        bnbOut = address(this).balance - bnbBefore;
        if (bnbOut < minBnbOut) revert Slippage(bnbOut, minBnbOut);
        if (to != address(this)) {
            (bool ok,) = to.call{value: bnbOut}("");
            if (!ok) revert TransferFailed();
        }
    }

    function _approve(address token, address spender, uint256 amount) internal {
        // Reset first: USDT-style tokens reject non-zero -> non-zero.
        if (!IERC20Shield(token).approve(spender, 0)) revert TransferFailed();
        if (amount != 0 && !IERC20Shield(token).approve(spender, amount)) revert TransferFailed();
    }

    /// Privacy exit: returns BNB gross to the router (its 1% is the
    /// exit fee). For non-BNB projects the quote slice is sold back
    /// to BNB first, so grossOut floats with price/slippage.
    function _exit(uint256 projectId, uint256 shares, address recipient, uint256 minBnbOut)
        internal
        returns (uint256 grossOut)
    {
        Project storage p = _projects[projectId];
        if (shares == 0) revert ZeroAmount();
        // Gross calc may snapshot the refund pool, which must see the
        // pre-burn supply, so compute before pull + burn.
        uint256 grossQuote = _exitGross(projectId, p, shares);
        if (!PresaleShareToken(p.shareToken).transferFrom(msg.sender, address(this), shares)) {
            revert TransferFailed();
        }
        PresaleShareToken(p.shareToken).burn(address(this), shares);
        if (p.quoteToken == address(0)) {
            grossOut = grossQuote;
            (bool ok,) = recipient.call{value: grossOut}("");
            if (!ok) revert TransferFailed();
        } else {
            grossOut = _sellQuoteForBnb(p.quoteToken, grossQuote, minBnbOut, recipient);
        }
        emit Exited(projectId, shares, grossQuote, stateOf(projectId) == State.Expired);
    }

    /// State-gated gross for an exit; mutates pool/refund accounting.
    function _exitGross(uint256 projectId, Project storage p, uint256 shares) internal returns (uint256 grossOut) {
        State s = stateOf(projectId);
        if (s == State.Open) {
            if (shares > p.poolRaised) revert ExitLocked();
            p.poolRaised -= shares;
            return shares;
        }
        if (s == State.Expired) {
            if (!p.refundSnapshotted) {
                p.refundSnapshotted = true;
                p.refundTotal = p.poolRaised + p.creatorPending;
                p.refundShares = PresaleShareToken(p.shareToken).totalSupply();
                p.poolRaised = 0;
                p.creatorPending = 0;
                emit RefundSnapshotted(projectId, p.refundTotal, p.refundShares);
            }
            grossOut = (shares * p.refundTotal) / p.refundShares;
            p.refundPaid += grossOut;
            if (p.refundPaid > p.refundTotal) revert ExitLocked();
            return grossOut;
        }
        revert ExitLocked(); // Full (awaiting launch) or Launched
    }

    /// extraData for redemption: abi.encode(RedeemData). permitDeadline
    /// 0 = shares pre-approved, skip permit.
    struct RedeemData {
        uint256 projectId;
        address shareHolder;
        uint256 shareAmount;
        uint256 permitDeadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    function _redeem(uint256 projectId, uint256 dustIn, address recipient, bytes calldata extraData)
        internal
        returns (uint256 flapOut)
    {
        Project storage p = _projects[projectId];
        if (!p.launched) revert NotLaunched();
        if (dustIn == 0 || dustIn > MAX_REDEEM_DUST) revert DustTooLarge(dustIn);
        RedeemData memory rd = abi.decode(extraData, (RedeemData));
        if (rd.projectId != projectId || rd.shareHolder == address(0) || rd.shareAmount == 0) revert BadParams();
        // Denomination cap per redemption (split + delay queue);
        // checked before the permit so a rejected attempt does not
        // consume the permit nonce.
        uint256 cap = maxRedeemShares(projectId);
        if (rd.shareAmount > cap) revert RedeemAboveNoteCap();
        PresaleShareToken share = PresaleShareToken(p.shareToken);
        if (rd.permitDeadline != 0) {
            share.permit(rd.shareHolder, address(this), rd.shareAmount, rd.permitDeadline, rd.v, rd.r, rd.s);
        }
        if (!share.transferFrom(rd.shareHolder, address(this), rd.shareAmount)) revert TransferFailed();
        share.burn(address(this), rd.shareAmount);
        flapOut = (p.flapTotal * rd.shareAmount) / p.sharesAtLaunch;
        if (flapOut == 0 || flapOut > p.flapRemaining) revert ZeroAmount();
        p.flapRemaining -= flapOut;
        if (!IERC20Shield(p.flapToken).transfer(recipient, flapOut)) revert TransferFailed();
        _payLaunchRefund(p, rd.shareAmount, rd.shareHolder);
        // Dust is the redemption ticket: burned, no beneficiary.
        (bool ok,) = DEAD.call{value: dustIn}("");
        if (!ok) revert TransferFailed();
        emit Redeemed(projectId, rd.shareHolder, rd.shareAmount, flapOut);
        if (rd.shareAmount < cap / 20) { // < 0.05 BNB-equivalent
            emit SmallRedeemed(projectId, rd.shareHolder, rd.shareAmount);
        }
    }

    // ------------------------------------------------------------------
    // Launch (permissionless once full)
    // ------------------------------------------------------------------

    function launch(uint256 projectId) external nonReentrant returns (address flapToken) {
        Project storage p = _project(projectId);
        if (p.launched) revert AlreadyLaunched();
        if (p.poolRaised < p.target) revert NotFull();
        if (block.timestamp > p.fullAt + LAUNCH_GRACE) revert LaunchWindowClosed();

        uint256 quoteAmt = p.poolRaised;
        // Effects before the Portal call; a Portal revert unwinds all.
        p.launched = true;
        p.poolRaised = 0;
        p.quoteAmtUsed = quoteAmt;
        p.sharesAtLaunch = PresaleShareToken(p.shareToken).totalSupply();

        IFlapPortalV7.FeeConfig[4] memory feeConfigs;
        feeConfigs[0] = IFlapPortalV7.FeeConfig({
            feeType: 2, // DIVIDEND (MARKETING_OR_VAULT reverts RuleViolation(8) live)
            bps: 10_000,
            marketingAddress: address(0),
            dividendToken: p.quoteToken, // must equal quoteToken (Portal-enforced, verified live)
            minimumShareBalance: 10_000 ether // Portal minimum, verified live
        });
        IFlapPortalV7.NewTokenV7Params memory params = IFlapPortalV7.NewTokenV7Params({
            name: p.name,
            symbol: p.symbol,
            meta: p.meta,
            dexThresh: 1, // FOUR_FIFTHS
            salt: p.salt,
            migratorType: 3, // PCS_INFINITY_CL
            quoteToken: p.quoteToken,
            quoteAmt: quoteAmt,
            permitData: "",
            extensionID: bytes32(0),
            extensionData: "",
            dexId: p.dexId,
            buyTaxRate: 0,
            sellTaxRate: 0,
            taxDuration: 0,
            antiFarmerDuration: 0,
            commissionReceiver: address(0),
            tokenVersion: 7, // TOKEN_V3_PERMIT
            feeConfigs: feeConfigs
        });

        // Portal refunds quoteAmt above the graduation requirement to
        // the caller (in the quote asset); record it for pro-rata
        // payout to redeemers so it never becomes an unowned balance.
        if (p.quoteToken == address(0)) {
            uint256 balBefore = address(this).balance;
            flapToken = portal.newTokenV7{value: quoteAmt}(params);
            uint256 balAfter = address(this).balance;
            uint256 expectedAfter = balBefore - quoteAmt;
            if (balAfter > expectedAfter) {
                p.launchRefund = balAfter - expectedAfter;
                p.launchRefundRemaining = p.launchRefund;
            }
        } else {
            // Non-BNB: Portal pulls quoteAmt via transferFrom
            // (verified live: insufficient allowance revert), msg.value 0.
            uint256 balBefore = IERC20Shield(p.quoteToken).balanceOf(address(this));
            _approve(p.quoteToken, address(portal), quoteAmt);
            flapToken = portal.newTokenV7(params);
            _approve(p.quoteToken, address(portal), 0);
            uint256 balAfter = IERC20Shield(p.quoteToken).balanceOf(address(this));
            uint256 expectedAfter = balBefore - quoteAmt;
            if (balAfter > expectedAfter) {
                p.launchRefund = balAfter - expectedAfter;
                p.launchRefundRemaining = p.launchRefund;
            }
        }
        if (flapToken == address(0) || flapToken.code.length == 0) revert LaunchFailed();
        uint256 received = IERC20Shield(flapToken).balanceOf(address(this));
        if (received == 0) revert LaunchFailed();
        // NOTE: balanceOf (not delta) is correct here: this contract
        // cannot hold the not-yet-existing flap token before launch.
        p.flapToken = flapToken;
        p.flapTotal = received;
        p.flapRemaining = received;
        projectByFlapToken[flapToken] = projectId;
        emit Launched(projectId, flapToken, quoteAmt, received);
    }

    // ------------------------------------------------------------------
    // Creator fee flush (after launch only; anyone may call)
    // ShieldRouter is nonReentrant, so this cannot run inside swap().
    // ------------------------------------------------------------------

    /// Flush creator fees into the creator's privacy BNB note.
    /// Non-BNB projects: creatorPending is quote-denominated and is
    /// sold to BNB first; minBnbOut (set by the keeper/frontend from
    /// a fresh quote) guards this anyone-can-call conversion.
    /// Returns the BNB note amount deposited.
    function flushCreatorFees(uint256 projectId, uint256 minBnbOut) external nonReentrant returns (uint256 bnbAmount) {
        Project storage p = _project(projectId);
        if (!p.launched) revert NotLaunched();
        uint256 quoteAmount = p.creatorPending;
        if (quoteAmount == 0) return 0;
        p.creatorPending = 0;
        if (p.quoteToken == address(0)) {
            bnbAmount = quoteAmount;
        } else {
            bnbAmount = _sellQuoteForBnb(p.quoteToken, quoteAmount, minBnbOut, address(this));
        }
        IShieldNoteDeposit(shield).deposit{value: bnbAmount}(p.creatorOwnerId, p.creatorBlinding);
        emit CreatorFeesFlushed(projectId, quoteAmount, bnbAmount);
    }

    // ------------------------------------------------------------------
    // Public fallbacks (fully public link; emergency / custodial use)
    // ------------------------------------------------------------------

    /// Burn publicly held shares, receive flap tokens at `to`.
    function claimPublic(uint256 projectId, uint256 shares, address to)
        external
        nonReentrant
        returns (uint256 flapOut)
    {
        Project storage p = _project(projectId);
        if (!p.launched) revert NotLaunched();
        if (shares == 0 || to == address(0)) revert ZeroAmount();
        PresaleShareToken(p.shareToken).burn(msg.sender, shares);
        flapOut = (p.flapTotal * shares) / p.sharesAtLaunch;
        if (flapOut == 0 || flapOut > p.flapRemaining) revert ZeroAmount();
        p.flapRemaining -= flapOut;
        if (!IERC20Shield(p.flapToken).transfer(to, flapOut)) revert TransferFailed();
        _payLaunchRefund(p, shares, to);
        emit ClaimedPublic(projectId, msg.sender, to, shares, flapOut);
    }

    /// Burn publicly held shares pre-launch, quote asset back minus
    /// 1% fee (mirrors the router exit fee; not a bypass). BNB
    /// projects pay BNB, non-BNB projects pay the quote ERC20.
    function exitPublic(uint256 projectId, uint256 shares) external nonReentrant returns (uint256 netOut) {
        Project storage p = _project(projectId);
        if (shares == 0) revert ZeroAmount();
        uint256 grossOut = _exitGross(projectId, p, shares);
        PresaleShareToken(p.shareToken).burn(msg.sender, shares);
        uint256 fee = (grossOut * PUBLIC_EXIT_FEE_BPS) / 10_000;
        netOut = grossOut - fee;
        if (p.quoteToken == address(0)) {
            if (fee != 0) {
                (bool okFee,) = feeRecipient.call{value: fee}("");
                if (!okFee) revert TransferFailed();
            }
            (bool ok,) = msg.sender.call{value: netOut}("");
            if (!ok) revert TransferFailed();
        } else {
            if (fee != 0 && !IERC20Shield(p.quoteToken).transfer(feeRecipient, fee)) revert TransferFailed();
            if (!IERC20Shield(p.quoteToken).transfer(msg.sender, netOut)) revert TransferFailed();
        }
        emit Exited(projectId, shares, grossOut, stateOf(projectId) == State.Expired);
    }

    /// Public subscribe for non-BNB projects: pay the quote ERC20
    /// from a public address, shares minted to `recipient` as a
    /// public ERC20. NOT PRIVATE (see contract notes): payer,
    /// amount and share balance are on chain. Protocol 1% goes to
    /// feeRecipient in quote, creator 0.2% accumulates in quote,
    /// the rest enters the pool. Exact cap: overshoot reverts.
    function subscribePublic(uint256 projectId, uint256 grossQuote, address recipient)
        external
        nonReentrant
        returns (uint256 shares)
    {
        Project storage p = _project(projectId);
        if (p.quoteToken == address(0)) revert BadParams(); // BNB projects use the privacy path
        if (stateOf(projectId) != State.Open) revert SubscriptionClosed();
        if (grossQuote == 0 || recipient == address(0)) revert ZeroAmount();
        (uint256 poolIn, uint256 creatorFee, uint256 protocolFee) = quoteSubscribePublic(grossQuote);
        if (poolIn == 0) revert ZeroAmount();
        if (p.poolRaised + poolIn > p.target) revert ExceedsTarget(p.poolRaised + poolIn, p.target);
        // Minimum gross quote (0.01 BNB-equivalent at creation
        // sizing), except an exact fill of the remaining pool.
        // No denomination cap here: public shares are not notes.
        if (grossQuote < p.minSubscribeQuote && p.poolRaised + poolIn != p.target) {
            revert BelowMinSubscribePublic();
        }
        uint256 balBefore = IERC20Shield(p.quoteToken).balanceOf(address(this));
        if (!IERC20Shield(p.quoteToken).transferFrom(msg.sender, address(this), grossQuote)) {
            revert TransferFailed();
        }
        uint256 received = IERC20Shield(p.quoteToken).balanceOf(address(this)) - balBefore;
        if (received != grossQuote) revert QuoteTaxUnsupported(grossQuote, received);
        if (protocolFee != 0 && !IERC20Shield(p.quoteToken).transfer(feeRecipient, protocolFee)) {
            revert TransferFailed();
        }
        p.poolRaised += poolIn;
        p.creatorPending += creatorFee;
        if (p.poolRaised >= p.target && p.fullAt == 0) p.fullAt = block.timestamp;
        shares = poolIn;
        PresaleShareToken(p.shareToken).mint(recipient, shares);
        emit SubscribedPublic(projectId, msg.sender, recipient, grossQuote, protocolFee, poolIn, creatorFee, p.poolRaised);
    }

    /// Pay the launch-refund slice to `to` (the fresh share-holder
    /// address on the privacy path, `to` on the public path). The
    /// amount is a public function of the already-public share
    /// amount. Reverts if `to` cannot receive BNB; the caller can
    /// retry with a receivable address (public path) — on the
    /// privacy path shareHolder is a fresh EOA by construction.
    function _payLaunchRefund(Project storage p, uint256 shares, address to) internal {
        if (p.launchRefund == 0 || p.sharesAtLaunch == 0) return;
        uint256 amt = (p.launchRefund * shares) / p.sharesAtLaunch;
        if (amt == 0) return;
        if (amt > p.launchRefundRemaining) amt = p.launchRefundRemaining;
        p.launchRefundRemaining -= amt;
        if (p.quoteToken == address(0)) {
            (bool ok,) = to.call{value: amt}("");
            if (!ok) revert TransferFailed();
        } else {
            if (!IERC20Shield(p.quoteToken).transfer(to, amt)) revert TransferFailed();
        }
    }

    function _project(uint256 projectId) internal view returns (Project storage p) {
        p = _projects[projectId];
        if (p.shareToken == address(0)) revert UnknownProject();
    }
}
