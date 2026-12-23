// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./IShieldAdapter.sol";

interface IShieldDeposit {
    function deposit(uint256 ownerId, uint256 blinding) external payable returns (uint256);
}

interface IPancakeV2Router {
    function addLiquidityETH(
        address token, uint256 amountTokenDesired, uint256 amountTokenMin,
        uint256 amountETHMin, address to, uint256 deadline
    ) external payable returns (uint256 amountToken, uint256 amountETH, uint256 liquidity);
    function factory() external view returns (address);
    function WETH() external view returns (address);
    function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) external returns (uint256 amountA, uint256 amountB, uint256 liquidity);
    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external payable returns (uint256[] memory amounts);
    function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external returns (uint256[] memory amounts);
    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external returns (uint256[] memory amounts);
}

interface IPancakeFactory {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
}

/// Read by LaunchToken's constructor from the curve that is deploying it.
interface ILaunchpadPending {
    function pendingMechanism() external view returns (
        uint16 buyTaxBps, uint16 sellTaxBps, address vault, address shield
    );
}

/// Deployment factories. LaunchpadCurve must not embed the LaunchToken
/// / TaxVault creation code (EIP-170 size limit), so both are deployed
/// through these thin factories, deployed once before the curve.
interface ILaunchTokenFactory {
    function create(bytes32 salt, string memory name, string memory symbol, address curve)
        external returns (address token);
    function predict(bytes32 salt, string memory name, string memory symbol, address curve)
        external view returns (address token);
}

interface ITaxVaultFactory {
    function create(bytes32 salt, address curve) external returns (address vault);
    function predict(bytes32 salt, address curve) external view returns (address vault);
}

/// Curve entry points reserved for a token's TaxVault.
interface ILaunchpadTax {
    function sellTaxTokens(address token, uint256 amount) external returns (uint256 baseOut);
    function taxBuy(address token) external payable returns (uint256 tokensOut);
    function isGraduated(address token) external view returns (bool);
    function curveBaseAsset(address token) external view returns (address);
}

/// @notice Zero-permission launch token: fixed 1B supply, no owner, no
/// mint/pause/blacklist. Whole supply minted to the launchpad curve.
/// The creator may fix a buy/sell tax at creation (each 0-10%, immutable,
/// zero-permission: nobody can change it afterwards). Tax is taken in
/// tokens into the token's TaxVault:
/// - inner-curve trades: the curve adapter deducts it explicitly (see
///   LaunchpadCurve), so it cannot be bypassed in either trade mode;
/// - after graduation: pair transfers are taxed here (from == pair is a
///   buy, to == pair is a sell).
/// Tax-exempt addresses: the curve, the vault, DEAD, the shield (privacy
/// pool) and the pair itself. Ordinary wallet-to-wallet transfers are
/// never taxed.
///
/// Why the constructor reads the mechanism from the curve instead of
/// taking buyTax/sellTax/vault as constructor arguments: predictToken()
/// only carries mechanismHash (the hash of the 9 mechanism fields), so
/// the CREATE2 init-code hash must not depend on the individual tax
/// values or on the vault address. The curve therefore parks the
/// mechanism in a pending slot for the duration of the launch
/// transaction, the constructor pulls buyTax/sellTax/vault/shield from
/// it and freezes them as immutables, and the slot is cleared in the
/// same transaction. There is no setter: after deployment the tax
/// configuration cannot change. The only post-deploy write is setPair,
/// callable once by the curve at graduation. Deploying LaunchToken
/// outside a curve launch reverts (no pending mechanism).
///
/// Balances are checkpointed per block (balanceAt) so TaxVault dividend
/// epochs can snapshot holders and a flash buy after an epoch earns
/// nothing from it.
contract LaunchToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public constant totalSupply = 1_000_000_000 ether;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    uint16 public immutable buyTaxBps;
    uint16 public immutable sellTaxBps;
    address public immutable vault; // address(0) for no-tax tokens
    address public immutable curve;
    address public immutable shield;
    /// Pancake pair, written once by the curve at graduation.
    address public pair;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event PairSet(address indexed pair);

    struct Checkpoint {
        uint256 blockNumber;
        uint256 balance;
    }
    mapping(address => Checkpoint[]) private _checkpoints;

    constructor(string memory name_, string memory symbol_, address curve_) {
        name = name_;
        symbol = symbol_;
        curve = curve_;
        (uint16 buyTax_, uint16 sellTax_, address vault_, address shield_) =
            ILaunchpadPending(curve_).pendingMechanism();
        buyTaxBps = buyTax_;
        sellTaxBps = sellTax_;
        vault = vault_;
        shield = shield_;
        balanceOf[curve_] = totalSupply;
        _checkpoint(curve_);
        emit Transfer(address(0), curve_, totalSupply);
    }

    /// One-time, curve-only, at graduation.
    function setPair(address pair_) external {
        require(msg.sender == curve, "only curve");
        require(pair == address(0) && pair_ != address(0), "pair set");
        pair = pair_;
        emit PairSet(pair_);
    }

    function isTaxExempt(address account) public view returns (bool) {
        return account == curve || account == vault || account == DEAD
            || account == shield || account == pair;
    }

    /// Balance at the end of `blockNumber` (0 if the account had no
    /// checkpoint at or before it).
    function balanceAt(address account, uint256 blockNumber) public view returns (uint256) {
        Checkpoint[] storage cps = _checkpoints[account];
        uint256 len = cps.length;
        if (len == 0 || cps[0].blockNumber > blockNumber) return 0;
        uint256 lo = 0;
        uint256 hi = len - 1;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (cps[mid].blockNumber <= blockNumber) lo = mid;
            else hi = mid - 1;
        }
        return cps[lo].balance;
    }

    function checkpointCount(address account) external view returns (uint256) {
        return _checkpoints[account].length;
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
        uint256 tax = 0;
        if (pair != address(0) && vault != address(0)) {
            if (from == pair && !isTaxExempt(to)) {
                tax = (amount * buyTaxBps) / 10_000;
            } else if (to == pair && !isTaxExempt(from)) {
                tax = (amount * sellTaxBps) / 10_000;
            }
        }
        balanceOf[to] += amount - tax;
        if (tax > 0) balanceOf[vault] += tax;
        _checkpoint(from);
        if (to != from) _checkpoint(to);
        if (tax > 0) _checkpoint(vault);
        emit Transfer(from, to, amount - tax);
        if (tax > 0) emit Transfer(from, vault, tax);
    }

    function _checkpoint(address account) internal {
        Checkpoint[] storage cps = _checkpoints[account];
        uint256 len = cps.length;
        if (len > 0 && cps[len - 1].blockNumber == block.number) {
            cps[len - 1].balance = balanceOf[account];
        } else {
            cps.push(Checkpoint(block.number, balanceOf[account]));
        }
    }
}

