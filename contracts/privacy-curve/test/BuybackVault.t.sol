// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../BuybackVault.sol";

contract MockUnn {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 amt) external { balanceOf[to] += amt; }
}
contract MockAdapter {
    MockUnn public unn;
    constructor(MockUnn unn_) { unn = unn_; }
    function swap(address, address, uint256 amountIn, uint256, address recipient, bytes calldata)
        external payable returns (uint256)
    {
        require(msg.value == amountIn, "value");
        uint256 out = amountIn * 1000; // mock price
        unn.mint(recipient, out);
        return out;
    }
    receive() external payable {}
}
/// Adapter that tries to reenter the vault mid-buyback.
contract ReentrantAdapter {
    MockUnn public unn;
    BuybackVault public vault;
    bool public tried;
    bool public blocked;
    constructor(MockUnn unn_) { unn = unn_; }
    function setVault(BuybackVault vault_) external { vault = vault_; }
    function swap(address, address, uint256 amountIn, uint256, address recipient, bytes calldata)
        external payable returns (uint256)
    {
        if (!tried) {
            tried = true;
            try vault.executeBuybackBurn(0) { blocked = false; }
            catch { blocked = true; }
            try vault.ownerWithdraw(address(this)) { blocked = false; }
            catch {}
        }
        uint256 out = amountIn * 1000;
        unn.mint(recipient, out);
        return out;
    }
    receive() external payable {}
}
interface Vm2 { function prank(address) external; function deal(address, uint256) external; }

contract BuybackVaultTest {
    Vm2 constant vm = Vm2(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    address constant OWNER = address(0xB055);
    receive() external payable {}

    function testCreditExecuteWithdraw() public {
        MockUnn unn = new MockUnn();
        MockAdapter adapter = new MockAdapter(unn);
        BuybackVault vault = new BuybackVault(OWNER, address(adapter), address(unn));
        vm.deal(address(this), 10 ether);
        // credit via plain transfer (curve buyback share path)
        (bool ok,) = address(vault).call{value: 0.0004 ether}("");
        require(ok && vault.bucket() == 0.0004 ether, "credited");
        require(vault.totalReceived() == 0.0004 ether, "total received");
        // below threshold cannot execute
        try vault.executeBuybackBurn(0) { revert("below threshold"); } catch {}
        (ok,) = address(vault).call{value: 0.0006 ether}("");
        require(ok && vault.bucket() == 0.001 ether, "bucket accumulates");
        uint256 deadBefore = unn.balanceOf(vault.DEAD());
        uint256 burned = vault.executeBuybackBurn(0.9 ether);
        require(burned == 1 ether, "mock out 0.001*1000");
        require(unn.balanceOf(vault.DEAD()) - deadBefore == burned, "UNN to DEAD");
        require(vault.bucket() == 0 && vault.totalBnbSpent() == 0.001 ether, "spent accounted");
        require(vault.totalUnnBurned() == burned, "burned accounted");
        // owner withdraw remainder; non-owner cannot
        (ok,) = address(vault).call{value: 0.002 ether}("");
        require(ok, "credit again");
        try vault.ownerWithdraw(address(this)) { revert("non-owner withdraw"); } catch {}
        uint256 ownerBefore = OWNER.balance;
        vm.prank(OWNER);
        uint256 amt = vault.ownerWithdraw(OWNER);
        require(amt == 0.002 ether && OWNER.balance - ownerBefore == amt, "owner withdraw");
        require(vault.bucket() == 0, "bucket emptied");
        // batch cap: 1 BNB in -> first batch spends only 0.1
        (ok,) = address(vault).call{value: 1 ether}("");
        require(ok && vault.bucket() == 1 ether, "1 BNB credited");
        uint256 b1 = vault.executeBuybackBurn(0);
        require(b1 == 100 ether && vault.bucket() == 0.9 ether, "batch capped 0.1");
        require(vault.totalBnbSpent() == 0.101 ether, "spent cumulative");
    }

    // Regression additions 2026-12-23.
    function testVaultGuardsAndReentrancy() public {
        MockUnn unn = new MockUnn();
        ReentrantAdapter adapter = new ReentrantAdapter(unn);
        // zero-address constructor params revert
        try new BuybackVault(address(0), address(adapter), address(unn)) {
            revert("zero owner");
        } catch {}
        try new BuybackVault(OWNER, address(0), address(unn)) {
            revert("zero adapter");
        } catch {}
        try new BuybackVault(OWNER, address(adapter), address(0)) {
            revert("zero unn");
        } catch {}
        BuybackVault vault = new BuybackVault(OWNER, address(adapter), address(unn));
        adapter.setVault(vault);
        vm.deal(address(this), 10 ether);
        // owner withdraw of an empty bucket reverts
        vm.prank(OWNER);
        try vault.ownerWithdraw(OWNER) { revert("empty withdraw"); } catch {}
        (bool ok,) = address(vault).call{value: 0.01 ether}("");
        require(ok && vault.bucket() == 0.01 ether, "credited");
        // minOut above what the adapter delivers reverts, bucket intact
        try vault.executeBuybackBurn(100 ether) { revert("slippage"); } catch {}
        require(vault.bucket() == 0.01 ether, "bucket intact after slippage");
        require(vault.totalBnbSpent() == 0, "nothing spent after slippage");
        // adapter reentry into execute/ownerWithdraw is blocked, buyback lands
        uint256 burned = vault.executeBuybackBurn(0);
        require(adapter.tried() && adapter.blocked(), "reentry blocked");
        require(burned == 10 ether && vault.bucket() == 0, "buyback executed once");
    }
}
