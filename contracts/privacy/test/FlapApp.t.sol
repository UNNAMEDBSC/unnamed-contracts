// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../ShieldRouter.sol";
import "../Adapters.sol";
import "../Mocks.sol";
import "../Poseidon2.sol";

// Forge tests with mock verifiers (real Groth16 proofs are covered by
// the anvil/testnet E2E). Focus: multi-asset accounting by balance
// delta on a 5% tax token, Pancake V2/V3 + flap channels, four-way
// fee split 50/10/40 exact to the wei, owner bucket withdrawal,
// buyback-burn, deposit
// caps, and attacks: forged proof, double spend, overspend, slippage,
// route/params tampering, disabled channel, reentrant adapter.

interface VmF {
    function prank(address) external;
    function deal(address, uint256) external;
    function expectRevert() external;
}

contract MockVerifierF {
    bool public ok = true;

    function setOk(bool v) external {
        ok = v;
    }

    function verifyProof(uint256[4] calldata, uint256[8] calldata, uint256[4] calldata, uint256[10] calldata)
        external
        view
        returns (bool)
    {
        return ok;
    }

    function verifyProof(uint256[4] calldata, uint256[8] calldata, uint256[4] calldata, uint256[6] calldata)
        external
        view
        returns (bool)
    {
        return ok;
    }
}

contract ReentrantAdapter is IShieldAdapter {
    ShieldRouter public shield;
    bool public tried;

    function setShield(address s) external {
        shield = ShieldRouter(payable(s));
    }

    function swap(address, address, uint256, uint256, address, bytes calldata) external payable returns (uint256) {
        tried = true;
        uint256[16] memory proof;
        uint256[10] memory sig;
        try shield.trade(proof, sig, address(0x1234), 1, 1, 1, "") {} catch {}
        return 0;
    }
}