/// @notice Per-token tax vault (one per taxed token, deployed by the
/// curve at creation; no-tax tokens have vault == address(0) and no
/// TaxVault exists). Accumulates tax tokens and, when anyone calls
/// processTax, sells them for BNB and splits the proceeds by the
/// creator-fixed allocation: dividends / buyback-burn / marketing /
/// liquidity. There is no owner and no withdrawal function: marketing
/// is paid by rule, everything else is earmarked below.
///
/// Dividends: each processTax with a dividend share creates an epoch
/// snapshotted at the previous block (so a same-block flash buy earns
/// nothing). eligibleSupply = total supply minus tax-exempt balances at
/// the snapshot; the shield's (privacy pool) share of that is carved
/// out into privacyDividendAccrued and never enters public claims.
/// Public holders claim pro-rata by snapshot balance, only if that
/// balance met dividendMinHold; the below-threshold share stays in the
/// vault unclaimed (it is not redistributed). The privacy share is
/// released only through releasePrivacyDividends, callable only by the
/// shield address: that is an accounting interface -- the shield
/// deposits it as a privacy note (BNB) or receives the USDT, and
/// splitting it among unnamed holders is done by the custody ledger /
/// a future ZK share proof, not by this contract.
///
/// Liquidity share accumulates as BNB (liquidityBnbAccrued) and is
/// paired only after graduation via addLiquidityFromTax (half buys the
/// token, half pairs with it, LP to DEAD; any router refund stays
/// earmarked). Token leftovers from addLiquidity stay in the vault and
/// are sold by the next processTax like tax tokens.
contract TaxVault {
    uint256 public constant FIELD_R =
        52435875175126190479447740508185965837690552500527637822603658699938581184513;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    address public immutable curve;
    bool public initialized;
    address public token;
    address public shield;
    address public pancakeRouter;
    address public usdt;
    uint16 public allocDividendBps;
    uint16 public allocBuybackBps;
    uint16 public allocMarketingBps;
    uint16 public allocLiquidityBps;
    uint8 public dividendAsset; // 0 = BNB, 1 = USDT
    uint256 public dividendMinHold;
    address public marketingWallet; // address(0) = privacy note to creator
    uint256 public creatorOwnerId;
    uint256 public creatorFeeBlinding;
    uint256 public marketingFlushCount;

    uint256 public liquidityBnbAccrued;
    uint256 public privacyDividendAccrued; // in dividend asset units
    uint256 public totalDividendsPaid; // public claims + privacy releases

    struct DividendEpoch {
        uint256 snapshotBlock;
        uint256 amount; // total dividend asset for the epoch
        uint256 publicAmount; // claimable by public holders
        uint256 privacyAmount; // carved out to privacyDividendAccrued
        uint256 publicEligibleSupply; // eligible supply excluding shield
        uint8 asset;
    }
    DividendEpoch[] public epochs;
    mapping(address => uint256) public nextEpochToClaim;

    uint256 private _lock = 1;

    event TaxProcessed(
        address indexed token, uint256 taxTokens, uint256 bnbProceeds,
        uint256 dividendBnb, uint256 buybackBnb, uint256 marketingBnb, uint256 liquidityBnb
    );
    event DividendEpochCreated(
        uint256 indexed epochId, uint256 snapshotBlock, uint256 amount,
        uint256 publicAmount, uint256 privacyAmount, uint256 publicEligibleSupply, uint8 asset
    );
    event DividendsClaimed(address indexed holder, uint256 amount, uint8 asset);
    event PrivacyDividendsReleased(uint256 amount, uint256 ownerId, uint8 asset);
    event BuybackBurned(uint256 bnbSpent, uint256 tokensBurned);
    event MarketingPaid(address indexed wallet, uint256 bnbAmount, bool privacyNote);
    event LiquidityAdded(uint256 bnbSpent, uint256 tokensUsed, uint256 liquidity);

    error NotInitialized();
    error AlreadyInitialized();
    error OnlyCurve();
    error OnlyShield();
    error BadParams();
    error Slippage(uint256 out, uint256 minOut);
    error TransferFailed();
    error Reentrant();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address curve_) {
        curve = curve_;
    }

    /// Called once by the curve in the launch transaction, after the
    /// token exists. Configuration is immutable afterwards.
    function initialize(
        address token_, address shield_, address pancakeRouter_, address usdt_,
        uint16 allocDividendBps_, uint16 allocBuybackBps_,
        uint16 allocMarketingBps_, uint16 allocLiquidityBps_,
        uint8 dividendAsset_, uint256 dividendMinHold_, address marketingWallet_,
        uint256 creatorOwnerId_, uint256 creatorFeeBlinding_
    ) external {
        if (msg.sender != curve) revert OnlyCurve();
        if (initialized) revert AlreadyInitialized();
        initialized = true;
        token = token_;
        shield = shield_;
        pancakeRouter = pancakeRouter_;
        usdt = usdt_;
        allocDividendBps = allocDividendBps_;
        allocBuybackBps = allocBuybackBps_;
        allocMarketingBps = allocMarketingBps_;
        allocLiquidityBps = allocLiquidityBps_;
        dividendAsset = dividendAsset_;
        dividendMinHold = dividendMinHold_;
        marketingWallet = marketingWallet_;
        creatorOwnerId = creatorOwnerId_;
        creatorFeeBlinding = creatorFeeBlinding_;
    }

    function epochCount() external view returns (uint256) {
        return epochs.length;
    }

    function getEpoch(uint256 epochId) external view returns (DividendEpoch memory) {
        return epochs[epochId];
    }

    /// Sell all accumulated tax tokens for BNB and split by allocation.
    /// Anyone may call. minSellOut = minimum BNB from the tax sale,
    /// minBuybackOut = minimum tokens the buyback must burn; both are
    /// enforced inside the same transaction so a sandwiched call
    /// reverts whole instead of executing at a bad price. (The USDT
    /// dividend swap and the liquidity token buy have no min-out
    /// parameter; they are small relative to the sale.)
    function processTax(uint256 minSellOut, uint256 minBuybackOut)
        external nonReentrant returns (uint256 bnbProceeds)
    {
        if (!initialized) revert NotInitialized();
        uint256 taxTokens = LaunchToken(token).balanceOf(address(this));
        if (taxTokens == 0) return 0;
        bool graduated = ILaunchpadTax(curve).isGraduated(token);
        address base = ILaunchpadTax(curve).curveBaseAsset(token);
        uint256 balBefore = address(this).balance;
        if (!graduated) {
            // Inner stage: sell back into the curve, tax- and fee-free,
            // sold/raised move with it. Stock base pays out in base,
            // swapped to BNB here.
            LaunchToken(token).approve(curve, taxTokens);
            uint256 baseOut = ILaunchpadTax(curve).sellTaxTokens(token, taxTokens);
            LaunchToken(token).approve(curve, 0);
            if (base != address(0) && baseOut > 0) {
                _swapTokensForBnb(base, baseOut, 0);
            }
        } else {
            // External stage: the vault is tax-exempt, so the pair
            // receives the full input and the plain V2 swap is exact.
            LaunchToken(token).approve(pancakeRouter, taxTokens);
            address weth = IPancakeV2Router(pancakeRouter).WETH();
            address[] memory path;
            if (base == address(0)) {
                path = new address[](2);
                path[0] = token;
                path[1] = weth;
            } else {
                path = new address[](3);
                path[0] = token;
                path[1] = base;
                path[2] = weth;
            }
            IPancakeV2Router(pancakeRouter).swapExactTokensForETH(
                taxTokens, minSellOut, path, address(this), block.timestamp + 600
            );
            LaunchToken(token).approve(pancakeRouter, 0);
        }
        bnbProceeds = address(this).balance - balBefore;
        if (bnbProceeds < minSellOut) revert Slippage(bnbProceeds, minSellOut);
        if (bnbProceeds == 0) return 0;

        uint256 dividendBnb = (bnbProceeds * allocDividendBps) / 10_000;
        uint256 buybackBnb = (bnbProceeds * allocBuybackBps) / 10_000;
        uint256 marketingBnb = (bnbProceeds * allocMarketingBps) / 10_000;
        uint256 liquidityBnb = bnbProceeds - dividendBnb - buybackBnb - marketingBnb;
        if (allocLiquidityBps == 0 && liquidityBnb > 0) {
            // Rounding dust goes to the first non-zero bucket instead of
            // being earmarked for a liquidity share that does not exist.
            if (allocDividendBps > 0) dividendBnb += liquidityBnb;
            else if (allocBuybackBps > 0) buybackBnb += liquidityBnb;
            else marketingBnb += liquidityBnb;
            liquidityBnb = 0;
        }

        if (dividendBnb > 0) _createDividendEpoch(dividendBnb, graduated);
        if (buybackBnb > 0) _buybackBurn(buybackBnb, minBuybackOut, graduated, base);
        if (marketingBnb > 0) _payMarketing(marketingBnb);
        if (liquidityBnb > 0) liquidityBnbAccrued += liquidityBnb;
        emit TaxProcessed(token, taxTokens, bnbProceeds,
            dividendBnb, buybackBnb, marketingBnb, liquidityBnb);
    }

    function _createDividendEpoch(uint256 dividendBnb, bool /*graduated*/) internal {
        uint256 amount = dividendBnb;
        if (dividendAsset == 1) {
            // Swap the dividend share into USDT; epoch amount is what
            // actually arrived.
            uint256 before = LaunchToken(usdt).balanceOf(address(this));
            address[] memory path = new address[](2);
            path[0] = IPancakeV2Router(pancakeRouter).WETH();
            path[1] = usdt;
            IPancakeV2Router(pancakeRouter).swapExactETHForTokens{value: dividendBnb}(
                0, path, address(this), block.timestamp + 600
            );
            amount = LaunchToken(usdt).balanceOf(address(this)) - before;
            if (amount == 0) revert TransferFailed();
        }
        // Snapshot the previous block: balances as of the end of last
        // block, so buying in this block (flash or otherwise) earns
        // nothing from this epoch.
        uint256 snapshotBlock = block.number > 0 ? block.number - 1 : 0;
        LaunchToken t = LaunchToken(token);
        uint256 shieldBal = t.balanceAt(shield, snapshotBlock);
        uint256 exemptBal = t.balanceAt(curve, snapshotBlock)
            + t.balanceAt(address(this), snapshotBlock)
            + t.balanceAt(DEAD, snapshotBlock)
            + (t.pair() == address(0) ? 0 : t.balanceAt(t.pair(), snapshotBlock));
        uint256 publicEligible = t.totalSupply() - exemptBal - shieldBal;
        uint256 totalEligible = publicEligible + shieldBal;
        uint256 privacyAmount = totalEligible == 0
            ? 0
            : (amount * shieldBal) / totalEligible;
        uint256 publicAmount = amount - privacyAmount;
        privacyDividendAccrued += privacyAmount;
        uint256 epochId = epochs.length;
        epochs.push(DividendEpoch(
            snapshotBlock, amount, publicAmount, privacyAmount,
            publicEligible, dividendAsset
        ));
        emit DividendEpochCreated(epochId, snapshotBlock, amount,
            publicAmount, privacyAmount, publicEligible, dividendAsset);
    }

    function _buybackBurn(
        uint256 buybackBnb, uint256 minBuybackOut, bool graduated, address base
    ) internal {
        uint256 burned;
        if (!graduated) {
            // Inner stage: curve taxBuy is tax- and fee-free and sends
            // the tokens straight to DEAD (crossing graduation spends
            // the excess on Pancake, also to DEAD).
            burned = ILaunchpadTax(curve).taxBuy{value: buybackBnb}(token);
        } else {
            uint256 deadBefore = LaunchToken(token).balanceOf(DEAD);
            address weth = IPancakeV2Router(pancakeRouter).WETH();
            address[] memory path;
            if (base == address(0)) {
                path = new address[](2);
                path[0] = weth;
                path[1] = token;
            } else {
                path = new address[](3);
                path[0] = weth;
                path[1] = base;
                path[2] = token;
            }
            IPancakeV2Router(pancakeRouter).swapExactETHForTokens{value: buybackBnb}(
                minBuybackOut, path, DEAD, block.timestamp + 600
            );
            burned = LaunchToken(token).balanceOf(DEAD) - deadBefore;
        }
        if (burned < minBuybackOut) revert Slippage(burned, minBuybackOut);
        emit BuybackBurned(buybackBnb, burned);
    }

    function _payMarketing(uint256 marketingBnb) internal {
        if (marketingWallet != address(0)) {
            (bool ok,) = marketingWallet.call{value: marketingBnb}("");
            if (!ok) revert TransferFailed();
            emit MarketingPaid(marketingWallet, marketingBnb, false);
        } else {
            // No public marketing wallet: the creator receives it as a
            // privacy BNB note. Blinding derivation is domain-separated
            // from creator-fee/rebate flushes (which share their own
            // counter on the curve) so commitments never collide; the
            // creator client re-derives with the marketing counter.
            uint256 blinding = uint256(keccak256(abi.encode(
                creatorFeeBlinding, "UNNAMED_MARKETING", marketingFlushCount++
            ))) % FIELD_R;
            IShieldDeposit(shield).deposit{value: marketingBnb}(creatorOwnerId, blinding);
            emit MarketingPaid(address(0), marketingBnb, true);
        }
    }

    /// Claim all unclaimed public dividend epochs. Iterates from the
    /// caller's last claimed epoch; very old unclaimed histories cost
    /// more gas (claim regularly). Pays in the dividend asset.
    function claimDividends() external nonReentrant returns (uint256 amount) {
        if (!initialized) revert NotInitialized();
        uint256 start = nextEpochToClaim[msg.sender];
        uint256 end = epochs.length;
        LaunchToken t = LaunchToken(token);
        for (uint256 i = start; i < end; i++) {
            DividendEpoch storage e = epochs[i];
            if (e.publicEligibleSupply == 0 || e.publicAmount == 0) continue;
            uint256 bal = t.balanceAt(msg.sender, e.snapshotBlock);
            if (bal == 0 || bal < dividendMinHold) continue;
            amount += (e.publicAmount * bal) / e.publicEligibleSupply;
        }
        nextEpochToClaim[msg.sender] = end;
        if (amount == 0) return 0;
        totalDividendsPaid += amount;
        if (dividendAsset == 0) {
            (bool ok,) = msg.sender.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            require(LaunchToken(usdt).transfer(msg.sender, amount), "usdt transfer");
        }
        emit DividendsClaimed(msg.sender, amount, dividendAsset);
    }

    /// Release part of the privacy-pool dividend share. Only the shield
    /// may call: BNB is deposited as a privacy note for
    /// (ownerId, blinding); USDT is transferred to the shield, which
    /// credits its note ledger. This is an accounting interface only --
    /// per-holder splitting inside the pool is the custody ledger's /
    /// a future ZK share proof's job, not this contract's.
    function releasePrivacyDividends(uint256 amount, uint256 ownerId, uint256 blinding)
        external nonReentrant
    {
        if (!initialized) revert NotInitialized();
        if (msg.sender != shield) revert OnlyShield();
        if (amount == 0 || amount > privacyDividendAccrued) revert BadParams();
        privacyDividendAccrued -= amount;
        totalDividendsPaid += amount;
        if (dividendAsset == 0) {
            IShieldDeposit(shield).deposit{value: amount}(ownerId, blinding);
        } else {
            require(LaunchToken(usdt).transfer(shield, amount), "usdt transfer");
        }
        emit PrivacyDividendsReleased(amount, ownerId, dividendAsset);
    }

    /// Pair the accumulated liquidity BNB after graduation: half buys
    /// the token, half pairs with it, LP goes to DEAD. Router refunds
    /// stay earmarked in liquidityBnbAccrued. minToken/minEth are the
    /// addLiquidity minimums (minEth is the base-asset minimum for
    /// stock-base tokens).
    function addLiquidityFromTax(uint256 minToken, uint256 minEth)
        external nonReentrant returns (uint256 liquidity)
    {
        if (!initialized) revert NotInitialized();
        if (!ILaunchpadTax(curve).isGraduated(token)) revert BadParams();
        uint256 accrued = liquidityBnbAccrued;
        if (accrued == 0) return 0;
        address base = ILaunchpadTax(curve).curveBaseAsset(token);
        uint256 balBefore = address(this).balance;
        uint256 half = accrued / 2;
        uint256 otherHalf = accrued - half;
        uint256 usedToken;
        if (base == address(0)) {
            uint256 tokenGained = _swapBnbForToken(half);
            LaunchToken(token).approve(pancakeRouter, tokenGained);
            (usedToken,, liquidity) = IPancakeV2Router(pancakeRouter).addLiquidityETH{value: otherHalf}(
                token, tokenGained, minToken, minEth, DEAD, block.timestamp + 600
            );
            LaunchToken(token).approve(pancakeRouter, 0);
        } else {
            uint256 baseForPair = _swapBnbForAsset(base, half);
            uint256 baseMid = _swapBnbForAsset(base, otherHalf);
            uint256 tokenGained = _swapAssetForToken(base, baseMid);
            LaunchToken(token).approve(pancakeRouter, tokenGained);
            LaunchToken(base).approve(pancakeRouter, baseForPair);
            (usedToken,, liquidity) = IPancakeV2Router(pancakeRouter).addLiquidity(
                token, base, tokenGained, baseForPair, minToken, minEth, DEAD, block.timestamp + 600
            );
            LaunchToken(token).approve(pancakeRouter, 0);
            LaunchToken(base).approve(pancakeRouter, 0);
        }
        uint256 spent = balBefore - address(this).balance;
        liquidityBnbAccrued = accrued > spent ? accrued - spent : 0;
        emit LiquidityAdded(spent, usedToken, liquidity);
    }

    function _swapTokensForBnb(address asset, uint256 amountIn, uint256 minOut)
        internal returns (uint256 bnbOut)
    {
        address[] memory path = new address[](2);
        path[0] = asset;
        path[1] = IPancakeV2Router(pancakeRouter).WETH();
        LaunchToken(asset).approve(pancakeRouter, amountIn);
        uint256 balBefore = address(this).balance;
        IPancakeV2Router(pancakeRouter).swapExactTokensForETH(
            amountIn, minOut, path, address(this), block.timestamp + 600
        );
        LaunchToken(asset).approve(pancakeRouter, 0);
        bnbOut = address(this).balance - balBefore;
    }

    function _swapBnbForAsset(address asset, uint256 bnbIn) internal returns (uint256 received) {
        address[] memory path = new address[](2);
        path[0] = IPancakeV2Router(pancakeRouter).WETH();
        path[1] = asset;
        uint256 before = LaunchToken(asset).balanceOf(address(this));
        IPancakeV2Router(pancakeRouter).swapExactETHForTokens{value: bnbIn}(
            0, path, address(this), block.timestamp + 600
        );
        received = LaunchToken(asset).balanceOf(address(this)) - before;
    }

    function _swapBnbForToken(uint256 bnbIn) internal returns (uint256 received) {
        return _swapBnbForAsset(token, bnbIn);
    }

    function _swapAssetForToken(address asset, uint256 amountIn) internal returns (uint256 received) {
        address[] memory path = new address[](2);
        path[0] = asset;
        path[1] = token;
        LaunchToken(asset).approve(pancakeRouter, amountIn);
        uint256 before = LaunchToken(token).balanceOf(address(this));
        IPancakeV2Router(pancakeRouter).swapExactTokensForTokens(
            amountIn, 0, path, address(this), block.timestamp + 600
        );
        LaunchToken(asset).approve(pancakeRouter, 0);
        received = LaunchToken(token).balanceOf(address(this)) - before;
    }

    receive() external payable {}
}

