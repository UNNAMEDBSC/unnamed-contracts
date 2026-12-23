// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../Launchpad.sol";

contract MockShield {
    uint256 public totalDeposited;
    uint256 public depositCount;
    uint256 public lastOwnerId;
    uint256 public lastBlinding;
    function deposit(uint256 ownerId, uint256 blinding) external payable returns (uint256) {
        totalDeposited += msg.value;
        depositCount++;
        lastOwnerId = ownerId;
        lastBlinding = blinding;
        return 0;
    }
    receive() external payable {}
}

contract MockERC20 {
    string public name; string public symbol;
    uint8 public constant decimals = 18;
    uint256 public constant totalSupply = 1_000_000_000 ether;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    constructor(string memory n, string memory sy) { name = n; symbol = sy; balanceOf[msg.sender] = totalSupply; }
    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount; balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount); return true;
    }
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount; emit Approval(msg.sender, spender, amount); return true;
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - amount;
        balanceOf[from] -= amount; balanceOf[to] += amount;
        emit Transfer(from, to, amount); return true;
    }
}

interface IERC20Mock {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

contract MockLP {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
}

contract MockPair {
    address public token0; address public token1;
    constructor(address a, address b) { token0 = a; token1 = b; }
}

contract MockFactory {
    mapping(address => mapping(address => address)) public getPair;
    function createPair(address a, address b) external returns (address) {
        if (getPair[a][b] != address(0)) return getPair[a][b];
        MockPair p = new MockPair(a, b);
        getPair[a][b] = address(p);
        getPair[b][a] = address(p);
        return address(p);
    }
}

/// Minimal Pancake V2 router mock.
/// - swaps: 1 BNB = 1000 base units; base->token 1 base = 1000 tokens
///   (mechanics only, not a price model)
/// - addLiquidity honours minimums; `skewed` simulates a pre-created
///   pair at a bad price where only 1/10 of desired amounts would be
///   used and the rest refunded/left behind.
/// - LP minted to `to` on the MockLP token so tests can assert the
///   DEAD balance.
contract MockRouter {
    MockFactory public immutable _factory;
    MockLP public immutable lp;
    address public immutable _weth;
    uint256 public lastBnbLiq;
    uint256 public lastTokenLiq;
    address public lastLpTo;
    bool public skewed;
    uint256 public tokensForEthDivisor = 1000;
    uint256 public constant LP_MINT = 12345 ether;

    constructor(address weth_) {
        _factory = new MockFactory();
        lp = new MockLP();
        _weth = weth_;
    }
    function setSkewed(bool v) external { skewed = v; }
    function setTokensForEthDivisor(uint256 v) external { tokensForEthDivisor = v; }
    function factory() external view returns (address) { return address(_factory); }
    function WETH() external view returns (address) { return _weth; }

    function addLiquidityETH(address token, uint256 amountTokenDesired, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256)
        external payable returns (uint256, uint256, uint256)
    {
        uint256 usedToken = skewed ? amountTokenDesired / 10 : amountTokenDesired;
        uint256 usedEth = skewed ? msg.value / 10 : msg.value;
        require(usedToken >= amountTokenMin, "INSUFFICIENT_TOKEN_AMOUNT");
        require(usedEth >= amountETHMin, "INSUFFICIENT_ETH_AMOUNT");
        IERC20Mock(token).transferFrom(msg.sender, address(this), usedToken);
        if (msg.value > usedEth) {
            (bool ok,) = msg.sender.call{value: msg.value - usedEth}("");
            require(ok, "refund");
        }
        lastBnbLiq = usedEth; lastTokenLiq = usedToken; lastLpTo = to;
        _factory.createPair(token, _weth);
        lp.mint(to, LP_MINT);
        return (usedToken, usedEth, LP_MINT);
    }
    function addLiquidity(address tokenA, address tokenB, uint256 aD, uint256 bD, uint256 aMin, uint256 bMin, address to, uint256)
        external returns (uint256, uint256, uint256)
    {
        uint256 usedA = skewed ? aD / 10 : aD;
        uint256 usedB = skewed ? bD / 10 : bD;
        require(usedA >= aMin, "INSUFFICIENT_A_AMOUNT");
        require(usedB >= bMin, "INSUFFICIENT_B_AMOUNT");
        IERC20Mock(tokenA).transferFrom(msg.sender, address(this), usedA);
        IERC20Mock(tokenB).transferFrom(msg.sender, address(this), usedB);
        lastBnbLiq = usedB; lastTokenLiq = usedA; lastLpTo = to;
        _factory.createPair(tokenA, tokenB);
        lp.mint(to, LP_MINT);
        return (usedA, usedB, LP_MINT);
    }
    function swapExactETHForTokens(uint256, address[] calldata path, address to, uint256)
        external payable returns (uint256[] memory amounts)
    {
        amounts = new uint256[](2);
        amounts[0] = msg.value;
        amounts[1] = msg.value * 1000;
        IERC20Mock(path[1]).transfer(to, amounts[1]);
    }
    function swapExactTokensForETH(uint256 amountIn, uint256, address[] calldata path, address to, uint256)
        external returns (uint256[] memory amounts)
    {
        IERC20Mock(path[0]).transferFrom(msg.sender, address(this), amountIn);
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = amountIn / tokensForEthDivisor;
        (bool ok,) = to.call{value: amounts[1]}("");
        require(ok, "eth");
    }
    function swapExactTokensForTokens(uint256 amountIn, uint256, address[] calldata path, address to, uint256)
        external returns (uint256[] memory amounts)
    {
        IERC20Mock(path[0]).transferFrom(msg.sender, address(this), amountIn);
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = amountIn * 1000;
        IERC20Mock(path[1]).transfer(to, amounts[1]);
    }
    receive() external payable {}
}

/// Tries to reenter the curve while receiving sell proceeds.
contract Reenterer {
    LaunchpadCurve public curve;
    address public token;
    bool public blocked;
    bool public tried;
    constructor(LaunchpadCurve curve_) { curve = curve_; }
    function arm(address token_) external { token = token_; }
    function doPublicSell(uint256 amount) external returns (uint256) {
        LaunchToken(token).approve(address(curve), amount);
        return curve.publicSell(token, amount, 0);
    }
    receive() external payable {
        if (tried) return;
        tried = true;
        try curve.swap{value: 0.01 ether}(address(0), token, 0.01 ether, 0, address(this), "") {
            blocked = false;
        } catch {
            blocked = true;
        }
    }
}

interface Vm {
    struct Log { bytes32[] topics; bytes data; address emitter; }
    function deal(address, uint256) external;
    function prank(address) external;
    function roll(uint256) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
}

contract LaunchpadTest {
    receive() external payable {}
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    MockShield shield;
    MockRouter router;
    LaunchTokenFactory tokenFactory;
    TaxVaultFactory vaultFactory;
    LaunchpadCurve curve;
    MockERC20 wbnb;
    MockERC20 stock;
    MockERC20 orphan; // no Pancake pair
    MockERC20 usdt;

    // production graduation tiers: creator picks 4 or 8 BNB at creation;
    // existing BNB-base cases below default to the 8 BNB tier
    uint256 constant TIER_LOW = 4 ether;
    uint256 constant TIER_HIGH = 8 ether;
    uint256 constant OWNER = 111;
    uint256 constant BLIND = 222;
    // protocol 0.7 split recipients: ops 0.3 / relayer 0.1 / buyback 0.3
    address constant OPS_RECIPIENT = address(0xFEE1);
    address constant RELAYER_RECIPIENT = address(0xFEE2);
    address constant BUYBACK_RECIPIENT = address(0xFEE3);
    address constant CREATOR = address(0xC0FFEE);
    function _protocolPaid() internal view returns (uint256) {
        return OPS_RECIPIENT.balance + RELAYER_RECIPIENT.balance + BUYBACK_RECIPIENT.balance;
    }

    function setUp() public {
        shield = new MockShield();
        wbnb = new MockERC20("WBNB", "WBNB");
        stock = new MockERC20("Stock", "STK");
        orphan = new MockERC20("Orphan", "ORP");
        usdt = new MockERC20("Tether", "USDT");
        router = new MockRouter(address(wbnb));
        tokenFactory = new LaunchTokenFactory();
        vaultFactory = new TaxVaultFactory();
        curve = new LaunchpadCurve(address(shield), address(router), TIER_LOW, TIER_HIGH, OPS_RECIPIENT, RELAYER_RECIPIENT, BUYBACK_RECIPIENT,
            address(usdt), address(tokenFactory), address(vaultFactory));
        stock.transfer(address(router), 500_000_000 ether);
        usdt.transfer(address(router), 500_000_000 ether);
        // stock/WBNB pair must exist for stock-base launches
        MockFactory(router.factory()).createPair(address(stock), address(wbnb));
        vm.deal(address(router), 10000 ether);
        vm.deal(address(this), 10000 ether);
    }

    function _extra(string memory n, string memory s, address base, uint256 baseTarget)
        internal pure returns (bytes memory)
    {
        return abi.encode(n, s, bytes32(uint256(7)), OWNER, BLIND, base, baseTarget,
            "ipfs://demo-avatar", "",
            uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0),
            uint8(0), uint256(0), address(0), CREATOR);
    }

    function _mechHash(
        uint16 buyTax, uint16 sellTax, uint16 aDiv, uint16 aBuy, uint16 aMkt, uint16 aLiq,
        uint8 divAsset, uint256 minHold, address mktWallet
    ) internal view returns (bytes32) {
        return curve.mechanismHashOf(buyTax, sellTax, aDiv, aBuy, aMkt, aLiq, divAsset, minHold, mktWallet);
    }

    function _zeroMechHash() internal view returns (bytes32) {
        return _mechHash(0, 0, 0, 0, 0, 0, 0, 0, address(0));
    }

    function _extraTax(
        string memory n, string memory s, address base, uint256 baseTarget,
        uint16 buyTax, uint16 sellTax, uint16 aDiv, uint16 aBuy, uint16 aMkt, uint16 aLiq,
        uint8 divAsset, uint256 minHold, address mktWallet
    ) internal pure returns (bytes memory) {
        return abi.encode(n, s, bytes32(uint256(7)), OWNER, BLIND, base, baseTarget,
            "ipfs://demo-avatar", "",
            buyTax, sellTax, aDiv, aBuy, aMkt, aLiq, divAsset, minHold, mktWallet, CREATOR);
    }

