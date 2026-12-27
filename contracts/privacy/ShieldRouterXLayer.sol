// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Poseidon2.sol";
import "./IShieldAdapter.sol";

// UNNAMED generic BSC privacy trading app (BSC TESTNET ONLY in this
// phase; single-party test Groth16 setup, unsafe for real funds;
// unaudited by user decision). Any BSC token can be bought/sold
// privately: the user deposits BNB into a multi-asset note pool (one
// Merkle tree, assetId 0 = BNB, assetId(token) = H4([24, token, 0])),
// trades through a registered DEX channel (PancakeSwap V2/V3 are the
// main channels, flap Portal is one channel for curve-stage coins,
// four.meme etc. are covered after migration via Pancake; new venues
// are added as adapters in the channel registry), holds the position
// as an anonymous note while the tokens sit in this contract, sells
// back to a BNB note, and withdraws to any recipient the note owner chooses
// (recipient is bound into the withdraw proof). unwrap() is the emergency
// exit: a token note can be redeemed to any chosen address
// as a public ERC20 balance.
//
// Pool and router are one contract so note consumption, the external
// swap, fee split and output-note minting are atomic; splitting them
// would add a trusted mint interface between contracts.
//
// Fees: deposits and withdrawals are FREE. The only protocol income
// is the 1% trade service fee on the BNB side (buy: on BNB input;
// sell: on gross BNB output); unwrap is free too. Trade-fee income
// splits three ways: 50% buyback pool (buy back the owner-designated
// token), 10% relayer wallet, 40% operations income wallet
// (operations/relayer floored, buyback takes the remainder; exact to
// the wei). No airdrop pool. Buyback pool: once it reaches
// BUYBACK_MIN, anyone can executeBuybackBurn(): if the owner has
// designated a buyback token it is bought through a channel and sent
// to the dead address; otherwise the BNB itself goes to the dead
// address. The owner can also withdraw any/all buckets at any time
// (ownerWithdrawBuckets) — protocol income is owner-controlled, it
// is NOT locked; user note liabilities are never touched by it.
//
// Tax tokens: all accounting is by balance delta (actual received),
// never by quote. Tokens that tax every transfer (not just DEX
// transfers) pay an extra hop through the adapter; the note is still
// credited exactly what arrived. Rebasing tokens are NOT supported
// (note liabilities are fixed amounts).
//
// Accounting invariants:
//   address(this).balance >= bnbNoteOutstanding + feeBucketDev
//     + feeBucketRelayer + feeBucketBuyback
//     (surplus only from unsolicited donations, which are stuck)
//   IERC20(token).balanceOf(this) >= tokenNoteOutstanding[token]
// Deposits are uncapped by default: both deposit caps default to
// 0 (= no limit, any amount of BNB). The owner may set caps later via
// setDepositCaps (0 disables that cap); caps and the deposit pause
// gate deposit() only.

interface IVerifierSpendMulti {
    function verifyProof(uint256[4] calldata pA, uint256[8] calldata pB, uint256[4] calldata pC, uint256[10] calldata pubSignals)
        external
        view
        returns (bool);
}

interface IVerifierWithdrawMulti {
    function verifyProof(uint256[4] calldata pA, uint256[8] calldata pB, uint256[4] calldata pC, uint256[6] calldata pubSignals)
        external
        view
        returns (bool);
}

