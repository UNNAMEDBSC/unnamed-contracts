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
}

interface IPancakeFactory {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
}

/// @notice Zero-permission launch token: fixed 1B supply, 0 tax, no owner,
/// no mint/pause/blacklist. Whole supply minted to the launchpad curve.
contract LaunchToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public constant totalSupply = 1_000_000_000 ether;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
        balanceOf[msg.sender] = totalSupply;
        emit Transfer(address(0), msg.sender, totalSupply);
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

/// @notice UNNAMED privacy launchpad curve, registered as ShieldRouter
/// channel 5. Launch + creator first-buy is one privacy trade: the token
/// address is CREATE2-predicted, extraData carries name/symbol/creator
/// note params, and the first buy deploys the token atomically. Creator
/// and holders stay unnamed (positions are privacy notes); price/supply
/// are public.
///
/// Allocation: 80% (800M) sold on the internal curve, 20% (200M) reserved
/// and paired with the raised BNB into Pancake at graduation; LP goes to
/// DEAD (locked forever).
///
/// Fees (internal curve stage ONLY): ShieldRouter takes the protocol 1%
/// on curve trades (split 50 buyback / 10 relayer / 20 ops / 20 referral
/// in accounting; on-chain buckets 50/10/40). This adapter additionally
/// routes a 0.2% creator share, paid as a privacy BNB note to the
/// creator. After graduation the token trades on Pancake normally: no
/// creator share and no launchpad protocol fee on external trades (the
/// privacy pool's own 1% for pool-mediated external trades is separate).
contract LaunchpadCurve is IShieldAdapter {
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether;
    uint256 public constant CURVE_SUPPLY = 800_000_000 ether; // 80%
    uint256 public constant RESERVE_SUPPLY = 200_000_000 ether; // 20%
    uint256 public constant CREATOR_BPS = 20; // 0.2%, curve stage only
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    // Virtual reserves: selling all 800M raises exactly graduationTarget.
    // vToken = CURVE_SUPPLY * 4/3, vBnb = target / 3.
    uint256 public immutable graduationTarget; // 16 BNB production
    address public immutable shield;
    address public immutable pancakeRouter;

    struct Curve {
        bool exists;
        address baseAsset; // address(0) = BNB; otherwise stock/quote token
        uint256 target; // graduation target in base-asset units
        bool graduated;
        uint256 raised; // net BNB in curve (after creator share)
        uint256 sold; // tokens sold from curve supply
        uint256 creatorOwnerId;
        uint256 creatorFeeBlinding;
        uint256 creatorFeesPaid;
        uint256 creatorFeesPending;
        address pair;
    }

    mapping(address => Curve) public curves;
    address[] public launchedTokens;

    event Launched(address indexed token, string name, string symbol);
    event CurveBuy(address indexed token, uint256 bnbIn, uint256 tokensOut, uint256 raised);
    event CurveSell(address indexed token, uint256 tokensIn, uint256 bnbOut, uint256 raised);
    event CreatorFee(address indexed token, uint256 amount);
    event Graduated(address indexed token, address pair, uint256 bnbLiquidity, uint256 tokenLiquidity);

    error NotCurveToken(address token);
    error AlreadyGraduated(address token);
    error ExceedsCurve(uint256 want, uint256 available);
    error Slippage(uint256 out, uint256 minOut);
    error BadExtraData();
    error TransferFailed();

    constructor(address shield_, address pancakeRouter_, uint256 graduationTarget_) {
        shield = shield_;
        pancakeRouter = pancakeRouter_;
        graduationTarget = graduationTarget_;
    }

    function launchedCount() external view returns (uint256) {
        return launchedTokens.length;
    }

    function predictToken(string memory name_, string memory symbol_, bytes32 salt)
        public view returns (address)
    {
        bytes32 hash = keccak256(abi.encodePacked(
            bytes1(0xff), address(this), salt,
            keccak256(abi.encodePacked(type(LaunchToken).creationCode, abi.encode(name_, symbol_)))
        ));
        return address(uint160(uint256(hash)));
    }

    function quoteBuy(address token, uint256 bnbInNet) public view returns (uint256 tokensOut) {
        Curve storage c = curves[token];
        uint256 curveIn = bnbInNet - _creatorFeeFromNet(bnbInNet);
        return _buyOut(c.target, c.raised, c.sold, curveIn);
    }

    function quoteSell(address token, uint256 tokensIn) public view returns (uint256 bnbOutGross) {
        Curve storage c = curves[token];
        return _sellOut(c.target, c.raised, c.sold, tokensIn);
    }

    /// extraData for launch/first-buy: abi.encode(name, symbol, salt,
    /// creatorOwnerId, creatorFeeBlinding). For later curve trades pass
    /// empty extraData (token must already exist).
    function swap(
        address tokenIn, address tokenOut, uint256 amountIn,
        uint256 minOut, address recipient, bytes calldata extraData
    ) external payable returns (uint256 amountOut) {
        if (tokenIn == address(0)) {
            // Buy (or launch + first buy). msg.value is net of protocol 1%.
            require(msg.value == amountIn, "value mismatch");
            if (!curves[tokenOut].exists) _launch(tokenOut, extraData);
            amountOut = _buy(tokenOut, amountIn, recipient);
        } else {
            // Sell back to curve.
            require(tokenOut == address(0), "sell to BNB only");
            amountOut = _sell(tokenIn, amountIn, recipient);
        }
        if (amountOut < minOut) revert Slippage(amountOut, minOut);
    }

    /// Free creation, broadcast by relayer: creator stays unnamed.
    /// Then the creator first-buys with shielded BNB via channel 5.
    function createToken(bytes calldata extraData) external returns (address token) {
        (string memory name_, string memory symbol_, bytes32 salt, , , , ) =
            abi.decode(extraData, (string, string, bytes32, uint256, uint256, address, uint256));
        token = predictToken(name_, symbol_, salt);
        if (!curves[token].exists) _launch(token, extraData);
    }

    function _launch(address predicted, bytes calldata extraData) internal {
        if (extraData.length == 0) revert BadExtraData();
        (string memory name_, string memory symbol_, bytes32 salt,
            uint256 creatorOwnerId, uint256 creatorFeeBlinding,
            address baseAsset, uint256 baseTarget) =
            abi.decode(extraData, (string, string, bytes32, uint256, uint256, address, uint256));
        LaunchToken token = new LaunchToken{salt: salt}(name_, symbol_);
        require(address(token) == predicted, "predicted mismatch");
        curves[predicted] = Curve({
            exists: true, baseAsset: baseAsset,
            target: baseAsset == address(0) ? graduationTarget : baseTarget,
            graduated: false, raised: 0, sold: 0,
            creatorOwnerId: creatorOwnerId,
            creatorFeeBlinding: creatorFeeBlinding,
            creatorFeesPaid: 0, creatorFeesPending: 0, pair: address(0)
        });
        launchedTokens.push(predicted);
        emit Launched(predicted, name_, symbol_);
    }

    function _buy(address token, uint256 bnbInNet, address recipient)
        internal returns (uint256 tokensOut)
    {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.graduated) revert AlreadyGraduated(token);
        uint256 baseIn = bnbInNet;
        if (c.baseAsset != address(0)) baseIn = _swapBnbToBase(c.baseAsset, bnbInNet);
        uint256 creatorFee = _creatorFeeFromNet(baseIn);
        uint256 curveIn = baseIn - creatorFee;
        if (c.raised + curveIn > c.target) revert ExceedsCurve(c.raised + curveIn, c.target);
        tokensOut = _buyOut(c.target, c.raised, c.sold, curveIn);
        if (c.sold + tokensOut > CURVE_SUPPLY) tokensOut = CURVE_SUPPLY - c.sold;
        c.raised += curveIn;
        c.sold += tokensOut;
        _payCreatorFee(token, c, creatorFee);
        require(LaunchToken(token).transfer(recipient, tokensOut), "transfer");
        emit CurveBuy(token, curveIn, tokensOut, c.raised);
        if (c.raised >= c.target) _graduate(token, c);
    }

    function _sell(address token, uint256 tokensIn, address recipient)
        internal returns (uint256 bnbOut)
    {
        Curve storage c = curves[token];
        if (!c.exists) revert NotCurveToken(token);
        if (c.graduated) revert AlreadyGraduated(token);
        require(LaunchToken(token).transferFrom(msg.sender, address(this), tokensIn), "pull");
        uint256 gross = _sellOut(c.target, c.raised, c.sold, tokensIn);
        uint256 creatorFee = (gross * CREATOR_BPS) / 10_000;
        uint256 baseOut = gross - creatorFee;
        c.raised -= gross;
        c.sold -= tokensIn;
        _payCreatorFee(token, c, creatorFee);
        if (c.baseAsset == address(0)) {
            bnbOut = baseOut;
            (bool ok,) = recipient.call{value: bnbOut}("");
            if (!ok) revert TransferFailed();
        } else {
            bnbOut = _swapBaseToBnb(c.baseAsset, baseOut, recipient);
        }
        emit CurveSell(token, tokensIn, bnbOut, c.raised);
    }

    function _graduate(address token, Curve storage c) internal {
        c.graduated = true;
        uint256 baseLiq = c.raised;
        c.raised = 0;
        LaunchToken(token).approve(pancakeRouter, RESERVE_SUPPLY);
        uint256 liquidity;
        address pairBase;
        if (c.baseAsset == address(0)) {
            (, , liquidity) = IPancakeV2Router(pancakeRouter).addLiquidityETH{value: baseLiq}(
                token, RESERVE_SUPPLY, 0, 0, DEAD, block.timestamp + 600
            );
            pairBase = IPancakeV2Router(pancakeRouter).WETH();
        } else {
            LaunchToken(c.baseAsset).approve(pancakeRouter, baseLiq);
            (, , liquidity) = IPancakeV2Router(pancakeRouter).addLiquidity(
                token, c.baseAsset, RESERVE_SUPPLY, baseLiq, 0, 0, DEAD, block.timestamp + 600
            );
            pairBase = c.baseAsset;
        }
        address factory = IPancakeV2Router(pancakeRouter).factory();
        c.pair = IPancakeFactory(factory).getPair(token, pairBase);
        emit Graduated(token, c.pair, baseLiq, RESERVE_SUPPLY);
        require(liquidity > 0, "no liquidity");
    }

    function _swapBnbToBase(address base, uint256 bnbIn) internal returns (uint256) {
        address[] memory path = new address[](2);
        path[0] = IPancakeV2Router(pancakeRouter).WETH();
        path[1] = base;
        uint256 before = LaunchToken(base).balanceOf(address(this));
        IPancakeV2Router(pancakeRouter).swapExactETHForTokens{value: bnbIn}(
            0, path, address(this), block.timestamp + 600
        );
        return LaunchToken(base).balanceOf(address(this)) - before;
    }

    function _swapBaseToBnb(address base, uint256 baseIn, address recipient)
        internal returns (uint256)
    {
        address[] memory path = new address[](2);
        path[0] = base;
        path[1] = IPancakeV2Router(pancakeRouter).WETH();
        LaunchToken(base).approve(pancakeRouter, baseIn);
        uint256[] memory amounts = IPancakeV2Router(pancakeRouter).swapExactTokensForETH(
            baseIn, 0, path, recipient, block.timestamp + 600
        );
        return amounts[amounts.length - 1];
    }

    /// Creator 0.2% of gross trade value. Router already took protocol 1%,
    /// so net = gross * 99%; creator = gross * 0.2% = net * 20 / 9900.
    function _creatorFeeFromNet(uint256 net) internal pure returns (uint256) {
        return (net * CREATOR_BPS) / 9_900;
    }

    // Accrued during trades (ShieldRouter is nonReentrant, so the fee
    // note is minted by a separate flush call anyone can make).
    function _payCreatorFee(address token, Curve storage c, uint256 amount) internal {
        if (amount == 0) return;
        c.creatorFeesPending += amount;
        emit CreatorFee(token, amount);
    }

    function flushCreatorFees(address token) external returns (uint256 amount) {
        Curve storage c = curves[token];
        amount = c.creatorFeesPending;
        if (amount == 0) return 0;
        c.creatorFeesPending = 0;
        c.creatorFeesPaid += amount;
        uint256 bnbAmount = amount;
        if (c.baseAsset != address(0)) {
            bnbAmount = _swapBaseToBnb(c.baseAsset, amount, address(this));
        }
        IShieldDeposit(shield).deposit{value: bnbAmount}(c.creatorOwnerId, c.creatorFeeBlinding);
    }

    function _vToken() internal pure returns (uint256) {
        return (CURVE_SUPPLY * 4) / 3;
    }

    function _vBnb() internal view returns (uint256) {
        return graduationTarget / 3;
    }

    function _buyOut(uint256 target, uint256 raised, uint256 sold, uint256 curveIn)
        internal pure returns (uint256)
    {
        uint256 x = target / 3 + raised;
        uint256 y = _vToken() - sold;
        return (y * curveIn) / (x + curveIn);
    }

    function _sellOut(uint256 target, uint256 raised, uint256 sold, uint256 tokensIn)
        internal pure returns (uint256)
    {
        uint256 x = target / 3 + raised;
        uint256 y = _vToken() - sold;
        return (x * tokensIn) / (y + tokensIn);
    }

    receive() external payable {}
}