    function _predict(string memory n, string memory s, address base, uint256 baseTarget)
        internal view returns (address)
    {
        return curve.predictToken(n, s, bytes32(uint256(7)), OWNER, BLIND, base, baseTarget, _zeroMechHash(), CREATOR, "ipfs://demo-avatar", "");
    }

    function _create(string memory n, string memory s, address base, uint256 baseTarget)
        internal returns (address)
    {
        return curve.createToken(_extra(n, s, base, baseTarget));
    }

    function _curve(address token) internal view returns (LaunchpadCurve.Curve memory) {
        return curve.getCurve(token);
    }

    // ---- original three flows, adapted to new signatures ----

    function testLaunchBuySellBnb() public {
        address token = _create("Test", "TST", address(0), TIER_HIGH);
        require(token == _predict("Test", "TST", address(0), TIER_HIGH), "predict matches");
        uint256 out = curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        require(out > 0, "buy out");
        require(LaunchToken(token).balanceOf(address(this)) == out, "balance");
        LaunchpadCurve.Curve memory cv = _curve(token);
        bool graduated = cv.graduated; uint256 raised = cv.raised; uint256 pending = cv.creatorFeesPending;
        require(!graduated && raised == 1 ether, "unnamed net enters curve in full");
        require(pending == 0, "no creator fee deducted unnamed");
        // creator 0.3% of gross accrued as rebate: net 1 ether -> 1e18*30/9900
        require(cv.creatorRebatePending == (uint256(1 ether) * 30) / 9900, "rebate exact");
        LaunchToken(token).approve(address(curve), out / 2);
        uint256 bnbOut = curve.swap(token, address(0), out / 2, 0, address(this), "");
        require(bnbOut > 0.3 ether && bnbOut < 0.6 ether, "sell out");
        // creator claim: unfunded rebate not claimable; keeper funds
        // from ops bucket, then only bound creator address can claim
        uint256 rebatePending = _curve(token).creatorRebatePending;
        require(curve.creatorOf(token) == CREATOR, "creator bound");
        vm.prank(CREATOR);
        try curve.claimCreatorFees(token) { revert("unfunded claim"); } catch {}
        curve.fundCreatorRebates{value: rebatePending}(token);
        try curve.claimCreatorFees(token) { revert("non-creator claim"); } catch {}
        uint256 creatorBefore = CREATOR.balance;
        vm.prank(CREATOR);
        (uint256 claimedBase, uint256 claimedRebate) = curve.claimCreatorFees(token);
        require(claimedBase == 0 && claimedRebate == rebatePending, "rebate claimed");
        require(CREATOR.balance - creatorBefore == rebatePending, "BNB direct to creator");
        vm.prank(CREATOR);
        try curve.claimCreatorFees(token) { revert("double claim"); } catch {}
    }

    function testGraduation8BnbTier() public {
        address token = _create("Grad", "GRD", address(0), TIER_HIGH);
        uint256 netIn = curve.maxCurveNetIn(token);
        curve.swap{value: netIn}(address(0), token, netIn, 0, address(this), "");
        LaunchpadCurve.Curve memory cv = _curve(token);
        bool graduated = cv.graduated; uint256 raised = cv.raised; uint256 sold = cv.sold; address pair = cv.pair;
        require(graduated, "graduated");
        require(raised == 0, "raised moved to LP");
        require(sold <= 800_000_000 ether && sold > 799_000_000 ether, "80% sold");
        require(router.lastTokenLiq() == 200_000_000 ether, "20% reserve to LP");
        require(router.lastBnbLiq() == TIER_HIGH, "exactly 8 BNB tier to LP");
        require(router.lastLpTo() == curve.DEAD(), "LP to dead");
        require(router.lp().balanceOf(curve.DEAD()) == router.LP_MINT(), "DEAD LP balance");
        require(pair != address(0), "pair created");
        require(curve.progressBps(token) == 10_000, "progress 100%");
    }

    function testStockBaseCurve() public {
        address token = _create("Stocky", "STKY", address(stock), 16_000 ether);
        uint256 out = curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        require(out > 0, "stock buy");
        LaunchpadCurve.Curve memory cv = _curve(token);
        address base = cv.baseAsset; uint256 target = cv.target; uint256 raised = cv.raised;
        require(base == address(stock) && target == 16_000 ether, "base recorded");
        require(raised == 1000 ether, "raised in stock, full net");
        require(cv.creatorRebatePending == (uint256(1 ether) * 30) / 9900, "rebate on BNB gross");
        LaunchToken(token).approve(address(curve), out / 2);
        uint256 bnbOut = curve.swap(token, address(0), out / 2, 0, address(this), "");
        require(bnbOut > 0.3 ether && bnbOut < 0.6 ether, "stock sell to BNB");
    }

    // ---- over-buy crossing graduation (the old ExceedsCurve revert) ----

    function testOverBuyBnbGraduatesAndExcessBuysExternal() public {
        address token = _create("Over", "OVR", address(0), TIER_HIGH);
        // small first buy, then a buy far beyond the remaining curve
        curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        uint256 balBefore = LaunchToken(token).balanceOf(address(this));
        uint256 out = curve.swap{value: 20 ether}(address(0), token, 20 ether, 0, address(this), "");
        LaunchpadCurve.Curve memory cv = _curve(token);
        bool graduated = cv.graduated; uint256 raised = cv.raised; uint256 sold = cv.sold; uint256 pending = cv.creatorFeesPending;
        require(graduated && raised == 0, "graduated by over-buy");
        require(sold > 799_000_000 ether && sold <= 800_000_000 ether, "curve filled");
        require(router.lastBnbLiq() == TIER_HIGH, "LP got exactly the 8 BNB tier");
        require(router.lp().balanceOf(curve.DEAD()) > 0, "LP burned");
        // buyer received curve tokens + external tokens for the excess
        require(out > 0, "out positive");
        require(LaunchToken(token).balanceOf(address(this)) == balBefore + out, "all delivered");
        // no excess stranded in curve: rebate is unfunded accounting only
        require(pending == 0 && address(curve).balance == 0, "curve balance zero");
    }

    function testOverBuyStockBase() public {
        address token = _create("OverStock", "OVS", address(stock), 16_000 ether);
        uint256 out = curve.swap{value: 20 ether}(address(0), token, 20 ether, 0, address(this), "");
        LaunchpadCurve.Curve memory cv = _curve(token);
        bool graduated = cv.graduated; uint256 raised = cv.raised; uint256 pending = cv.creatorFeesPending;
        require(graduated && raised == 0, "stock graduated by over-buy");
        require(router.lastTokenLiq() == 200_000_000 ether, "reserve to LP");
        require(router.lastBnbLiq() == 16_000 ether, "16k stock to LP");
        require(out > 800_000_000 ether, "curve + external tokens");
        require(LaunchToken(token).balanceOf(address(this)) == out, "delivered");
        // curve stock balance == 0 (excess spent, rebate is BNB accounting)
        require(pending == 0 && stock.balanceOf(address(curve)) == 0, "no excess stock stranded");
    }

    function testStockGraduationExact() public {
        address token = _create("StockGrad", "SGD", address(stock), 16_000 ether);
        // net BNB in: 16 BNB -> 16000 stock at mock rate, full net into curve
        uint256 netBnb = 16 ether;
        curve.swap{value: netBnb}(address(0), token, netBnb, 0, address(this), "");
        LaunchpadCurve.Curve memory cv = _curve(token);
        bool graduated = cv.graduated; address pair = cv.pair;
        require(graduated && pair != address(0), "stock graduated");
        require(router.lp().balanceOf(curve.DEAD()) == router.LP_MINT(), "DEAD LP");
    }

    // ---- boundaries ----

    function testGraduatedRejectsCurveTrades() public {
        address token = _create("Done", "DON", address(0), TIER_HIGH);
        uint256 netIn = curve.maxCurveNetIn(token);
        uint256 out = curve.swap{value: netIn}(address(0), token, netIn, 0, address(this), "");
        try curve.swap{value: 0.1 ether}(address(0), token, 0.1 ether, 0, address(this), "") {
            revert("buy after graduation should revert");
        } catch {}
        LaunchToken(token).approve(address(curve), out / 10);
        try curve.swap(token, address(0), out / 10, 0, address(this), "") {
            revert("sell after graduation should revert");
        } catch {}
    }

    function testSellAllAndSellTooMuch() public {
        address token = _create("SellAll", "SAL", address(0), TIER_HIGH);
        uint256 out = curve.swap{value: 2 ether}(address(0), token, 2 ether, 0, address(this), "");
        // sell more than sold reverts (even with allowance)
        LaunchToken(token).approve(address(curve), out + 1 ether);
        try curve.swap(token, address(0), out + 1, 0, address(this), "") {
            revert("oversell should revert");
        } catch {}
        // sell everything unnamed: full gross returns, nothing deducted
        uint256 bnbOut = curve.swap(token, address(0), out, 0, address(this), "");
        LaunchpadCurve.Curve memory cv = _curve(token);
        uint256 raised = cv.raised; uint256 sold = cv.sold;
        require(sold == 0, "sold back to zero");
        require(raised <= 2, "raised dust only"); // rounding wei
        require(bnbOut > 1.99 ether && bnbOut <= 2 ether, "sell-all proceeds full gross");
    }

    function testZeroAmountsRevert() public {
        address token = _create("Zero", "ZRO", address(0), TIER_HIGH);
        try curve.swap{value: 0}(address(0), token, 0, 0, address(this), "") {
            revert("zero buy should revert");
        } catch {}
        try curve.swap(token, address(0), 0, 0, address(this), "") {
            revert("zero sell should revert");
        } catch {}
        // sell carrying BNB value reverts instead of stranding it
        uint256 out = curve.swap{value: 0.5 ether}(address(0), token, 0.5 ether, 0, address(this), "");
        LaunchToken(token).approve(address(curve), out);
        try curve.swap{value: 0.01 ether}(token, address(0), out, 0, address(this), "") {
            revert("sell with value should revert");
        } catch {}
    }

    function testMultipleTradesAccounting() public {
        address token = _create("Multi", "MLT", address(0), TIER_HIGH);
        uint256 a = curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        uint256 b = curve.swap{value: 3 ether}(address(0), token, 3 ether, 0, address(this), "");
        LaunchToken(token).approve(address(curve), a);
        curve.swap(token, address(0), a, 0, address(this), "");
        uint256 c = curve.swap{value: 0.7 ether}(address(0), token, 0.7 ether, 0, address(this), "");
        LaunchpadCurve.Curve memory cv = _curve(token);
        uint256 raised = cv.raised; uint256 sold = cv.sold; uint256 pending = cv.creatorFeesPending;
        require(sold == b + c, "sold tracks holdings");
        require(LaunchToken(token).balanceOf(address(this)) == sold, "holdings == sold");
        // every wei in the curve is raised (rebates unfunded, public fees none)
        require(pending == 0 && address(curve).balance == raised, "balance invariant");
        require(curve.progressBps(token) == (raised * 10_000) / TIER_HIGH, "progress");
        require(curve.spotPrice(token) > 0, "spot price");
    }