contract ShieldRouterXLayer {
    uint256 public constant DEPTH = 20;
    uint256 public constant FIELD_R =
        52435875175126190479447740508185965837690552500527637822603658699938581184513;
    uint256 public constant ROOT_HISTORY_SIZE = 64;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    uint256 public constant TRADE_FEE_BPS = 100; // 1% of BNB side
    uint256 public constant DEPOSIT_FEE_BPS = 0; // deposits are free
    uint256 public constant WITHDRAW_FEE_BPS = 0; // withdrawals are free
    uint256 public constant BUYBACK_SHARE_BPS = 0; // X Layer: no buyback/burn
    uint256 public constant RELAYER_SHARE_BPS = 1000; // 10%
    uint256 public constant DEV_SHARE_BPS = 9000; // 90% deploy wallet + rounding remainder
    uint256 public constant BUYBACK_MIN = 0.0005 ether;
    uint256 public constant DEFAULT_MAX_DEPOSIT_PER_TX = 0; // 0 = uncapped
    uint256 public constant DEFAULT_MAX_BNB_NOTE_OUTSTANDING = 0; // 0 = uncapped

    // Channel kinds (informational; routing is by adapter address).
    uint8 public constant KIND_PANCAKE_V2 = 1;
    uint8 public constant KIND_PANCAKE_V3 = 2;
    uint8 public constant KIND_FLAP_PORTAL = 3;
    uint8 public constant KIND_OTHER = 4;

    IVerifierSpendMulti public immutable verifierSpend;
    IVerifierWithdrawMulti public immutable verifierWithdraw;
    address public immutable devWallet;
    address public immutable relayerWallet;
    address public immutable owner;

    struct Channel {
        address adapter;
        uint8 kind;
        bool enabled;
    }

    mapping(uint256 => Channel) public channels;
    uint256[] public channelIds;

    uint256 public nextIndex;
    uint256[DEPTH] public filledSubtrees;
    uint256[DEPTH + 1] public zeros;
    uint256 public currentRoot;
    uint256[ROOT_HISTORY_SIZE] public rootHistory;
    uint256 public rootHistoryIndex;
    mapping(uint256 => bool) public knownRoot;
    mapping(uint256 => bool) public nullifierUsed;

    uint256 public bnbNoteOutstanding;
    mapping(address => uint256) public tokenNoteOutstanding;
    mapping(address => uint256) public tokenCap; // 0 = uncapped (buy side)
    mapping(address => bool) public tokenBlocked; // blocks new buys only
    uint256 public feeBucketDev;
    uint256 public feeBucketRelayer;
    uint256 public feeBucketBuyback;
    uint256 public totalProtocolFees;
    uint256 public cumulativeVolume; // BNB side: buy amountX + sell gross
    uint256 public totalBuybackBnbSpent;
    uint256 public totalBnbBurnedToDead;
    uint256 public totalBuybackTokensToDead;
    address public buybackToken; // address(0) = burn BNB to DEAD
    bool public depositsPaused;
    uint256 public maxDepositPerTx;
    uint256 public maxBnbNoteOutstanding;

    uint256 private _guard;

    event Deposit(uint256 indexed index, uint256 commitment, uint256 amount, address indexed depositor);
    event NoteMinted(uint256 indexed index, uint256 commitment);
    event Trade(
        uint256 indexed channelId,
        address indexed token,
        bool isBuy,
        uint256 amountX,
        uint256 amountY,
        uint256 fee
    );
    event Withdraw(address indexed recipient, uint256 amountW, uint256 fee);
    event Unwrap(address indexed token, address indexed recipient, uint256 amountW, uint256 received);
    event FeeSplit(uint8 source, uint256 fee, uint256 buyback, uint256 relayer, uint256 dev);
    event FeesClaimed(address indexed recipient, uint256 amount);
    event BucketsWithdrawn(address indexed to, uint256 buyback, uint256 relayer, uint256 dev);
    event BuybackBurn(address indexed token, uint256 bnbSpent, uint256 amountToDead);
    event ChannelRegistered(uint256 indexed channelId, address adapter, uint8 kind);
    event ChannelEnabled(uint256 indexed channelId, bool enabled);
    event DepositsPaused(bool paused);
    event DepositCapsUpdated(uint256 maxDepositPerTx, uint256 maxBnbNoteOutstanding);
    event TokenCapUpdated(address indexed token, uint256 cap);
    event TokenBlockedUpdated(address indexed token, bool blocked);
    event BuybackTokenUpdated(address indexed token);

    error NotOwner();
    error ZeroAmount();
    error ZeroAddress();
    error FieldOverflow();
    error UnknownRoot();
    error NullifierUsed();
    error InvalidProof();
    error ParamsHashMismatch();
    error RouteHashMismatch();
    error InvalidAssetPair();
    error AssetMismatch();
    error ChannelNotEnabled(uint256 channelId);
    error TokenIsBlocked(address token);
    error TokenCapExceeded(address token, uint256 outstandingAfter, uint256 cap);
    error SlippageExceeded(uint256 amountY, uint256 minAmountOut);
    error InsufficientOutstanding();
    error RecipientMismatch();
    error NothingToClaim();
    error TransferFailed();
    error Reentrant();
    error TreeFull();
    error BucketBelowThreshold(uint256 bucket, uint256 threshold);
    error DepositsArePaused();
    error DepositExceedsPerTxCap(uint256 amount, uint256 cap);
    error DepositExceedsPoolCap(uint256 outstandingAfter, uint256 cap);
    error ChannelExists(uint256 channelId);

    constructor(
        address verifierSpend_,
        address verifierWithdraw_,
        address devWallet_,
        address relayerWallet_,
        address owner_
    ) {
        require(verifierSpend_ != address(0) && verifierWithdraw_ != address(0), "verifier");
        require(devWallet_ != address(0) && relayerWallet_ != address(0) && owner_ != address(0), "addr");
        verifierSpend = IVerifierSpendMulti(verifierSpend_);
        verifierWithdraw = IVerifierWithdrawMulti(verifierWithdraw_);
        devWallet = devWallet_;
        relayerWallet = relayerWallet_;
        owner = owner_;
        // Empty-tree hashes, precomputed (zeros[i+1] = merkleHash(zeros[i],
        // zeros[i])); hardcoded to save deployment gas.
        zeros[0] = 0;
        zeros[1] = 21790712064407260877231947764154017015079614793883121831723701239006939232505;
        zeros[2] = 13450275975260466980577158856609179272614957267698382936888521569678941782854;
        zeros[3] = 48075962198971244799597647415122443399491109348127625488064983450990357392473;
        zeros[4] = 6949225631461168833303377613450783450342654979907834055095982528264642910416;
        zeros[5] = 5539232936499215809323587947505508180500499034600052207720654466518288403007;
        zeros[6] = 29226595780636775206005716008075202821694662330744191286072396087600662833036;
        zeros[7] = 44061048636320140811256109072890866284113610783899152639504910393764828781269;
        zeros[8] = 37821198691781086442640173152067444629493488400935022296701248906152011201919;
        zeros[9] = 34415563653607182562951574289614380516393620419466192962733865231528603108232;
        zeros[10] = 12535708828846295389891929530005515332201977419519978788857769946219752127908;
        zeros[11] = 11963022222916190746921035047079047319677721324928990458712232992826726910981;
        zeros[12] = 44141694524129665553292109083467065793937674563193589644137653553216413211363;
        zeros[13] = 13035646806277284887100975555330271348864115658494831087926753458272506181274;
        zeros[14] = 44382044953437275098990686626058803499816548743772143062045017855866748503390;
        zeros[15] = 49971423934575844085493469361327175772406710471887350753443720706897858000921;
        zeros[16] = 18910980073655774435299593811582502197791725554327010108620744509519349694067;
        zeros[17] = 50349517935339004001979175411978345463568853833076494678054723355653842178982;
        zeros[18] = 40896876960795621515505302818700193046791899358713657601499701178207392487736;
        zeros[19] = 28883148946284389698400222678041190876794928672872725571484071768500107177801;
        zeros[20] = 4988953460311486804362982269428183585025395289454504412677688698005141537292;
        for (uint256 i = 0; i < DEPTH; i++) filledSubtrees[i] = zeros[i];
        currentRoot = zeros[DEPTH];
        _pushRoot(currentRoot);
        maxDepositPerTx = DEFAULT_MAX_DEPOSIT_PER_TX;
        maxBnbNoteOutstanding = DEFAULT_MAX_BNB_NOTE_OUTSTANDING;
    }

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

    receive() external payable {}

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function assetIdOf(address token) public pure returns (uint256) {
        return Poseidon2.assetIdOf(token);
    }

    function isKnownRoot(uint256 root) external view returns (bool) {
        return knownRoot[root];
    }

    function protocolBuckets()
        external
        view
        returns (uint256 buyback, uint256 relayer, uint256 dev)
    {
        return (feeBucketBuyback, feeBucketRelayer, feeBucketDev);
    }

    function channelCount() external view returns (uint256) {
        return channelIds.length;
    }

    // ------------------------------------------------------------------
    // Channel registry (owner adds venues; cannot touch user funds)
    // ------------------------------------------------------------------

    function registerChannel(uint256 channelId, address adapter, uint8 kind) external onlyOwner {
        if (adapter == address(0)) revert ZeroAddress();
        if (channels[channelId].adapter != address(0)) revert ChannelExists(channelId);
        channels[channelId] = Channel({adapter: adapter, kind: kind, enabled: true});
        channelIds.push(channelId);
        emit ChannelRegistered(channelId, adapter, kind);
    }

    function setChannelEnabled(uint256 channelId, bool enabled) external onlyOwner {
        if (channels[channelId].adapter == address(0)) revert ChannelNotEnabled(channelId);
        channels[channelId].enabled = enabled;
        emit ChannelEnabled(channelId, enabled);
    }

    // ------------------------------------------------------------------
    // Deposit
    // ------------------------------------------------------------------

    function deposit(uint256 ownerId, uint256 blinding)
        external
        payable
        nonReentrant
        returns (uint256 commitment)
    {
        if (depositsPaused) revert DepositsArePaused();
        if (msg.value == 0) revert ZeroAmount();
        if (ownerId >= FIELD_R || blinding >= FIELD_R) revert FieldOverflow();
        if (maxDepositPerTx != 0 && msg.value > maxDepositPerTx) {
            revert DepositExceedsPerTxCap(msg.value, maxDepositPerTx);
        }
        uint256 amount = msg.value; // deposit fee: none
        if (maxBnbNoteOutstanding != 0 && bnbNoteOutstanding + amount > maxBnbNoteOutstanding) {
            revert DepositExceedsPoolCap(bnbNoteOutstanding + amount, maxBnbNoteOutstanding);
        }
        bnbNoteOutstanding += amount;
        commitment = Poseidon2.noteCommitment(0, amount, ownerId, blinding, Poseidon2.originTag(msg.sender));
        uint256 idx = _insert(commitment);
        emit Deposit(idx, commitment, amount, msg.sender);
    }

    // ------------------------------------------------------------------
    // Trade: BNB note <-> token note through a registered channel.
    // publicSignals: [root, nullifierHash, assetInId, amountX,
    //   changeCommitment, outOriginCommit, tradeParamsHash, assetOutId,
    //   channelId, routeHash]
    // minAmountOut is the minimum amount credited to the output note
    // (after our 1% fee and any token tax). Leaf order: change, out,
    // only.
    // ------------------------------------------------------------------

    struct TradeCtx {
        address token;
        address adapter;
        bool isBuy;
        uint256 amountX;
        uint256 minAmountOut;
        uint256 assetOutId;
        uint256 channelId;
        uint256 outOwnerId;
        uint256 outBlinding;
        uint256 outOriginCommit;
    }

    function trade(
        uint256[16] calldata proof,
        uint256[10] calldata publicSignals,
        address token,
        uint256 minAmountOut,
        uint256 outOwnerId,
        uint256 outBlinding,
        bytes calldata extraData
    ) external nonReentrant returns (uint256 amountY) {
        TradeCtx memory ctx;
        ctx.token = token;
        ctx.amountX = publicSignals[3];
        ctx.assetOutId = publicSignals[7];
        ctx.channelId = publicSignals[8];
        ctx.minAmountOut = minAmountOut;
        ctx.outOwnerId = outOwnerId;
        ctx.outBlinding = outBlinding;
        ctx.outOriginCommit = publicSignals[5];
        (ctx.isBuy, ctx.adapter) = _validateTrade(
            publicSignals, token, minAmountOut, outOwnerId, outBlinding, extraData
        );
        if (!_verifySpend(proof, publicSignals)) revert InvalidProof();
        nullifierUsed[publicSignals[1]] = true;
        uint256 fee;
        (amountY, fee) = ctx.isBuy ? _executeBuy(ctx, extraData) : _executeSell(ctx, extraData);
        uint256 outCommitment = Poseidon2.noteCommitment(
            ctx.assetOutId, amountY, ctx.outOwnerId, ctx.outBlinding, ctx.outOriginCommit
        );
        (uint256 changeIdx, uint256 outIdx) = _insertPair(publicSignals[4], outCommitment);
        emit NoteMinted(changeIdx, publicSignals[4]);
        emit NoteMinted(outIdx, outCommitment);
        emit Trade(ctx.channelId, ctx.token, ctx.isBuy, ctx.amountX, amountY, fee);
    }

    function _executeBuy(TradeCtx memory ctx, bytes calldata extraData)
        internal
        returns (uint256 amountY, uint256 fee)
    {
        if (bnbNoteOutstanding < ctx.amountX) revert InsufficientOutstanding();
        fee = (ctx.amountX * TRADE_FEE_BPS) / 10_000;
        uint256 netIn = ctx.amountX - fee;
        bnbNoteOutstanding -= ctx.amountX;
        _splitProtocolFee(fee, 0);
        uint256 balBefore = IERC20Shield(ctx.token).balanceOf(address(this));
        IShieldAdapter(ctx.adapter).swap{value: netIn}(
            address(0), ctx.token, netIn, ctx.minAmountOut, address(this), extraData
        );
        amountY = IERC20Shield(ctx.token).balanceOf(address(this)) - balBefore;
        if (amountY < ctx.minAmountOut) revert SlippageExceeded(amountY, ctx.minAmountOut);
        tokenNoteOutstanding[ctx.token] += amountY;
        uint256 cap = tokenCap[ctx.token];
        if (cap != 0 && tokenNoteOutstanding[ctx.token] > cap) {
            revert TokenCapExceeded(ctx.token, tokenNoteOutstanding[ctx.token], cap);
        }
        cumulativeVolume += ctx.amountX;
    }

    function _executeSell(TradeCtx memory ctx, bytes calldata extraData)
        internal
        returns (uint256 amountY, uint256 fee)
    {
        if (tokenNoteOutstanding[ctx.token] < ctx.amountX) revert InsufficientOutstanding();
        tokenNoteOutstanding[ctx.token] -= ctx.amountX;
        uint256 minGross = ctx.minAmountOut + (ctx.minAmountOut / 99) + 1;
        IERC20Shield(ctx.token).approve(ctx.adapter, 0);
        IERC20Shield(ctx.token).approve(ctx.adapter, ctx.amountX);
        uint256 balBefore = address(this).balance;
        IShieldAdapter(ctx.adapter).swap(ctx.token, address(0), ctx.amountX, minGross, address(this), extraData);
        IERC20Shield(ctx.token).approve(ctx.adapter, 0);
        uint256 gross = address(this).balance - balBefore;
        fee = (gross * TRADE_FEE_BPS) / 10_000;
        amountY = gross - fee;
        if (amountY < ctx.minAmountOut) revert SlippageExceeded(amountY, ctx.minAmountOut);
        bnbNoteOutstanding += amountY;
        _splitProtocolFee(fee, 0);
        cumulativeVolume += gross;
    }

    function _validateTrade(
        uint256[10] calldata ps,
        address token,
        uint256 minAmountOut,
        uint256 outOwnerId,
        uint256 outBlinding,
        bytes calldata extraData
    ) internal view returns (bool isBuy, address adapter) {
        if (token == address(0) || token.code.length == 0) revert InvalidAssetPair();
        if (ps[3] == 0 || minAmountOut == 0) revert ZeroAmount();
        isBuy = ps[2] == 0;
        if (isBuy) {
            if (ps[7] != Poseidon2.assetIdOf(token)) revert AssetMismatch();
            if (tokenBlocked[token]) revert TokenIsBlocked(token);
        } else if (ps[2] != Poseidon2.assetIdOf(token) || ps[7] != 0) {
            revert AssetMismatch();
        }
        Channel memory ch = channels[ps[8]];
        if (!ch.enabled || ch.adapter == address(0)) revert ChannelNotEnabled(ps[8]);
        adapter = ch.adapter;
        if (!_paramsOk(ps, minAmountOut, outOwnerId, outBlinding, extraData)) revert ParamsHashMismatch();
        if (!knownRoot[ps[0]]) revert UnknownRoot();
        if (nullifierUsed[ps[1]]) revert NullifierUsed();
        if (ps[4] >= FIELD_R || ps[5] >= FIELD_R) revert FieldOverflow();
    }

    function _paramsOk(
        uint256[10] calldata ps,
        uint256 minAmountOut,
        uint256 outOwnerId,
        uint256 outBlinding,
        bytes calldata extraData
    ) internal pure returns (bool) {
        uint256 routeHash = uint256(keccak256(extraData)) % FIELD_R;
        if (routeHash != ps[9]) revert RouteHashMismatch();
        return Poseidon2.paramsHashMulti(ps[7], minAmountOut, outOwnerId, outBlinding, ps[8], routeHash) == ps[6];
    }

    // ------------------------------------------------------------------
    // Withdraw BNB (token == address(0), free) or unwrap a token
    // note to any recipient chosen by the owner (no protocol fee; a tax
    // token may tax the transfer itself).
    // publicSignals: [root, nullifierHash, recipient, amountW,
    //   changeCommitment, assetId]
    // ------------------------------------------------------------------

    function withdraw(
        uint256[16] calldata proof,
        uint256[6] calldata publicSignals,
        address token,
        address recipient,
        uint256 amountW
    ) external nonReentrant {
        if (publicSignals[2] != uint256(uint160(recipient)) || publicSignals[3] != amountW) {
            revert RecipientMismatch();
        }
        if (amountW == 0) revert ZeroAmount();
        if (publicSignals[5] != Poseidon2.assetIdOf(token)) revert AssetMismatch();
        if (!knownRoot[publicSignals[0]]) revert UnknownRoot();
        if (nullifierUsed[publicSignals[1]]) revert NullifierUsed();
        if (publicSignals[4] >= FIELD_R) revert FieldOverflow();
        if (!_verifyWithdraw(proof, publicSignals)) revert InvalidProof();

        nullifierUsed[publicSignals[1]] = true;
        if (publicSignals[4] != 0) {
            uint256 idx = _insert(publicSignals[4]);
            emit NoteMinted(idx, publicSignals[4]);
        }

        if (token == address(0)) {
            if (bnbNoteOutstanding < amountW) revert InsufficientOutstanding();
            bnbNoteOutstanding -= amountW;
            emit Withdraw(recipient, amountW, 0); // withdraw fee: none
            (bool ok,) = recipient.call{value: amountW}("");
            if (!ok) revert TransferFailed();
        } else {
            if (tokenNoteOutstanding[token] < amountW) revert InsufficientOutstanding();
            tokenNoteOutstanding[token] -= amountW;
            uint256 balBefore = IERC20Shield(token).balanceOf(recipient);
            if (!IERC20Shield(token).transfer(recipient, amountW)) revert TransferFailed();
            uint256 received = IERC20Shield(token).balanceOf(recipient) - balBefore;
            emit Unwrap(token, recipient, amountW, received);
        }
    }

    // ------------------------------------------------------------------
    // Protocol income (X Layer): 90% deploy wallet / 10% relayer / 0% buyback
    // ------------------------------------------------------------------

    function _splitProtocolFee(uint256 fee, uint8 source) internal {
        if (fee == 0) return;
        uint256 dev = (fee * DEV_SHARE_BPS) / 10_000;
        uint256 relayer = (fee * RELAYER_SHARE_BPS) / 10_000;
        uint256 buyback = 0;
        dev = fee - relayer; // 90% + rounding remainder to deploy wallet
        feeBucketDev += dev;
        feeBucketRelayer += relayer;
        feeBucketBuyback += buyback;
        totalProtocolFees += fee;
        emit FeeSplit(source, fee, buyback, relayer, dev);
    }

    function claimFees() external nonReentrant returns (uint256 amount) {
        if (msg.sender == devWallet) {
            amount += feeBucketDev;
            feeBucketDev = 0;
        }
        if (msg.sender == relayerWallet) {
            amount += feeBucketRelayer;
            feeBucketRelayer = 0;
        }
        if (amount == 0) revert NothingToClaim();
        emit FeesClaimed(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Owner can withdraw protocol-income buckets at any time
    /// (buyback / relayer / operations), to any address. Only bucket
    /// balances move; user note liabilities are untouched.
    function ownerWithdrawBuckets(address to)
        external
        onlyOwner
        nonReentrant
        returns (uint256 buyback, uint256 relayer, uint256 dev)
    {
        if (to == address(0)) revert ZeroAmount();
        buyback = feeBucketBuyback;
        relayer = feeBucketRelayer;
        dev = feeBucketDev;
        uint256 amount = buyback + relayer + dev;
        if (amount == 0) revert NothingToClaim();
        feeBucketBuyback = 0;
        feeBucketRelayer = 0;
        feeBucketDev = 0;
        emit BucketsWithdrawn(to, buyback, relayer, dev);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Permissionless buyback-burn. With a designated buyback
    /// token, the whole bucket buys it through `channelId` straight to
    /// the dead address (minOut guards slippage; the caller picks it,
    /// so a careless minOut can be sandwiched). Without one, the BNB
    /// itself goes to the dead address.
    function executeBuybackBurn(uint256 channelId, uint256 minOut, bytes calldata extraData)
        external
        nonReentrant
        returns (uint256 amountToDead)
    {
        uint256 bucket = feeBucketBuyback;
        if (bucket < BUYBACK_MIN) revert BucketBelowThreshold(bucket, BUYBACK_MIN);
        feeBucketBuyback = 0;
        totalBuybackBnbSpent += bucket;
        address token = buybackToken;
        if (token == address(0)) {
            totalBnbBurnedToDead += bucket;
            emit BuybackBurn(address(0), bucket, bucket);
            (bool ok,) = DEAD.call{value: bucket}("");
            if (!ok) revert TransferFailed();
            return bucket;
        }
        Channel memory ch = channels[channelId];
        if (!ch.enabled || ch.adapter == address(0)) revert ChannelNotEnabled(channelId);
        uint256 balBefore = IERC20Shield(token).balanceOf(DEAD);
        IShieldAdapter(ch.adapter).swap{value: bucket}(address(0), token, bucket, minOut, DEAD, extraData);
        amountToDead = IERC20Shield(token).balanceOf(DEAD) - balBefore;
        if (amountToDead < minOut) revert SlippageExceeded(amountToDead, minOut);
        totalBuybackTokensToDead += amountToDead;
        emit BuybackBurn(token, bucket, amountToDead);
    }

    // ------------------------------------------------------------------
    // Admin (pause/caps/registry; bucket withdrawal above)
    // ------------------------------------------------------------------

    function setDepositsPaused(bool paused) external onlyOwner {
        depositsPaused = paused;
        emit DepositsPaused(paused);
    }

    function setDepositCaps(uint256 maxDepositPerTx_, uint256 maxBnbNoteOutstanding_) external onlyOwner {
        maxDepositPerTx = maxDepositPerTx_;
        maxBnbNoteOutstanding = maxBnbNoteOutstanding_;
        emit DepositCapsUpdated(maxDepositPerTx_, maxBnbNoteOutstanding_);
    }

    function setTokenCap(address token, uint256 cap) external onlyOwner {
        tokenCap[token] = cap;
        emit TokenCapUpdated(token, cap);
    }

    function setTokenBlocked(address token, bool blocked) external onlyOwner {
        tokenBlocked[token] = blocked;
        emit TokenBlockedUpdated(token, blocked);
    }

    function setBuybackToken(address token) external onlyOwner {
        buybackToken = token;
        emit BuybackTokenUpdated(token);
    }

    // ------------------------------------------------------------------
    // Merkle tree + proof verification (same construction as phase3)
    // ------------------------------------------------------------------


    function _pushRoot(uint256 root) internal {
        uint256 old = rootHistory[rootHistoryIndex];
        if (old != 0 && old != root) knownRoot[old] = false;
        rootHistory[rootHistoryIndex] = root;
        rootHistoryIndex = (rootHistoryIndex + 1) % ROOT_HISTORY_SIZE;
        knownRoot[root] = true;
        currentRoot = root;
    }

    function _insert(uint256 leaf) internal returns (uint256 index) {
        index = nextIndex;
        if (index >= (1 << DEPTH)) revert TreeFull();
        uint256 cur = leaf;
        uint256 idx = index;
        for (uint256 i = 0; i < DEPTH; i++) {
            if (idx % 2 == 0) {
                filledSubtrees[i] = cur;
                cur = Poseidon2.merkleHash(cur, zeros[i]);
            } else {
                cur = Poseidon2.merkleHash(filledSubtrees[i], cur);
            }
            idx /= 2;
        }
        nextIndex = index + 1;
        _pushRoot(cur);
    }


    /// @dev Insert two consecutive leaves with one merged path walk
    /// (same construction as phase3 PoolBase._insertPair).
    function _insertPair(uint256 leafA, uint256 leafB) internal returns (uint256 indexA, uint256 indexB) {
        indexA = nextIndex;
        indexB = indexA + 1;
        if (indexB >= (1 << DEPTH)) revert TreeFull();
        uint256 curA = leafA;
        uint256 curB = leafB;
        uint256 idxA = indexA;
        uint256 idxB = indexB;
        bool merged = false;
        uint256 cur;
        uint256 idx;
        for (uint256 i = 0; i < DEPTH; i++) {
            if (!merged) {
                if (idxB == idxA + 1 && idxA % 2 == 0) {
                    filledSubtrees[i] = curA;
                    cur = Poseidon2.merkleHash(curA, curB);
                    idx = idxA / 2;
                    merged = true;
                    continue;
                }
                if (idxA % 2 == 0) {
                    filledSubtrees[i] = curA;
                    curA = Poseidon2.merkleHash(curA, zeros[i]);
                } else {
                    curA = Poseidon2.merkleHash(filledSubtrees[i], curA);
                }
                if (idxB % 2 == 0) {
                    filledSubtrees[i] = curB;
                    curB = Poseidon2.merkleHash(curB, zeros[i]);
                } else {
                    curB = Poseidon2.merkleHash(filledSubtrees[i], curB);
                }
                idxA /= 2;
                idxB /= 2;
            } else {
                if (idx % 2 == 0) {
                    filledSubtrees[i] = cur;
                    cur = Poseidon2.merkleHash(cur, zeros[i]);
                } else {
                    cur = Poseidon2.merkleHash(filledSubtrees[i], cur);
                }
                idx /= 2;
            }
        }
        require(merged, "pair merge");
        nextIndex = indexB + 1;
        _pushRoot(cur);
    }

    /// @dev Proof + public signals must be the first arguments of the
    /// calling function so they sit contiguously in calldata.
    function _verifyCalldata(address verifier, bytes4 selector, uint256 wordCount) internal view returns (bool ok) {
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, selector)
            calldatacopy(add(ptr, 4), 4, mul(wordCount, 32))
            let success := staticcall(gas(), verifier, ptr, add(4, mul(wordCount, 32)), ptr, 32)
            ok := and(success, eq(mload(ptr), 1))
            mstore(0x40, add(ptr, add(64, mul(wordCount, 32))))
        }
    }

    function _verifySpend(uint256[16] calldata, uint256[10] calldata) internal view returns (bool) {
        return _verifyCalldata(address(verifierSpend), IVerifierSpendMulti.verifyProof.selector, 26);
    }

    function _verifyWithdraw(uint256[16] calldata, uint256[6] calldata) internal view returns (bool) {
        return _verifyCalldata(address(verifierWithdraw), IVerifierWithdrawMulti.verifyProof.selector, 22);
    }
}
