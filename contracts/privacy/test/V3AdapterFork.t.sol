// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../Adapters.sol";

// Mainnet-fork verification for the Pancake V3 channel (channel 2).
// Run: forge test --match-contract V3AdapterFork --fork-url <BSC RPC> -vv
// Verifies buy+sell through PancakeV3Adapter against the real NIAO V3
// main pool (fee 10000) and Binance-Peg ETH V3 pool (fee 500).
interface VmFork {
    function deal(address, uint256) external;
}

contract V3AdapterForkTest {
    VmFork constant vm = VmFork(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    address constant V3_ROUTER = 0x1b81D678ffb9C0263b24A97847620C99d213eB14;
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address constant NIAO = 0xDe6E12BDB2062Dc48B409f0086219464a0C317a0;
    address constant ETH = 0x2170Ed0880ac9A755fd29B2688956BD959F933F8;

    PancakeV3Adapter adapter;
    address user = address(0xBEEF);

    function setUp() public {
        adapter = new PancakeV3Adapter(V3_ROUTER, WBNB);
        vm.deal(address(this), 10 ether);
        vm.deal(user, 1 ether);
    }

    receive() external payable {}

    function testForkBuyNiao() public {
        uint256 out = adapter.swap{value: 0.05 ether}(
            address(0), NIAO, 0.05 ether, 0, user, abi.encode(uint24(10000))
        );
        // Main-pool fill should be ~250B, not the ~59B dust-V2 fill.
        require(out > 200_000_000_000 * 1e18, "niao out too low");
    }

    function testForkBuySellEth() public {
        uint256 out = adapter.swap{value: 0.1 ether}(
            address(0), ETH, 0.1 ether, 0, address(this), abi.encode(uint24(500))
        );
        require(out > 0, "eth buy zero");
        IERC20Shield(ETH).approve(address(adapter), out);
        uint256 balBefore = address(this).balance;
        uint256 bnbOut = adapter.swap(
            ETH, address(0), out, 0, address(this), abi.encode(uint24(500))
        );
        require(bnbOut > 0.09 ether, "eth sell back too low");
        require(address(this).balance - balBefore == bnbOut, "bnb delta mismatch");
    }

    function testForkSellNiao() public {
        uint256 out = adapter.swap{value: 0.05 ether}(
            address(0), NIAO, 0.05 ether, 0, address(this), abi.encode(uint24(10000))
        );
        IERC20Shield(NIAO).approve(address(adapter), out);
        uint256 bnbOut = adapter.swap(
            NIAO, address(0), out, 0, address(this), abi.encode(uint24(10000))
        );
        require(bnbOut > 0.04 ether, "niao sell back too low");
    }
}