    function testMinOutSlippage() public {
        address token = _create("Slip", "SLP", address(0), TIER_HIGH);
        uint256 quoted = curve.quoteBuy(token, 1 ether);
        try curve.swap{value: 1 ether}(address(0), token, 1 ether, quoted + 1, address(this), "") {
            revert("minOut should revert");
        } catch {}
        uint256 out = curve.swap{value: 1 ether}(address(0), token, 1 ether, quoted, address(this), "");
        require(out == quoted, "quote matches execution");
    }

    // ---- creator fees ----

    function testCreatorClaimPartialFundingAndPublicFees() public {
        address token = _create("Fees", "FEE", address(0), TIER_HIGH);
        require(curve.creatorTokens(CREATOR).length == 1, "creator token list");
        curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        uint256 p1 = _curve(token).creatorRebatePending;
        curve.fundCreatorRebates{value: p1}(token);
        vm.prank(CREATOR);
        (, uint256 c1) = curve.claimCreatorFees(token);
        require(c1 == p1, "rebate claimed in full");
        curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        uint256 p2 = _curve(token).creatorRebatePending;
        // partial funding: only funded part claimable, remainder pending
        curve.fundCreatorRebates{value: p2 / 2}(token);
        (uint256 claimBase, uint256 claimRebate) = curve.creatorClaimable(token);
        require(claimBase == 0 && claimRebate == p2 / 2, "claimable view");
        vm.prank(CREATOR);
        (, uint256 c2) = curve.claimCreatorFees(token);
        require(c2 == p2 / 2, "partial rebate claim");
        require(_curve(token).creatorRebatePending == p2 - p2 / 2, "remainder pending");
        // public-mode fees accrue to same creator and claim together
        curve.publicBuy{value: 1 ether}(token, 0);
        uint256 pubPending = _curve(token).creatorFeesPending;
        require(pubPending == (uint256(1 ether) * 30) / 10_000, "public creator 0.3%");
        uint256 creatorBefore = CREATOR.balance;
        vm.prank(CREATOR);
        (uint256 cBase, uint256 cRebate) = curve.claimCreatorFees(token);
        require(cBase == pubPending && cRebate == 0, "public fees claimed, unfunded rebate stays");
        require(CREATOR.balance - creatorBefore == pubPending, "public BNB direct");
        require(_curve(token).creatorFeesClaimed == c1 + c2 + pubPending, "lifetime claimed");
    }

    function testStockCreatorClaimPaysBase() public {
        address token = _create("StockFee", "SFE", address(stock), 16_000 ether);
        curve.publicBuy{value: 1 ether}(token, 0);
        uint256 pending = _curve(token).creatorFeesPending;
        require(pending > 0, "pending stock fee");
        try curve.claimCreatorFees(token) { revert("non-creator stock claim"); } catch {}
        uint256 stockBefore = stock.balanceOf(CREATOR);
        vm.prank(CREATOR);
        (uint256 claimedBase,) = curve.claimCreatorFees(token);
        require(claimedBase == pending, "stock fee claimed");
        require(stock.balanceOf(CREATOR) - stockBefore == pending, "base asset direct to creator");
    }

    function testProtocolSplitThreeWays() public {
        address token = _create("Split", "SPL", address(0), TIER_HIGH);
        uint256 opsBefore = OPS_RECIPIENT.balance;
        uint256 relBefore = RELAYER_RECIPIENT.balance;
        uint256 buyBefore = BUYBACK_RECIPIENT.balance;
        curve.publicBuy{value: 4 ether}(token, 0);
        // gross 4 (inside the 8 BNB tier): protocol 0.028 = ops 0.012 +
        // relayer 0.004 + buyback 0.012
        require(OPS_RECIPIENT.balance - opsBefore == 0.012 ether, "ops 0.3% of gross");
        require(RELAYER_RECIPIENT.balance - relBefore == 0.004 ether, "relayer 0.1% of gross");
        require(BUYBACK_RECIPIENT.balance - buyBefore == 0.012 ether, "buyback 0.3% of gross");
    }

    // ---- launch validation / squatting ----

    function testSquattingCannotStealCreatorParams() public {
        address intended = _predict("Mine", "MINE", address(0), TIER_HIGH);
        // attacker copies name/symbol/salt, substitutes own ownerId
        bytes memory evil = abi.encode("Mine", "MINE", bytes32(uint256(7)), uint256(999), BLIND, address(0), TIER_HIGH, "", "", uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint8(0), uint256(0), address(0), CREATOR);
        address evilToken = curve.createToken(evil);
        require(evilToken != intended, "different params, different address");
        bool existsIntended = _curve(intended).exists;
        require(!existsIntended, "intended not squatted");
        address created = _create("Mine", "MINE", address(0), TIER_HIGH);
        require(created == intended, "creator still gets intended address");
        // idempotent re-create
        require(_create("Mine", "MINE", address(0), TIER_HIGH) == intended, "idempotent");
        require(curve.launchedCount() == 2, "two distinct tokens");
    }

    function testLaunchValidation() public {
        // empty name
        try curve.createToken(_extra("", "X", address(0), TIER_HIGH)) { revert("empty name"); } catch {}
        // symbol too long
        try curve.createToken(_extra("Name", "TOOLONGSYMBOL12345", address(0), TIER_HIGH)) { revert("long symbol"); } catch {}
        // ownerId zero
        bytes memory badOwner = abi.encode("N", "S", bytes32(uint256(1)), uint256(0), BLIND, address(0), TIER_HIGH, "", "", uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint8(0), uint256(0), address(0), CREATOR);
        try curve.createToken(badOwner) { revert("zero owner"); } catch {}
        // BNB base with a baseTarget that is neither tier
        try curve.createToken(_extra("N", "S", address(0), 5)) { revert("bnb target"); } catch {}
        // stock base target zero / absurd
        try curve.createToken(_extra("N", "S", address(stock), 0)) { revert("zero stock target"); } catch {}
        try curve.createToken(_extra("N", "S", address(stock), 1e37)) { revert("huge stock target"); } catch {}
        // base without Pancake pair
        try curve.createToken(_extra("N", "S", address(orphan), 1000 ether)) { revert("orphan base"); } catch {}
        // base == WBNB
        try curve.createToken(_extra("N", "S", address(wbnb), 16 ether)) { revert("wbnb base"); } catch {}
        require(curve.launchedCount() == 0, "nothing launched");
    }

    function testQuoteGuards() public {
        address ghost = address(0xBEEF);
        try curve.quoteBuy(ghost, 1 ether) { revert("quote ghost"); } catch {}
        address stockToken = _create("QuoteStock", "QST", address(stock), 16_000 ether);
        // BNB quote on stock-base token must not silently misprice
        try curve.quoteBuy(stockToken, 1 ether) { revert("bnb quote on stock"); } catch {}
        require(curve.quoteBuyBase(stockToken, 1000 ether) > 0, "base quote works");
        address token = _create("Quote", "QTE", address(0), TIER_HIGH);
        // huge quote does not overflow and caps at curve supply
        uint256 q = curve.quoteBuy(token, 1e30);
        require(q <= 800_000_000 ether, "quote capped");
        uint256 netIn = curve.maxCurveNetIn(token);
        curve.swap{value: netIn}(address(0), token, netIn, 0, address(this), "");
        try curve.quoteBuy(token, 1 ether) { revert("quote graduated"); } catch {}
        require(curve.maxCurveNetIn(token) == 0, "no curve room after graduation");
    }

    // ---- graduation griefing ----

    function testSkewedPrePoolBlocksGraduationSafely() public {
        address token = _create("Grief", "GRF", address(0), TIER_HIGH);
        curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        uint256 raisedBefore = _curve(token).raised;
        router.setSkewed(true);
        uint256 netIn = curve.maxCurveNetIn(token);
        try curve.swap{value: netIn}(address(0), token, netIn, 0, address(this), "") {
            revert("skewed graduation should revert");
        } catch {}
        LaunchpadCurve.Curve memory cv = _curve(token);
        bool graduated = cv.graduated; uint256 raisedAfter = cv.raised;
        require(!graduated, "not graduated");
        require(raisedAfter == raisedBefore, "funds intact on curve");
        // sells still work while graduation is blocked
        uint256 bal = LaunchToken(token).balanceOf(address(this));
        LaunchToken(token).approve(address(curve), bal / 2);
        uint256 bnbOut = curve.swap(token, address(0), bal / 2, 0, address(this), "");
        require(bnbOut > 0, "exit still open");
        router.setSkewed(false);
        uint256 netIn2 = curve.maxCurveNetIn(token);
        curve.swap{value: netIn2}(address(0), token, netIn2, 0, address(this), "");
        bool graduated2 = _curve(token).graduated;
        require(graduated2, "graduates once pool is sane");
    }

    // ---- reentrancy ----

    function testReentrancyBlocked() public {
        address token = _create("Reenter", "REN", address(0), TIER_HIGH);
        uint256 out = curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        Reenterer attacker = new Reenterer(curve);
        attacker.arm(token);
        vm.deal(address(attacker), 1 ether);
        LaunchToken(token).approve(address(curve), out / 2);
        uint256 bnbOut = curve.swap(token, address(0), out / 2, 0, address(attacker), "");
        require(bnbOut > 0, "sell succeeded");
        require(attacker.tried() && attacker.blocked(), "reentry blocked");
    }

    // ---- direct launch + first buy (non-router path) ----

    function testDirectLaunchFirstBuy() public {
        address predicted = _predict("Direct", "DIR", address(0), TIER_HIGH);
        uint256 out = curve.swap{value: 0.5 ether}(
            address(0), predicted, 0.5 ether, 0, address(this), _extra("Direct", "DIR", address(0), TIER_HIGH)
        );
        require(out > 0 && LaunchToken(predicted).balanceOf(address(this)) == out, "direct launch buy");
    }

