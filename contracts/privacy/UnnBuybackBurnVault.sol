// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Burn {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

interface IFlapPortalBurn {
    struct ExactInputParams {
        address inputToken;
        address outputToken;
        uint256 inputAmount;
        uint256 minOutputAmount;
        bytes permitData;
    }
    function swapExactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice Public UNN buyback-and-burn vault. Fund with BNB; the owner
/// calls execute(amount, minOut) to buy UNN on the flap Portal and send
/// everything received to the dead address. Owner can withdraw any
/// unspent BNB at any time.
contract UnnBuybackBurnVault {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address public immutable owner;
    address public immutable unn;
    IFlapPortalBurn public immutable portal;

    uint256 public totalBnbSpent;
    uint256 public totalUnnBurned;

    bool private _locked;

    event Funded(address indexed from, uint256 amount);
    event BuybackBurn(uint256 bnbSpent, uint256 unnBurned);
    event Withdrawn(address indexed to, uint256 amount);

    error OnlyOwner();
    error BadAmount();
    error InsufficientBalance(uint256 have, uint256 want);
    error SlippageExceeded(uint256 got, uint256 minOut);
    error TransferFailed();
    error Reentrant();

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }
    modifier nonReentrant() {
        if (_locked) revert Reentrant();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(address unn_, address portal_) {
        owner = msg.sender;
        unn = unn_;
        portal = IFlapPortalBurn(portal_);
    }

    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    /// @notice Buy UNN with `amount` BNB via flap Portal, burn all received.
    /// @param minOut Minimum UNN that must reach DEAD, else revert (slippage guard).
    function execute(uint256 amount, uint256 minOut) external onlyOwner nonReentrant returns (uint256 burned) {
        if (amount == 0) revert BadAmount();
        if (address(this).balance < amount) revert InsufficientBalance(address(this).balance, amount);
        uint256 balBefore = IERC20Burn(unn).balanceOf(address(this));
        portal.swapExactInput{value: amount}(
            IFlapPortalBurn.ExactInputParams({
                inputToken: address(0),
                outputToken: unn,
                inputAmount: amount,
                minOutputAmount: minOut,
                permitData: ""
            })
        );
        uint256 received = IERC20Burn(unn).balanceOf(address(this)) - balBefore;
        if (received < minOut) revert SlippageExceeded(received, minOut);
        uint256 deadBefore = IERC20Burn(unn).balanceOf(DEAD);
        if (!IERC20Burn(unn).transfer(DEAD, received)) revert TransferFailed();
        burned = IERC20Burn(unn).balanceOf(DEAD) - deadBefore;
        totalBnbSpent += amount;
        totalUnnBurned += burned;
        emit BuybackBurn(amount, burned);
    }

    /// @notice Owner withdraws unspent BNB. amount 0 = all.
    function withdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert BadAmount();
        uint256 amt = amount == 0 ? address(this).balance : amount;
        if (amt == 0 || address(this).balance < amt) revert InsufficientBalance(address(this).balance, amt);
        (bool ok,) = to.call{value: amt}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(to, amt);
    }
}