/// Deploys LaunchTokens via CREATE2. Permissionless but harmless:
/// the token constructor reads the pending mechanism from the named
/// curve and reverts unless that curve is mid-launch, so nobody can
/// pre-deploy (squat) a token at its predicted address.
contract LaunchTokenFactory is ILaunchTokenFactory {
    function create(bytes32 salt, string memory name, string memory symbol, address curve)
        external returns (address token)
    {
        token = address(new LaunchToken{salt: salt}(name, symbol, curve));
    }

    function predict(bytes32 salt, string memory name, string memory symbol, address curve)
        external view returns (address token)
    {
        bytes32 hash = keccak256(abi.encodePacked(
            bytes1(0xff), address(this), salt,
            keccak256(abi.encodePacked(
                type(LaunchToken).creationCode, abi.encode(name, symbol, curve)
            ))
        ));
        token = address(uint160(uint256(hash)));
    }
}

/// Deploys TaxVaults via CREATE2. If the vault already exists at the
/// predicted address (anyone may pre-deploy the identical vault), it
/// is returned as-is: only the curve can initialize it, so a
/// pre-deployed vault cannot be configured by anyone else and does
/// not block the launch.
contract TaxVaultFactory is ITaxVaultFactory {
    function create(bytes32 salt, address curve) external returns (address vault) {
        vault = this.predict(salt, curve);
        if (vault.code.length > 0) return vault;
        vault = address(new TaxVault{salt: salt}(curve));
    }

    function predict(bytes32 salt, address curve) external view returns (address vault) {
        bytes32 hash = keccak256(abi.encodePacked(
            bytes1(0xff), address(this), salt,
            keccak256(abi.encodePacked(
                type(TaxVault).creationCode, abi.encode(curve)
            ))
        ));
        vault = address(uint160(uint256(hash)));
    }
}