    // ---- flap-shape curve params, scaled to the tiers ----
    // flap at its 16 BNB target: r=6.14 BNB, h=107,036,752,
    // K=6,797,205,657.28. This curve keeps the shape and scales r with
    // the chosen tier (2026-12-23: 4 / 8 BNB tiers replace 16), so the
    // 8 BNB tier below is flap's shape at exactly half scale: r=3.07.
    // Tolerances are ~0.1% bands around the analytic values, wide
    // enough for integer rounding, tight enough to catch shape drift.

    function testFlapCurveParams() public {
        address token = _create("FlapShape", "FLP", address(0), TIER_HIGH);
        // opening market cap = spot * total supply ~= 2.773 BNB (8 tier)
        uint256 openMcap = (curve.spotPrice(token) * curve.TOTAL_SUPPLY()) / 1e18;
        require(openMcap > 2.77 ether && openMcap < 2.78 ether, "8-tier opening mcap ~2.77 BNB");
        // filling the curve quotes the full 800M (raw curve output at
        // 8 BNB in is ~800.03M, capped at curve supply); selling the
        // 800M raises ~= 8 BNB, so graduation lands on the tier target
        uint256 netIn = curve.maxCurveNetIn(token);
        require(netIn == TIER_HIGH, "curve room is the 8 BNB tier");
        require(curve.quoteBuy(token, netIn) == curve.CURVE_SUPPLY(), "fill quote = 800M");
        // curve-end price (raised=8, sold=800M, r=3.07) ~= 36.1 BNB mcap;
        // external pool opens at 8/200M = 40 BNB mcap, ~11% step up,
        // flap's own shape, kept intentionally
        uint256 endPrice = ((3.07 ether + TIER_HIGH) * 1e18) / (curve.V_TOKEN() - curve.CURVE_SUPPLY());
        uint256 endMcap = (endPrice * curve.TOTAL_SUPPLY()) / 1e18;
        require(endMcap > 36 ether && endMcap < 36.2 ether, "curve-end mcap ~36.1 BNB");
        uint256 outerPrice = (TIER_HIGH * 1e18) / curve.RESERVE_SUPPLY();
        uint256 outerMcap = (outerPrice * curve.TOTAL_SUPPLY()) / 1e18;
        require(outerMcap == 40 ether, "external opening mcap 40 BNB");
        require(outerPrice * 100 > endPrice * 110 && outerPrice * 100 < endPrice * 112, "~11% graduation step");
        // actual near-fill spot approaches the curve-end price
        curve.swap{value: (netIn * 999) / 1000}(address(0), token, (netIn * 999) / 1000, 0, address(this), "");
        uint256 nearMcap = (curve.spotPrice(token) * curve.TOTAL_SUPPLY()) / 1e18;
        require(nearMcap > 35 ether && nearMcap < 36.2 ether, "near-fill spot ~ curve end");
        // stock-base target scales vBase proportionally: 16,000 target
        // opens at 5,546 base units market cap, same shape
        address stockToken = _create("FlapStock", "FLS", address(stock), 16_000 ether);
        uint256 stockOpenMcap = (curve.spotPrice(stockToken) * curve.TOTAL_SUPPLY()) / 1e18;
        require(stockOpenMcap > 5_540 ether && stockOpenMcap < 5_560 ether, "stock base same shape");
    }

    // ---- terminal/indexer event fields (2026-12-22) ----

    struct LaunchedData { string nm; string sy; address ba; uint256 tg; string img; string meta;
        uint16 buyTax; uint16 sellTax; uint16 aDiv; uint16 aBuy; uint16 aMkt; uint16 aLiq;
        uint8 divAsset; uint256 minHold; address mktWallet; address vault; address creator; }
    struct BuyData { uint256 curveIn; uint256 tokensOut; uint256 raised; uint256 excess;
        uint256 sold; uint256 rB; uint256 rT; uint256 spot; uint256 prog; }
    struct SellData { uint256 tokensIn; uint256 gross; uint256 bnbOut; uint256 raised;
        uint256 sold; uint256 rB; uint256 rT; uint256 spot; uint256 prog; }

