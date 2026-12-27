// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../FlapPresale.sol";

interface VmFP {
    function deal(address, uint256) external;
    function warp(uint256) external;
    function prank(address) external;
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function addr(uint256) external returns (address);
    function expectEmit(bool, bool, bool, bool, address) external;
    function expectRevert(bytes4) external;
}

/// Minimal flap token minted by the mock Portal.
contract MockFlapCoinFP {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply = 1_000_000_000 ether;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory n, string memory s, address buyer, uint256 buyerAmt) {
        name = n;
        symbol = s;
        balanceOf[buyer] = buyerAmt; // curve portion bought by first buy
        balanceOf[address(this)] = totalSupply - buyerAmt; // reserve -> pool
        emit Transfer(address(0), buyer, buyerAmt);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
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
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}

/// Mock flap Portal: records params, takes quoteAmt, deploys a coin
/// and gives the caller the 80% curve portion (simulating an atomic
/// first buy that graduates). Can be toggled to fail.
contract MockPortalV7FP {
    bool public failMode;
    uint256 public lastQuoteAmt;
    uint8 public lastTokenVersion;
    uint8 public lastMigratorType;
    uint8 public lastDexThresh;
    uint16 public lastBuyTax;
    uint16 public lastSellTax;
    address public lastCommission;
    address public lastMarketing;
    uint16 public lastMarketingBps;
    uint8 public lastFeeType;
    address public lastDividendToken;
    address public lastQuoteToken;
    uint256 public lastMinShare;
    uint256 public refundAmt; // excess quoteAmt sent back, like the real Portal
    function setRefund(uint256 v) external { refundAmt = v; }
    string public lastName;
    address public lastToken;

    function setFail(bool v) external { failMode = v; }
    receive() external payable {}

    function newTokenV7(IFlapPortalV7.NewTokenV7Params calldata p) external payable returns (address) {
        require(!failMode, "portal down");
        require(p.quoteAmt > 0, "quoteAmt");
        if (p.quoteToken == address(0)) {
            require(msg.value == p.quoteAmt, "bnb quoteAmt");
        } else {
            require(msg.value == 0, "no bnb for erc20 quote");
            require(p.feeConfigs[0].dividendToken == p.quoteToken, "dividend == quote");
            require(IERC20Shield(p.quoteToken).transferFrom(msg.sender, address(this), p.quoteAmt), "pull quote");
        }
        lastQuoteToken = p.quoteToken;
        lastQuoteAmt = p.quoteAmt;
        lastTokenVersion = p.tokenVersion;
        lastMigratorType = p.migratorType;
        lastDexThresh = p.dexThresh;
        lastBuyTax = p.buyTaxRate;
        lastSellTax = p.sellTaxRate;
        lastCommission = p.commissionReceiver;
        lastMarketing = p.feeConfigs[0].marketingAddress;
        lastMarketingBps = p.feeConfigs[0].bps;
        lastFeeType = p.feeConfigs[0].feeType;
        lastDividendToken = p.feeConfigs[0].dividendToken;
        lastMinShare = p.feeConfigs[0].minimumShareBalance;
        lastName = p.name;
        MockFlapCoinFP coin = new MockFlapCoinFP(p.name, p.symbol, msg.sender, 800_000_000 ether);
        lastToken = address(coin);
        if (refundAmt != 0) {
            if (p.quoteToken == address(0)) {
                (bool ok,) = msg.sender.call{value: refundAmt}("");
                require(ok, "refund");
            } else {
                require(IERC20Shield(p.quoteToken).transfer(msg.sender, refundAmt), "refund quote");
            }
        }
        return address(coin);
    }
}


/// Mintable standard ERC20 stand-in for a flap quote asset (USD) and
/// WBNB. Optional transfer tax to prove tax quotes are rejected on
/// the public path.
contract MockQuoteTokenFP {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    uint256 public taxBps;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory n, string memory s) { name = n; symbol = s; }
    function setTax(uint256 bps) external { taxBps = bps; }
    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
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
        balanceOf[from] -= amount;
        uint256 net = amount - (amount * taxBps) / 10_000;
        balanceOf[to] += net;
        emit Transfer(from, to, net);
    }
}

/// Fixed-rate Pancake V2 stand-in: 1 BNB = `rate` quote (default
/// 600), no LP fee, so fee math is exact. Holds its own liquidity.
contract MockPancakeV2QuoteFP {
    address public immutable wbnb;
    uint256 public rate = 600; // quote per BNB
    constructor(address wbnb_) { wbnb = wbnb_; }
    function setRate(uint256 r) external { rate = r; }
    receive() external payable {}

    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256)
        external payable returns (uint256[] memory amounts)
    {
        require(path.length == 2 && path[0] == wbnb, "path");
        uint256 out = msg.value * rate;
        require(out >= amountOutMin, "INSUFFICIENT_OUTPUT_AMOUNT");
        require(IERC20Shield(path[1]).transfer(to, out), "pay quote");
        amounts = new uint256[](2);
        amounts[0] = msg.value;
        amounts[1] = out;
    }

    function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256)
        external returns (uint256[] memory amounts)
    {
        require(path.length == 2 && path[1] == wbnb, "path");
        require(IERC20Shield(path[0]).transferFrom(msg.sender, address(this), amountIn), "pull quote");
        uint256 out = amountIn / rate;
        require(out >= amountOutMin, "INSUFFICIENT_OUTPUT_AMOUNT");
        (bool ok,) = to.call{value: out}("");
        require(ok, "pay bnb");
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = out;
    }
}

