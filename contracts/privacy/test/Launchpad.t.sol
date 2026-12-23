// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../Launchpad.sol";

contract MockShield {
    uint256 public totalDeposited;
    function deposit(uint256, uint256) external payable returns (uint256) {
        totalDeposited += msg.value;
        return 0;
    }
    receive() external payable {}
}

contract MockPair {
    address public token0; address public token1;
    constructor(address a, address b) { token0 = a; token1 = b; }
}

contract MockFactory {
    mapping(address => mapping(address => address)) public getPair;
    function createPair(address a, address b) external returns (address) {
        MockPair p = new MockPair(a, b);
        getPair[a][b] = address(p);
        getPair[b][a] = address(p);
        return address(p);
    }
}

/// Minimal Pancake V2 router mock: 1 BNB = 1000 base units for swaps,
/// liquidity recorded, LP "sent" to DEAD as a number.
contract MockRouter {
    MockFactory public immutable _factory;
    address public immutable _weth;
    uint256 public lastBnbLiq;
    uint256 public lastTokenLiq;
    address public lastLpTo;
    constructor(address weth_) { _factory = new MockFactory(); _weth = weth_; }
    function factory() external view returns (address) { return address(_factory); }
    function WETH() external view returns (address) { return _weth; }
    function addLiquidityETH(address token, uint256 amountTokenDesired, uint256, uint256, address to, uint256)
        external payable returns (uint256, uint256, uint256)
    {
        LaunchToken(token).transferFrom(msg.sender, address(this), amountTokenDesired);
        lastBnbLiq = msg.value; lastTokenLiq = amountTokenDesired; lastLpTo = to;
        _factory.createPair(token, _weth);
        return (amountTokenDesired, msg.value, 1000);
    }
    function addLiquidity(address tokenA, address tokenB, uint256 aD, uint256 bD, uint256, uint256, address to, uint256)
        external returns (uint256, uint256, uint256)
    {
        LaunchToken(tokenA).transferFrom(msg.sender, address(this), aD);
        LaunchToken(tokenB).transferFrom(msg.sender, address(this), bD);
        lastBnbLiq = bD; lastTokenLiq = aD; lastLpTo = to;
        _factory.createPair(tokenA, tokenB);
        return (aD, bD, 1000);
    }
    function swapExactETHForTokens(uint256, address[] calldata path, address to, uint256)
        external payable returns (uint256[] memory amounts)
    {
        amounts = new uint256[](2);
        amounts[0] = msg.value;
        amounts[1] = msg.value * 1000;
        LaunchToken(path[1]).transfer(to, amounts[1]);
    }
    function swapExactTokensForETH(uint256 amountIn, uint256, address[] calldata path, address to, uint256)
        external returns (uint256[] memory amounts)
    {
        LaunchToken(path[0]).transferFrom(msg.sender, address(this), amountIn);
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = amountIn / 1000;
        (bool ok,) = to.call{value: amounts[1]}("");
        require(ok, "eth");
    }
    receive() external payable {}
}

contract LaunchpadTest {
    receive() external payable {}
    MockShield shield;
    MockRouter router;
    LaunchpadCurve curve;
    LaunchToken wbnb;
    LaunchToken stock;

    function setUp() public {
        shield = new MockShield();
        wbnb = new LaunchToken("WBNB", "WBNB");
        stock = new LaunchToken("Stock", "STK");
        router = new MockRouter(address(wbnb));
        curve = new LaunchpadCurve(address(shield), address(router), 16 ether);
        // fund router with stock for swaps
        stock.transfer(address(router), 500_000_000 ether);
        vm.deal(address(router), 1000 ether);
        vm.deal(address(this), 1000 ether);
    }

    // forge cheatcodes minimal interface
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    function _extra(string memory n, string memory s, address base, uint256 baseTarget)
        internal pure returns (bytes memory)
    {
        return abi.encode(n, s, bytes32(uint256(7)), uint256(111), uint256(222), base, baseTarget);
    }

    function testLaunchBuySellBnb() public {
        address predicted = curve.predictToken("Test", "TST", bytes32(uint256(7)));
        uint256 out = curve.swap{value: 1 ether}(address(0), predicted, 1 ether, 0, address(this),
            _extra("Test", "TST", address(0), 0));
        require(out > 0, "buy out");
        require(LaunchToken(predicted).balanceOf(address(this)) == out, "balance");
        (, , , bool graduated, uint256 raised, , , , , ,) = curve.curves(predicted);
        require(!graduated && raised > 0.99 ether && raised < 1 ether, "raised net of creator fee");
        // sell half back
        LaunchToken(predicted).approve(address(curve), out / 2);
        uint256 bnbOut = curve.swap(predicted, address(0), out / 2, 0, address(this), "");
        require(bnbOut > 0.3 ether && bnbOut < 0.6 ether, "sell out");
        // creator fees flush into shield note
        uint256 flushed = curve.flushCreatorFees(predicted);
        require(flushed > 0 && shield.totalDeposited() == flushed, "creator fee note");
    }

    function testGraduation16Bnb() public {
        address predicted = curve.predictToken("Grad", "GRD", bytes32(uint256(7)));
        // net in needed: raised target 16 after 0.2% creator share
        uint256 netIn = (uint256(16 ether) * 9900) / 9880;
        curve.swap{value: netIn}(address(0), predicted, netIn, 0, address(this),
            _extra("Grad", "GRD", address(0), 0));
        (, , , bool graduated, uint256 raised, uint256 sold, , , , , address pair) = curve.curves(predicted);
        require(graduated, "graduated");
        require(raised == 0, "raised moved to LP");
        require(sold <= 800_000_000 ether && sold > 799_000_000 ether, "80% sold");
        require(router.lastTokenLiq() == 200_000_000 ether, "20% reserve to LP");
        require(router.lastBnbLiq() >= 16 ether - 1e12, "16 BNB to LP");
        require(router.lastLpTo() == curve.DEAD(), "LP to dead");
        require(pair != address(0), "pair created");
    }

    function testStockBaseCurve() public {
        address predicted = curve.predictToken("Stocky", "STKY", bytes32(uint256(7)));
        // base target 16000 STK (=16 BNB at mock 1000x)
        uint256 out = curve.swap{value: 1 ether}(address(0), predicted, 1 ether, 0, address(this),
            _extra("Stocky", "STKY", address(stock), 16_000 ether));
        require(out > 0, "stock buy");
        (, address base, uint256 target, , uint256 raised, , , , , ,) = curve.curves(predicted);
        require(base == address(stock) && target == 16_000 ether, "base recorded");
        require(raised > 990 ether && raised < 1000 ether, "raised in stock");
        LaunchToken(predicted).approve(address(curve), out / 2);
        uint256 bnbOut = curve.swap(predicted, address(0), out / 2, 0, address(this), "");
        require(bnbOut > 0.3 ether && bnbOut < 0.6 ether, "stock sell to BNB");
    }
}

interface Vm {
    function deal(address, uint256) external;
}
