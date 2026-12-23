// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./IShieldAdapter.sol";
import "./Adapters.sol";

// Test mocks (forge + anvil E2E + BSC testnet demo). NOT production.
// MockTaxToken mimics a flap-style tax token: tax is taken (and burned)
// only when a registered DEX counterparty (pair router / portal) is on
// one side of the transfer, like flap tax tokens taxing curve/pool
// trades. MockPancakeV2Router is a constant-product BNB/token pool
// with the Pancake 0.25% fee and fee-on-transfer supporting entry
// points. MockPancakeV3Router is a simplified exactInputSingle pool.
// MockFlapPortal is a constant-product curve with the flap
// swapExactInput interface (output to caller, no recipient).

contract MockTaxToken {
    string public name = "Mock Tax Token";
    string public symbol = "MTAX";
    uint8 public decimals = 18;
    uint256 public totalSupply;
    uint256 public taxBps;
    address public owner;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public taxedCounterparty;
    mapping(address => bool) public taxExempt;
    uint256 public totalTaxBurned;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner_, address indexed spender, uint256 value);

    constructor(uint256 supply, uint256 taxBps_) {
        owner = msg.sender;
        taxBps = taxBps_;
        taxExempt[msg.sender] = true;
        totalSupply = supply;
        balanceOf[msg.sender] = supply;
        emit Transfer(address(0), msg.sender, supply);
    }

    function setTaxedCounterparty(address a, bool v) external {
        require(msg.sender == owner, "owner");
        taxedCounterparty[a] = v;
    }

    function setTaxExempt(address a, bool v) external {
        require(msg.sender == owner, "owner");
        taxExempt[a] = v;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "balance");
        uint256 tax = 0;
        if (
            taxBps != 0 && !taxExempt[from] && !taxExempt[to]
                && (taxedCounterparty[from] || taxedCounterparty[to])
        ) {
            tax = (amount * taxBps) / 10_000;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount - tax;
        if (tax != 0) {
            totalSupply -= tax;
            totalTaxBurned += tax;
        }
        emit Transfer(from, to, amount - tax);
    }
}

contract MockWBNB {
    string public name = "Wrapped BNB (mock)";
    string public symbol = "WBNB";
    uint8 public decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner_, address indexed spender, uint256 value);

    receive() external payable {
        deposit();
    }

    function deposit() public payable {
        balanceOf[msg.sender] += msg.value;
        totalSupply += msg.value;
        emit Transfer(address(0), msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "send");
        emit Transfer(msg.sender, address(0), amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}

/// @notice Constant-product BNB/token pool, Pancake V2 router surface
/// (fee-on-transfer variants), 0.25% pool fee. One token per instance.
contract MockPancakeV2Router {
    address public immutable wbnb;
    address public immutable token;
    address public owner;

    error Expired();
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error BadPath();

    constructor(address wbnb_, address token_) {
        wbnb = wbnb_;
        token = token_;
        owner = msg.sender;
    }

    receive() external payable {}

    function WETH() external view returns (address) {
        return wbnb;
    }

    /// @notice Seed liquidity: BNB as value, tokens pulled from caller.
    function seed(uint256 tokenAmount) external payable {
        require(IERC20Shield(token).transferFrom(msg.sender, address(this), tokenAmount), "seed pull");
    }

    function reserves() public view returns (uint256 bnbReserve, uint256 tokenReserve) {
        return (address(this).balance, IERC20Shield(token).balanceOf(address(this)));
    }

    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts) {
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        (uint256 bnbReserve, uint256 tokenReserve) = reserves();
        if (path[0] == wbnb) {
            amounts[1] = _amountOut(amountIn, bnbReserve, tokenReserve);
        } else {
            amounts[1] = _amountOut(amountIn, tokenReserve, bnbReserve);
        }
    }

    function _amountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) internal pure returns (uint256) {
        uint256 inAfterFee = (amountIn * 9975) / 10_000;
        return (reserveOut * inAfterFee) / (reserveIn + inAfterFee);
    }

    function swapExactETHForTokensSupportingFeeOnTransferTokens(
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external payable {
        if (deadline < block.timestamp) revert Expired();
        if (path.length != 2 || path[0] != wbnb || path[1] != token) revert BadPath();
        uint256 bnbReserve = address(this).balance - msg.value;
        uint256 tokenReserve = IERC20Shield(token).balanceOf(address(this));
        uint256 amountOut = _amountOut(msg.value, bnbReserve, tokenReserve);
        uint256 balBefore = IERC20Shield(token).balanceOf(to);
        require(IERC20Shield(token).transfer(to, amountOut), "send token");
        uint256 received = IERC20Shield(token).balanceOf(to) - balBefore;
        if (received < amountOutMin) revert InsufficientOutput(received, amountOutMin);
    }

    function swapExactTokensForETHSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external {
        if (deadline < block.timestamp) revert Expired();
        if (path.length != 2 || path[0] != token || path[1] != wbnb) revert BadPath();
        uint256 tokenBefore = IERC20Shield(token).balanceOf(address(this));
        require(IERC20Shield(token).transferFrom(msg.sender, address(this), amountIn), "pull");
        uint256 received = IERC20Shield(token).balanceOf(address(this)) - tokenBefore;
        uint256 amountOut = _amountOut(received, tokenBefore, address(this).balance);
        if (amountOut < amountOutMin) revert InsufficientOutput(amountOut, amountOutMin);
        (bool ok,) = to.call{value: amountOut}("");
        require(ok, "send bnb");
    }

    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256,
        uint256,
        address[] calldata,
        address,
        uint256
    ) external pure {
        revert BadPath(); // mock pool is BNB/token only
    }

    /// @notice Test-only liquidity recovery.
    function withdrawLiquidity(address to) external {
        require(msg.sender == owner, "owner");
        uint256 tokenBal = IERC20Shield(token).balanceOf(address(this));
        if (tokenBal != 0) require(IERC20Shield(token).transfer(to, tokenBal), "token out");
        (bool ok,) = to.call{value: address(this).balance}("");
        require(ok, "bnb out");
    }
}