/// Simplified ShieldRouter: mirrors the real fee/accounting shape.
/// buy: 1% of gross BNB kept, net to adapter, token delta credited.
/// sell: adapter gross BNB measured, 1% kept, net paid to user.
/// deposit: records creator notes. unwrapSim: hands held tokens to a
/// fresh address (simulating a proof-bound unwrap).
contract MockShieldRouterFP {
    uint256 public totalFees;
    uint256 public depositTotal;
    uint256 public lastDepositOwnerId;
    uint256 public lastDepositBlinding;
    mapping(address => mapping(address => uint256)) public noteBalance; // user -> token -> amt
    mapping(address => uint256) public bnbNote;

    receive() external payable {}

    function deposit(uint256 ownerId, uint256 blinding) external payable returns (uint256) {
        depositTotal += msg.value;
        lastDepositOwnerId = ownerId;
        lastDepositBlinding = blinding;
        return 0;
    }

    function buyVia(address adapter, address token, uint256 minOut, bytes calldata extraData)
        external payable returns (uint256 amountY)
    {
        uint256 fee = msg.value / 100;
        totalFees += fee;
        uint256 netIn = msg.value - fee;
        uint256 balBefore = IERC20Shield(token).balanceOf(address(this));
        IShieldAdapter(adapter).swap{value: netIn}(address(0), token, netIn, minOut, address(this), extraData);
        amountY = IERC20Shield(token).balanceOf(address(this)) - balBefore;
        require(amountY >= minOut, "minOut");
        noteBalance[msg.sender][token] += amountY;
    }

    function sellVia(address adapter, address token, uint256 amountX, uint256 minOut, bytes calldata extraData)
        external returns (uint256 amountY)
    {
        require(noteBalance[msg.sender][token] >= amountX, "note");
        noteBalance[msg.sender][token] -= amountX;
        IERC20Shield(token).approve(adapter, 0);
        IERC20Shield(token).approve(adapter, amountX);
        uint256 balBefore = address(this).balance;
        IShieldAdapter(adapter).swap(token, address(0), amountX, 0, address(this), extraData);
        IERC20Shield(token).approve(adapter, 0);
        uint256 gross = address(this).balance - balBefore;
        uint256 fee = gross / 100;
        totalFees += fee;
        amountY = gross - fee;
        require(amountY >= minOut, "minOut");
        bnbNote[msg.sender] += amountY;
        (bool ok,) = msg.sender.call{value: amountY}("");
        require(ok, "pay");
    }

    function unwrapSim(address token, address to, uint256 amount) external {
        require(noteBalance[msg.sender][token] >= amount, "note");
        noteBalance[msg.sender][token] -= amount;
        require(IERC20Shield(token).transfer(to, amount), "unwrap");
    }
}

