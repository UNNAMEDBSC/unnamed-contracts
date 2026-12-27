// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../UniswapV3Adapter.sol";

// Unit tests for UniswapV3Adapter against a mock SwapRouter02.
// Rate: 1 OKB -> 100 USDG (6 dp) on buy; sell returns 99% of that rate.
// Run: forge test --match-contract UniswapV3AdapterTest -vv

interface VmUni {
    function deal(address, uint256) external;
    function expectRevert() external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
}

contract MockUsdg {
    uint8 public decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(uint256 supply) {
        balanceOf[msg.sender] = supply;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockRouter02 {
    address public immutable wokb;
    uint256 public pendingWokb;

    constructor(address wokb_) {
        wokb = wokb_;
    }

    function WETH9() external view returns (address) {
        return wokb;
    }

    receive() external payable {}

    function exactInputSingle(IUniswapV3Router02.ExactInputSingleParams calldata p)
        external
        payable
        returns (uint256 amountOut)
    {
        if (p.tokenIn == wokb) {
            require(msg.value == p.amountIn, "value");
            amountOut = p.amountIn / 1e10; // 1 OKB -> 100 USDG(6dp)
            require(amountOut >= p.amountOutMinimum, "minOut");
            require(MockUsdg(p.tokenOut).transfer(p.recipient, amountOut), "transfer");
        } else {
            require(p.tokenOut == wokb && p.recipient == address(2), "sell shape: ADDRESS_THIS");
            require(
                MockUsdg(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn), "pull"
            );
            amountOut = (p.amountIn * 1e10 * 99) / 100;
            require(amountOut >= p.amountOutMinimum, "minOut");
            pendingWokb += amountOut;
        }
    }

    function multicall(bytes[] calldata data) external payable returns (bytes[] memory results) {
        results = new bytes[](data.length);
        for (uint256 i = 0; i < data.length; i++) {
            (bool ok, bytes memory ret) = address(this).delegatecall(data[i]);
            require(ok, "multicall");
            results[i] = ret;
        }
    }

    function unwrapWETH9(uint256 amountMinimum, address recipient) external payable {
        require(pendingWokb >= amountMinimum, "unwrap min");
        uint256 amount = pendingWokb;
        pendingWokb = 0;
        (bool ok,) = recipient.call{value: amount}("");
        require(ok, "unwrap send");
    }

    function refundETH() external payable {}
}

contract UniswapV3AdapterTest {
    VmUni constant vm = VmUni(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    address constant WOKB = address(0xA0B);
    MockUsdg usdg;
    MockRouter02 router;
    UniswapV3Adapter adapter;
    address user = address(0xBEEF);

    function setUp() public {
        usdg = new MockUsdg(1_000_000e6);
        router = new MockRouter02(WOKB);
        adapter = new UniswapV3Adapter(address(router), WOKB);
        usdg.transfer(address(router), 500_000e6);
        vm.deal(address(this), 10 ether);
        vm.deal(address(router), 10 ether);
    }

    receive() external payable {}

    function testBuy() public {
        uint256 out = adapter.swap{value: 1 ether}(
            address(0), address(usdg), 1 ether, 99e6, user, abi.encode(uint24(500))
        );
        require(out == 100e6, "buy out");
        require(usdg.balanceOf(user) == 100e6, "user usdg");
    }

    function testSellBack() public {
        uint256 out = adapter.swap{value: 1 ether}(
            address(0), address(usdg), 1 ether, 0, address(this), abi.encode(uint24(500))
        );
        usdg.approve(address(adapter), out);
        uint256 usdgBefore = usdg.balanceOf(address(this));
        uint256 balBefore = address(this).balance;
        uint256 okbOut =
            adapter.swap(address(usdg), address(0), out, 0.98 ether, address(this), abi.encode(uint24(500)));
        require(okbOut == 0.99 ether, "sell out");
        require(address(this).balance - balBefore == okbOut, "delta");
        require(usdgBefore - usdg.balanceOf(address(this)) == out, "usdg left");
    }

    function testAllFeeTiersAccepted() public {
        uint24[4] memory tiers = [uint24(100), 500, 3000, 10000];
        for (uint256 i = 0; i < tiers.length; i++) {
            uint256 out = adapter.swap{value: 0.01 ether}(
                address(0), address(usdg), 0.01 ether, 0, user, abi.encode(tiers[i])
            );
            require(out == 1e6, "tier buy");
        }
    }

    function testPancakeTier2500Rejected() public {
        vm.expectRevert(abi.encodeWithSelector(UniswapV3Adapter.BadFeeTier.selector, uint24(2500)));
        adapter.swap{value: 1 ether}(address(0), address(usdg), 1 ether, 0, user, abi.encode(uint24(2500)));
    }

    function testValueMismatch() public {
        vm.expectRevert(UniswapV3Adapter.ValueMismatch.selector);
        adapter.swap{value: 0.5 ether}(address(0), address(usdg), 1 ether, 0, user, abi.encode(uint24(500)));
    }

    function testTokenToTokenRejected() public {
        vm.expectRevert(UniswapV3Adapter.BadPair.selector);
        adapter.swap(address(usdg), address(0x1234), 1e6, 0, user, abi.encode(uint24(500)));
    }

    function testMinOutTooHighReverts() public {
        vm.expectRevert();
        adapter.swap{value: 1 ether}(address(0), address(usdg), 1 ether, 101e6, user, abi.encode(uint24(500)));
    }

    function testConstructorWokbMismatch() public {
        vm.expectRevert();
        new UniswapV3Adapter(address(router), address(0xBAD));
    }
}