/// @notice UNNAMED own privacy launchpad curve (own-curve route, isolated
/// from the flap-presale route). Registered as a ShieldRouter channel.
/// Creation is free and broadcast by the relayer; the creator then
/// first-buys with shielded BNB, so creator and holders stay unnamed
/// (positions are privacy notes). Price, reserves, single-trade amount
/// and time are public; amounts are NOT hidden.
///
/// Allocation: 80% (800M) sold on the internal curve, 20% (200M) reserved
/// and paired with the raised base asset into Pancake at graduation;
/// LP goes to DEAD (locked forever).
///
/// Graduation tiers (BNB base): the creator picks one of two tiers at
/// creation via baseTarget -- tierLowTarget or tierHighTarget (production
/// 4 BNB or 8 BNB; there is no 16 BNB tier on this curve). Any other
/// baseTarget (including 0) reverts. The chosen tier is bound into the
/// CREATE2 salt (baseTarget is a salt field), so the two tiers predict
/// different token addresses for otherwise identical params. Stock-base
/// curves keep their own explicit baseTarget as before.
///
/// Fees (internal curve stage ONLY, fixed total 1% = protocol 0.7
/// percentage points + creator 0.3 percentage points; no launchpad fee
/// on external trades after graduation, and the external excess of an
/// over-buy that crosses graduation is not charged either):
/// - Public direct (publicBuy/publicSell): split atomically. Protocol
///   0.7% of gross is paid in BNB split ops 0.3 / relayer 0.1 /
///   buyback-burn-UNN 0.3 (percentage points; no referral share on
///   this curve) to the immutable opsRecipient / relayerRecipient /
///   buybackRecipient. Creator 0.3% accrues per token to the bound
///   creator address and is claimed by that address only via
///   claimCreatorFees (BNB paid directly; stock base paid in base).
///   Sell protocol fee is 0.7% of the gross curve proceeds
///   (BNB-equivalent for stock base).
/// - Unnamed via the privacy pool (swap(), the ShieldRouter channel):
///   ShieldRouter already took its fixed 1% (TRADE_FEE_BPS=100, no
///   per-channel rate) into its buckets 50% buyback-burn / 10% relayer
///   / 40% operations. The adapter therefore puts the full net into
///   the curve (buy) and returns the full gross to the router (sell) --
///   nothing more is deducted here. The creator's 0.3% is accrued as
///   creatorRebatePending (buy: net*30/9900; sell: gross*30/10000;
///   stock base: on the BNB gross) and settled by the protocol out of
///   the operations bucket: a keeper funds it earmarked via
///   fundCreatorRebates (keeper funds earmarked out of the operations
///   bucket) and the creator claims min(pending, funded) together
///   with any public-mode fees via claimCreatorFees, BNB direct to
///   the bound creator address. Reconciliation per 1% taken by the
///   router (buckets 0.5 buyback / 0.1 relayer / 0.4 operations):
///   0.3 returns to the creator out of operations, leaving protocol
///   net 0.7 = 0.5 buyback + 0.1 relayer + 0.1 operations. To land
///   the public-mode split (ops 0.3 / relayer 0.1 / buyback 0.3) the
///   protocol keeper periodically rebalances 0.2 from the buyback
///   bucket to operations; the router has no per-channel rate, so
///   this rebalance is operational, documented, not atomic.
///
/// Token mechanism (creator-fixed at creation, immutable, zero
/// permission): optional buy/sell tax (each 0-10%) allocated to
/// dividends / buyback-burn / marketing / liquidity, handled by the
/// token's TaxVault. Inner-curve trades deduct the tax in this adapter
/// (buy: gross tokens out minus buy tax to the vault, sold counts the
/// gross; sell: sell tax to the vault first, the remainder enters the
/// curve) in BOTH modes, so the privacy pool cannot bypass it; the
/// external excess of a crossing over-buy is taxed by the pair
/// transfer itself. Tax-exempt subjects (vault buyback/tax sale via
/// taxBuy/sellTaxTokens) are never double-taxed.
///
/// Over-buy: a buy that crosses the graduation target fills the curve
/// exactly, graduates, and spends the excess on Pancake in the same
/// transaction, delivering curve + external tokens together. The excess
/// is never refunded as loose BNB (the ShieldRouter measures only the
/// token balance delta, so a BNB refund would strand in the router and
/// the buyer would lose it) and never kept by the curve.
contract LaunchpadCurve is IShieldAdapter {
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether;
    uint256 public constant CURVE_SUPPLY = 800_000_000 ether; // 80%
    uint256 public constant RESERVE_SUPPLY = 200_000_000 ether; // 20%
    uint256 public constant CREATOR_BPS = 30; // 0.3 percentage points
    uint256 public constant PROTOCOL_BPS = 70; // 0.7 percentage points
    uint256 public constant OPS_BPS = 30; // of gross: operations 0.3
    uint256 public constant RELAYER_BPS = 10; // of gross: relayer 0.1
    uint256 public constant BUYBACK_BPS = 30; // of gross: buyback-burn UNN 0.3
    uint256 public constant MAX_TAX_BPS = 1000; // 10% buy/sell tax cap
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant FIELD_R =
        52435875175126190479447740508185965837690552500527637822603658699938581184513;
    uint256 public constant MAX_BASE_TARGET = 1e36;

    // Virtual reserves keep flap's BNB-pair bonding-curve shape
    // (user decision 2026-12-22: "一样吧 / 照抄就行"), scaled linearly
    // to the chosen graduation tier (user decision 2026-12-23: creator
    // picks 4 BNB or 8 BNB, replacing the old single 16 BNB tier).
    // flap's own params at its 16 BNB target: r = 6.14 BNB virtual
    // quote reserve, h = 107,036,752 virtual token reserve,
    // K = 6,797,205,657.28. In this contract's form
    // (x = vBase + raised, y = vToken - sold, constant product):
    //   vToken = 1,000,000,000 + h = 1,107,036,752 tokens (both tiers)
    //   vBase  = target * 614 / 1600
    //            (= 1.535 BNB at the 4 BNB tier, 3.07 BNB at the 8 BNB
    //            tier; stock-base targets scale proportionally too)
    // Opening market cap scales with the tier: ~1.39 BNB (4 BNB tier)
    // or ~2.77 BNB (8 BNB tier). Selling the full 800M curve supply
    // raises ~= the tier target, so graduation triggers on
    // raised >= target with sold capped at 800M.
    // Curve-end market cap is ~18.0 BNB (4 BNB tier) / ~36.1 BNB
    // (8 BNB tier) while the external Pancake pool opens at
    // target / 200M = 20 / 40 BNB market cap: an ~11% step up at
    // graduation on either tier. That step is flap's own curve shape,
    // kept as-is on purpose; do not "smooth" it.
    uint256 public constant V_TOKEN = 1_107_036_752 ether;
    /// The two BNB graduation tiers the creator chooses between at
    /// creation (production: 4 ether / 8 ether). Immutable; a test
    /// deployment may scale both down proportionally.
    uint256 public immutable tierLowTarget;
    uint256 public immutable tierHighTarget;
    address public immutable shield;
    address public immutable pancakeRouter;
    /// Protocol 0.7% split on PUBLIC direct trades, in BNB:
    /// ops 0.3 / relayer 0.1 / buyback-burn-UNN 0.3 percentage points
    /// (buybackRecipient = existing buyback bucket feeding the timed
    /// UNN buyback-burn). Immutable constructor params. Unnamed
    /// trades pay ShieldRouter buckets instead (see header
    /// reconciliation + keeper rebalance).
    address public immutable opsRecipient;
    address public immutable relayerRecipient;
    address public immutable buybackRecipient;
    /// USDT for dividendAsset == 1 tokens. May be address(0), in which
    /// case USDT-dividend launches are rejected.
    address public immutable usdt;
    address public immutable tokenFactory;
    address public immutable vaultFactory;

    struct Curve {
        bool exists;
        address baseAsset; // address(0) = BNB; otherwise stock/quote token
        uint256 target; // graduation target in base-asset units
        bool graduated;
        uint256 raised; // base asset in curve (fees already split out)
        uint256 sold; // gross tokens sold from curve supply (incl. buy tax)
        uint256 creatorOwnerId;
        uint256 creatorFeeBlinding; // marketing-note blinding (TaxVault)
        address creator; // bound claim address for creator 0.3% fees
        uint256 creatorFeesClaimed; // lifetime claimed (base + BNB rebate)
        uint256 creatorFeesPending; // public-mode creator 0.3%, base asset
        address pair;
        uint256 creatorRebatePending; // unnamed-mode creator 0.3%, BNB, unfunded
        uint256 creatorRebateFunded; // keeper-funded earmarked BNB for rebates
        address vault; // TaxVault, address(0) for no-tax tokens
        uint16 buyTaxBps;
        uint16 sellTaxBps;
        uint16 allocDividendBps;
        uint16 allocBuybackBps;
        uint16 allocMarketingBps;
        uint16 allocLiquidityBps;
        uint8 dividendAsset; // 0 = BNB, 1 = USDT
        uint256 dividendMinHold;
        address marketingWallet;
    }

    struct LaunchParams {
        string name;
        string symbol;
        bytes32 salt;
        uint256 creatorOwnerId;
        uint256 creatorFeeBlinding;
        address baseAsset;
        uint256 baseTarget;
        string imageURI;
        string metadataURI;
        uint16 buyTaxBps;
        uint16 sellTaxBps;
        uint16 allocDividendBps;
        uint16 allocBuybackBps;
        uint16 allocMarketingBps;
        uint16 allocLiquidityBps;
        uint8 dividendAsset;
        uint256 dividendMinHold;
        address marketingWallet;
        address creator; // bound creator-fee claim address (non-zero)
    }

    mapping(address => Curve) internal curves;
    mapping(address => address[]) internal _creatorTokens;
    address[] public launchedTokens;
    uint256 private _lock = 1;

    // Pending mechanism slot, set only for the duration of _launch so
    // the LaunchToken constructor can freeze it as immutables (see
    // LaunchToken). Never set outside a launch transaction.
    bool private _pendingActive;
    uint16 private _pendingBuyTaxBps;
    uint16 private _pendingSellTaxBps;
    address private _pendingVault;

    // Terminal/indexer events: every trade carries the full post-trade
    // curve state so an external terminal can draw candles and progress
    // from logs alone, without archive calls. spotPriceX18 = base-asset
    // wei per whole token * 1e18 (same scale as spotPrice()).
    // reserveBase/reserveToken are the virtual constant-product
    // reserves after the trade (x = vBase + raised, y = V_TOKEN - sold);
    // price = reserveBase / reserveToken. progressBps = raised/target.
    // trader: address(0) for unnamed privacy-pool trades (terminals
    // display "unnamed"; holder of record is the pool contract), the
    // real wallet for public direct trades, the TaxVault address for
    // tax sale / buyback curve trades.
    // tokensOut is net of buy tax; sold is gross. CurveSell tokensIn is
    // gross (before sell tax), grossBaseOut is the curve output for the
    // after-tax remainder, bnbOut is the BNB leaving the curve toward
    // the trader/router (unnamed: full gross; public: after creator
    // 0.3%, before protocol 0.7%; TaxVault stock-base tax sale: the
    // base-asset amount paid to the vault).
    event Launched(
        address indexed token, string name, string symbol,
        address baseAsset, uint256 target,
        string imageURI, string metadataURI,
        uint16 buyTaxBps, uint16 sellTaxBps,
        uint16 allocDividendBps, uint16 allocBuybackBps,
        uint16 allocMarketingBps, uint16 allocLiquidityBps,
        uint8 dividendAsset, uint256 dividendMinHold,
        address marketingWallet, address vault, address creator
    );
    event CurveBuy(
        address indexed token, uint256 curveIn, uint256 tokensOut,
        uint256 raised, uint256 excessBase, uint256 sold,
        uint256 reserveBase, uint256 reserveToken,
        uint256 spotPriceX18, uint256 progressBps,
        address indexed trader
    );
    event CurveSell(
        address indexed token, uint256 tokensIn, uint256 grossBaseOut,
        uint256 bnbOut, uint256 raised, uint256 sold,
        uint256 reserveBase, uint256 reserveToken,
        uint256 spotPriceX18, uint256 progressBps,
        address indexed trader
    );
    /// Protocol 0.7% split paid out on a public direct trade (BNB):
    /// ops / relayer / buyback-burn amounts sum to bnbAmount.
    /// Unnamed trades pay ShieldRouter buckets instead.
    event ProtocolFee(address indexed token, address indexed trader, uint256 bnbAmount,
        uint256 opsAmount, uint256 relayerAmount, uint256 buybackAmount, bool isBuy);
    /// Public-mode creator 0.3% accrued (base asset).
    event CreatorFee(address indexed token, uint256 amount);
    /// Creator claimed accrued fees: baseAmount in base asset (BNB
    /// when base is BNB) + rebateBnbAmount funded unnamed-mode BNB.
    event CreatorFeesClaimed(address indexed token, address indexed creator,
        uint256 baseAmount, uint256 rebateBnbAmount);
    /// Unnamed-mode creator 0.3% accrued as a rebate claim (BNB),
    /// funded by keeper out of the ShieldRouter operations bucket.
    event CreatorRebateAccrued(address indexed token, uint256 bnbAmount);
    event CreatorRebateFunded(address indexed token, uint256 bnbAmount, uint256 fundedTotal);
    event Graduated(
        address indexed token, address pair, uint256 baseLiquidity,
        uint256 tokenLiquidity, uint256 sold, uint256 externalPriceX18
    );

    error NotCurveToken(address token);
    error AlreadyGraduated(address token);
    error ExceedsSold(uint256 want, uint256 sold);
    error Slippage(uint256 out, uint256 minOut);
    error BadExtraData();
    error BadParams();
    error ZeroAmount();
    error TransferFailed();
    error Reentrant();
    error OnlyVault();
    error OnlyCreator();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(
        address shield_, address pancakeRouter_,
        uint256 tierLowTarget_, uint256 tierHighTarget_,
        address opsRecipient_, address relayerRecipient_, address buybackRecipient_,
        address usdt_, address tokenFactory_, address vaultFactory_
    ) {
        if (shield_ == address(0) || pancakeRouter_ == address(0)
            || tierLowTarget_ == 0 || tierLowTarget_ >= tierHighTarget_
            || opsRecipient_ == address(0) || relayerRecipient_ == address(0)
            || buybackRecipient_ == address(0)
            || tokenFactory_ == address(0) || vaultFactory_ == address(0)) {
            revert BadParams();
        }
        shield = shield_;
        pancakeRouter = pancakeRouter_;
        tierLowTarget = tierLowTarget_;
        tierHighTarget = tierHighTarget_;
        opsRecipient = opsRecipient_;
        relayerRecipient = relayerRecipient_;
        buybackRecipient = buybackRecipient_;
        usdt = usdt_;
        tokenFactory = tokenFactory_;
        vaultFactory = vaultFactory_;
    }

    function getCurve(address token) external view returns (Curve memory) {
        return curves[token];
    }

    function launchedCount() external view returns (uint256) {
        return launchedTokens.length;
    }

    function isGraduated(address token) external view returns (bool) {
        return curves[token].graduated;
    }

    function curveBaseAsset(address token) external view returns (address) {
        return curves[token].baseAsset;
    }

    /// Bound creator-fee claim address for a token.
    function creatorOf(address token) external view returns (address) {
        return curves[token].creator;
    }

    /// Tokens created by an address (holdings-page creator section).
    function creatorTokens(address creator) external view returns (address[] memory) {
        return _creatorTokens[creator];
    }

    /// Claimable now: public-mode pending (base asset; BNB when base
    /// is BNB) + funded unnamed-mode rebate (BNB). Unfunded rebate
    /// remainder stays pending until keeper funds it.
    function creatorClaimable(address token)
        external view returns (uint256 baseAmount, uint256 rebateBnbAmount)
    {
        Curve storage c = curves[token];
        baseAmount = c.creatorFeesPending;
        rebateBnbAmount = c.creatorRebatePending < c.creatorRebateFunded
            ? c.creatorRebatePending : c.creatorRebateFunded;
    }

    /// Hash of the 9 mechanism fields, bound into the CREATE2 salt.
    function mechanismHashOf(
        uint16 buyTaxBps, uint16 sellTaxBps,
        uint16 allocDividendBps, uint16 allocBuybackBps,
        uint16 allocMarketingBps, uint16 allocLiquidityBps,
        uint8 dividendAsset, uint256 dividendMinHold, address marketingWallet
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(
            buyTaxBps, sellTaxBps, allocDividendBps, allocBuybackBps,
            allocMarketingBps, allocLiquidityBps, dividendAsset,
            dividendMinHold, marketingWallet
        ));
    }

    /// CREATE2 address. The effective salt binds ALL launch params
    /// including mechanismHash and the imageURI/metadataURI hashes, so
    /// a front-runner copying name/symbol/salt but substituting their
    /// own creator note params, base asset, graduation tier
    /// (baseTarget), tax mechanism or scam image/social links lands on
    /// a different address and cannot squat the creator's announced
    /// token, poison its display data, or steal the creator-fee stream.
    function predictToken(
        string memory name_, string memory symbol_, bytes32 salt,
        uint256 creatorOwnerId, uint256 creatorFeeBlinding,
        address baseAsset, uint256 baseTarget, bytes32 mechanismHash,
        address creator, string memory imageURI, string memory metadataURI
    ) public view returns (address) {
        bytes32 effSalt = _effectiveSalt(
            salt, creatorOwnerId, creatorFeeBlinding, baseAsset, baseTarget, mechanismHash, creator,
            imageURI, metadataURI
        );
        return ILaunchTokenFactory(tokenFactory).predict(effSalt, name_, symbol_, address(this));
    }

    function _effectiveSalt(
        bytes32 salt, uint256 creatorOwnerId, uint256 creatorFeeBlinding,
        address baseAsset, uint256 baseTarget, bytes32 mechanismHash,
        address creator, string memory imageURI, string memory metadataURI
    ) internal pure returns (bytes32) {
        return keccak256(abi.encode(
            salt, creatorOwnerId, creatorFeeBlinding, baseAsset, baseTarget, mechanismHash, creator,
            keccak256(bytes(imageURI)), keccak256(bytes(metadataURI))
        ));
    }

    /// Per-note blinding derivation (TaxVault marketing notes).
    function deriveCreatorFeeBlinding(uint256 baseBlinding, uint256 flushIndex)
        public pure returns (uint256)
    {
        return uint256(keccak256(abi.encode(baseBlinding, flushIndex))) % FIELD_R;
    }

    /// Mechanism of the launch in progress; read by the LaunchToken
    /// constructor only. Reverts outside a launch.
    function pendingMechanism() external view returns (
        uint16 buyTaxBps, uint16 sellTaxBps, address vault, address shield_
    ) {
        if (!_pendingActive) revert BadParams();
        return (_pendingBuyTaxBps, _pendingSellTaxBps, _pendingVault, shield);
    }

    /// Curve-portion quote for a BNB-base token. Input is the amount
    /// that enters the curve: for unnamed trades the net after the
    /// ShieldRouter 1% (it enters in full), for public trades
    /// gross * 99% (after the 0.7/0.3 split). Output is net of buy tax.
    /// If the buy crosses graduation the quote covers only the curve
    /// portion; the excess buys on Pancake at the external price (see
    /// maxCurveNetIn).
    function quoteBuy(address token, uint256 bnbInNet) public view returns (uint256 tokensOut) {
        Curve storage c = curves[token];
        if (c.baseAsset != address(0)) revert BadParams(); // use quoteBuyBase
        return quoteBuyBase(token, bnbInNet);
    }

    function quoteBuyBase(address token, uint256 baseInNet) public view returns (uint256 tokensOut) {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.graduated) revert AlreadyGraduated(token);
        uint256 curveIn = baseInNet;
        uint256 remaining = c.target - c.raised;
        if (curveIn > remaining) curveIn = remaining;
        uint256 grossTokens = _buyOut(c.target, c.raised, c.sold, curveIn);
        if (c.sold + grossTokens > CURVE_SUPPLY) grossTokens = CURVE_SUPPLY - c.sold;
        tokensOut = grossTokens - (grossTokens * c.buyTaxBps) / 10_000;
    }

    /// Gross base-asset out for a sell of `tokensIn` gross tokens (sell
    /// tax is deducted first; the remainder enters the curve), before
    /// the public-mode 0.7/0.3 split. Unnamed sells receive this amount
    /// in full (BNB-equivalent for stock base) before the ShieldRouter
    /// 1%. BNB-base only; stock-base use quoteSellBase.
    function quoteSell(address token, uint256 tokensIn) public view returns (uint256 grossOut) {
        Curve storage c = curves[token];
        if (c.baseAsset != address(0)) revert BadParams();
        return quoteSellBase(token, tokensIn);
    }

    function quoteSellBase(address token, uint256 tokensIn) public view returns (uint256 grossOut) {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.graduated) revert AlreadyGraduated(token);
        if (tokensIn > c.sold) revert ExceedsSold(tokensIn, c.sold);
        uint256 netTokens = tokensIn - (tokensIn * c.sellTaxBps) / 10_000;
        return _sellOut(c.target, c.raised, c.sold, netTokens);
    }

    /// Net base input (unnamed: after ShieldRouter 1%, entering the
    /// curve in full) that exactly fills the curve to graduation.
    /// Public-mode gross needed is this * 10000 / 9900 (approx).
    function maxCurveNetIn(address token) public view returns (uint256) {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.graduated) return 0;
        return c.target - c.raised;
    }

    /// Spot price: base-asset wei per whole token, scaled by 1e18.
    function spotPrice(address token) public view returns (uint256) {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        (,, uint256 spot,) = _curveState(c);
        return spot;
    }

    /// Post-trade curve state for events and indexers.
    function _curveState(Curve storage c) internal view returns (
        uint256 reserveBase, uint256 reserveToken,
        uint256 spotPriceX18, uint256 progress
    ) {
        reserveBase = _vBase(c.target) + c.raised;
        reserveToken = _vToken() - c.sold;
        spotPriceX18 = (reserveBase * 1e18) / reserveToken;
        progress = c.graduated ? 10_000 : (c.raised * 10_000) / c.target;
        if (progress > 10_000) progress = 10_000;
    }

    function _emitCurveBuy(address token, Curve storage c, uint256 curveIn,
        uint256 tokensOut, uint256 excessBase, address trader) internal
    {
        (uint256 rB, uint256 rT, uint256 spot, uint256 prog) = _curveState(c);
        emit CurveBuy(token, curveIn, tokensOut, c.raised, excessBase,
            c.sold, rB, rT, spot, prog, trader);
    }

    function _emitCurveSell(address token, Curve storage c, uint256 tokensIn,
        uint256 gross, uint256 bnbOut, address trader) internal
    {
        (uint256 rB, uint256 rT, uint256 spot, uint256 prog) = _curveState(c);
        emit CurveSell(token, tokensIn, gross, bnbOut, c.raised,
            c.sold, rB, rT, spot, prog, trader);
    }

    function progressBps(address token) public view returns (uint256) {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.graduated) return 10_000;
        return (c.raised * 10_000) / c.target;
    }

    /// extraData for launch: abi.encode(name, symbol, salt,
    /// creatorOwnerId, creatorFeeBlinding, baseAsset, baseTarget,
    /// imageURI, metadataURI, buyTaxBps, sellTaxBps, allocDividendBps,
    /// allocBuybackBps, allocMarketingBps, allocLiquidityBps,
    /// dividendAsset, dividendMinHold, marketingWallet, creator). creator
    /// is the bound creator-fee claim address (bound into the salt;
    /// claiming links it to the token on-chain). imageURI is
    /// the token avatar link (ipfs:// or https CDN URL, may be empty);
    /// metadataURI optionally points to a JSON with
    /// description/socials. Only links live on-chain, never image
    /// bytes. Metadata IS bound into the CREATE2 salt (hashes of both
    /// URIs), so a front-runner copying every other launch param but
    /// substituting scam image/social links lands on a different
    /// address and cannot poison the announced token's display data.
    /// The mechanism fields ARE bound via mechanismHash. For a BNB-base
    /// launch baseTarget must be exactly tierLowTarget or
    /// tierHighTarget (the creator's graduation-tier choice); for a
    /// stock base it is that curve's own target in base units.
    /// For later curve trades pass empty extraData.
    /// Note: via ShieldRouter the token must already exist (the router
    /// rejects a token with no code), so the flow is createToken first,
    /// then the creator first-buy as a normal privacy trade.
    function swap(
        address tokenIn, address tokenOut, uint256 amountIn,
        uint256 minOut, address recipient, bytes calldata extraData
    ) external payable nonReentrant returns (uint256 amountOut) {
        if (amountIn == 0) revert ZeroAmount();
        if (tokenIn == address(0)) {
            require(msg.value == amountIn, "value mismatch");
            if (!curves[tokenOut].exists) _launch(tokenOut, extraData);
            amountOut = _buy(tokenOut, amountIn, recipient, address(0), true);
        } else {
            require(tokenOut == address(0), "sell to BNB only");
            require(msg.value == 0, "sell takes no BNB");
            (, amountOut) = _sell(tokenIn, amountIn, recipient, address(0), true);
        }
        if (amountOut < minOut) revert Slippage(amountOut, minOut);
    }

    /// Public direct buy: any wallet, tokens land in the buyer's own
    /// wallet, address and position fully public (flap-style). Total
    /// fee 1% of gross: protocol 0.7% in BNB split ops/relayer/buyback, creator
    /// 0.3% accrued inside _buy, 99% enters the curve. Over-buy fills
    /// the curve, graduates and spends the excess on Pancake in the
    /// same tx (A1); the 1% applies only to the curve portion, the
    /// external excess is not charged a launchpad fee.
    function publicBuy(address token, uint256 minOut)
        external payable nonReentrant returns (uint256 tokensOut)
    {
        if (msg.value == 0) revert ZeroAmount();
        if (!curves[token].exists) revert NotCurveToken(token);
        if (curves[token].graduated) revert AlreadyGraduated(token);
        tokensOut = _buy(token, msg.value, msg.sender, msg.sender, false);
        if (tokensOut < minOut) revert Slippage(tokensOut, minOut);
    }

    /// Public direct sell: seller must approve this contract for
    /// amountIn first. Creator 0.3% of gross accrues inside _sell;
    /// protocol 0.7% of gross is taken from the proceeds, so the seller
    /// receives 99% of gross (BNB-equivalent for stock base). minOut is
    /// checked against the final BNB the seller receives.
    function publicSell(address token, uint256 amountIn, uint256 minOut)
        external nonReentrant returns (uint256 bnbOut)
    {
        if (amountIn == 0) revert ZeroAmount();
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.graduated) revert AlreadyGraduated(token);
        (uint256 gross, uint256 bnbAfterCreator) =
            _sell(token, amountIn, address(this), msg.sender, false);
        uint256 protocolFee = c.baseAsset == address(0)
            ? (gross * PROTOCOL_BPS) / 10_000
            : (bnbAfterCreator * PROTOCOL_BPS) / 9_970; // 0.7% of gross, BNB-equivalent
        bnbOut = bnbAfterCreator - protocolFee;
        if (bnbOut < minOut) revert Slippage(bnbOut, minOut);
        (bool ok,) = msg.sender.call{value: bnbOut}("");
        if (!ok) revert TransferFailed();
        _payProtocolFee(token, msg.sender, protocolFee, false);
    }

    /// Split protocol 0.7% as ops 0.3 / relayer 0.1 / buyback 0.3
    /// (proportional to OPS/RELAYER/BUYBACK bps of PROTOCOL_BPS;
    /// rounding remainder to buyback so the three sum exactly).
    function _payProtocolFee(address token, address trader, uint256 amount, bool isBuy) internal {
        if (amount == 0) return;
        uint256 opsAmount = (amount * OPS_BPS) / PROTOCOL_BPS;
        uint256 relayerAmount = (amount * RELAYER_BPS) / PROTOCOL_BPS;
        uint256 buybackAmount = amount - opsAmount - relayerAmount;
        (bool ok1,) = opsRecipient.call{value: opsAmount}("");
        (bool ok2,) = relayerRecipient.call{value: relayerAmount}("");
        (bool ok3,) = buybackRecipient.call{value: buybackAmount}("");
        if (!ok1 || !ok2 || !ok3) revert TransferFailed();
        emit ProtocolFee(token, trader, amount, opsAmount, relayerAmount, buybackAmount, isBuy);
    }

    /// Free creation, broadcast by relayer: creator stays unnamed.
    /// Idempotent for identical params (same address); different params
    /// are a different token by construction of the bound salt.
    function createToken(bytes calldata extraData) external nonReentrant returns (address token) {
        LaunchParams memory p = _decodeParams(extraData);
        token = predictToken(p.name, p.symbol, p.salt, p.creatorOwnerId,
            p.creatorFeeBlinding, p.baseAsset, p.baseTarget, _mechanismHash(p), p.creator,
            p.imageURI, p.metadataURI);
        if (!curves[token].exists) _launch(token, extraData);
    }

    function _mechanismHash(LaunchParams memory p) internal pure returns (bytes32) {
        return mechanismHashOf(
            p.buyTaxBps, p.sellTaxBps, p.allocDividendBps, p.allocBuybackBps,
            p.allocMarketingBps, p.allocLiquidityBps, p.dividendAsset,
            p.dividendMinHold, p.marketingWallet
        );
    }

    function _launch(address predicted, bytes calldata extraData) internal {
        if (extraData.length == 0) revert BadExtraData();
        LaunchParams memory p = _decodeParams(extraData);
        if (bytes(p.imageURI).length > 256 || bytes(p.metadataURI).length > 256) {
            revert BadParams();
        }
        uint256 target = _validateLaunch(p.name, p.symbol, p.creatorOwnerId,
            p.creatorFeeBlinding, p.baseAsset, p.baseTarget);
        _validateMechanism(p);
        if (p.creator == address(0)) revert BadParams();
        bytes32 effSalt = _effectiveSalt(p.salt, p.creatorOwnerId,
            p.creatorFeeBlinding, p.baseAsset, p.baseTarget, _mechanismHash(p), p.creator,
            p.imageURI, p.metadataURI);
        address vaultAddr = address(0);
        if (p.buyTaxBps > 0 || p.sellTaxBps > 0) {
            vaultAddr = ITaxVaultFactory(vaultFactory).create(effSalt, address(this));
        }
        _pendingActive = true;
        _pendingBuyTaxBps = p.buyTaxBps;
        _pendingSellTaxBps = p.sellTaxBps;
        _pendingVault = vaultAddr;
        address tokenAddr = ILaunchTokenFactory(tokenFactory)
            .create(effSalt, p.name, p.symbol, address(this));
        _pendingActive = false;
        _pendingBuyTaxBps = 0;
        _pendingSellTaxBps = 0;
        _pendingVault = address(0);
        require(tokenAddr == predicted, "predicted mismatch");
        Curve storage c = curves[predicted];
        c.exists = true;
        c.baseAsset = p.baseAsset;
        c.target = target;
        c.creatorOwnerId = p.creatorOwnerId;
        c.creatorFeeBlinding = p.creatorFeeBlinding;
        c.creator = p.creator;
        _creatorTokens[p.creator].push(predicted);
        c.vault = vaultAddr;
        c.buyTaxBps = p.buyTaxBps;
        c.sellTaxBps = p.sellTaxBps;
        c.allocDividendBps = p.allocDividendBps;
        c.allocBuybackBps = p.allocBuybackBps;
        c.allocMarketingBps = p.allocMarketingBps;
        c.allocLiquidityBps = p.allocLiquidityBps;
        c.dividendAsset = p.dividendAsset;
        c.dividendMinHold = p.dividendMinHold;
        c.marketingWallet = p.marketingWallet;
        launchedTokens.push(predicted);
        if (vaultAddr != address(0)) {
            TaxVault(payable(vaultAddr)).initialize(
                predicted, shield, pancakeRouter, usdt,
                p.allocDividendBps, p.allocBuybackBps,
                p.allocMarketingBps, p.allocLiquidityBps,
                p.dividendAsset, p.dividendMinHold, p.marketingWallet,
                p.creatorOwnerId, p.creatorFeeBlinding
            );
        }
        emit Launched(predicted, p.name, p.symbol, p.baseAsset, target,
            p.imageURI, p.metadataURI,
            p.buyTaxBps, p.sellTaxBps, p.allocDividendBps, p.allocBuybackBps,
            p.allocMarketingBps, p.allocLiquidityBps, p.dividendAsset,
            p.dividendMinHold, p.marketingWallet, vaultAddr, p.creator);
    }

    /// extraData is a plain tuple (not struct-wrapped) so clients encode
    /// it directly; see swap() for the field list.
    function _decodeParams(bytes calldata extraData)
        internal pure returns (LaunchParams memory p)
    {
        (p.name, p.symbol, p.salt, p.creatorOwnerId, p.creatorFeeBlinding,
            p.baseAsset, p.baseTarget, p.imageURI, p.metadataURI,
            p.buyTaxBps, p.sellTaxBps, p.allocDividendBps, p.allocBuybackBps,
            p.allocMarketingBps, p.allocLiquidityBps, p.dividendAsset,
            p.dividendMinHold, p.marketingWallet, p.creator) =
            abi.decode(extraData, (string, string, bytes32, uint256, uint256,
                address, uint256, string, string,
                uint16, uint16, uint16, uint16, uint16, uint16,
                uint8, uint256, address, address));
    }

    function _validateLaunch(
        string memory name_, string memory symbol_,
        uint256 creatorOwnerId, uint256 creatorFeeBlinding,
        address baseAsset, uint256 baseTarget
    ) internal view returns (uint256 target) {
        uint256 nameLen = bytes(name_).length;
        uint256 symbolLen = bytes(symbol_).length;
        if (nameLen == 0 || nameLen > 64 || symbolLen == 0 || symbolLen > 16) revert BadParams();
        if (creatorOwnerId == 0 || creatorOwnerId >= FIELD_R || creatorFeeBlinding >= FIELD_R) {
            revert BadParams();
        }
        if (baseAsset == address(0)) {
            // BNB base: baseTarget is the creator's graduation-tier
            // choice and must be exactly one of the two tiers.
            if (baseTarget != tierLowTarget && baseTarget != tierHighTarget) {
                revert BadParams();
            }
            return baseTarget;
        }
        // Stock/quote base: real token with a live Pancake WBNB pair and
        // a sane target. Tax/rebasing base tokens unsupported: graduation
        // minimums make them fail rather than lose funds; the frontend
        // only lists vetted stock tokens.
        if (baseTarget == 0 || baseTarget > MAX_BASE_TARGET) revert BadParams();
        if (baseAsset.code.length == 0) revert BadParams();
        address weth = IPancakeV2Router(pancakeRouter).WETH();
        if (baseAsset == weth) revert BadParams();
        address factory = IPancakeV2Router(pancakeRouter).factory();
        if (IPancakeFactory(factory).getPair(baseAsset, weth) == address(0)) revert BadParams();
        return baseTarget;
    }

    function _validateMechanism(LaunchParams memory p) internal view {
        if (p.buyTaxBps > MAX_TAX_BPS || p.sellTaxBps > MAX_TAX_BPS) revert BadParams();
        if (p.dividendAsset > 1) revert BadParams();
        if (p.dividendAsset == 1 && usdt == address(0)) revert BadParams();
        if (p.dividendMinHold > TOTAL_SUPPLY) revert BadParams();
        uint256 allocSum = uint256(p.allocDividendBps) + p.allocBuybackBps
            + p.allocMarketingBps + p.allocLiquidityBps;
        if (p.buyTaxBps > 0 || p.sellTaxBps > 0) {
            if (allocSum != 10_000) revert BadParams();
        } else {
            if (allocSum != 0) revert BadParams();
        }
        // marketingWallet may be address(0): marketing share then goes
        // to the creator as a privacy note (see TaxVault).
    }

    /// amountIn: unnamed = net BNB after ShieldRouter 1% (enters the
    /// curve in full); public = gross BNB (0.7/0.3 split inside).
    function _buy(
        address token, uint256 amountIn, address recipient, address trader, bool unnamed
    ) internal returns (uint256 tokensOut) {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.graduated) revert AlreadyGraduated(token);
        uint256 remaining = c.target - c.raised;
        uint256 curveIn;
        uint256 excessBase = 0;
        uint256 creatorFeeBase = 0;
        uint256 protocolFeeBnb = 0;
        uint256 rebateBnb = 0;

        if (unnamed) {
            uint256 baseIn = c.baseAsset == address(0)
                ? amountIn
                : _swapBnbToBase(c.baseAsset, amountIn);
            if (baseIn == 0) revert ZeroAmount();
            if (baseIn <= remaining) {
                curveIn = baseIn;
                // Creator 0.3% of gross; gross = net / 99%.
                rebateBnb = (amountIn * CREATOR_BPS) / 9_900;
            } else {
                // Crossing: rebate only on the curve portion; the
                // external excess carries no launchpad fee.
                curveIn = remaining;
                excessBase = baseIn - remaining;
                rebateBnb = (((amountIn * curveIn) / baseIn) * CREATOR_BPS) / 9_900;
            }
        } else if (c.baseAsset == address(0)) {
            uint256 protocolFull = (amountIn * PROTOCOL_BPS) / 10_000;
            uint256 creatorFull = (amountIn * CREATOR_BPS) / 10_000;
            uint256 curveInFull = amountIn - protocolFull - creatorFull;
            if (curveInFull <= remaining) {
                protocolFeeBnb = protocolFull;
                creatorFeeBase = creatorFull;
                curveIn = curveInFull;
            } else {
                curveIn = remaining;
                creatorFeeBase = (remaining * CREATOR_BPS) / 9_900;
                protocolFeeBnb = (remaining * PROTOCOL_BPS + 9_899) / 9_900;
                if (curveIn + creatorFeeBase + protocolFeeBnb > amountIn) {
                    protocolFeeBnb = amountIn - curveIn - creatorFeeBase;
                }
                excessBase = amountIn - curveIn - creatorFeeBase - protocolFeeBnb;
            }
        } else {
            // Stock base, public: protocol 0.7% of gross BNB is split
            // out first, the rest swaps to base; creator 0.3% accrues
            // in base (baseIn is 99.3% of gross-equivalent, so creator
            // = baseIn * 30 / 9930).
            uint256 protocolWhole = (amountIn * PROTOCOL_BPS) / 10_000;
            uint256 baseIn = _swapBnbToBase(c.baseAsset, amountIn - protocolWhole);
            if (baseIn == 0) revert ZeroAmount();
            uint256 creatorFull = (baseIn * CREATOR_BPS) / 9_930;
            uint256 curveInFull = baseIn - creatorFull;
            if (curveInFull <= remaining) {
                protocolFeeBnb = protocolWhole;
                creatorFeeBase = creatorFull;
                curveIn = curveInFull;
            } else {
                curveIn = remaining;
                creatorFeeBase = (remaining * CREATOR_BPS) / 9_900;
                excessBase = baseIn - curveIn - creatorFeeBase;
                // Protocol fee was taken on the whole gross; the part
                // attributable to the external excess is refunded into
                // the external buy (pro-rata by base amounts), so the
                // excess carries no launchpad fee.
                uint256 protocolRefund = (protocolWhole * excessBase) / baseIn;
                protocolFeeBnb = protocolWhole - protocolRefund;
                if (protocolRefund > 0) {
                    excessBase += _swapBnbToBase(c.baseAsset, protocolRefund);
                }
            }
        }

        uint256 grossTokens = _buyOut(c.target, c.raised, c.sold, curveIn);
        if (c.sold + grossTokens > CURVE_SUPPLY) grossTokens = CURVE_SUPPLY - c.sold;
        uint256 buyTaxTokens = (grossTokens * c.buyTaxBps) / 10_000;
        tokensOut = grossTokens - buyTaxTokens;
        c.raised += curveIn;
        c.sold += grossTokens; // sold counts gross, tax portion included
        if (creatorFeeBase > 0) _accrueCreatorFee(token, c, creatorFeeBase);
        if (rebateBnb > 0) {
            c.creatorRebatePending += rebateBnb;
            emit CreatorRebateAccrued(token, rebateBnb);
        }
        require(LaunchToken(token).transfer(recipient, tokensOut), "transfer");
        if (buyTaxTokens > 0) {
            require(LaunchToken(token).transfer(c.vault, buyTaxTokens), "tax transfer");
        }
        _emitCurveBuy(token, c, curveIn, tokensOut, excessBase, trader);
        if (c.raised >= c.target) {
            _graduate(token, c);
            if (excessBase > 0) {
                // External excess: pair transfer tax applies on Pancake
                // (measured by balance delta, so tokensOut is net).
                tokensOut += c.baseAsset == address(0)
                    ? _swapBnbToToken(token, excessBase, recipient)
                    : _swapBaseToToken(c.baseAsset, token, excessBase, recipient);
            }
        }
        if (protocolFeeBnb > 0) _payProtocolFee(token, trader, protocolFeeBnb, true);
    }

    /// Returns gross base out and the BNB after creator share (unnamed:
    /// full gross BNB, already paid to recipient; public: after creator
    /// 0.3%, held by this contract for the caller to split protocol
    /// 0.7% / seller 99%).
    function _sell(
        address token, uint256 tokensIn, address recipient, address trader, bool unnamed
    ) internal returns (uint256 gross, uint256 bnbAfterCreator) {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.graduated) revert AlreadyGraduated(token);
        if (tokensIn > c.sold) revert ExceedsSold(tokensIn, c.sold);
        require(LaunchToken(token).transferFrom(msg.sender, address(this), tokensIn), "pull");
        uint256 sellTaxAmount = (tokensIn * c.sellTaxBps) / 10_000;
        uint256 netTokens = tokensIn - sellTaxAmount;
        gross = _sellOut(c.target, c.raised, c.sold, netTokens);
        c.raised -= gross;
        c.sold -= netTokens; // tax portion stays counted in sold (vault holds it)
        if (sellTaxAmount > 0) {
            require(LaunchToken(token).transfer(c.vault, sellTaxAmount), "tax transfer");
        }
        uint256 creatorFeeBase = unnamed ? 0 : (gross * CREATOR_BPS) / 10_000;
        uint256 baseOut = gross - creatorFeeBase;
        if (creatorFeeBase > 0) _accrueCreatorFee(token, c, creatorFeeBase);
        if (c.baseAsset == address(0)) {
            bnbAfterCreator = baseOut;
            if (unnamed) {
                (bool ok,) = recipient.call{value: baseOut}("");
                if (!ok) revert TransferFailed();
                _accrueRebate(token, c, (gross * CREATOR_BPS) / 10_000);
            }
        } else if (unnamed) {
            bnbAfterCreator = _swapBaseToBnb(c.baseAsset, baseOut, recipient);
            // Stock base: rebate on the BNB gross actually paid out.
            _accrueRebate(token, c, (bnbAfterCreator * CREATOR_BPS) / 10_000);
        } else {
            bnbAfterCreator = _swapBaseToBnb(c.baseAsset, baseOut, address(this));
        }
        _emitCurveSell(token, c, tokensIn, gross, bnbAfterCreator, trader);
    }

    function _accrueRebate(address token, Curve storage c, uint256 amount) internal {
        if (amount == 0) return;
        c.creatorRebatePending += amount;
        emit CreatorRebateAccrued(token, amount);
    }

    /// TaxVault sells accumulated tax tokens back into the curve:
    /// tax- and fee-free, sold/raised move with the sale. Only the
    /// token's own vault may call, inner stage only.
    function sellTaxTokens(address token, uint256 amount)
        external nonReentrant returns (uint256 baseOut)
    {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.vault == address(0) || msg.sender != c.vault) revert OnlyVault();
        if (c.graduated) revert AlreadyGraduated(token);
        if (amount == 0) revert ZeroAmount();
        if (amount > c.sold) revert ExceedsSold(amount, c.sold);
        require(LaunchToken(token).transferFrom(msg.sender, address(this), amount), "pull");
        baseOut = _sellOut(c.target, c.raised, c.sold, amount);
        c.raised -= baseOut;
        c.sold -= amount;
        if (c.baseAsset == address(0)) {
            (bool ok,) = msg.sender.call{value: baseOut}("");
            if (!ok) revert TransferFailed();
        } else {
            require(LaunchToken(c.baseAsset).transfer(msg.sender, baseOut), "base transfer");
        }
        _emitCurveSell(token, c, amount, baseOut, baseOut, msg.sender);
    }

    /// TaxVault buyback: BNB in, tokens bought tax- and fee-free
    /// straight to DEAD. Crossing graduation fills the curve, graduates
    /// and spends the excess on Pancake, also to DEAD. Only the
    /// token's own vault may call, inner stage only.
    function taxBuy(address token) external payable nonReentrant returns (uint256 tokensOut) {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.vault == address(0) || msg.sender != c.vault) revert OnlyVault();
        if (c.graduated) revert AlreadyGraduated(token);
        if (msg.value == 0) revert ZeroAmount();
        uint256 baseIn = c.baseAsset == address(0)
            ? msg.value
            : _swapBnbToBase(c.baseAsset, msg.value);
        uint256 remaining = c.target - c.raised;
        uint256 curveIn = baseIn <= remaining ? baseIn : remaining;
        uint256 excessBase = baseIn - curveIn;
        uint256 grossTokens = _buyOut(c.target, c.raised, c.sold, curveIn);
        if (c.sold + grossTokens > CURVE_SUPPLY) grossTokens = CURVE_SUPPLY - c.sold;
        tokensOut = grossTokens;
        c.raised += curveIn;
        c.sold += grossTokens;
        require(LaunchToken(token).transfer(DEAD, grossTokens), "burn transfer");
        _emitCurveBuy(token, c, curveIn, grossTokens, excessBase, msg.sender);
        if (c.raised >= c.target) {
            _graduate(token, c);
            if (excessBase > 0) {
                tokensOut += c.baseAsset == address(0)
                    ? _swapBnbToToken(token, excessBase, DEAD)
                    : _swapBaseToToken(c.baseAsset, token, excessBase, DEAD);
            }
        }
    }

    function _graduate(address token, Curve storage c) internal {
        c.graduated = true;
        uint256 baseLiq = c.raised;
        c.raised = 0;
        // Minimums at 99.9%: a pre-created skewed pair makes graduation
        // revert (funds stay on curve, sells still work) instead of
        // adding skewed liquidity and stranding refunded excess here,
        // where there is no owner and no sweep by design.
        uint256 tokenMin = (RESERVE_SUPPLY * 999) / 1000;
        uint256 baseMin = (baseLiq * 999) / 1000;
        uint256 liquidity;
        address pairBase;
        _approveExact(token, pancakeRouter, RESERVE_SUPPLY);
        if (c.baseAsset == address(0)) {
            (, , liquidity) = IPancakeV2Router(pancakeRouter).addLiquidityETH{value: baseLiq}(
                token, RESERVE_SUPPLY, tokenMin, baseMin, DEAD, block.timestamp + 600
            );
            pairBase = IPancakeV2Router(pancakeRouter).WETH();
        } else {
            _approveExact(c.baseAsset, pancakeRouter, baseLiq);
            (, , liquidity) = IPancakeV2Router(pancakeRouter).addLiquidity(
                token, c.baseAsset, RESERVE_SUPPLY, baseLiq, tokenMin, baseMin, DEAD, block.timestamp + 600
            );
            _approveExact(c.baseAsset, pancakeRouter, 0);
            pairBase = c.baseAsset;
        }
        _approveExact(token, pancakeRouter, 0);
        require(liquidity > 0, "no liquidity");
        address factory = IPancakeV2Router(pancakeRouter).factory();
        c.pair = IPancakeFactory(factory).getPair(token, pairBase);
        require(c.pair != address(0), "no pair");
        // Pair transfer tax switches on from here (curve is exempt, so
        // the liquidity add above was untaxed either way).
        LaunchToken(token).setPair(c.pair);
        emit Graduated(token, c.pair, baseLiq, RESERVE_SUPPLY, c.sold,
            (baseLiq * 1e18) / RESERVE_SUPPLY);
    }

    function _swapBnbToBase(address base, uint256 bnbIn) internal returns (uint256 received) {
        address[] memory path = new address[](2);
        path[0] = IPancakeV2Router(pancakeRouter).WETH();
        path[1] = base;
        uint256 before = LaunchToken(base).balanceOf(address(this));
        IPancakeV2Router(pancakeRouter).swapExactETHForTokens{value: bnbIn}(
            0, path, address(this), block.timestamp + 600
        );
        received = LaunchToken(base).balanceOf(address(this)) - before;
        if (received == 0) revert ZeroAmount();
    }

    function _swapBaseToBnb(address base, uint256 baseIn, address recipient)
        internal returns (uint256 bnbOut)
    {
        address[] memory path = new address[](2);
        path[0] = base;
        path[1] = IPancakeV2Router(pancakeRouter).WETH();
        _approveExact(base, pancakeRouter, baseIn);
        uint256 balBefore = recipient == address(this) ? address(this).balance : 0;
        uint256[] memory amounts = IPancakeV2Router(pancakeRouter).swapExactTokensForETH(
            baseIn, 0, path, recipient, block.timestamp + 600
        );
        _approveExact(base, pancakeRouter, 0);
        bnbOut = recipient == address(this)
            ? address(this).balance - balBefore
            : amounts[amounts.length - 1];
    }

    function _swapBnbToToken(address token, uint256 bnbIn, address recipient)
        internal returns (uint256 received)
    {
        address[] memory path = new address[](2);
        path[0] = IPancakeV2Router(pancakeRouter).WETH();
        path[1] = token;
        uint256 before = LaunchToken(token).balanceOf(recipient);
        IPancakeV2Router(pancakeRouter).swapExactETHForTokens{value: bnbIn}(
            0, path, recipient, block.timestamp + 600
        );
        received = LaunchToken(token).balanceOf(recipient) - before;
    }

    function _swapBaseToToken(address base, address token, uint256 baseIn, address recipient)
        internal returns (uint256 received)
    {
        address[] memory path = new address[](2);
        path[0] = base;
        path[1] = token;
        _approveExact(base, pancakeRouter, baseIn);
        uint256 before = LaunchToken(token).balanceOf(recipient);
        IPancakeV2Router(pancakeRouter).swapExactTokensForTokens(
            baseIn, 0, path, recipient, block.timestamp + 600
        );
        _approveExact(base, pancakeRouter, 0);
        received = LaunchToken(token).balanceOf(recipient) - before;
    }

    function _approveExact(address token, address spender, uint256 amount) internal {
        LaunchToken(token).approve(spender, 0);
        if (amount > 0) LaunchToken(token).approve(spender, amount);
    }

    function _accrueCreatorFee(address token, Curve storage c, uint256 amount) internal {
        if (amount == 0) return;
        c.creatorFeesPending += amount;
        emit CreatorFee(token, amount);
    }

    /// Claim accrued creator 0.3% fees. Only the bound creator
    /// address may call; BNB (and funded unnamed-mode rebate BNB) is
    /// paid directly to that address, stock-base public fees are
    /// paid in the base asset. Claiming publicly links the creator
    /// address to the token on-chain -- creators who do not want
    /// that link can simply not claim. Zero claimable reverts.
    function claimCreatorFees(address token)
        external nonReentrant returns (uint256 baseAmount, uint256 rebateBnbAmount)
    {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (msg.sender != c.creator) revert OnlyCreator();
        baseAmount = c.creatorFeesPending;
        rebateBnbAmount = c.creatorRebatePending < c.creatorRebateFunded
            ? c.creatorRebatePending : c.creatorRebateFunded;
        if (baseAmount == 0 && rebateBnbAmount == 0) revert ZeroAmount();
        c.creatorFeesPending = 0;
        c.creatorRebatePending -= rebateBnbAmount;
        c.creatorRebateFunded -= rebateBnbAmount;
        c.creatorFeesClaimed += baseAmount + rebateBnbAmount;
        uint256 bnbOut = rebateBnbAmount + (c.baseAsset == address(0) ? baseAmount : 0);
        if (bnbOut > 0) {
            (bool ok,) = msg.sender.call{value: bnbOut}("");
            if (!ok) revert TransferFailed();
        }
        if (c.baseAsset != address(0) && baseAmount > 0) {
            require(LaunchToken(c.baseAsset).transfer(msg.sender, baseAmount), "base transfer");
        }
        emit CreatorFeesClaimed(token, msg.sender, baseAmount, rebateBnbAmount);
    }

    /// Keeper funds accrued creator rebates earmarked, out of the
    /// ShieldRouter operations bucket (see fee reconciliation in the
    /// contract header). Anyone may fund; funds are earmarked per
    /// token and can only leave via claimCreatorFees to the bound creator address -- overfunding
    /// stays earmarked for future rebates, there is no withdrawal.
    function fundCreatorRebates(address token) external payable nonReentrant {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (msg.value == 0) revert ZeroAmount();
        c.creatorRebateFunded += msg.value;
        emit CreatorRebateFunded(token, msg.value, c.creatorRebateFunded);
    }

    function _vToken() internal pure returns (uint256) {
        return V_TOKEN;
    }

    /// Virtual base reserve: flap's r = 6.14 BNB at flap's 16 BNB
    /// target, scaled linearly with this curve's target (1.535 BNB on
    /// the 4 BNB tier, 3.07 BNB on the 8 BNB tier) so both tiers and
    /// stock-base curves keep the same shape. 614/1600 = 6.14/16.
    function _vBase(uint256 target) internal pure returns (uint256) {
        return (target * 614) / 1600;
    }

    function _buyOut(uint256 target, uint256 raised, uint256 sold, uint256 curveIn)
        internal pure returns (uint256)
    {
        uint256 x = _vBase(target) + raised;
        uint256 y = _vToken() - sold;
        return (y * curveIn) / (x + curveIn);
    }

    function _sellOut(uint256 target, uint256 raised, uint256 sold, uint256 tokensIn)
        internal pure returns (uint256)
    {
        uint256 x = _vBase(target) + raised;
        uint256 y = _vToken() - sold;
        return (x * tokensIn) / (y + tokensIn);
    }

    // Receive BNB from router swaps (creator-fee flush) and any
    // addLiquidityETH refund. Donations here are stranded: no owner,
    // no sweep, by design. (Earmarked rebate funding is accounted in
    // creatorRebateFunded, not stranded.)
    receive() external payable {}
}