/// @notice Simplified Pancake V3 SwapRouter: exactInputSingle against a
/// constant-product WBNB/token pool, multicall, unwrapWETH9, refundETH.
contract MockPancakeV3Router {
    address public immutable wbnb;
    address public immutable token;
    address public owner;
    // Reserve accounting is separate from balances: unlike the real
    // router (reserves live in the pair), this mock holds pool funds,
    // so unwrapWETH9 must only release the pending swap output.
    uint256 public wbnbReserve;
    uint256 public tokenReserve;
    uint256 public pendingUnwrap;

    error Expired();
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error BadPair();

    constructor(address wbnb_, address token_) {
        wbnb = wbnb_;
        token = token_;
        owner = msg.sender;
    }

    receive() external payable {}

    function seed(uint256 tokenAmount, uint256 wbnbAmount) external {
        require(IERC20Shield(token).transferFrom(msg.sender, address(this), tokenAmount), "seed token");
        require(IERC20Shield(wbnb).transferFrom(msg.sender, address(this), wbnbAmount), "seed wbnb");
        tokenReserve += tokenAmount;
        wbnbReserve += wbnbAmount;
    }

    function exactInputSingle(IPancakeV3Router.ExactInputSingleParams calldata p)
        external
        payable
        returns (uint256 amountOut)
    {
        if (p.deadline < block.timestamp) revert Expired();
        address recipient = p.recipient == address(0) ? address(this) : p.recipient;
        if (p.tokenIn == wbnb && p.tokenOut == token) {
            if (msg.value != 0) {
                require(msg.value == p.amountIn, "value");
                MockWBNB(payable(wbnb)).deposit{value: msg.value}();
            } else {
                require(IERC20Shield(wbnb).transferFrom(msg.sender, address(this), p.amountIn), "pull wbnb");
            }
            amountOut = _amountOut(p.amountIn, wbnbReserve, tokenReserve, p.fee);
            if (amountOut < p.amountOutMinimum) revert InsufficientOutput(amountOut, p.amountOutMinimum);
            wbnbReserve += p.amountIn;
            tokenReserve -= amountOut;
            require(IERC20Shield(token).transfer(recipient, amountOut), "send token");
        } else if (p.tokenIn == token && p.tokenOut == wbnb) {
            uint256 balBefore = IERC20Shield(token).balanceOf(address(this));
            require(IERC20Shield(token).transferFrom(msg.sender, address(this), p.amountIn), "pull token");
            uint256 received = IERC20Shield(token).balanceOf(address(this)) - balBefore;
            amountOut = _amountOut(received, tokenReserve, wbnbReserve, p.fee);
            if (amountOut < p.amountOutMinimum) revert InsufficientOutput(amountOut, p.amountOutMinimum);
            tokenReserve += received;
            wbnbReserve -= amountOut;
            if (recipient == address(this)) {
                pendingUnwrap += amountOut;
            } else {
                require(IERC20Shield(wbnb).transfer(recipient, amountOut), "send wbnb");
            }
        } else {
            revert BadPair();
        }
    }

    function _amountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut, uint24 feeTier)
        internal
        pure
        returns (uint256)
    {
        uint256 inAfterFee = (amountIn * (1_000_000 - feeTier)) / 1_000_000;
        return (reserveOut * inAfterFee) / (reserveIn + inAfterFee);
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
        uint256 amount = pendingUnwrap;
        require(amount >= amountMinimum, "unwrap min");
        pendingUnwrap = 0;
        MockWBNB(payable(wbnb)).withdraw(amount);
        (bool ok,) = recipient.call{value: amount}("");
        require(ok, "unwrap send");
    }

    function refundETH() external payable {
        if (address(this).balance != 0) {
            (bool ok,) = msg.sender.call{value: address(this).balance}("");
            require(ok, "refund");
        }
    }

    function withdrawLiquidity(address to) external {
        require(msg.sender == owner, "owner");
        uint256 tokenBal = IERC20Shield(token).balanceOf(address(this));
        if (tokenBal != 0) require(IERC20Shield(token).transfer(to, tokenBal), "token out");
        uint256 wbnbBal = IERC20Shield(wbnb).balanceOf(address(this));
        if (wbnbBal != 0) require(IERC20Shield(wbnb).transfer(to, wbnbBal), "wbnb out");
        tokenReserve = 0;
        wbnbReserve = 0;
        pendingUnwrap = 0;
    }
}