contract FlapAppTest {
    VmF constant vm = VmF(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    address constant DEV = address(0xD0001);
    address constant RELAYER = address(0xD0002);
    address constant OWNER = address(0xD0003);
    address constant USER = address(0xB0B);
    address constant ANYONE = address(0xA110);
    uint256 constant FIELD_R = 52435875175126190479447740508185965837690552500527637822603658699938581184513;

    MockVerifierF mock;
    ShieldRouter shield;
    MockTaxToken token;
    MockWBNB wbnb;
    MockPancakeV2Router v2;
    MockPancakeV3Router v3;
    MockFlapPortal flap;
    uint256 nonce = 900_000;

    event LogUint(string label, uint256 value);

    receive() external payable {}

    function setUp() public {
        mock = new MockVerifierF();
        shield = new ShieldRouter(address(mock), address(mock), DEV, RELAYER, OWNER);
        token = new MockTaxToken(1_000_000_000 ether, 500); // 5% tax
        wbnb = new MockWBNB();
        v2 = new MockPancakeV2Router(address(wbnb), address(token));
        v3 = new MockPancakeV3Router(address(wbnb), address(token));
        flap = new MockFlapPortal(address(token));
        token.setTaxedCounterparty(address(v2), true);
        token.setTaxedCounterparty(address(v3), true);
        token.setTaxedCounterparty(address(flap), true);

        PancakeV2Adapter aV2 = new PancakeV2Adapter(address(v2));
        PancakeV3Adapter aV3 = new PancakeV3Adapter(address(v3), address(wbnb));
        FlapPortalAdapter aFlap = new FlapPortalAdapter(address(flap));
        vm.prank(OWNER);
        shield.registerChannel(1, address(aV2), 1);
        vm.prank(OWNER);
        shield.registerChannel(2, address(aV3), 2);
        vm.prank(OWNER);
        shield.registerChannel(3, address(aFlap), 3);

        vm.deal(address(this), 1000 ether);
        // Seed V2 pool: 10 BNB / 100M token
        token.approve(address(v2), 100_000_000 ether);
        v2.seed{value: 10 ether}(100_000_000 ether);
        // Seed V3 pool: 10 WBNB / 100M token
        wbnb.deposit{value: 10 ether}();
        wbnb.approve(address(v3), 10 ether);
        token.approve(address(v3), 100_000_000 ether);
        v3.seed(100_000_000 ether, 10 ether);
        // Seed flap curve: 10 BNB / 100M token
        token.approve(address(flap), 100_000_000 ether);
        flap.seed{value: 10 ether}(100_000_000 ether);
        vm.deal(USER, 100 ether);
    }

    // --------------------------------------------------------------
    // helpers
    // --------------------------------------------------------------

    function assertEq(uint256 a, uint256 b, string memory what) internal pure {
        require(a == b, what);
    }

    function assertTrue(bool c, string memory what) internal pure {
        require(c, what);
    }

    function depositAs(address user, uint256 value) internal {
        vm.prank(user);
        shield.deposit{value: value}(111, 222);
    }

    function tradeSignals(
        uint256 assetInId,
        uint256 amountX,
        uint256 assetOutId,
        uint256 channelId,
        bytes memory extraData,
        uint256 minOut
    ) internal returns (uint256[10] memory sig, uint256 outOwnerId, uint256 outBlinding) {
        nonce++;
        outOwnerId = 5000 + nonce;
        outBlinding = 6000 + nonce;
        uint256 routeHash = uint256(keccak256(extraData)) % FIELD_R;
        sig[0] = shield.currentRoot();
        sig[1] = nonce; // nullifier
        sig[2] = assetInId;
        sig[3] = amountX;
        sig[4] = 7000 + nonce; // change commitment (mock proof)
        sig[5] = 8000 + nonce; // out origin commit
        sig[6] = Poseidon2.paramsHashMulti(assetOutId, minOut, outOwnerId, outBlinding, channelId, routeHash);
        sig[7] = assetOutId;
        sig[8] = channelId;
        sig[9] = routeHash;
    }

    function buy(uint256 channelId, bytes memory extraData, uint256 amountX, uint256 minOut)
        internal
        returns (uint256 amountY)
    {
        (uint256[10] memory sig, uint256 oo, uint256 ob) =
            tradeSignals(0, amountX, Poseidon2.assetIdOf(address(token)), channelId, extraData, minOut);
        uint256[16] memory proof;
        amountY = shield.trade(proof, sig, address(token), minOut, oo, ob, extraData);
    }

    function sell(uint256 channelId, bytes memory extraData, uint256 amountX, uint256 minOut)
        internal
        returns (uint256 amountY)
    {
        (uint256[10] memory sig, uint256 oo, uint256 ob) =
            tradeSignals(Poseidon2.assetIdOf(address(token)), amountX, 0, channelId, extraData, minOut);
        uint256[16] memory proof;
        amountY = shield.trade(proof, sig, address(token), minOut, oo, ob, extraData);
    }


    function buyReverts(uint256 channelId, bytes memory extraData, uint256 amountX, uint256 minOut) internal {
        (uint256[10] memory sig, uint256 oo, uint256 ob) =
            tradeSignals(0, amountX, Poseidon2.assetIdOf(address(token)), channelId, extraData, minOut);
        uint256[16] memory proof;
        vm.expectRevert();
        shield.trade(proof, sig, address(token), minOut, oo, ob, extraData);
    }

    function sellReverts(uint256 channelId, bytes memory extraData, uint256 amountX, uint256 minOut) internal {
        (uint256[10] memory sig, uint256 oo, uint256 ob) =
            tradeSignals(Poseidon2.assetIdOf(address(token)), amountX, 0, channelId, extraData, minOut);
        uint256[16] memory proof;
        vm.expectRevert();
        shield.trade(proof, sig, address(token), minOut, oo, ob, extraData);
    }

    function bucketsSum() internal view returns (uint256) {
        (uint256 b, uint256 r, uint256 d) = shield.protocolBuckets();
        return b + r + d;
    }

    function assertInvariant() internal view {
        require(
            address(shield).balance == shield.bnbNoteOutstanding() + bucketsSum(), "bnb invariant"
        );
        require(
            token.balanceOf(address(shield)) == shield.tokenNoteOutstanding(address(token)),
            "token invariant"
        );
    }

    // --------------------------------------------------------------
    // deposit / caps / fee split
    // --------------------------------------------------------------

    function testDepositFreeAndCaps() public {
        depositAs(USER, 0.5 ether);
        // deposits are FREE: full amount becomes the note, no fee split
        assertEq(shield.bnbNoteOutstanding(), 0.5 ether, "note amount == deposit");
        (uint256 b, uint256 r, uint256 d) = shield.protocolBuckets();
        assertEq(b + r + d, 0, "no protocol income from deposit");
        assertEq(shield.totalProtocolFees(), 0, "total fees zero");
        assertEq(shield.DEPOSIT_FEE_BPS(), 0, "deposit fee bps zero");
        assertEq(shield.WITHDRAW_FEE_BPS(), 0, "withdraw fee bps zero");
        assertEq(shield.TRADE_FEE_BPS(), 100, "trade fee 1%");
        assertInvariant();

        // deposits are uncapped by default (both caps 0 = no limit)
        assertEq(shield.maxDepositPerTx(), 0, "per-tx cap default uncapped");
        assertEq(shield.maxBnbNoteOutstanding(), 0, "pool cap default uncapped");
        depositAs(USER, 1 ether);

        // owner-set per-tx cap 0.5 still enforced when set
        vm.prank(OWNER);
        shield.setDepositCaps(0.5 ether, 0);
        vm.prank(USER);
        vm.expectRevert();
        shield.deposit{value: 0.5 ether + 1}(111, 222);

        // pool cap: lower it, then deposit must revert
        vm.prank(OWNER);
        shield.setDepositCaps(0.5 ether, 0.6 ether);
        vm.prank(USER);
        vm.expectRevert();
        shield.deposit{value: 0.2 ether}(111, 222);
        vm.prank(OWNER);
        shield.setDepositCaps(0, 0);

        // pause gates deposit only
        vm.prank(OWNER);
        shield.setDepositsPaused(true);
        vm.prank(USER);
        vm.expectRevert();
        shield.deposit{value: 0.1 ether}(111, 222);
        vm.prank(OWNER);
        shield.setDepositsPaused(false);

        // non-owner cannot change caps
        vm.prank(USER);
        vm.expectRevert();
        shield.setDepositCaps(1, 1);
    }

    // --------------------------------------------------------------
    // V2 buy/sell with tax token, balance-delta accounting
    // --------------------------------------------------------------

    function testBuySellV2TaxToken() public {
        depositAs(USER, 0.5 ether);
        uint256 amountX = 0.4 ether;
        uint256 fee = (amountX * 100) / 10_000;
        uint256 tokenBefore = token.balanceOf(address(shield));
        uint256 taxBurnedBefore = token.totalTaxBurned();
        uint256 amountY = buy(1, "", amountX, 1);
        emit LogUint("V2 buy amountY (taxed)", amountY);
        emit LogUint("V2 buy fee wei", fee);
        assertEq(token.balanceOf(address(shield)) - tokenBefore, amountY, "delta == note");
        assertEq(shield.tokenNoteOutstanding(address(token)), amountY, "token outstanding");
        assertTrue(token.totalTaxBurned() > taxBurnedBefore, "tax burned on buy");
        // no airdrop: buckets hold exactly the 1% fee (50/10/40)
        assertEq(bucketsSum(), fee, "buckets == trade fee");
        assertInvariant();

        // sell half back
        uint256 sellX = amountY / 2;
        uint256 bnbOutBefore = shield.bnbNoteOutstanding();
        uint256 netOut = sell(1, "", sellX, 1);
        emit LogUint("V2 sell netOut wei", netOut);
        assertEq(shield.tokenNoteOutstanding(address(token)), amountY - sellX, "token outstanding after sell");
        assertEq(shield.bnbNoteOutstanding(), bnbOutBefore + netOut, "bnb note minted exact");
        assertInvariant();
    }

    function testBuySellV3() public {
        depositAs(USER, 0.5 ether);
        bytes memory extra = abi.encode(uint24(2500));
        uint256 amountY = buy(2, extra, 0.4 ether, 1);
        emit LogUint("V3 buy amountY (taxed)", amountY);
        assertEq(shield.tokenNoteOutstanding(address(token)), amountY, "v3 token outstanding");
        assertInvariant();
        uint256 netOut = sell(2, extra, amountY / 2, 1);
        emit LogUint("V3 sell netOut wei", netOut);
        assertTrue(netOut > 0 && netOut < 0.25 ether, "v3 sell out sane (pool not drained)");
        assertInvariant();
    }

    function testBuySellFlapChannel() public {
        depositAs(USER, 0.5 ether);
        uint256 amountY = buy(3, "", 0.4 ether, 1);
        emit LogUint("flap buy amountY (taxed)", amountY);
        assertEq(shield.tokenNoteOutstanding(address(token)), amountY, "flap token outstanding");
        assertInvariant();
        uint256 netOut = sell(3, "", amountY / 2, 1);
        emit LogUint("flap sell netOut wei", netOut);
        assertTrue(netOut > 0, "flap sell out");
        assertInvariant();
    }

    // --------------------------------------------------------------
    // withdraw / unwrap
    // --------------------------------------------------------------

    function withdrawSignals(uint256 assetId, address recipient, uint256 amountW)
        internal
        returns (uint256[6] memory sig)
    {
        nonce++;
        sig[0] = shield.currentRoot();
        sig[1] = nonce;
        sig[2] = uint256(uint160(recipient));
        sig[3] = amountW;
        sig[4] = 0; // no change
        sig[5] = assetId;
    }

    function testWithdrawBnbAndUnwrap() public {
        depositAs(USER, 0.5 ether);
        uint256 amountY = buy(1, "", 0.4 ether, 1);
        // unwrap half the token note to ANYONE (any recipient chosen by
        // owner; mock verifier here, real proof in E2E)
        uint256 unwrapAmt = amountY / 2;
        uint256 userTokenBefore = token.balanceOf(ANYONE);
        uint256[16] memory proof;
        shield.withdraw(
            proof, withdrawSignals(Poseidon2.assetIdOf(address(token)), ANYONE, unwrapAmt),
            address(token), ANYONE, unwrapAmt
        );
        assertEq(token.balanceOf(ANYONE) - userTokenBefore, unwrapAmt, "unwrap to any address");
        assertEq(shield.tokenNoteOutstanding(address(token)), amountY - unwrapAmt, "outstanding after unwrap");
        assertInvariant();

        // withdraw BNB note amount (change note exists; spend
        // 0.05 BNB of the outstanding)
        uint256 amountW = 0.05 ether;
        uint256 userBnbBefore = ANYONE.balance;
        shield.withdraw(proof, withdrawSignals(0, ANYONE, amountW), address(0), ANYONE, amountW);
        assertEq(ANYONE.balance - userBnbBefore, amountW, "withdraw free to any address");
        assertInvariant();

        // asset mismatch: token arg vs assetId signal
        uint256[6] memory badSig = withdrawSignals(0, USER, 1);
        vm.expectRevert();
        shield.withdraw(proof, badSig, address(token), USER, 1);
        // recipient mismatch vs signals
        uint256[6] memory sig = withdrawSignals(0, USER, 1);
        vm.expectRevert();
        shield.withdraw(proof, sig, address(0), ANYONE, 1);
    }

    // --------------------------------------------------------------
    // attacks
    // --------------------------------------------------------------

    function testForgedProofAndUnknownRoot() public {
        depositAs(USER, 0.5 ether);
        mock.setOk(false);
        buyReverts(1, "", 0.1 ether, 1);
        mock.setOk(true);
        // unknown root
        (uint256[10] memory sig, uint256 oo, uint256 ob) =
            tradeSignals(0, 0.1 ether, Poseidon2.assetIdOf(address(token)), 1, "", 1);
        sig[0] = 123456789;
        uint256[16] memory proof;
        vm.expectRevert();
        shield.trade(proof, sig, address(token), 1, oo, ob, "");
    }

    function testDoubleSpend() public {
        depositAs(USER, 0.5 ether);
        (uint256[10] memory sig, uint256 oo, uint256 ob) =
            tradeSignals(0, 0.1 ether, Poseidon2.assetIdOf(address(token)), 1, "", 1);
        uint256[16] memory proof;
        shield.trade(proof, sig, address(token), 1, oo, ob, "");
        // replay same nullifier (root updated but root history keeps it)
        vm.expectRevert();
        shield.trade(proof, sig, address(token), 1, oo, ob, "");
    }

    function testOverspend() public {
        depositAs(USER, 0.1 ether);
        buyReverts(1, "", 0.2 ether, 1); // > BNB note outstanding
        uint256 amountY = buy(1, "", 0.09 ether, 1);
        sellReverts(1, "", amountY + 1, 1); // > token note outstanding
    }

    function testSlippage() public {
        depositAs(USER, 0.5 ether);
        buyReverts(1, "", 0.1 ether, 1_000_000_000 ether); // impossible minOut
        uint256 amountY = buy(1, "", 0.4 ether, 1);
        sellReverts(1, "", amountY / 2, 10 ether); // impossible BNB minOut
        assertInvariant();
    }

    function testRouteAndParamsTampering() public {
        depositAs(USER, 0.5 ether);
        // proof binds V3 fee tier 2500; relayer swaps extraData to 500
        bytes memory extra = abi.encode(uint24(2500));
        (uint256[10] memory sig, uint256 oo, uint256 ob) =
            tradeSignals(0, 0.1 ether, Poseidon2.assetIdOf(address(token)), 2, extra, 1);
        uint256[16] memory proof;
        vm.expectRevert();
        shield.trade(proof, sig, address(token), 1, oo, ob, abi.encode(uint24(500)));
        // relayer lowers minOut
        (uint256[10] memory sig2, uint256 oo2, uint256 ob2) =
            tradeSignals(0, 0.1 ether, Poseidon2.assetIdOf(address(token)), 1, "", 1000 ether);
        vm.expectRevert();
        shield.trade(proof, sig2, address(token), 1, oo2, ob2, "");
        // relayer switches channel
        (uint256[10] memory sig3, uint256 oo3, uint256 ob3) =
            tradeSignals(0, 0.1 ether, Poseidon2.assetIdOf(address(token)), 1, "", 1);
        sig3[8] = 3;
        vm.expectRevert();
        shield.trade(proof, sig3, address(token), 1, oo3, ob3, "");
    }

    function testChannelDisabledAndUnregistered() public {
        depositAs(USER, 0.5 ether);
        buyReverts(99, "", 0.1 ether, 1);
        vm.prank(OWNER);
        shield.setChannelEnabled(1, false);
        buyReverts(1, "", 0.1 ether, 1);
        vm.prank(OWNER);
        shield.setChannelEnabled(1, true);
        buy(1, "", 0.1 ether, 1);
        // duplicate registration + non-owner registration revert
        vm.prank(OWNER);
        vm.expectRevert();
        shield.registerChannel(1, address(0x1234), 4);
        vm.prank(USER);
        vm.expectRevert();
        shield.registerChannel(7, address(0x1234), 4);
    }

    function testTokenBlockedAndCap() public {
        depositAs(USER, 0.5 ether);
        uint256 amountY = buy(1, "", 0.2 ether, 1);
        vm.prank(OWNER);
        shield.setTokenBlocked(address(token), true);
        buyReverts(1, "", 0.1 ether, 1);
        // sells still allowed while blocked
        sell(1, "", amountY / 4, 1);
        vm.prank(OWNER);
        shield.setTokenBlocked(address(token), false);
        // cap below current outstanding + next buy
        uint256 cap = shield.tokenNoteOutstanding(address(token)) + 1;
        vm.prank(OWNER);
        shield.setTokenCap(address(token), cap);
        buyReverts(1, "", 0.1 ether, 1);
        assertInvariant();
    }

    function testReentrantAdapter() public {
        ReentrantAdapter evil = new ReentrantAdapter();
        evil.setShield(address(shield));
        vm.prank(OWNER);
        shield.registerChannel(9, address(evil), 4);
        depositAs(USER, 0.5 ether);
        buyReverts(9, "", 0.1 ether, 1); // amountY 0 < minOut; inner reentry blocked by guard
        assertInvariant();
    }

    // --------------------------------------------------------------
    // buyback-burn + claim fees
    // --------------------------------------------------------------

    function testBuybackBurnBnbAndToken() public {
        // below threshold first
        vm.expectRevert();
        shield.executeBuybackBurn(1, 0, "");
        depositAs(USER, 0.5 ether);
        buy(1, "", 0.4 ether, 1);
        (uint256 buyback, , ) = shield.protocolBuckets();
        emit LogUint("buyback bucket wei", buyback);
        assertTrue(buyback >= shield.BUYBACK_MIN(), "bucket over threshold");
        uint256 deadBefore = shield.DEAD().balance;
        vm.prank(ANYONE);
        uint256 burned = shield.executeBuybackBurn(1, 0, "");
        assertEq(burned, buyback, "burned == bucket");
        assertEq(shield.DEAD().balance - deadBefore, buyback, "dead received BNB");
        (uint256 buybackAfter, , ) = shield.protocolBuckets();
        assertEq(buybackAfter, 0, "bucket emptied");
        assertInvariant();

        // designated buyback token: bucket buys token to DEAD via V2
        depositAs(USER, 0.5 ether);
        buy(1, "", 0.4 ether, 1);
        vm.prank(OWNER);
        shield.setBuybackToken(address(token));
        uint256 deadTokenBefore = token.balanceOf(shield.DEAD());
        vm.prank(ANYONE);
        uint256 toDead = shield.executeBuybackBurn(1, 1, "");
        emit LogUint("buyback tokens to dead", toDead);
        assertTrue(toDead > 0, "tokens to dead");
        assertEq(token.balanceOf(shield.DEAD()) - deadTokenBefore, toDead, "dead token delta");
        assertInvariant();
    }

    function testClaimFees() public {
        depositAs(USER, 0.5 ether);
        buy(1, "", 0.4 ether, 1);
        (, uint256 r, uint256 d) = shield.protocolBuckets();
        uint256 devBefore = DEV.balance;
        vm.prank(DEV);
        uint256 claimed = shield.claimFees();
        assertEq(claimed, d, "dev claimed");
        assertEq(DEV.balance - devBefore, d, "dev received");
        uint256 relBefore = RELAYER.balance;
        vm.prank(RELAYER);
        assertEq(shield.claimFees(), r, "relayer claimed");
        assertEq(RELAYER.balance - relBefore, r, "relayer received");
        vm.prank(ANYONE);
        vm.expectRevert();
        shield.claimFees();
        // buyback bucket remains until burn or owner withdrawal
        assertInvariant();
    }

    function testOwnerWithdrawBuckets() public {
        depositAs(USER, 0.5 ether);
        buy(1, "", 0.4 ether, 1);
        (uint256 b, uint256 r, uint256 d) = shield.protocolBuckets();
        assertTrue(b > 0 && r > 0 && d > 0, "all buckets funded");
        // non-owner cannot withdraw
        vm.prank(ANYONE);
        vm.expectRevert();
        shield.ownerWithdrawBuckets(ANYONE);
        uint256 outstandingBefore = shield.bnbNoteOutstanding();
        uint256 ownerBefore = OWNER.balance;
        vm.prank(OWNER);
        (uint256 wb, uint256 wr, uint256 wd) = shield.ownerWithdrawBuckets(OWNER);
        assertEq(wb, b, "buyback withdrawn");
        assertEq(wr, r, "relayer withdrawn");
        assertEq(wd, d, "ops withdrawn");
        assertEq(OWNER.balance - ownerBefore, b + r + d, "owner received all buckets");
        assertEq(bucketsSum(), 0, "buckets emptied");
        assertEq(shield.bnbNoteOutstanding(), outstandingBefore, "user notes untouched");
        assertInvariant();
        // empty withdraw reverts
        vm.prank(OWNER);
        vm.expectRevert();
        shield.ownerWithdrawBuckets(OWNER);
    }

    function testTradeFeeSplitExact() public {
        // the ONLY protocol income: 1% trade fee, split
        // 50% buyback / 10% relayer / 40% operations
        depositAs(USER, 0.5 ether);
        uint256 amountX = 0.4 ether;
        uint256 fee = (amountX * 100) / 10_000;
        buy(1, "", amountX, 1);
        (uint256 b, uint256 r, uint256 d) = shield.protocolBuckets();
        assertEq(d, (fee * 4000) / 10_000, "operations 40%");
        assertEq(r, (fee * 1000) / 10_000, "relayer 10%");
        assertEq(b, fee - d - r, "buyback 50% + remainder");
        assertEq(shield.BUYBACK_SHARE_BPS(), 5000, "buyback bps");
        assertEq(shield.DEV_SHARE_BPS(), 4000, "ops bps");
        assertEq(shield.totalProtocolFees(), fee, "total fees == trade fee only");
        assertInvariant();
    }
}
