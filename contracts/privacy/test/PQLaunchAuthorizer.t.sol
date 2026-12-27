// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PQLaunchAuthorizer} from "../contracts/PQLaunchAuthorizer.sol";

interface Vm {
    function etch(address, bytes calldata) external;
    function warp(uint256) external;
    function prank(address) external;
    function expectRevert(bytes calldata) external;
}

/// Mock Hooke 0x71: input pk(1952)||digest(32)||sig(3309).
/// Valid iff sig[0] == 0xAA. Returns 32-byte 1/0 like the real one.
contract MockPrecompile {
    fallback(bytes calldata input) external returns (bytes memory) {
        uint256 v = (input.length == 5293 && input[1952 + 32] == 0xAA) ? 1 : 0;
        return abi.encode(v);
    }
}

contract MockCurve {
    uint256 public n;
    bytes public lastExtra;
    function createToken(bytes calldata extraData) external returns (address) {
        lastExtra = extraData;
        return address(uint160(0xC0FFEE + ++n));
    }
}

contract PQLaunchAuthorizerTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    PQLaunchAuthorizer auth;
    MockCurve curve;
    address creator = address(0xBEEF);

    function setUp() public {
        curve = new MockCurve();
        auth = new PQLaunchAuthorizer(address(curve), address(this));
        vm.etch(address(0x71), type(MockPrecompile).runtimeCode);
    }

    function _extra(string memory name) internal view returns (bytes memory) {
        return abi.encode(
            name, "PQ", bytes32(uint256(1)), uint256(123), uint256(456),
            address(0), uint256(4 ether), "ipfs://img", "ipfs://meta",
            uint16(0), uint16(0), uint16(0), uint16(0), uint16(0), uint16(0),
            address(0x55d398326f99059fF775485246999027B3197955), uint256(0), address(0), creator
        );
    }
    function _pk() internal pure returns (bytes memory) { return new bytes(1952); }
    function _sig(bool ok) internal pure returns (bytes memory s) {
        s = new bytes(3309);
        if (ok) s[0] = 0xAA;
    }

    function testLaunchRecordsProvenance() public {
        address t = auth.createTokenPQ(_extra("A"), _pk(), _sig(true), 0, block.timestamp + 1 days);
        (bool pq, bytes32 kh, address cr, bool off,) = auth.verifyToken(t);
        require(pq && kh == keccak256(_pk()) && cr == creator && !off, "provenance");
        require(keccak256(curve.lastExtra()) == keccak256(_extra("A")), "extra untouched");
    }

    function testBadSigReverts() public {
        vm.expectRevert(abi.encodeWithSelector(PQLaunchAuthorizer.PQInvalidSignature.selector));
        auth.createTokenPQ(_extra("A"), _pk(), _sig(false), 0, block.timestamp + 1 days);
    }

    function testReplayNonceReverts() public {
        auth.createTokenPQ(_extra("A"), _pk(), _sig(true), 0, block.timestamp + 1 days);
        vm.expectRevert(abi.encodeWithSelector(PQLaunchAuthorizer.BadNonce.selector, 1));
        auth.createTokenPQ(_extra("B"), _pk(), _sig(true), 0, block.timestamp + 1 days);
    }

    function testExpiredReverts() public {
        vm.warp(1_000_000);
        vm.expectRevert(abi.encodeWithSelector(PQLaunchAuthorizer.Expired.selector));
        auth.createTokenPQ(_extra("A"), _pk(), _sig(true), 0, 999_999);
    }

    function testUnavailableFailsClosed() public {
        vm.etch(address(0x71), hex""); // pre-Hooke mainnet shape
        vm.expectRevert(abi.encodeWithSelector(PQLaunchAuthorizer.PQUnavailable.selector));
        auth.createTokenPQ(_extra("A"), _pk(), _sig(true), 0, block.timestamp + 1 days);
    }

    function testDigestBindsParams() public view {
        bytes32 a = auth.launchDigest(_extra("A"), keccak256(_pk()), 0, 123);
        bytes32 b = auth.launchDigest(_extra("B"), keccak256(_pk()), 0, 123);
        require(a != b, "param change must change digest");
    }

    function testOfficialBadgeAndPause() public {
        auth.setOfficialKey(keccak256(_pk()), true);
        address t = auth.createTokenPQ(_extra("A"), _pk(), _sig(true), 0, block.timestamp + 1 days);
        (,,, bool off,) = auth.verifyToken(t);
        require(off, "official");
        auth.setPaused(true);
        vm.expectRevert(abi.encodeWithSelector(PQLaunchAuthorizer.Paused.selector));
        auth.createTokenPQ(_extra("B"), _pk(), _sig(true), 1, block.timestamp + 1 days);
    }
}