    function testTerminalEvents() public {
        vm.recordLogs();
        address token = _create("Avatar", "AVA", address(0), TIER_HIGH);
        uint256 out = curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        LaunchToken(token).approve(address(curve), out / 4);
        curve.swap(token, address(0), out / 4, 0, address(this), "");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 saw;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != address(curve) || logs[i].topics.length == 0) continue;
            bytes32 sig = logs[i].topics[0];
            if (sig == keccak256("Launched(address,string,string,address,uint256,string,string,uint16,uint16,uint16,uint16,uint16,uint16,uint8,uint256,address,address,address)")) {
                saw |= 1;
                LaunchedData memory d;
                (d.nm, d.sy, d.ba, d.tg, d.img, d.meta, d.buyTax, d.sellTax,
                    d.aDiv, d.aBuy, d.aMkt, d.aLiq, d.divAsset, d.minHold, d.mktWallet, d.vault, d.creator) =
                    abi.decode(logs[i].data, (string, string, address, uint256, string, string,
                        uint16, uint16, uint16, uint16, uint16, uint16, uint8, uint256, address, address, address));
                require(keccak256(bytes(d.nm)) == keccak256("Avatar"), "launched name");
                require(keccak256(bytes(d.img)) == keccak256("ipfs://demo-avatar"), "launched imageURI");
                require(d.ba == address(0) && d.tg == TIER_HIGH && bytes(d.meta).length == 0, "launched fields");
                require(d.buyTax == 0 && d.sellTax == 0 && d.vault == address(0) && d.creator == CREATOR, "launched no-tax mechanism + creator");
            } else if (sig == keccak256("CurveBuy(address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,address)")) {
                saw |= 2;
                BuyData memory d;
                (d.curveIn, d.tokensOut, d.raised, d.excess, d.sold, d.rB, d.rT, d.spot, d.prog) =
                    abi.decode(logs[i].data, (uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256));
                require(d.tokensOut == out && d.sold == out && d.excess == 0, "buy amounts");
                require(d.rB == (TIER_HIGH * 614) / 1600 + d.raised, "buy reserveBase");
                require(d.rT == curve.V_TOKEN() - d.sold, "buy reserveToken");
                require(d.spot == (d.rB * 1e18) / d.rT, "buy spot from reserves");
                require(d.prog == (d.raised * 10_000) / TIER_HIGH, "buy progress");
                // unnamed pool trade: trader topic is the zero address
                require(logs[i].topics[2] == bytes32(0), "buy trader unnamed");
            } else if (sig == keccak256("CurveSell(address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,address)")) {
                saw |= 4;
                SellData memory d;
                (d.tokensIn, d.gross, d.bnbOut, d.raised, d.sold, d.rB, d.rT, d.spot, d.prog) =
                    abi.decode(logs[i].data, (uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256));
                require(d.tokensIn == out / 4 && d.gross == d.bnbOut && d.bnbOut > 0, "unnamed sell full gross");
                require(d.sold == out - out / 4, "sell sold");
                require(d.spot == curve.spotPrice(token), "sell spot = live spot");
                require(d.rB == (TIER_HIGH * 614) / 1600 + d.raised, "sell reserveBase");
                require(d.prog == (d.raised * 10_000) / TIER_HIGH, "sell progress");
                require(logs[i].topics[2] == bytes32(0), "sell trader unnamed");
            }
        }
        require(saw == 7, "all terminal events emitted");
        bytes memory longImg = abi.encode("L", "L", bytes32(uint256(9)), OWNER, BLIND,
            address(0), TIER_HIGH, _longString(), "",
            uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0),
            uint8(0), uint256(0), address(0), CREATOR);
        try curve.createToken(longImg) { revert("long imageURI accepted"); } catch {}
    }

    // ---- public direct buy/sell (2026-12-22: both modes) ----

    function testPublicBuySellFeesAndTraderEvent() public {
        address token = _create("Public", "PUB", address(0), TIER_HIGH);
        uint256 feeBefore = _protocolPaid();
        vm.recordLogs();
        uint256 out = curve.publicBuy{value: 1 ether}(token, 0);
        require(out > 0, "public buy out");
        require(LaunchToken(token).balanceOf(address(this)) == out, "tokens in buyer wallet");
        // total 1%: protocol 0.7% of gross to feeRecipient, creator 0.3%
        // pending, 99% into the curve
        require(_protocolPaid() - feeBefore == 0.007 ether, "protocol 0.7% paid");
        LaunchpadCurve.Curve memory cv = _curve(token);
        require(cv.creatorFeesPending == (uint256(1 ether) * 30) / 10_000, "creator 0.3% of gross");
        require(cv.raised == 0.99 ether, "99% into curve");
        require(address(curve).balance == cv.raised + cv.creatorFeesPending, "balance invariant");
        // same gross unnamed (router nets 1% first, full net into curve) buys the same
        address token2 = _create("PublicTwin", "PUB2", address(0), TIER_HIGH);
        uint256 out2 = curve.swap{value: 0.99 ether}(address(0), token2, 0.99 ether, 0, address(this), "");
        require(out == out2, "public and unnamed fills match");
        // event trader topic is the real buyer
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool sawTrader; bool sawUnnamed;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == address(curve) && logs[i].topics.length == 3
                && logs[i].topics[0] == keccak256("CurveBuy(address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,address)")) {
                address tr = address(uint160(uint256(logs[i].topics[2])));
                if (tr == address(this)) sawTrader = true;
                if (tr == address(0)) sawUnnamed = true;
            }
        }
        require(sawTrader, "public CurveBuy trader is buyer");
        require(sawUnnamed, "unnamed twin trader is zero");
        // sell half back publicly
        LaunchToken(token).approve(address(curve), out / 2);
        uint256 balBefore = address(this).balance;
        uint256 feeBefore2 = _protocolPaid();
        uint256 bnbOut = curve.publicSell(token, out / 2, 0);
        require(bnbOut > 0.3 ether && bnbOut < 0.6 ether, "public sell out");
        require(address(this).balance - balBefore == bnbOut, "seller paid");
        uint256 sellFee = _protocolPaid() - feeBefore2;
        // protocol fee is 0.7% of gross; seller gets 99% of gross
        require(sellFee > 0 && bnbOut * 70 + 10000 >= sellFee * 9900 && bnbOut * 70 <= sellFee * 9900 + 10000, "sell protocol 0.7% of gross");
        LaunchpadCurve.Curve memory cv2 = _curve(token);
        LaunchpadCurve.Curve memory twin = _curve(token2);
        require(address(curve).balance == cv2.raised + cv2.creatorFeesPending
            + twin.raised + twin.creatorRebateFunded, "invariant after sell");
    }

    function testPublicOverBuyGraduatesExcessExternal() public {
        address token = _create("PublicOver", "POVR", address(0), TIER_HIGH);
        uint256 feeBefore = _protocolPaid();
        uint256 out = curve.publicBuy{value: 20 ether}(token, 0);
        LaunchpadCurve.Curve memory cv = _curve(token);
        require(cv.graduated && cv.raised == 0, "public over-buy graduates");
        require(router.lastBnbLiq() == TIER_HIGH, "LP exactly the 8 BNB tier");
        require(router.lp().balanceOf(curve.DEAD()) > 0, "LP burned");
        require(out > 800_000_000 ether, "curve + external tokens to wallet");
        require(LaunchToken(token).balanceOf(address(this)) == out, "all delivered");
        // 1% only on the curve portion (gross curve portion = 8/0.99),
        // external excess carries no launchpad fee
        uint256 expectedProtocol = (TIER_HIGH * 70 + 9899) / 9900;
        require(_protocolPaid() - feeBefore == expectedProtocol, "protocol 0.7% curve portion only");
        require(cv.creatorFeesPending == (TIER_HIGH * 30) / 9900, "creator 0.3% curve portion");
        require(address(curve).balance == cv.creatorFeesPending, "only creator pending left");
    }

    function testPublicSlippageAndGuards() public {
        address token = _create("PublicSlip", "PSLP", address(0), TIER_HIGH);
        uint256 quoted = curve.quoteBuy(token, 0.99 ether); // curve input = gross * 99%
        try curve.publicBuy{value: 1 ether}(token, quoted + 1) {
            revert("public buy minOut should revert");
        } catch {}
        uint256 out = curve.publicBuy{value: 1 ether}(token, quoted);
        require(out == quoted, "public quote matches");
        LaunchToken(token).approve(address(curve), out / 2);
        try curve.publicSell(token, out / 2, 10 ether) {
            revert("public sell minOut should revert");
        } catch {}
        try curve.publicBuy{value: 0}(token, 0) { revert("zero public buy"); } catch {}
        try curve.publicSell(token, 0, 0) { revert("zero public sell"); } catch {}
        try curve.publicBuy{value: 0.1 ether}(address(0xBEEF), 0) { revert("ghost token"); } catch {}
        // sell without allowance reverts
        LaunchToken(token).approve(address(curve), 0);
        try curve.publicSell(token, out / 4, 0) { revert("no allowance"); } catch {}
    }

    function testPublicGraduatedRejects() public {
        address token = _create("PublicDone", "PDON", address(0), TIER_HIGH);
        uint256 out = curve.publicBuy{value: 20 ether}(token, 0);
        try curve.publicBuy{value: 0.1 ether}(token, 0) {
            revert("public buy after graduation should revert");
        } catch {}
        LaunchToken(token).approve(address(curve), out / 10);
        try curve.publicSell(token, out / 10, 0) {
            revert("public sell after graduation should revert");
        } catch {}
    }

    function testPublicStockBaseBuySell() public {
        address token = _create("PublicStock", "PSTK", address(stock), 16_000 ether);
        uint256 feeBefore = _protocolPaid();
        uint256 out = curve.publicBuy{value: 1 ether}(token, 0);
        require(out > 0, "public stock buy");
        require(_protocolPaid() - feeBefore == 0.007 ether, "protocol 0.7% in BNB");
        LaunchpadCurve.Curve memory cv = _curve(token);
        // baseIn = 0.993 BNB * 1000 = 993 stock; creator = 993*30/9930 = 3 stock
        require(cv.creatorFeesPending == 3 ether, "creator 0.3% in base");
        require(cv.raised == 990 ether, "99% gross-equivalent into curve");
        LaunchToken(token).approve(address(curve), out / 2);
        uint256 bnbOut = curve.publicSell(token, out / 2, 0);
        require(bnbOut > 0.3 ether && bnbOut < 0.6 ether, "public stock sell to BNB");
    }


    // ---- new fee split: public sell exact, unnamed rebate ----

    function testPublicSellSplitExact() public {
        address token = _create("PubSellExact", "PSE", address(0), TIER_HIGH);
        uint256 out = curve.publicBuy{value: 2 ether}(token, 0);
        uint256 gross = curve.quoteSell(token, out);
        uint256 feeBefore = _protocolPaid();
        uint256 creatorBefore = _curve(token).creatorFeesPending;
        LaunchToken(token).approve(address(curve), out);
        uint256 bnbOut = curve.publicSell(token, out, 0);
        uint256 protocol = (gross * 70) / 10_000;
        uint256 creator = (gross * 30) / 10_000;
        require(_protocolPaid() - feeBefore == protocol, "protocol 0.7% of gross");
        require(_curve(token).creatorFeesPending - creatorBefore == creator, "creator 0.3% of gross");
        require(bnbOut == gross - protocol - creator, "seller 99% of gross");
    }

    function testUnnamedRebateStockBaseAndCrossing() public {
        address token = _create("RebateStock", "RBS", address(stock), 16_000 ether);
        uint256 out = curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        uint256 rebate1 = _curve(token).creatorRebatePending;
        require(rebate1 == (uint256(1 ether) * 30) / 9900, "buy rebate on BNB gross");
        LaunchToken(token).approve(address(curve), out / 2);
        uint256 bnbOut = curve.swap(token, address(0), out / 2, 0, address(this), "");
        uint256 rebate2 = _curve(token).creatorRebatePending - rebate1;
        require(rebate2 == (bnbOut * 30) / 10_000, "sell rebate on BNB gross");
        // crossing buy: rebate only on the 8 BNB tier curve portion
        address token2 = _create("RebateCross", "RBC", address(0), TIER_HIGH);
        curve.swap{value: 20 ether}(address(0), token2, 20 ether, 0, address(this), "");
        require(_curve(token2).graduated, "crossed");
        require(_curve(token2).creatorRebatePending == (TIER_HIGH * 30) / 9900,
            "rebate curve portion only, excess untaxed by launchpad");
    }

    // ---- token tax mechanism ----

    address constant MKT = address(0xBEEF01);

    function _createTax(string memory n, string memory s, address mktWallet) internal returns (address) {
        return curve.createToken(_extraTax(n, s, address(0), TIER_HIGH,
            500, 500, 4000, 3000, 2000, 1000, 0, 0, mktWallet));
    }

    function testTaxInnerBuySellDeduction() public {
        address token = _createTax("Taxed", "TAX", MKT);
        LaunchpadCurve.Curve memory cv0 = _curve(token);
        require(cv0.vault != address(0), "vault deployed");
        require(LaunchToken(token).vault() == cv0.vault, "token vault immutable");
        require(LaunchToken(token).buyTaxBps() == 500 && LaunchToken(token).sellTaxBps() == 500, "tax immutable");
        address vault = cv0.vault;
        // public buy: quote is net of buy tax, sold is gross
        uint256 quoted = curve.quoteBuy(token, 0.99 ether);
        uint256 out = curve.publicBuy{value: 1 ether}(token, 0);
        require(out == quoted, "quote net of buy tax");
        uint256 sold1 = _curve(token).sold;
        require(LaunchToken(token).balanceOf(vault) == (sold1 * 500) / 10_000, "buy tax to vault");
        require(out == sold1 - LaunchToken(token).balanceOf(vault), "buyer net");
        // unnamed buy: tax deducted too, privacy pool cannot bypass
        uint256 balBefore = LaunchToken(token).balanceOf(address(this));
        uint256 out2 = curve.swap{value: 0.99 ether}(address(0), token, 0.99 ether, 0, address(this), "");
        uint256 gross2 = _curve(token).sold - sold1;
        require(out2 == gross2 - (gross2 * 500) / 10_000, "unnamed buy net of tax");
        require(LaunchToken(token).balanceOf(address(this)) - balBefore == out2, "unnamed delivered net");
        // sell: sell tax to vault first, remainder enters curve
        uint256 sellAmt = out / 2;
        uint256 grossQuote = curve.quoteSell(token, sellAmt);
        uint256 vaultBefore = LaunchToken(token).balanceOf(vault);
        uint256 soldBefore = _curve(token).sold;
        LaunchToken(token).approve(address(curve), sellAmt);
        uint256 bnbOut = curve.publicSell(token, sellAmt, 0);
        uint256 sellTax = (sellAmt * 500) / 10_000;
        require(LaunchToken(token).balanceOf(vault) - vaultBefore == sellTax, "sell tax to vault");
        require(soldBefore - _curve(token).sold == sellAmt - sellTax, "sold drops by after-tax remainder");
        uint256 expectedOut = grossQuote - (grossQuote * 30) / 10_000 - (grossQuote * 70) / 10_000;
        require(bnbOut == expectedOut, "sell proceeds on after-tax remainder");
        // ordinary wallet transfer untaxed (no pair yet)
        address actor = address(0xA11CE);
        LaunchToken(token).transfer(actor, 1000 ether);
        require(LaunchToken(token).balanceOf(actor) == 1000 ether, "wallet transfer untaxed");
        // dedicated vault entry points reject everyone else
        try curve.sellTaxTokens(token, 1 ether) { revert("sellTaxTokens only vault"); } catch {}
        try curve.taxBuy{value: 0.1 ether}(token) { revert("taxBuy only vault"); } catch {}
    }

    function testProcessTaxFourAllocationsAndBuyback() public {
        address token = _createTax("ProcTax", "PTX", MKT);
        curve.publicBuy{value: 2 ether}(token, 0);
        address vaultAddr = _curve(token).vault;
        TaxVault vault = TaxVault(payable(vaultAddr));
        uint256 taxBal = LaunchToken(token).balanceOf(vaultAddr);
        require(taxBal > 0, "tax accumulated");
        // min-out guards revert whole, tax balance intact
        try vault.processTax(100 ether, 0) { revert("minSellOut"); } catch {}
        try vault.processTax(0, type(uint256).max / 2) { revert("minBuybackOut"); } catch {}
        require(LaunchToken(token).balanceOf(vaultAddr) == taxBal, "tax intact after reverts");
        vm.roll(block.number + 1);
        uint256 mktBefore = MKT.balance;
        uint256 deadBefore = LaunchToken(token).balanceOf(curve.DEAD());
        uint256 proceeds = vault.processTax(0, 0);
        require(proceeds > 0, "proceeds");
        require(LaunchToken(token).balanceOf(vaultAddr) == 0, "tax tokens sold");
        uint256 divBnb = (proceeds * 4000) / 10_000;
        uint256 buyBnb = (proceeds * 3000) / 10_000;
        uint256 mktBnb = (proceeds * 2000) / 10_000;
        require(MKT.balance - mktBefore == mktBnb, "marketing 20%");
        require(vault.liquidityBnbAccrued() == proceeds - divBnb - buyBnb - mktBnb, "liquidity 10% accrued");
        require(vault.epochCount() == 1, "dividend epoch");
        TaxVault.DividendEpoch memory e = vault.getEpoch(0);
        require(e.amount == divBnb && e.privacyAmount == 0 && e.publicAmount == divBnb, "dividend 40% epoch");
        require(LaunchToken(token).balanceOf(curve.DEAD()) > deadBefore, "buyback burned to DEAD");
        // liquidity cannot pair before graduation
        try vault.addLiquidityFromTax(0, 0) { revert("liquidity inner stage"); } catch {}
        // sole public holder claims the full epoch; second claim is zero
        uint256 balBefore = address(this).balance;
        uint256 claimed = vault.claimDividends();
        require(claimed == divBnb, "sole holder claims epoch");
        require(address(this).balance - balBefore == claimed, "claim paid");
        require(vault.totalDividendsPaid() == claimed, "totalDividendsPaid");
        require(vault.claimDividends() == 0, "no double claim");
    }

    function testDividendClaimThresholdCheckpointPrivacy() public {
        address token = curve.createToken(_extraTax("DivTax", "DVT", address(0), TIER_HIGH,
            500, 500, 4000, 3000, 2000, 1000, 0, 10_000_000 ether, MKT));
        address vaultAddr = _curve(token).vault;
        TaxVault vault = TaxVault(payable(vaultAddr));
        address big = address(0xB16);
        address small = address(0x5AA11);
        address flash = address(0xF1A5);
        vm.deal(big, 10 ether); vm.deal(small, 10 ether); vm.deal(flash, 10 ether);
        vm.prank(big);
        curve.publicBuy{value: 1 ether}(token, 0);
        vm.prank(small);
        curve.publicBuy{value: 0.01 ether}(token, 0);
        require(LaunchToken(token).balanceOf(small) < 10_000_000 ether, "small below threshold");
        // unnamed holding: shield is holder of record
        curve.swap{value: 0.5 ether}(address(0), token, 0.5 ether, 0, address(shield), "");
        uint256 bigBal = LaunchToken(token).balanceOf(big);
        vm.roll(block.number + 1);
        vault.processTax(0, 0);
        TaxVault.DividendEpoch memory e = vault.getEpoch(0);
        require(e.privacyAmount > 0, "privacy share carved out");
        require(vault.privacyDividendAccrued() == e.privacyAmount, "privacy accrued");
        require(e.publicEligibleSupply == bigBal + LaunchToken(token).balanceOf(small), "public eligible");
        // flash buy after the epoch earns nothing from it
        vm.prank(flash);
        curve.publicBuy{value: 1 ether}(token, 0);
        vm.prank(flash);
        require(vault.claimDividends() == 0, "flash buyer gets nothing");
        // below-threshold holder gets nothing
        vm.prank(small);
        require(vault.claimDividends() == 0, "below minHold gets nothing");
        // big holder claims pro-rata by snapshot balance
        uint256 expected = (e.publicAmount * bigBal) / e.publicEligibleSupply;
        uint256 bigBefore = big.balance;
        vm.prank(big);
        uint256 claimed = vault.claimDividends();
        require(claimed == expected && claimed > 0, "pro-rata claim");
        require(big.balance - bigBefore == claimed, "claim paid to holder");
        // privacy release: only shield, deposits a note
        try vault.releasePrivacyDividends(1, 999, 888) { revert("only shield releases"); } catch {}
        uint256 rel = e.privacyAmount / 2;
        uint256 shieldBefore = shield.totalDeposited();
        vm.prank(address(shield));
        vault.releasePrivacyDividends(rel, 999, 888);
        require(shield.totalDeposited() - shieldBefore == rel, "privacy dividend note");
        require(vault.privacyDividendAccrued() == e.privacyAmount - rel, "privacy accrued reduced");
        require(vault.totalDividendsPaid() == claimed + rel, "total paid tracks both");
    }

    function testDividendUsdtEpochClaim() public {
        address token = curve.createToken(_extraTax("UsdtDiv", "UDV", address(0), TIER_HIGH,
            500, 0, 10_000, 0, 0, 0, 1, 0, address(0)));
        TaxVault vault = TaxVault(payable(_curve(token).vault));
        curve.publicBuy{value: 1 ether}(token, 0);
        vm.roll(block.number + 1);
        vault.processTax(0, 0);
        TaxVault.DividendEpoch memory e = vault.getEpoch(0);
        require(e.asset == 1 && e.amount > 0, "usdt epoch");
        uint256 before = usdt.balanceOf(address(this));
        uint256 claimed = vault.claimDividends();
        require(claimed == e.amount, "sole holder claims usdt epoch");
        require(usdt.balanceOf(address(this)) - before == claimed, "usdt paid");
    }

    function testMarketingPrivacyNoteWhenWalletZero() public {
        address token = curve.createToken(_extraTax("MktNote", "MKN", address(0), TIER_HIGH,
            500, 0, 0, 0, 10_000, 0, 0, 0, address(0)));
        TaxVault vault = TaxVault(payable(_curve(token).vault));
        curve.publicBuy{value: 1 ether}(token, 0);
        vm.roll(block.number + 1);
        uint256 shieldBefore = shield.totalDeposited();
        uint256 proceeds = vault.processTax(0, 0);
        require(shield.totalDeposited() - shieldBefore == proceeds, "marketing as privacy note");
        require(vault.marketingFlushCount() == 1, "marketing flush counted");
    }

    function testGraduatedPairTransferTax() public {
        address token = curve.createToken(_extraTax("PairTax", "PTT", address(0), TIER_HIGH,
            500, 500, 10_000, 0, 0, 0, 0, 0, address(0)));
        curve.publicBuy{value: 20 ether}(token, 0);
        LaunchpadCurve.Curve memory cv = _curve(token);
        require(cv.graduated && cv.pair != address(0), "graduated with pair");
        require(LaunchToken(token).pair() == cv.pair, "pair set on token");
        address vault = cv.vault;
        address actor = address(0xAC702);
        // ordinary transfer untaxed
        LaunchToken(token).transfer(actor, 1000 ether);
        require(LaunchToken(token).balanceOf(actor) == 1000 ether, "wallet untaxed after graduation");
        // sell into pair: 5% to vault
        uint256 vaultBefore = LaunchToken(token).balanceOf(vault);
        LaunchToken(token).transfer(cv.pair, 10_000 ether);
        require(LaunchToken(token).balanceOf(cv.pair) == 9500 ether, "pair receives net of sell tax");
        require(LaunchToken(token).balanceOf(vault) - vaultBefore == 500 ether, "sell tax to vault");
        // buy from pair: 5% to vault
        address actor2 = address(0xAC703);
        vm.prank(cv.pair);
        LaunchToken(token).transfer(actor2, 1000 ether);
        require(LaunchToken(token).balanceOf(actor2) == 950 ether, "buyer net of buy tax");
        require(LaunchToken(token).balanceOf(vault) - vaultBefore == 550 ether, "buy tax to vault");
        // shield exempt from pair tax
        uint256 shieldBefore = LaunchToken(token).balanceOf(address(shield));
        vm.prank(cv.pair);
        LaunchToken(token).transfer(address(shield), 1000 ether);
        require(LaunchToken(token).balanceOf(address(shield)) - shieldBefore == 1000 ether, "shield exempt");
        // pair cannot be reset
        try LaunchToken(token).setPair(cv.pair) { revert("pair reset"); } catch {}
    }

    function testProcessTaxAfterGraduationAndLiquidity() public {
        address token = curve.createToken(_extraTax("GradTax", "GTX", address(0), TIER_HIGH,
            500, 500, 2500, 2500, 2500, 2500, 0, 0, MKT));
        curve.publicBuy{value: 20 ether}(token, 0);
        require(_curve(token).graduated, "graduated");
        TaxVault vault = TaxVault(payable(_curve(token).vault));
        require(LaunchToken(token).balanceOf(address(vault)) > 0, "tax accumulated");
        router.setTokensForEthDivisor(10_000_000);
        vm.roll(block.number + 1);
        uint256 mktBefore = MKT.balance;
        uint256 deadTokBefore = LaunchToken(token).balanceOf(curve.DEAD());
        uint256 proceeds = vault.processTax(0, 0);
        require(proceeds > 0, "graduated process proceeds");
        require(MKT.balance - mktBefore == (proceeds * 2500) / 10_000, "marketing quarter");
        require(LaunchToken(token).balanceOf(curve.DEAD()) > deadTokBefore, "graduated buyback to DEAD");
        require(vault.epochCount() == 1, "graduated dividend epoch");
        uint256 accrued = vault.liquidityBnbAccrued();
        require(accrued > 0, "liquidity accrued");
        uint256 lpDeadBefore = router.lp().balanceOf(curve.DEAD());
        uint256 liq = vault.addLiquidityFromTax(0, 0);
        require(liq > 0 && router.lastLpTo() == curve.DEAD(), "LP to DEAD");
        require(router.lp().balanceOf(curve.DEAD()) > lpDeadBefore, "LP burned");
        require(vault.liquidityBnbAccrued() == 0, "liquidity spent");
    }

    function testTaxMechanismValidation() public {
        // tax over 10%
        try curve.createToken(_extraTax("V1", "V1", address(0), TIER_HIGH, 1001, 0, 10_000, 0, 0, 0, 0, 0, address(0)))
            { revert("buy tax >10%"); } catch {}
        try curve.createToken(_extraTax("V2", "V2", address(0), TIER_HIGH, 0, 1001, 10_000, 0, 0, 0, 0, 0, address(0)))
            { revert("sell tax >10%"); } catch {}
        // allocation sum != 10000 with tax
        try curve.createToken(_extraTax("V3", "V3", address(0), TIER_HIGH, 500, 0, 9999, 0, 0, 0, 0, 0, address(0)))
            { revert("alloc sum 9999"); } catch {}
        try curve.createToken(_extraTax("V4", "V4", address(0), TIER_HIGH, 500, 0, 5000, 5001, 0, 0, 0, 0, address(0)))
            { revert("alloc sum 10001"); } catch {}
        // no tax but allocation set
        try curve.createToken(_extraTax("V5", "V5", address(0), TIER_HIGH, 0, 0, 10_000, 0, 0, 0, 0, 0, address(0)))
            { revert("no-tax with alloc"); } catch {}
        // dividend asset out of range
        try curve.createToken(_extraTax("V6", "V6", address(0), TIER_HIGH, 500, 0, 10_000, 0, 0, 0, 2, 0, address(0)))
            { revert("dividendAsset 2"); } catch {}
        // minHold above supply
        try curve.createToken(_extraTax("V7", "V7", address(0), TIER_HIGH, 500, 0, 10_000, 0, 0, 0, 0, 1_000_000_001 ether, address(0)))
            { revert("minHold > supply"); } catch {}
        // USDT dividends with no USDT configured
        LaunchpadCurve curveNoUsdt = new LaunchpadCurve(address(shield), address(router), TIER_LOW, TIER_HIGH, OPS_RECIPIENT, RELAYER_RECIPIENT, BUYBACK_RECIPIENT, address(0), address(tokenFactory), address(vaultFactory));
        try curveNoUsdt.createToken(_extraTax("V8", "V8", address(0), TIER_HIGH, 500, 0, 10_000, 0, 0, 0, 1, 0, address(0)))
            { revert("usdt dividend without usdt"); } catch {}
        require(curve.launchedCount() == 0, "nothing launched");
        // boundary: exactly 10% tax, marketing wallet zero is allowed
        address token = curve.createToken(_extraTax("V9", "V9", address(0), TIER_HIGH,
            1000, 1000, 2500, 2500, 2500, 2500, 0, 0, address(0)));
        require(_curve(token).vault != address(0), "10% tax token launched with vault");
    }

    function testMechanismSquattingDifferentTaxDifferentAddress() public {
        bytes32 taxHash = _mechHash(500, 500, 4000, 3000, 2000, 1000, 0, 0, MKT);
        address intended = curve.predictToken("MechMine", "MM", bytes32(uint256(7)),
            OWNER, BLIND, address(0), TIER_HIGH, taxHash, CREATOR, "ipfs://demo-avatar", "");
        // attacker copies name/symbol/salt but changes the tax mechanism
        address evil = _create("MechMine", "MM", address(0), TIER_HIGH);
        require(evil != intended, "different mechanism, different address");
        require(!_curve(intended).exists, "intended not squatted");
        address created = _createTax("MechMine", "MM", MKT);
        require(created == intended, "creator gets intended address");
        require(LaunchToken(created).buyTaxBps() == 500, "intended tax in place");
    }


    function testPublicStockOverBuyProtocolRefund() public {
        address token = _create("PubStockOver", "PSO", address(stock), 16_000 ether);
        uint256 feeBefore = _protocolPaid();
        uint256 out = curve.publicBuy{value: 20 ether}(token, 0);
        LaunchpadCurve.Curve memory cv = _curve(token);
        require(cv.graduated && cv.raised == 0, "public stock over-buy graduates");
        require(router.lastBnbLiq() == 16_000 ether, "LP 16k stock");
        require(out > 800_000_000 ether, "curve + external tokens");
        uint256 protocol = _protocolPaid() - feeBefore;
        // protocol 0.7% on curve portion only: well under 0.7% of 20 BNB
        require(protocol > 0.1 ether && protocol < 0.14 ether, "protocol curve portion only");
        require(cv.creatorFeesPending == (uint256(16_000 ether) * 30) / 9900, "creator curve portion in base");
        require(stock.balanceOf(address(curve)) == cv.creatorFeesPending, "only creator pending stock left");
    }

    // ---- regression additions 2026-12-23: URI / validation branches ----

    function _extraUri(string memory imageURI, string memory metadataURI)
        internal pure returns (bytes memory)
    {
        return abi.encode("Uri", "URI", bytes32(uint256(7)), OWNER, BLIND,
            address(0), TIER_HIGH, imageURI, metadataURI,
            uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0),
            uint8(0), uint256(0), address(0), CREATOR);
    }

    function testUriLengthValidationAndBoundary() public {
        // imageURI / metadataURI over the 256-byte cap revert
        try curve.createToken(_extraUri(_stringOfLen(257), "")) {
            revert("imageURI 257");
        } catch {}
        try curve.createToken(_extraUri("", _stringOfLen(257))) {
            revert("metadataURI 257");
        } catch {}
        require(curve.launchedCount() == 0, "over-long URI launched nothing");
        // exactly 256 bytes each is accepted
        address token = curve.createToken(
            _extraUri(_stringOfLen(256), _stringOfLen(256)));
        require(_curve(token).exists, "256-byte URIs accepted");
    }

    function testLaunchValidationExtraBranches() public {
        // name over 64 bytes / empty symbol
        try curve.createToken(_extra(_stringOfLen(65), "S", address(0), TIER_HIGH)) {
            revert("name 65");
        } catch {}
        try curve.createToken(_extra("N", "", address(0), TIER_HIGH)) {
            revert("empty symbol");
        } catch {}
        // creator zero address
        bytes memory badCreator = abi.encode("N", "S", bytes32(uint256(1)),
            OWNER, BLIND, address(0), TIER_HIGH, "", "",
            uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0),
            uint8(0), uint256(0), address(0), address(0));
        try curve.createToken(badCreator) { revert("zero creator"); } catch {}
        // ownerId / blinding at the field modulus boundary
        bytes memory badOwner = abi.encode("N", "S", bytes32(uint256(1)),
            curve.FIELD_R(), BLIND, address(0), TIER_HIGH, "", "",
            uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0),
            uint8(0), uint256(0), address(0), CREATOR);
        try curve.createToken(badOwner) { revert("ownerId == FIELD_R"); } catch {}
        bytes memory badBlind = abi.encode("N", "S", bytes32(uint256(1)),
            OWNER, curve.FIELD_R(), address(0), TIER_HIGH, "", "",
            uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0),
            uint8(0), uint256(0), address(0), CREATOR);
        try curve.createToken(badBlind) { revert("blinding == FIELD_R"); } catch {}
        // base asset with no code (EOA) is not a stock base
        try curve.createToken(_extra("N", "S", address(0x1234), 1000 ether)) {
            revert("EOA base");
        } catch {}
        require(curve.launchedCount() == 0, "nothing launched");
    }

    // ---- regression additions 2026-12-23: salt binding completeness ----

    function testSaltBindingCreatorBlindingBaseSalt() public {
        address intended = _predict("Bound", "BND", address(0), TIER_HIGH);
        bytes32 zeroMech = _zeroMechHash();
        // substituting any bound field lands on a different address
        require(curve.predictToken("Bound", "BND", bytes32(uint256(7)),
            OWNER, BLIND, address(0), TIER_HIGH, zeroMech, address(0xBAD), "ipfs://demo-avatar", "") != intended,
            "creator bound into salt");
        require(curve.predictToken("Bound", "BND", bytes32(uint256(7)),
            OWNER, BLIND + 1, address(0), TIER_HIGH, zeroMech, CREATOR, "ipfs://demo-avatar", "") != intended,
            "blinding bound into salt");
        require(curve.predictToken("Bound", "BND", bytes32(uint256(8)),
            OWNER, BLIND, address(0), TIER_HIGH, zeroMech, CREATOR, "ipfs://demo-avatar", "") != intended,
            "salt itself matters");
        require(curve.predictToken("Bound", "BND", bytes32(uint256(7)),
            OWNER, BLIND, address(stock), 16_000 ether, zeroMech, CREATOR, "ipfs://demo-avatar", "") != intended,
            "base asset/target bound into salt");
        // actual squat attempt with a substituted creator fee address
        bytes memory evil = abi.encode("Bound", "BND", bytes32(uint256(7)),
            OWNER, BLIND, address(0), TIER_HIGH, "", "",
            uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0),
            uint8(0), uint256(0), address(0), address(0xBAD));
        address evilToken = curve.createToken(evil);
        require(evilToken != intended, "creator squat lands elsewhere");
        require(!_curve(intended).exists, "intended not squatted");
        require(_create("Bound", "BND", address(0), TIER_HIGH) == intended,
            "creator still gets intended address");
        require(_curve(intended).creator == CREATOR, "fee stream stays bound");
    }

    // ---- regression additions 2026-12-23: quote guards, sell side ----

    function testQuoteGuardsSellAndViews() public {
        address ghost = address(0xBEEF);
        try curve.quoteSell(ghost, 1 ether) { revert("quoteSell ghost"); } catch {}
        try curve.quoteSellBase(ghost, 1 ether) { revert("quoteSellBase ghost"); } catch {}
        try curve.quoteBuyBase(ghost, 1 ether) { revert("quoteBuyBase ghost"); } catch {}
        try curve.spotPrice(ghost) { revert("spotPrice ghost"); } catch {}
        try curve.progressBps(ghost) { revert("progressBps ghost"); } catch {}
        try curve.maxCurveNetIn(ghost) { revert("maxCurveNetIn ghost"); } catch {}

        address stockToken = _create("QuoteStockSell", "QSS", address(stock), 16_000 ether);
        // BNB sell quote on a stock-base token must not silently misprice
        try curve.quoteSell(stockToken, 1 ether) { revert("bnb quoteSell on stock"); } catch {}

        address token = _create("QuoteSell", "QSL", address(0), TIER_HIGH);
        // selling more than sold reverts in the quote, zero quotes are zero
        try curve.quoteSell(token, 1 ether) { revert("quoteSell exceeds sold"); } catch {}
        require(curve.quoteBuy(token, 0) == 0, "zero buy quote");
        require(curve.quoteSell(token, 0) == 0, "zero sell quote");
        uint256 out = curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        require(curve.quoteSell(token, out) > 0, "sell quote works after buy");
        // after graduation both quote directions revert
        uint256 netIn = curve.maxCurveNetIn(token);
        curve.swap{value: netIn}(address(0), token, netIn, 0, address(this), "");
        try curve.quoteSell(token, 1 ether) { revert("quoteSell graduated"); } catch {}
        try curve.quoteSellBase(token, 1 ether) { revert("quoteSellBase graduated"); } catch {}
    }

    // ---- regression additions 2026-12-23: reentrancy, public sell ----

    function testReentrancyBlockedPublicSell() public {
        address token = _create("ReenterPub", "REP", address(0), TIER_HIGH);
        Reenterer attacker = new Reenterer(curve);
        attacker.arm(token);
        vm.deal(address(attacker), 1 ether);
        // attacker buys publicly, then sells publicly; the BNB payout
        // receive() tries to reenter swap() mid-publicSell
        vm.prank(address(attacker));
        uint256 out = curve.publicBuy{value: 1 ether}(token, 0);
        require(out > 0, "attacker bought");
        uint256 bnbOut = attacker.doPublicSell(out / 2);
        require(bnbOut > 0, "public sell succeeded");
        require(attacker.tried() && attacker.blocked(), "reentry blocked");
    }

    // ---- regression additions 2026-12-23: skewed pre-pool, stock base ----

    function testSkewedPrePoolStockBaseBlocksGraduationSafely() public {
        address token = _create("GriefStock", "GRS", address(stock), 16_000 ether);
        curve.swap{value: 1 ether}(address(0), token, 1 ether, 0, address(this), "");
        uint256 raisedBefore = _curve(token).raised;
        require(raisedBefore == 1000 ether, "1 BNB = 1000 stock raised");
        router.setSkewed(true);
        // 15 more BNB = 15,000 stock fills the curve and must graduate;
        // the skewed pre-pool makes addLiquidity miss its 99.9% minimums
        try curve.swap{value: 15 ether}(address(0), token, 15 ether, 0, address(this), "") {
            revert("skewed stock graduation should revert");
        } catch {}
        LaunchpadCurve.Curve memory cv = _curve(token);
        require(!cv.graduated, "not graduated");
        require(cv.raised == raisedBefore, "funds intact on curve");
        // sells still work while graduation is blocked
        uint256 bal = LaunchToken(token).balanceOf(address(this));
        LaunchToken(token).approve(address(curve), bal / 2);
        uint256 bnbOut = curve.swap(token, address(0), bal / 2, 0, address(this), "");
        require(bnbOut > 0, "exit still open");
        router.setSkewed(false);
        // refill: remaining stock / 1000 = BNB needed (mock price)
        uint256 needBnb = curve.maxCurveNetIn(token) / 1000 + 1 ether;
        curve.swap{value: needBnb}(address(0), token, needBnb, 0, address(this), "");
        require(_curve(token).graduated, "graduates once pool is sane");
    }

    // ---- dual graduation tiers (2026-12-23: creator picks 4 or 8 BNB) ----

    function testDualTierCreateAndGraduate() public {
        require(curve.tierLowTarget() == TIER_LOW, "low tier is 4 BNB");
        require(curve.tierHighTarget() == TIER_HIGH, "high tier is 8 BNB");
        // identical name/symbol/salt, only the tier differs
        address low = _create("Tier", "TIER", address(0), TIER_LOW);
        address high = _create("Tier", "TIER", address(0), TIER_HIGH);
        require(low != high, "tier choice is a different token");
        require(low == _predict("Tier", "TIER", address(0), TIER_LOW), "low predict matches");
        require(high == _predict("Tier", "TIER", address(0), TIER_HIGH), "high predict matches");
        require(_curve(low).target == TIER_LOW, "low target recorded");
        require(_curve(high).target == TIER_HIGH, "high target recorded");
        // opening market cap scales with the tier: ~1.39 vs ~2.77 BNB
        uint256 lowMcap = (curve.spotPrice(low) * curve.TOTAL_SUPPLY()) / 1e18;
        uint256 highMcap = (curve.spotPrice(high) * curve.TOTAL_SUPPLY()) / 1e18;
        require(lowMcap > 1.38 ether && lowMcap < 1.39 ether, "4-tier opening mcap ~1.39 BNB");
        require(highMcap > 2.77 ether && highMcap < 2.78 ether, "8-tier opening mcap ~2.77 BNB");
        require(highMcap > lowMcap * 2 - 0.001 ether && highMcap < lowMcap * 2 + 0.001 ether,
            "opening price exactly proportional to tier");
        // virtual base reserve r scales too: 1.535 vs 3.07 BNB
        // (spot = r / V_TOKEN at open, so r = spot * V_TOKEN / 1e18)
        uint256 lowR = (curve.spotPrice(low) * curve.V_TOKEN()) / 1e18;
        uint256 highR = (curve.spotPrice(high) * curve.V_TOKEN()) / 1e18;
        require(lowR > 1.534 ether && lowR < 1.536 ether, "4-tier virtual reserve 1.535 BNB");
        require(highR > 3.069 ether && highR < 3.071 ether, "8-tier virtual reserve 3.07 BNB");
        // fill the 4 BNB tier exactly: LP gets 4 BNB / 200M, outer mcap 20
        uint256 netLow = curve.maxCurveNetIn(low);
        require(netLow == TIER_LOW, "low curve room is 4 BNB");
        curve.swap{value: netLow}(address(0), low, netLow, 0, address(this), "");
        require(_curve(low).graduated, "low tier graduated");
        require(_curve(low).sold > 799_000_000 ether && _curve(low).sold <= curve.CURVE_SUPPLY(),
            "low tier 80% sold");
        require(router.lastBnbLiq() == TIER_LOW, "LP got exactly 4 BNB");
        require(router.lastTokenLiq() == curve.RESERVE_SUPPLY(), "LP got 200M reserve");
        require(router.lastLpTo() == curve.DEAD(), "low LP to dead");
        require((router.lastBnbLiq() * curve.TOTAL_SUPPLY()) / curve.RESERVE_SUPPLY() == 20 ether,
            "4-tier external opening mcap 20 BNB");
        // fill the 8 BNB tier exactly: LP gets 8 BNB / 200M, outer mcap 40
        uint256 netHigh = curve.maxCurveNetIn(high);
        require(netHigh == TIER_HIGH, "high curve room is 8 BNB");
        curve.swap{value: netHigh}(address(0), high, netHigh, 0, address(this), "");
        require(_curve(high).graduated, "high tier graduated");
        require(_curve(high).sold > 799_000_000 ether && _curve(high).sold <= curve.CURVE_SUPPLY(),
            "high tier 80% sold");
        require(router.lastBnbLiq() == TIER_HIGH, "LP got exactly 8 BNB");
        require(router.lastTokenLiq() == curve.RESERVE_SUPPLY(), "LP got 200M reserve");
        require(router.lastLpTo() == curve.DEAD(), "high LP to dead");
        require((router.lastBnbLiq() * curve.TOTAL_SUPPLY()) / curve.RESERVE_SUPPLY() == 40 ether,
            "8-tier external opening mcap 40 BNB");
    }

    function testInvalidBnbTierReverts() public {
        // anything but exactly 4 or 8 ether reverts for a BNB base,
        // including the old 0 (= implicit 16) and 16 ether itself
        try curve.createToken(_extra("BadTier", "BT", address(0), 0)) {
            revert("tier 0");
        } catch {}
        try curve.createToken(_extra("BadTier", "BT", address(0), 5 ether)) {
            revert("tier 5");
        } catch {}
        try curve.createToken(_extra("BadTier", "BT", address(0), 16 ether)) {
            revert("tier 16");
        } catch {}
        try curve.createToken(_extra("BadTier", "BT", address(0), TIER_LOW + 1)) {
            revert("tier 4+1wei");
        } catch {}
        try curve.createToken(_extra("BadTier", "BT", address(0), TIER_HIGH - 1)) {
            revert("tier 8-1wei");
        } catch {}
        require(curve.launchedCount() == 0, "no invalid tier launched");
        // constructor tier params must satisfy 0 < low < high
        try new LaunchpadCurve(address(shield), address(router), 0, TIER_HIGH,
            OPS_RECIPIENT, RELAYER_RECIPIENT, BUYBACK_RECIPIENT,
            address(usdt), address(tokenFactory), address(vaultFactory))
            returns (LaunchpadCurve c1) { c1; revert("low tier zero"); } catch {}
        try new LaunchpadCurve(address(shield), address(router), TIER_LOW, TIER_LOW,
            OPS_RECIPIENT, RELAYER_RECIPIENT, BUYBACK_RECIPIENT,
            address(usdt), address(tokenFactory), address(vaultFactory))
            returns (LaunchpadCurve c2) { c2; revert("tiers equal"); } catch {}
        try new LaunchpadCurve(address(shield), address(router), TIER_HIGH, TIER_LOW,
            OPS_RECIPIENT, RELAYER_RECIPIENT, BUYBACK_RECIPIENT,
            address(usdt), address(tokenFactory), address(vaultFactory))
            returns (LaunchpadCurve c3) { c3; revert("tiers inverted"); } catch {}
    }

    function testTierBoundIntoSalt() public {
        address intendedLow = _predict("TierBound", "TBD", address(0), TIER_LOW);
        address intendedHigh = _predict("TierBound", "TBD", address(0), TIER_HIGH);
        require(intendedLow != intendedHigh, "tier moves the predicted address");
        // front-runner copies every param but flips the tier: lands on
        // the high-tier address, cannot squat the announced low-tier one
        require(_create("TierBound", "TBD", address(0), TIER_HIGH) == intendedHigh,
            "flipped tier lands elsewhere");
        require(!_curve(intendedLow).exists, "intended low tier not squatted");
        require(_create("TierBound", "TBD", address(0), TIER_LOW) == intendedLow,
            "creator still gets intended low-tier address");
        require(_curve(intendedLow).target == TIER_LOW, "low tier intact");
    }

    function testMetadataBoundIntoSalt() public {
        address intended = _predict("Meta", "MTA", address(0), TIER_HIGH);
        // front-runner copies every launch param, swaps in scam links
        bytes memory evil = abi.encode("Meta", "MTA", bytes32(uint256(7)),
            OWNER, BLIND, address(0), TIER_HIGH,
            "https://scam.example/avatar.png", "https://scam.example/meta.json",
            uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0),
            uint8(0), uint256(0), address(0), CREATOR);
        address evilToken = curve.createToken(evil);
        require(evilToken != intended, "metadata squat lands elsewhere");
        require(!_curve(intended).exists, "intended not squatted");
        require(_create("Meta", "MTA", address(0), TIER_HIGH) == intended,
            "creator still gets intended address");
        // changing only metadataURI also moves the address
        require(curve.predictToken("Meta2", "MT2", bytes32(uint256(7)),
            OWNER, BLIND, address(0), TIER_HIGH, _zeroMechHash(), CREATOR,
            "ipfs://demo-avatar", "ipfs://other") !=
            curve.predictToken("Meta2", "MT2", bytes32(uint256(7)),
            OWNER, BLIND, address(0), TIER_HIGH, _zeroMechHash(), CREATOR,
            "ipfs://demo-avatar", ""), "metadataURI bound into salt");
    }

    function _longString() internal pure returns (string memory) {
        return _stringOfLen(300);
    }

    function _stringOfLen(uint256 n) internal pure returns (string memory) {
        bytes memory b = new bytes(n);
        for (uint256 i = 0; i < n; i++) b[i] = "a";
        return string(b);
    }

}