contract FlapPresaleTest {
    VmFP constant vm = VmFP(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    receive() external payable {}

    MockShieldRouterFP router;
    MockPortalV7FP portal;
    MockPancakeV2QuoteFP pancake;
    MockQuoteTokenFP wbnb;
    MockQuoteTokenFP usd;
    FlapPrivacyPresale presale;
    address feeRecipient = address(0xFEE1);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);

    function setUp() public {
        router = new MockShieldRouterFP();
        portal = new MockPortalV7FP();
        wbnb = new MockQuoteTokenFP("Wrapped BNB", "WBNB");
        usd = new MockQuoteTokenFP("USD", "USD");
        pancake = new MockPancakeV2QuoteFP(address(wbnb));
        // Pancake mock liquidity: 1 BNB = 600 USD, deep both sides.
        vm.deal(address(pancake), 10_000 ether);
        usd.mint(address(pancake), 6_000_000 ether);
        presale = new FlapPrivacyPresale(address(router), address(portal), feeRecipient, address(pancake), address(wbnb));
        vm.deal(address(this), 10_000 ether);
        vm.deal(alice, 10_000 ether);
        vm.deal(bob, 10_000 ether);
    }

    function _create(uint256 target, uint256 duration) internal returns (uint256 pid, address share) {
        return presale.createProject(FlapPrivacyPresale.CreateParams({
            name: "Test Coin", symbol: "TST", meta: "ipfs://meta-cid",
            salt: bytes32(uint256(0x8888)), dexId: 0, quoteToken: address(0),
            targetQuote: target, minSubscribeQuote: 0, duration: duration,
            creatorOwnerId: 111, creatorBlinding: 222
        }));
    }

    /// Gross BNB needed so poolIn == poolWanted (search upward; exact
    /// fill is always reachable, see contract notes).
    function _grossForPool(uint256 poolWanted) internal view returns (uint256 gross) {
        gross = (poolWanted * 10_000) / 9_880;
        while (true) {
            uint256 netIn = gross - gross / 100;
            (uint256 poolIn,) = presale.quoteSubscribe(netIn);
            if (poolIn == poolWanted) return gross;
            if (poolIn < poolWanted) gross += (poolWanted - poolIn) + 1;
            else gross -= 1;
        }
    }

    /// Subscribe for an exact pool credit. Gross is computed before
    /// prank (an external quote call would consume the prank).
    function _buyPool(address user, address share, uint256 poolWanted) internal returns (uint256) {
        uint256 gross = _grossForPool(poolWanted);
        vm.prank(user);
        return router.buyVia{value: gross}(address(presale), share, 0, "");
    }

    function buyPoolExternal(address user, address share, uint256 poolWanted) external returns (uint256) {
        return _buyPool(user, share, poolWanted);
    }

    function testSubscribeAndExitFees() public {
        (uint256 pid, address share) = _create(16.2 ether, 0);
        // subscribe gross 1 BNB: router 1% -> net 0.99, creator 0.002, pool 0.988
        vm.prank(alice);
        uint256 shares = router.buyVia{value: 1 ether}(address(presale), share, 0, "");
        require(shares == 0.988 ether, "shares = pool wei");
        FlapPrivacyPresale.Project memory p = presale.getProject(pid);
        require(p.poolRaised == 0.988 ether, "pool");
        require(p.creatorPending == 0.002 ether, "creator 0.2% of gross");
        require(router.noteBalance(alice, share) == shares, "share note");
        // exit all: gross back 0.988, router 1% -> net 0.97812
        uint256 balBefore = alice.balance;
        vm.prank(alice);
        uint256 net = router.sellVia(address(presale), share, shares, 0, "");
        require(net == 0.988 ether - 0.988 ether / 100, "exit net after 1%");
        require(alice.balance == balBefore + net, "paid");
        p = presale.getProject(pid);
        require(p.poolRaised == 0, "pool drained");
        require(PresaleShareToken(share).totalSupply() == 0, "shares burned");
    }

    function testOversubscribeRevertsAndExactFill() public {
        (uint256 pid, address share) = _create(1 ether, 0);
        // gross for pool 1.1 ether exceeds target 1 -> revert
        uint256 grossOver = _grossForPool(1.1 ether);
        vm.prank(alice);
        try router.buyVia{value: grossOver}(address(presale), share, 0, "") {
            revert("should have reverted");
        } catch {}
        require(presale.getProject(pid).poolRaised == 0, "nothing taken");
        // exact fill
        uint256 gross = _grossForPool(1 ether);
        vm.prank(alice);
        router.buyVia{value: gross}(address(presale), share, 0, "");
        require(presale.getProject(pid).poolRaised == 1 ether, "full");
        require(presale.stateOf(pid) == FlapPrivacyPresale.State.Full, "state full");
        // exits locked while full
        uint256 shares = router.noteBalance(alice, share);
        vm.prank(alice);
        try router.sellVia(address(presale), share, shares, 0, "") {
            revert("exit should lock");
        } catch {}
        // further subscribe closed
        vm.prank(bob);
        try router.buyVia{value: 0.1 ether}(address(presale), share, 0, "") {
            revert("subscribe should close");
        } catch {}
    }

    function testLaunchAndRedeemPrivacyPath() public {
        (uint256 pid, address share) = _create(2 ether, 0);
        // alice 75%, bob 25% of pool. Alice splits 1.0 + 0.5: one
        // subscribe is capped at 1.0 BNB pool credit (note cap).
                _buyPool(alice, share, 1 ether);
                _buyPool(alice, share, 0.5 ether);
                _buyPool(bob, share, 0.5 ether);
        require(presale.stateOf(pid) == FlapPrivacyPresale.State.Full, "full");

        // creator flush before launch must fail (fees refundable on failure)
        try presale.flushCreatorFees(pid, 0) { revert("flush early"); } catch {}

        // launch failure is retryable, funds intact
        portal.setFail(true);
        try presale.launch(pid) { revert("launch should fail"); } catch {}
        require(presale.getProject(pid).poolRaised == 2 ether, "funds intact");
        portal.setFail(false);

        address flap = presale.launch(pid);
        require(flap != address(0) && flap == portal.lastToken(), "flap token");
        require(portal.lastQuoteAmt() == 2 ether, "quoteAmt = pool");
        require(portal.lastTokenVersion() == 7, "TOKEN_V3_PERMIT");
        require(portal.lastMigratorType() == 3, "PCS_INFINITY_CL");
        require(portal.lastDexThresh() == 1, "FOUR_FIFTHS");
        require(portal.lastBuyTax() == 0 && portal.lastSellTax() == 0, "no tax");
        require(portal.lastCommission() == address(0), "no commission");
        require(portal.lastFeeType() == 2 && portal.lastMarketingBps() == 10_000, "dividend config");
        require(portal.lastMarketing() == address(0), "no marketing addr");
        require(portal.lastDividendToken() == address(0), "dividend = quote (BNB)");
        require(portal.lastMinShare() == 10_000 ether, "min share = portal minimum");
        FlapPrivacyPresale.Project memory p = presale.getProject(pid);
        require(p.flapTotal == 800_000_000 ether, "80% curve portion held");
        require(p.sharesAtLaunch == 2 ether, "shares snapshot");

        // sell-share exit now closed
        uint256 aliceShares = router.noteBalance(alice, share);
        vm.prank(alice);
        try router.sellVia(address(presale), share, aliceShares, 0, "") {
            revert("sell after launch");
        } catch {}

        // --- redemption: unwrap to fresh address, permit, dust buy ---
        // One redemption above the 1.0 share cap reverts (permit not
        // consumed), then alice redeems split 1.0 + 0.5.
        uint256 flapOut = _redeemAboveCapThenSplit(pid, share, flap, aliceShares);
        require(flapOut == 600_000_000 ether, "pro-rata flap note 75%");
        require(router.noteBalance(alice, flap) == flapOut, "flap note credited");

        // bob redeems via public claim fallback
        uint256 bobShares = router.noteBalance(bob, share);
        vm.prank(bob);
        router.unwrapSim(share, bob, bobShares);
        vm.prank(bob);
        uint256 bobFlap = presale.claimPublic(pid, bobShares, bob);
        require(bobFlap == 200_000_000 ether, "bob 25%");
        require(MockFlapCoinFP(flap).balanceOf(bob) == bobFlap, "bob holds flap");

        // creator fee flush -> privacy BNB note params
        uint256 pending = presale.getProject(pid).creatorPending;
        require(pending > 0, "creator pending");
        uint256 flushed = presale.flushCreatorFees(pid, 0);
        require(flushed == pending, "flushed amount");
        require(router.depositTotal() == pending, "note deposited");
        require(router.lastDepositOwnerId() == 111 && router.lastDepositBlinding() == 222, "creator note params");
        require(presale.flushCreatorFees(pid, 0) == 0, "second flush empty");
    }


    /// Unwrap alice's 1.5 shares to a fresh address, prove a single
    /// 1.5 redemption reverts at the note cap without consuming the
    /// permit, then redeem split 1.0 + 0.5. Returns total flap out.
    function _redeemAboveCapThenSplit(uint256 pid, address share, address flap, uint256 aliceShares)
        internal returns (uint256 totalFlap)
    {
        uint256 freshKey = 0xF12E5;
        address fresh = vm.addr(freshKey);
        vm.prank(alice);
        router.unwrapSim(share, fresh, aliceShares);
        bytes memory extraAll = _permitExtra(pid, share, fresh, freshKey, aliceShares);
        vm.prank(alice);
        try router.buyVia{value: 0.0001 ether}(address(presale), flap, 0, extraAll) {
            revert("redeem above note cap");
        } catch {}
        require(PresaleShareToken(share).nonces(fresh) == 0, "permit not consumed by cap revert");
        require(PresaleShareToken(share).balanceOf(fresh) == aliceShares, "shares intact");
        bytes memory extra1 = _permitExtra(pid, share, fresh, freshKey, 1 ether);
        vm.prank(alice);
        totalFlap += router.buyVia{value: 0.0001 ether}(address(presale), flap, 400_000_000 ether, extra1);
        bytes memory extra2 = _permitExtra(pid, share, fresh, freshKey, 0.5 ether);
        vm.prank(alice);
        totalFlap += router.buyVia{value: 0.0001 ether}(address(presale), flap, 200_000_000 ether, extra2);
        require(PresaleShareToken(share).balanceOf(fresh) == 0, "shares burned split");
    }

    function _redeemViaPermit(uint256 pid, address share, address flap, uint256 aliceShares, uint256 expectedFlap)
        internal returns (uint256 flapOut)
    {
        uint256 freshKey = 0xF12E5;
        address fresh = vm.addr(freshKey);
        vm.prank(alice);
        router.unwrapSim(share, fresh, aliceShares);
        require(PresaleShareToken(share).balanceOf(fresh) == aliceShares, "unwrapped");
        bytes memory extra = _permitExtra(pid, share, fresh, freshKey, aliceShares);
        uint256 deadBefore = address(0x000000000000000000000000000000000000dEaD).balance;
        vm.prank(alice);
        flapOut = router.buyVia{value: 0.0001 ether}(address(presale), flap, expectedFlap, extra);
        require(PresaleShareToken(share).balanceOf(fresh) == 0, "shares burned");
        require(address(0x000000000000000000000000000000000000dEaD).balance > deadBefore, "dust burned");
    }


    function _permitExtra(uint256 pid, address share, address fresh, uint256 freshKey, uint256 amount)
        internal returns (bytes memory)
    {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(
            PresaleShareToken(share).PERMIT_TYPEHASH(), fresh, address(presale), amount,
            PresaleShareToken(share).nonces(fresh), deadline
        ));
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01", PresaleShareToken(share).DOMAIN_SEPARATOR(), structHash
        ));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(freshKey, digest);
        return abi.encode(pid, fresh, amount, deadline, v, r, s);
    }

    function testLaunchRefundPaidProRataOnRedeem() public {
        (uint256 pid, address share) = _create(2 ether, 0);
                _buyPool(alice, share, 1 ether);
                _buyPool(alice, share, 0.5 ether);
                _buyPool(bob, share, 0.5 ether);
        portal.setRefund(0.01 ether); // Portal excess-quoteAmt refund
        address flap = presale.launch(pid);
        FlapPrivacyPresale.Project memory p = presale.getProject(pid);
        require(p.launchRefund == 0.01 ether, "refund recorded");
        require((p.launchRefund * 1.5 ether) / p.sharesAtLaunch == 0.0075 ether, "quote 75%");
        // alice redeems 75% split 1.0 + 0.5 (note cap): fresh address
        // receives 75% of refund in BNB across both tranches
        uint256 aliceShares = router.noteBalance(alice, share);
        uint256 freshKey = 0xF12E6;
        address fresh = vm.addr(freshKey);
        vm.prank(alice);
        router.unwrapSim(share, fresh, aliceShares);
        bytes memory extra1 = _permitExtra(pid, share, fresh, freshKey, 1 ether);
        vm.prank(alice);
        router.buyVia{value: 0.0001 ether}(address(presale), flap, 0, extra1);
        bytes memory extra2 = _permitExtra(pid, share, fresh, freshKey, 0.5 ether);
        vm.prank(alice);
        router.buyVia{value: 0.0001 ether}(address(presale), flap, 0, extra2);
        require(fresh.balance == 0.0075 ether, "alice refund slice paid");
        // bob public claim: remaining 25%
        uint256 bobShares = router.noteBalance(bob, share);
        vm.prank(bob);
        router.unwrapSim(share, bob, bobShares);
        uint256 bobBefore = bob.balance;
        vm.prank(bob);
        presale.claimPublic(pid, bobShares, bob);
        require(bob.balance == bobBefore + 0.0025 ether, "bob refund slice paid");
        require(presale.getProject(pid).launchRefundRemaining == 0, "refund fully paid");
    }

    function testTimeoutRefundIncludesCreatorPending() public {
        (uint256 pid, address share) = _create(16.2 ether, 1 days);
        vm.prank(alice);
        router.buyVia{value: 1 ether}(address(presale), share, 0, "");
        uint256 shares = router.noteBalance(alice, share); // 0.988
        vm.warp(block.timestamp + 1 days + 1);
        require(presale.stateOf(pid) == FlapPrivacyPresale.State.Expired, "expired");
        // subscribe closed after deadline
        vm.prank(bob);
        try router.buyVia{value: 0.1 ether}(address(presale), share, 0, "") {
            revert("subscribe after deadline");
        } catch {}
        // refund gross = pool + creator pending = 0.99; router 1% on top
        uint256 grossQuote = presale.quoteExitGross(pid, shares);
        require(grossQuote == 0.99 ether, "full net refund gross");
        vm.prank(alice);
        uint256 net = router.sellVia(address(presale), share, shares, 0, "");
        require(net == 0.99 ether - 0.99 ether / 100, "net after router 1%");
        // creator gets nothing on failed raise
        try presale.flushCreatorFees(pid, 0) { revert("no creator fee"); } catch {}
    }

    function testFullButLaunchWindowExpiresRefunds() public {
        (uint256 pid, address share) = _create(1 ether, 7 days);
        uint256 gross = _grossForPool(1 ether);
        vm.prank(alice);
        router.buyVia{value: gross}(address(presale), share, 0, "");
        require(presale.stateOf(pid) == FlapPrivacyPresale.State.Full, "full");
        vm.warp(block.timestamp + 3 days + 1);
        require(presale.stateOf(pid) == FlapPrivacyPresale.State.Expired, "expired after grace");
        try presale.launch(pid) { revert("launch window closed"); } catch {}
        uint256 shares = router.noteBalance(alice, share);
        uint256 grossQuote = presale.quoteExitGross(pid, shares);
        require(grossQuote > shares, "refund includes creator pending");
        vm.prank(alice);
        uint256 net = router.sellVia(address(presale), share, shares, 0, "");
        require(net == grossQuote - grossQuote / 100, "refund net");
    }

    function testExitPublicFeeParity() public {
        (uint256 pid, address share) = _create(16.2 ether, 0);
        vm.prank(alice);
        router.buyVia{value: 1 ether}(address(presale), share, 0, "");
        uint256 shares = router.noteBalance(alice, share);
        vm.prank(alice);
        router.unwrapSim(share, alice, shares);
        uint256 balBefore = alice.balance;
        uint256 feeBefore = feeRecipient.balance;
        vm.prank(alice);
        uint256 net = presale.exitPublic(pid, shares);
        require(net == shares - shares / 100, "1% public exit fee");
        require(alice.balance == balBefore + net, "paid net");
        require(feeRecipient.balance == feeBefore + shares / 100, "fee to recipient");
    }

    function testDefaultsAndGuards() public {
        (uint256 pid,) = _create(0, 0);
        FlapPrivacyPresale.Project memory p = presale.getProject(pid);
        require(p.target == 16.21 ether, "default target 16.21");
        require(p.deadline == block.timestamp + 7 days, "default duration");
        // redeem against unlaunched / unknown tokens reverts via swap guards
        try presale.swap{value: 0.0001 ether}(address(0), address(0x1234), 0.0001 ether, 0, address(this), "") {
            revert("unknown token");
        } catch {}
        // launch before full reverts
        try presale.launch(pid) { revert("not full"); } catch {}
    }

    function _createUsd(uint256 target, uint256 duration) internal returns (uint256 pid, address share) {
        return _createUsdMin(target, duration, 0);
    }

    function _createUsdMin(uint256 target, uint256 duration, uint256 minQ)
        internal returns (uint256 pid, address share)
    {
        return presale.createProject(FlapPrivacyPresale.CreateParams({
            name: "USD Coin Test", symbol: "UCT", meta: "ipfs://meta-cid",
            salt: bytes32(uint256(0x8889)), dexId: 0, quoteToken: address(usd),
            targetQuote: target, minSubscribeQuote: minQ, duration: duration,
            creatorOwnerId: 111, creatorBlinding: 222
        }));
    }

    /// Privacy path: BNB note -> Pancake conversion -> USD pool -> share note.
    /// Rate 600 USD/BNB. Gross 0.1 BNB: router 1% -> net 0.099 BNB ->
    /// 59.4 USD received; creator = 59.4*20/9900 = 0.12 USD; pool 59.28.
    function testUsdPrivacySubscribeAndExit() public {
        (uint256 pid, address share) = _createUsd(10_000 ether, 0);
        vm.prank(alice);
        uint256 shares = router.buyVia{value: 0.1 ether}(address(presale), share, 59 ether, "");
        require(shares == 59.28 ether, "shares = pool USD slice");
        FlapPrivacyPresale.Project memory p = presale.getProject(pid);
        require(p.poolRaised == 59.28 ether, "pool in USD");
        require(p.creatorPending == 0.12 ether, "creator 0.2% in USD");
        require(usd.balanceOf(address(presale)) == 59.4 ether, "presale holds USD");
        require(address(presale).balance == 0, "no BNB kept");
        // exit half: 29.64 USD sold at 600 -> 0.0494 BNB gross, router 1% -> net
        uint256 balBefore = alice.balance;
        vm.prank(alice);
        uint256 net = router.sellVia(address(presale), share, shares / 2, 0, "");
        require(net == 0.0494 ether - 0.0494 ether / 100, "exit net after router 1%");
        require(alice.balance == balBefore + net, "paid BNB");
        p = presale.getProject(pid);
        require(p.poolRaised == 29.64 ether, "pool halved");
        require(usd.balanceOf(address(presale)) == 29.64 ether + 0.12 ether, "usd left = pool + creator");
    }

    /// Public path: pay USD directly, protocol 1% + creator 0.2% in USD.
    function testUsdPublicSubscribeAndExitPublic() public {
        (uint256 pid, address share) = _createUsd(10_000 ether, 0);
        usd.mint(alice, 1_000 ether);
        vm.prank(alice);
        usd.approve(address(presale), 1_000 ether);
        vm.prank(alice);
        uint256 shares = presale.subscribePublic(pid, 1_000 ether, alice);
        require(shares == 988 ether, "pool = 98.8% of gross");
        require(PresaleShareToken(share).balanceOf(alice) == 988 ether, "public shares");
        require(usd.balanceOf(feeRecipient) == 10 ether, "protocol 1% in USD");
        require(presale.getProject(pid).creatorPending == 2 ether, "creator 0.2% in USD");
        // exitPublic: 988 gross, 1% fee in USD
        vm.prank(alice);
        uint256 net = presale.exitPublic(pid, shares);
        require(net == 988 ether - 988 ether / 100, "exit net");
        require(usd.balanceOf(alice) == net, "alice USD back");
        require(usd.balanceOf(feeRecipient) == 10 ether + 988 ether / 100, "exit fee in USD");
        require(presale.getProject(pid).poolRaised == 0, "pool drained");
    }

    /// Full flow: privacy + public fill (privacy overshoots), launch with
    /// USD quote, Portal refund in USD paid pro-rata, creator flush sells
    /// USD to BNB note.
    function testUsdLaunchRedeemAndFlush() public {
        (uint256 pid, address share) = _createUsdMin(100 ether, 0, 1 ether);
        // public: gross for pool 40 USD -> gross = ceil(40/0.988); use exact search
        uint256 gross = (uint256(40 ether) * 10_000) / 9_880;
        while (true) {
            (uint256 poolIn,,) = presale.quoteSubscribePublic(gross);
            if (poolIn == 40 ether) break;
            if (poolIn < 40 ether) gross += (40 ether - poolIn) + 1; else gross -= 1;
        }
        usd.mint(bob, gross);
        vm.prank(bob);
        usd.approve(address(presale), gross);
        vm.prank(bob);
        presale.subscribePublic(pid, gross, bob);
        require(presale.getProject(pid).poolRaised == 40 ether, "public 40");
        // privacy: gross BNB for ~61 USD pool -> overshoots target 100
        // net BNB needed for 61.12 USD received = 61.12/600 = 0.101866..; gross = net/0.99
        vm.prank(alice);
        uint256 aliceShares = router.buyVia{value: 0.103 ether}(address(presale), share, 60 ether, "");
        FlapPrivacyPresale.Project memory p = presale.getProject(pid);
        require(p.poolRaised > 100 ether, "overshoot allowed");
        require(presale.stateOf(pid) == FlapPrivacyPresale.State.Full, "full at >= target");
        uint256 poolAtLaunch = p.poolRaised;
        uint256 creatorPending = p.creatorPending;
        require(creatorPending > 0, "creator pending USD");

        portal.setRefund(1 ether); // Portal excess refund, in USD
        address flap = presale.launch(pid);
        require(portal.lastQuoteToken() == address(usd), "quote = USD");
        require(portal.lastQuoteAmt() == poolAtLaunch, "quoteAmt = whole pool");
        require(portal.lastDividendToken() == address(usd), "dividend == quote");
        require(portal.lastBuyTax() == 0 && portal.lastSellTax() == 0, "no tax");
        p = presale.getProject(pid);
        require(p.launchRefund == 1 ether, "refund recorded in USD");
        require(p.flapTotal == 800_000_000 ether, "flap held");
        require(usd.allowance(address(presale), address(portal)) == 0, "approval reset");

        _usdRedeemAndFlush(pid, share, flap, aliceShares, poolAtLaunch, creatorPending);
    }

    function _usdRedeemAndFlush(
        uint256 pid, address share, address flap,
        uint256 aliceShares, uint256 poolAtLaunch, uint256 creatorPending
    ) internal {
        // alice redeems via permit path; fresh address gets USD refund slice
        uint256 expectedFlap = (800_000_000 ether * aliceShares) / poolAtLaunch;
        uint256 flapOut = _redeemViaPermit(pid, share, flap, aliceShares, expectedFlap);
        require(flapOut == expectedFlap, "alice flap pro-rata");
        // bob public claim; USD refund slice to bob
        uint256 bobShares = PresaleShareToken(share).balanceOf(bob);
        uint256 bobUsdBefore = usd.balanceOf(bob);
        vm.prank(bob);
        uint256 bobFlap = presale.claimPublic(pid, bobShares, bob);
        require(bobFlap == (800_000_000 ether * bobShares) / poolAtLaunch, "bob flap pro-rata");
        require(usd.balanceOf(bob) > bobUsdBefore, "bob USD refund slice");
        require(presale.getProject(pid).launchRefundRemaining < 1e12, "refund ~fully paid");

        // creator flush: USD sold at 600 -> BNB note; minBnbOut guards
        uint256 expectedBnb = creatorPending / 600;
        try presale.flushCreatorFees(pid, expectedBnb + 1) { revert("minBnbOut guard"); } catch {}
        uint256 flushed = presale.flushCreatorFees(pid, expectedBnb);
        require(flushed == expectedBnb, "flushed BNB amount");
        require(router.depositTotal() == expectedBnb, "creator BNB note");
        require(router.lastDepositOwnerId() == 111, "creator note params");
        require(presale.getProject(pid).creatorPending == 0, "creator drained");
    }

    /// Timeout refund in USD includes creator pending, both paths.
    function testUsdTimeoutRefund() public {
        (uint256 pid, address share) = _createUsd(10_000 ether, 1 days);
        usd.mint(alice, 1_000 ether);
        vm.prank(alice);
        usd.approve(address(presale), 1_000 ether);
        vm.prank(alice);
        uint256 shares = presale.subscribePublic(pid, 1_000 ether, alice); // pool 988, creator 2
        vm.warp(block.timestamp + 1 days + 1);
        require(presale.stateOf(pid) == FlapPrivacyPresale.State.Expired, "expired");
        require(presale.quoteExitGross(pid, shares) == 990 ether, "refund gross = pool + creator");
        vm.prank(alice);
        uint256 net = presale.exitPublic(pid, shares);
        require(net == 990 ether - 990 ether / 100, "net after 1%");
        try presale.flushCreatorFees(pid, 0) { revert("no creator fee on failure"); } catch {}
    }

    function testUsdGuards() public {
        // non-BNB target required, quote must be a contract
        try presale.createProject(FlapPrivacyPresale.CreateParams({
            name: "X", symbol: "X", meta: "ipfs://m", salt: bytes32(uint256(1)), dexId: 0,
            quoteToken: address(usd), targetQuote: 0, minSubscribeQuote: 0, duration: 0,
            creatorOwnerId: 1, creatorBlinding: 2
        })) { revert("target required"); } catch {}
        try presale.createProject(FlapPrivacyPresale.CreateParams({
            name: "X", symbol: "X", meta: "ipfs://m", salt: bytes32(uint256(1)), dexId: 0,
            quoteToken: address(0x1234), targetQuote: 100 ether, minSubscribeQuote: 0, duration: 0,
            creatorOwnerId: 1, creatorBlinding: 2
        })) { revert("quote must be contract"); } catch {}
        // public subscribe on BNB project reverts
        (uint256 pidBnb,) = _create(1 ether, 0);
        try presale.subscribePublic(pidBnb, 1 ether, alice) { revert("bnb public subscribe"); } catch {}
        // tax quote rejected on public path (received != gross)
        (uint256 pid, ) = _createUsd(10_000 ether, 0);
        usd.setTax(100); // 1% transfer tax
        usd.mint(alice, 1_000 ether);
        vm.prank(alice);
        usd.approve(address(presale), 1_000 ether);
        vm.prank(alice);
        try presale.subscribePublic(pid, 1_000 ether, alice) { revert("tax quote"); } catch {}
        usd.setTax(0);
        // public overshoot reverts (exact cap)
        usd.mint(bob, 20_000 ether);
        vm.prank(bob);
        usd.approve(address(presale), 20_000 ether);
        vm.prank(bob);
        try presale.subscribePublic(pid, 20_000 ether, bob) { revert("overshoot"); } catch {}
    }

    // ------------------------------------------------------------------
    // v1 bounds (2026-12-23): min subscribe 0.01 BNB gross + small
    // batch, share-note denomination cap 1.0 BNB, ZK redemption phase 2
    // ------------------------------------------------------------------

    event SmallSubscribed(uint256 indexed projectId, uint256 netIn, uint256 poolIn);
    event SmallRedeemed(uint256 indexed projectId, address indexed shareHolder, uint256 shares);

    /// Gross口径: 0.01 BNB note spent = pool credit 0.00988.
    /// Below-minimum reverts and takes nothing; exactly-minimum lands
    /// and is in the small-batch class (gross < 0.05).
    function testMinSubscribeBnbGross() public {
        (uint256 pid, address share) = _create(16.21 ether, 0);
        require(presale.getProject(pid).minSubscribeQuote == 0.01 ether, "bnb min stored gross");
        vm.prank(alice);
        try router.buyVia{value: 0.009 ether}(address(presale), share, 0, "") {
            revert("below min subscribe");
        } catch {}
        vm.prank(alice);
        try router.buyVia{value: 0.0099 ether}(address(presale), share, 0, "") {
            revert("gross 0.0099 below min");
        } catch {}
        require(presale.getProject(pid).poolRaised == 0, "nothing taken below min");
        // exactly 0.01 gross: router 1% -> net 0.0099, creator 0.00002,
        // pool 0.00988; SmallSubscribed fires (batch class)
        vm.expectEmit(true, false, false, true, address(presale));
        emit SmallSubscribed(pid, 0.0099 ether, 0.00988 ether);
        vm.prank(alice);
        uint256 shares = router.buyVia{value: 0.01 ether}(address(presale), share, 0, "");
        require(shares == 0.00988 ether, "min subscribe pool credit");
    }

    /// Exact-fill exception: remaining pool below the minimum can be
    /// filled by a below-minimum subscribe, but a below-minimum
    /// subscribe that does not fill still reverts.
    function testMinSubscribeExactFillException() public {
        (uint256 pid, address share) = _create(0.02 ether, 0);
                _buyPool(alice, share, 0.015 ether);
        require(presale.remaining(pid) == 0.005 ether, "remaining below min pool");
        // below-min, does not fill (pool 0.00494 of 0.005 remaining)
        vm.prank(bob);
        try router.buyVia{value: 0.005 ether}(address(presale), share, 0, "") {
            revert("below min non-fill");
        } catch {}
        // exact fill below minimum lands and closes the pool
                uint256 shares = _buyPool(bob, share, 0.005 ether);
        require(shares == 0.005 ether, "exact fill shares");
        require(presale.stateOf(pid) == FlapPrivacyPresale.State.Full, "full via exact fill");
    }

    /// Denomination cap: pool credit exactly 1.0 in one subscribe
    /// lands; anything above reverts, including a final fill above
    /// the cap (must split first). Split subscribes land.
    function testNoteCapSubscribe() public {
        (uint256 pid, address share) = _create(16.21 ether, 0);
                try this.buyPoolExternal(alice, share, 1.5 ether) {
            revert("above note cap");
        } catch {}
        require(presale.getProject(pid).poolRaised == 0, "nothing taken above cap");
                uint256 shares = _buyPool(alice, share, 1 ether);
        require(shares == 1 ether, "at cap pool credit");
                _buyPool(alice, share, 0.5 ether);
        require(presale.getProject(pid).poolRaised == 1.5 ether, "split subscribes land");
        // final fill above cap: remaining 1.5, one subscribe reverts
        (uint256 pid2, address share2) = _create(1.5 ether, 0);
                try this.buyPoolExternal(bob, share2, 1.5 ether) {
            revert("fill above cap must split");
        } catch {}
        require(presale.getProject(pid2).poolRaised == 0, "cap fill nothing taken");
    }

    /// Non-BNB privacy path: minimum and cap are exact BNB (the note
    /// spent is BNB), no oracle. Public path minimum is the stored
    /// minSubscribeQuote = ceil(target/1621) gross quote, with the
    /// exact-fill exception; no denomination cap on public shares.
    function testMinSubscribeNonBnb() public {
        (uint256 pid, address share) = _createUsd(10_000 ether, 0);
        uint256 minQ = presale.getProject(pid).minSubscribeQuote;
        require(minQ == (uint256(10_000 ether) + 1_620) / 1_621, "min quote = ceil(target/1621)");
        // privacy: gross 0.009 BNB reverts, gross 0.01 lands
        // (net 0.0099 BNB -> 5.94 USD received -> pool 5.928 USD)
        vm.prank(alice);
        try router.buyVia{value: 0.009 ether}(address(presale), share, 0, "") {
            revert("usd privacy below min bnb");
        } catch {}
        vm.prank(alice);
        uint256 shares = router.buyVia{value: 0.01 ether}(address(presale), share, 0, "");
        require(shares == 5.928 ether, "usd privacy min subscribe shares");
        // privacy cap: gross for pool 1.5 BNB-equiv reverts pre-swap
                try this.buyPoolExternal(alice, share, 1.5 ether) {
            revert("usd privacy above note cap");
        } catch {}
        // public: below minQuote reverts, at minQuote lands
        usd.mint(bob, 1_000 ether);
        vm.prank(bob);
        usd.approve(address(presale), 1_000 ether);
        vm.prank(bob);
        try presale.subscribePublic(pid, minQ - 1, bob) {
            revert("public below min quote");
        } catch {}
        vm.prank(bob);
        uint256 pubShares = presale.subscribePublic(pid, minQ, bob);
        require(pubShares > 0, "public at min quote lands");
        // public exact-fill below minimum: small target, fill remainder
        (uint256 pid2,) = _createUsd(10 ether, 0);
        uint256 gross = _grossPublicForPool(9.999 ether);
        usd.mint(alice, gross + 1 ether);
        vm.prank(alice);
        usd.approve(address(presale), gross + 1 ether);
        vm.prank(alice);
        presale.subscribePublic(pid2, gross, alice);
        require(presale.remaining(pid2) == 0.001 ether, "usd remaining dust");
        uint256 grossFill = _grossPublicForPool(0.001 ether);
        require(grossFill < presale.getProject(pid2).minSubscribeQuote, "fill below min quote");
        vm.prank(alice);
        presale.subscribePublic(pid2, grossFill, alice);
        require(presale.stateOf(pid2) == FlapPrivacyPresale.State.Full, "usd exact fill full");
        // explicit minSubscribeQuote: stored, bounded both ways;
        // BNB projects reject any override
        (uint256 pid3,) = _createUsdMin(100 ether, 0, 1 ether);
        require(presale.getProject(pid3).minSubscribeQuote == 1 ether, "explicit min stored");
        require(presale.maxRedeemShares(pid3) == 98.8 ether, "redeem cap from explicit min");
        try this.createUsdMinExternal(100 ether, 20 ether) { revert("min above target/10"); } catch {}
        try this.createUsdMinExternal(100 ether, 1) { revert("dust min"); } catch {}
        try presale.createProject(FlapPrivacyPresale.CreateParams({
            name: "X", symbol: "X", meta: "ipfs://m", salt: bytes32(uint256(1)), dexId: 0,
            quoteToken: address(0), targetQuote: 1 ether, minSubscribeQuote: 1, duration: 0,
            creatorOwnerId: 1, creatorBlinding: 2
        })) { revert("bnb min override"); } catch {}
    }

    function createUsdMinExternal(uint256 target, uint256 minQ) external {
        _createUsdMin(target, 0, minQ);
    }

    function _grossPublicForPool(uint256 poolWanted) internal view returns (uint256 gross) {
        gross = (poolWanted * 10_000) / 9_880;
        while (true) {
            (uint256 poolIn,,) = presale.quoteSubscribePublic(gross);
            if (poolIn == poolWanted) return gross;
            if (poolIn < poolWanted) gross += (poolWanted - poolIn) + 1;
            else gross -= 1;
        }
    }

    /// Bounds view + small redemption signal; redeem at exactly the
    /// 1.0 cap lands, small redeem emits SmallRedeemed, and there is
    /// no minimum exit/redeem (dust never trapped).
    function testSubscribeBoundsAndSmallRedeem() public {
        (uint256 pid, address share) = _create(1 ether, 0);
        require(presale.MIN_SUBSCRIBE_GROSS_BNB() == 0.01 ether, "min gross getter");
        require(presale.getProject(pid).minSubscribeQuote == 0.01 ether, "min quote stored");
        require(presale.remaining(pid) == 1 ether, "remaining");
        require(presale.maxRedeemShares(pid) == 1 ether, "redeem cap bnb");
        // fill exactly at cap, launch, redeem all 1.0 at cap
                _buyPool(alice, share, 1 ether);
        address flap = presale.launch(pid);
        uint256 aliceShares = router.noteBalance(alice, share);
        uint256 flapOut = _redeemViaPermit(pid, share, flap, aliceShares, 800_000_000 ether);
        require(flapOut == 800_000_000 ether, "redeem at cap lands");
        // small project: min subscribe, exact-fill, launch, small redeem
        (uint256 pid2, address share2) = _create(0.02 ether, 0);
        vm.prank(alice);
        router.buyVia{value: 0.01 ether}(address(presale), share2, 0, ""); // pool 0.00988
                _buyPool(bob, share2, 0.01012 ether);
        address flap2 = presale.launch(pid2);
        uint256 smallShares = router.noteBalance(alice, share2); // 0.00988 < 0.0494
        uint256 freshKey = 0xF12E7;
        address fresh = vm.addr(freshKey);
        vm.prank(alice);
        router.unwrapSim(share2, fresh, smallShares);
        bytes memory extra = _permitExtra(pid2, share2, fresh, freshKey, smallShares);
        vm.expectEmit(true, true, false, true, address(presale));
        emit SmallRedeemed(pid2, fresh, smallShares);
        vm.prank(alice);
        router.buyVia{value: 0.0001 ether}(address(presale), flap2, 0, extra);
    }

    /// swap() is ShieldRouter-only: a direct call must revert on all
    /// three legs (subscribe / exit / permit redeem) so a mempool
    /// observer cannot copy a redemption permit (which does not bind
    /// the recipient) and claim the flap tokens to their own address.
    /// The same legs through the router (the shield) still work, and
    /// the permit nonce is untouched by the blocked attempt.
    function testSwapOnlyShield() public {
        (uint256 pid, address share) = _create(1 ether, 0);
        // direct subscribe attempt (attacker = bob, recipient = bob)
        vm.prank(bob);
        vm.expectRevert(FlapPrivacyPresale.OnlyShield.selector);
        presale.swap{value: 0.1 ether}(address(0), share, 0.1 ether, 0, bob, "");
        require(presale.getProject(pid).poolRaised == 0, "no direct subscribe");
        // shield subscribe works
        _buyPool(alice, share, 0.5 ether);
        uint256 aliceShares = router.noteBalance(alice, share);
        // direct exit attempt: even holding shares + approval, blocked
        vm.prank(alice);
        router.unwrapSim(share, alice, aliceShares);
        vm.prank(alice);
        PresaleShareToken(share).approve(address(presale), aliceShares);
        vm.prank(alice);
        vm.expectRevert(FlapPrivacyPresale.OnlyShield.selector);
        presale.swap(share, address(0), aliceShares, 0, alice, "");
        require(PresaleShareToken(share).balanceOf(alice) == aliceShares, "shares intact after direct exit");
        // public exit still permissionless (own shares, 1% fee)
        vm.prank(alice);
        presale.exitPublic(pid, aliceShares);
        // refill, launch, then the permit front-run attempt
        _buyPool(alice, share, 0.5 ether);
        _buyPool(bob, share, 0.5 ether);
        address flap = presale.launch(pid);
        uint256 freshKey = 0xF12E8;
        address fresh = vm.addr(freshKey);
        uint256 redeemShares = router.noteBalance(alice, share);
        vm.prank(alice);
        router.unwrapSim(share, fresh, redeemShares);
        bytes memory extra = _permitExtra(pid, share, fresh, freshKey, redeemShares);
        // attacker copies extraData from the mempool, recipient = attacker
        vm.prank(bob);
        vm.expectRevert(FlapPrivacyPresale.OnlyShield.selector);
        presale.swap{value: 0.0001 ether}(address(0), flap, 0.0001 ether, 0, bob, extra);
        require(PresaleShareToken(share).nonces(fresh) == 0, "permit not consumed by front-run");
        require(PresaleShareToken(share).balanceOf(fresh) == redeemShares, "victim shares intact");
        require(MockFlapCoinFP(flap).balanceOf(bob) == 0, "attacker got nothing");
        // the real redemption through the shield still lands
        vm.prank(alice);
        uint256 flapOut = router.buyVia{value: 0.0001 ether}(address(presale), flap, 0, extra);
        require(flapOut == 400_000_000 ether, "shield redeem works");
        require(router.noteBalance(alice, flap) == flapOut, "flap note credited to spender");
    }
}
