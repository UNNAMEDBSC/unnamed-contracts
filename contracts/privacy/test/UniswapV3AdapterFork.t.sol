// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../UniswapV3Adapter.sol";

// X Layer mainnet-fork verification for UniswapV3Adapter (chain 196).
// Run: forge test --match-contract UniswapV3AdapterFork \
//        --fork-url https://rpc.xlayer.tech -vv
// Read-only fork: no mainnet deployment, no real funds move.
// Verified on chain 2026-12-26: USDG 6 dp; WOKB/USDG pools exist at
// fee 100 (dust: ~4 USDG), 500 (main: ~416k USDG / ~7,994 WOKB),
// 3000 (empty); no 10000 pool. OKB ~ $52 at check time.
interface VmUniFork {
    function deal(address, uint256) external;
    function expectRevert() external;
}

contract UniswapV3AdapterForkTest {
    VmUniFork constant vm = VmUniFork(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    address constant ROUTER02 = 0x4f0C28f5926AFDA16bf2506D5D9e57Ea190f9bcA;
    address constant WOKB = 0xe538905cf8410324e03A5A23C1c177a474D59b2b;
    address constant USDG = 0x4ae46a509F6b1D9056937BA4500cb143933D2dc8; // 6 dp

    UniswapV3Adapter adapter;
    address user = address(0xBEEF);

    event ForkBuySell(uint256 okbIn, uint256 usdgOut, uint256 okbBack);

    function setUp() public {
        require(block.chainid == 196, "must fork X Layer mainnet (196)");
        adapter = new UniswapV3Adapter(ROUTER02, WOKB);
        vm.deal(address(this), 10 ether);
    }

    receive() external payable {}

    function testForkBuyUsdgFee500() public {
        uint256 out = adapter.swap{value: 1 ether}(
            address(0), USDG, 1 ether, 0, user, abi.encode(uint24(500))
        );
        // ~52 USDG expected; wide band guards price moves, still proves
        // the 6-dp accounting (a decimals mix-up would be off by 1e12).
        require(out > 20e6 && out < 200e6, "usdg out of band");
        require(IERC20Shield(USDG).balanceOf(user) == out, "user delta");
    }

    function testForkBuySellRoundTrip() public {
        uint256 usdgOut = adapter.swap{value: 1 ether}(
            address(0), USDG, 1 ether, 0, address(this), abi.encode(uint24(500))
        );
        require(usdgOut > 20e6, "buy zero-ish");
        IERC20Shield(USDG).approve(address(adapter), usdgOut);
        uint256 balBefore = address(this).balance;
        uint256 okbBack = adapter.swap(
            USDG, address(0), usdgOut, 0.99 ether, address(this), abi.encode(uint24(500))
        );
        // Two 0.05% pool fees + impact in a deep pool: >0.99 OKB back.
        require(okbBack > 0.99 ether && okbBack <= 1 ether, "roundtrip loss too big");
        require(address(this).balance - balBefore == okbBack, "okb delta");
        require(IERC20Shield(USDG).balanceOf(address(this)) == 0, "usdg left");
        emit ForkBuySell(1 ether, usdgOut, okbBack);
    }

    // Sell proceeds to a plain address (no code). Do NOT use anvil's
    // default accounts here: on X Layer mainnet 0xf39F.../0x7099...
    // carry EIP-7702 delegations that sweep native OKB on receive,
    // which zeroes the balance-delta accounting (found 2026-12-26).
    function testForkSellToPlainRecipient() public {
        uint256 usdgOut = adapter.swap{value: 1 ether}(
            address(0), USDG, 1 ether, 0, address(this), abi.encode(uint24(500))
        );
        IERC20Shield(USDG).approve(address(adapter), usdgOut);
        uint256 okbBack = adapter.swap(
            USDG, address(0), usdgOut, 0.99 ether, user, abi.encode(uint24(500))
        );
        require(okbBack > 0.99 ether, "plain recipient sell low");
        require(user.balance == okbBack, "user okb delta");
    }

    function testForkMinOutReverts() public {
        vm.expectRevert();
        adapter.swap{value: 1 ether}(
            address(0), USDG, 1 ether, 1_000_000e6, user, abi.encode(uint24(500))
        );
    }
}