/// @notice flap Portal mock: constant-product curve, swapExactInput
/// with output to the caller (no recipient), 1% curve fee.
contract MockFlapPortal {
    address public immutable token;
    address public owner;
    uint256 public bnbReserve; // virtual+real curve accounting
    uint256 public tokenReserve;

    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error BadPair();

    event TokenBought(address indexed token, address indexed buyer, uint256 amount, uint256 eth);
    event TokenSold(address indexed token, address indexed seller, uint256 amount, uint256 eth);

    constructor(address token_) {
        token = token_;
        owner = msg.sender;
    }

    receive() external payable {}

    function seed(uint256 tokenAmount) external payable {
        require(IERC20Shield(token).transferFrom(msg.sender, address(this), tokenAmount), "seed pull");
        tokenReserve += tokenAmount;
        bnbReserve += msg.value;
    }

    function swapExactInput(IFlapPortal.ExactInputParams calldata p) external payable returns (uint256 amountOut) {
        if (p.inputToken == address(0) && p.outputToken == token) {
            require(msg.value == p.inputAmount, "value");
            uint256 inAfterFee = (p.inputAmount * 9900) / 10_000;
            amountOut = (tokenReserve * inAfterFee) / (bnbReserve + inAfterFee);
            if (amountOut < p.minOutputAmount) revert InsufficientOutput(amountOut, p.minOutputAmount);
            bnbReserve += p.inputAmount;
            tokenReserve -= amountOut;
            require(IERC20Shield(token).transfer(msg.sender, amountOut), "send token");
            emit TokenBought(token, msg.sender, amountOut, p.inputAmount);
        } else if (p.inputToken == token && p.outputToken == address(0)) {
            uint256 balBefore = IERC20Shield(token).balanceOf(address(this));
            require(IERC20Shield(token).transferFrom(msg.sender, address(this), p.inputAmount), "pull");
            uint256 received = IERC20Shield(token).balanceOf(address(this)) - balBefore;
            uint256 gross = (bnbReserve * received) / (tokenReserve + received);
            amountOut = (gross * 9900) / 10_000;
            if (amountOut < p.minOutputAmount) revert InsufficientOutput(amountOut, p.minOutputAmount);
            tokenReserve += received;
            bnbReserve -= amountOut;
            (bool ok,) = msg.sender.call{value: amountOut}("");
            require(ok, "send bnb");
            emit TokenSold(token, msg.sender, received, amountOut);
        } else {
            revert BadPair();
        }
    }

    function withdrawLiquidity(address to) external {
        require(msg.sender == owner, "owner");
        uint256 tokenBal = IERC20Shield(token).balanceOf(address(this));
        if (tokenBal != 0) require(IERC20Shield(token).transfer(to, tokenBal), "token out");
        bnbReserve = 0;
        tokenReserve = 0;
        (bool ok,) = to.call{value: address(this).balance}("");
        require(ok, "bnb out");
    }
}
