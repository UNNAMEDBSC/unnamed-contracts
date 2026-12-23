// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../BuybackVault.sol";

interface VmV {
    function prank(address) external;
    function deal(address, uint256) external;
    function warp(uint256) external;
    function expectRevert() external;
}

contract MockRouter {
    uint256 public lastOwnerId;
    uint256 public lastBlinding;
    uint256 public totalIn;
    uint256 public calls;

    function deposit(uint256 ownerId, uint256 blinding) external payable returns (uint256) {
        lastOwnerId = ownerId;
        lastBlinding = blinding;
        totalIn += msg.value;
        calls += 1;
        return uint256(keccak256(abi.encode(ownerId, blinding, msg.value, calls)));
    }

    receive() external payable {}
}

contract BuybackVaultTest {
    VmV constant vm = VmV(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    address keeper = address(0xBEEF);
    address funder = address(0xF00D);
    MockRouter router;
    BuybackVault vault;

    function setUp() public {
        router = new MockRouter();
        vault = new BuybackVault(address(router), 12345, keeper, 0.02 ether, 0.005 ether, 1800);
        vm.deal(funder, 10 ether);
        vm.deal(address(this), 10 ether);
    }

    function _fund(uint256 amt) internal {
        vm.prank(funder);
        (bool ok,) = address(vault).call{value: amt}("");
        require(ok, "fund failed");
    }

    function testFundAndDepositBatch() public {
        _fund(0.05 ether);
        require(vault.totalReceived() == 0.05 ether, "received");
        vm.prank(keeper);
        vault.depositToPool(0, 777);
        require(router.totalIn() == 0.02 ether, "capped batch");
        require(router.lastOwnerId() == 12345, "fixed ownerId");
        require(router.lastBlinding() == 777, "blinding");
        require(vault.available() == 0.03 ether, "remaining");
        require(vault.totalDepositedToPool() == 0.02 ether, "deposited");
        require(vault.depositCount() == 1, "count");
    }

    function testIntervalEnforced() public {
        _fund(0.05 ether);
        vm.prank(keeper);
        vault.depositToPool(0, 1);
        vm.prank(keeper);
        vm.expectRevert();
        vault.depositToPool(0, 2);
        vm.warp(block.timestamp + 1800);
        vm.prank(keeper);
        vault.depositToPool(0, 2);
        require(vault.depositCount() == 2, "second after interval");
    }

    function testOnlyKeeperDeposits() public {
        _fund(0.05 ether);
        vm.prank(funder);
        vm.expectRevert();
        vault.depositToPool(0, 1);
    }

    function testBelowMinReverts() public {
        _fund(0.004 ether);
        vm.prank(keeper);
        vm.expectRevert();
        vault.depositToPool(0, 1);
    }

    function testPauseAndParamsOwnerOnly() public {
        _fund(0.05 ether);
        vm.prank(funder);
        vm.expectRevert();
        vault.setPaused(true);
        vault.setPaused(true);
        vm.prank(keeper);
        vm.expectRevert();
        vault.depositToPool(0, 1);
        vault.setPaused(false);
        vault.setParams(0.01 ether, 0.001 ether, 60);
        vm.prank(keeper);
        vault.depositToPool(0, 1);
        require(router.totalIn() == 0.01 ether, "new cap");
    }

    function testRecordBurnKeeperOnly() public {
        vm.prank(funder);
        vm.expectRevert();
        vault.recordBurn(1, 0.02 ether, 1000 ether, bytes32(0), bytes32(0));
        vm.prank(keeper);
        vault.recordBurn(1, 0.02 ether, 1000 ether, bytes32(uint256(1)), bytes32(uint256(2)));
        require(vault.attestedUnnBurned() == 1000 ether, "attested");
        require(vault.attestedBurnCount() == 1, "burn count");
    }

    receive() external payable {}

    function testOwnerWithdrawPartialAndAll() public {
        _fund(0.05 ether);
        uint256 before = address(this).balance;
        vault.ownerWithdraw(address(this), 0.02 ether);
        require(address(this).balance == before + 0.02 ether, "partial received");
        require(vault.available() == 0.03 ether, "remaining");
        require(vault.totalWithdrawnByOwner() == 0.02 ether, "withdrawn counter");
        require(vault.totalReceived() == 0.05 ether, "received counter unchanged");
        // amount 0 = withdraw all remaining
        vault.ownerWithdraw(address(this), 0);
        require(vault.available() == 0, "emptied");
        require(vault.totalWithdrawnByOwner() == 0.05 ether, "total withdrawn");
    }

    function testOwnerWithdrawOnlyOwner() public {
        _fund(0.05 ether);
        vm.prank(funder);
        vm.expectRevert();
        vault.ownerWithdraw(funder, 0.01 ether);
        vm.prank(keeper);
        vm.expectRevert();
        vault.ownerWithdraw(keeper, 0.01 ether);
        require(vault.available() == 0.05 ether, "untouched");
    }

    function testOwnerWithdrawBadArgs() public {
        _fund(0.05 ether);
        vm.expectRevert();
        vault.ownerWithdraw(address(0), 0.01 ether);
        vm.expectRevert();
        vault.ownerWithdraw(address(this), 0.06 ether);
        require(vault.available() == 0.05 ether, "untouched after reverts");
    }

    function testWithdrawDoesNotAffectDeposited() public {
        _fund(0.05 ether);
        vm.prank(keeper);
        vault.depositToPool(0, 9);
        require(router.totalIn() == 0.02 ether, "in pool");
        vault.ownerWithdraw(address(this), 0);
        require(vault.available() == 0, "vault emptied");
        require(router.totalIn() == 0.02 ether, "pool note unaffected");
        require(vault.totalDepositedToPool() == 0.02 ether, "deposited counter");
    }

    function testBadParamsRevert() public {
        vm.expectRevert();
        new BuybackVault(address(router), 0, keeper, 0.02 ether, 0.005 ether, 60);
        vm.expectRevert();
        new BuybackVault(address(router), 1, keeper, 0.001 ether, 0.005 ether, 60);
    }
}
