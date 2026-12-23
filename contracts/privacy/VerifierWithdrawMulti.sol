// SPDX-License-Identifier: GPL-3.0
/*
    Copyright 2021 0KIMS association.

    This file is generated with [snarkJS](https://github.com/iden3/snarkjs).

    snarkJS is a free software: you can redistribute it and/or modify it
    under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    snarkJS is distributed in the hope that it will be useful, but WITHOUT
    ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
    or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public
    License for more details.

    You should have received a copy of the GNU General Public License
    along with snarkJS. If not, see <https://www.gnu.org/licenses/>.
*/

pragma solidity >=0.7.0 <0.9.0;

/*
    Verifier for the BLS12-381 curve.

    It uses the precompiled contracts of EIP-2537, so it only works in chains that have them.

    Points are encoded as those contracts take them. An element of the base field is 64
    bytes big endian (two words, the first one with its 16 top bytes set to zero), a G1
    point is its two coordinates (4 words) and a G2 point is x.c0, x.c1, y.c0, y.c1 (8 words).
    The point at infinity is all zeros.
*/
contract VerifierWithdrawMulti {
    // Scalar field size
    uint256 constant r    = 52435875175126190479447740508185965837690552500527637822603658699938581184513;

    // Precompiled contracts (EIP-2537)
    uint256 constant BLS12_G1ADD = 0x0b;
    uint256 constant BLS12_G1MSM = 0x0c;
    uint256 constant BLS12_PAIRING_CHECK = 0x0f;

    // Verification Key data
    // The G2 points are stored negated, so that the proof is used as it is received:
    //     e(A, B) * e(alpha, -beta) * e(vk_x, -gamma) * e(C, -delta) == 1
    uint256 constant alpha_0 = 0x000000000000000000000000000000001179ddd5c67411d6043a2fd5dba58492;
    uint256 constant alpha_1 = 0x96ff3d1ba3755304b973c227d4cf2449af6820717144e2ddfaba60d57bfee418;
    uint256 constant alpha_2 = 0x000000000000000000000000000000000e041c2bd12ff25c99d2ff15f4213b48;
    uint256 constant alpha_3 = 0x3ccb0533c9831c1435d228acb0a48ca7ab22bf5c9b8a742fc98bff738e643dae;
    uint256 constant negBeta_0 = 0x000000000000000000000000000000000be8fcfb328640e57ffa0a922cf24838;
    uint256 constant negBeta_1 = 0x3e3ecf0c942143140218134902c27dc3d35dba9d648a1d52e5e6b40e276e017a;
    uint256 constant negBeta_2 = 0x00000000000000000000000000000000073eee7f4690b992ad645c4cfb6446a3;
    uint256 constant negBeta_3 = 0x5a50d23063dd41b3e483aa19204ed010c78e2659f00f4008d94e7d6cd62f269a;
    uint256 constant negBeta_4 = 0x000000000000000000000000000000000dac8351e2598367e70bfabd2fcd0348;
    uint256 constant negBeta_5 = 0x1bb476e2b3cd8a13e5e4d2cb72c25ffdff0a43e36f329e8e80db510647b44e71;
    uint256 constant negBeta_6 = 0x0000000000000000000000000000000000a7e68a21edcf9f04a8c2891617d9e3;
    uint256 constant negBeta_7 = 0xe955616704608604311adf33fc611eb6b206b7084cad0e204946701924e0db79;
    uint256 constant negGamma_0 = 0x00000000000000000000000000000000024aa2b2f08f0a91260805272dc51051;
    uint256 constant negGamma_1 = 0xc6e47ad4fa403b02b4510b647ae3d1770bac0326a805bbefd48056c8c121bdb8;
    uint256 constant negGamma_2 = 0x0000000000000000000000000000000013e02b6052719f607dacd3a088274f65;
    uint256 constant negGamma_3 = 0x596bd0d09920b61ab5da61bbdc7f5049334cf11213945d57e5ac7d055d042b7e;
    uint256 constant negGamma_4 = 0x000000000000000000000000000000000d1b3cc2c7027888be51d9ef691d77bc;
    uint256 constant negGamma_5 = 0xb679afda66c73f17f9ee3837a55024f78c71363275a75d75d86bab79f74782aa;
    uint256 constant negGamma_6 = 0x0000000000000000000000000000000013fa4d4a0ad8b1ce186ed5061789213d;
    uint256 constant negGamma_7 = 0x993923066dddaf1040bc3ff59f825c78df74f2d75467e25e0f55f8a00fa030ed;
    uint256 constant negDelta_0 = 0x000000000000000000000000000000000d57c1a1ca090d1d27fa6f106217cd24;
    uint256 constant negDelta_1 = 0xd94647da17645d76ed91e7da22cc4649a20f204dcb6e70b5d97af542bc152b1b;
    uint256 constant negDelta_2 = 0x000000000000000000000000000000000dc508c20d5421f5be7a81aef4236603;
    uint256 constant negDelta_3 = 0xca9a84bad52babca8b847ea2275e53d87c8b10524df7558462e152297af809c2;
    uint256 constant negDelta_4 = 0x0000000000000000000000000000000010b51a35b79e2d4afb8abe22c388a4fb;
    uint256 constant negDelta_5 = 0x2925fe8a2b564f68662c6e00cd01e9d35dc4ae970bb4f216bf581b25511c5748;
    uint256 constant negDelta_6 = 0x00000000000000000000000000000000186a7efbab88c5a4c75ff18984b5f171;
    uint256 constant negDelta_7 = 0xffe752ecbb00a8b4af0a9c9275b3815815063caf2ecb03c96a1b5962e6841dcb;

    uint256 constant IC0_0 = 0x0000000000000000000000000000000000b8d0a118bbfe10fbb3a0d630b4b7ed;
    uint256 constant IC0_1 = 0x9d400f5314b91f0bf523f6c1bc39f074fd843e187161033bb72bca4a13b5daa1;
    uint256 constant IC0_2 = 0x00000000000000000000000000000000102446d4e813fcda650fa8bd5feaec67;
    uint256 constant IC0_3 = 0x3eb1303be86fe807b207657f940d4a1b8d973f9c6865886bd1a4c8820a8336c2;
    uint256 constant IC1_0 = 0x00000000000000000000000000000000007df339f4c6562f350d7b38926bffa7;
    uint256 constant IC1_1 = 0x26aec1e1dca0714d029427125f0fab182a672e8d31cc9060dee754545e881aa0;
    uint256 constant IC1_2 = 0x000000000000000000000000000000000ea5f9fdbd091580d81f27835103b88f;
    uint256 constant IC1_3 = 0xfc9fc52447fa1f212f85dbdc86f179d2aa65193235d3010ebd3f3c2a024a7749;
    uint256 constant IC2_0 = 0x0000000000000000000000000000000009e67f558501fb0a1711f22126e70f77;
    uint256 constant IC2_1 = 0xe6aae269e06041aff064de69c9b26268aa0012e0f8cebb00f7a04465de54dde1;
    uint256 constant IC2_2 = 0x000000000000000000000000000000000013f5268400065d25d0555748161035;
    uint256 constant IC2_3 = 0x97849902a5f2a5570425e74da016ac40b7f27c477a5b49012c3b22de0993d182;
    uint256 constant IC3_0 = 0x000000000000000000000000000000000e39b4cdb77fc263c9a4282cf3724128;
    uint256 constant IC3_1 = 0xfc1da36d356896780f028b6c48ed57dfa8809e816729505116f4c75147a432a9;
    uint256 constant IC3_2 = 0x00000000000000000000000000000000001ce05ebfa48e00f8cca415cb0d2278;
    uint256 constant IC3_3 = 0xf30009baf1d332c2ae35afbed7468d105b9f84f501ce786b809969cf1b38acbf;
    uint256 constant IC4_0 = 0x0000000000000000000000000000000011ead9a3d099ca6aaf8838a4c6d33b25;
    uint256 constant IC4_1 = 0x9b23b451b446e18f67cb798282635757644dce7702533b5bffa7b347d4db65c2;
    uint256 constant IC4_2 = 0x0000000000000000000000000000000013bf1aeec41c2c145d9d24c5b5144b57;
    uint256 constant IC4_3 = 0x9d1e7b29fec4d217196677b3214a97fff441fb9560122995e81a071d6399b34d;
    uint256 constant IC5_0 = 0x00000000000000000000000000000000141d4cc54ee4aaa7ffe4cfb16eea1e7a;
    uint256 constant IC5_1 = 0x4c23dff4b871ac8998a034d282b14e1a242e5da958184f65a89c5a20ed63ae4a;
    uint256 constant IC5_2 = 0x0000000000000000000000000000000012c19be255b5746d002bdcea6d51d64a;
    uint256 constant IC5_3 = 0xfd8c89ccba07f397cc1f7d23c8aa98ac17f55ce2d2d34d3cc285654a6c23a663;
    uint256 constant IC6_0 = 0x000000000000000000000000000000001270421be26204526d882394cb56196b;
    uint256 constant IC6_1 = 0xe6bcc67d150355a37ad89446cfd76f818b992f4829082274134c9c1f2c50ae1b;
    uint256 constant IC6_2 = 0x000000000000000000000000000000000ab33c89a85f4fa889069a134ceb4407;
    uint256 constant IC6_3 = 0x660e4ec314a9275351693af9fddf59901410e63166b1b592e1c974e70e1395d9;

    // Memory data
    uint32 constant pPairing = 0;       // 4 pairs (G1, G2): 4 * 384 bytes
    uint32 constant pMsm = 1536;        // Buffer to compute vk_x: 960 bytes

    uint32 constant pLastMem = 2496;

    function verifyProof(uint256[4] calldata _pA, uint256[8] calldata _pB, uint256[4] calldata _pC, uint256[6] calldata _pubSignals) external view returns (bool) {
        assembly {
            function checkField(v) {
                if iszero(lt(v, r)) {
                    mstore(0, 0)
                    return(0, 0x20)
                }
            }

            // Calls a precompiled contract that must return outLen bytes.
            // The points received are validated by the precompiled contracts: the call
            // fails if a coordinate is not in the base field or a point is not in the curve.
            // G1MSM and PAIRING_CHECK also fail if a point is not in the right subgroup.
            // The length of the returned data is checked because, in a chain without these
            // precompiled contracts, the call succeeds and returns nothing.
            function callPrecompile(addr, pIn, inLen, pOut, outLen) {
                let success := staticcall(sub(gas(), 2000), addr, pIn, inLen, pOut, outLen)

                if iszero(and(success, eq(returndatasize(), outLen))) {
                    mstore(0, 0)
                    return(0, 0x20)
                }
            }

            function checkPairing(pA, pB, pC, pubSignals, pMem) -> isOk {
                let _pPairing := add(pMem, pPairing)
                let _pVk := add(_pPairing, 768)

                // Compute the linear combination vk_x = IC0 + sum(pubSignals[i] * IC[i+1])
                let _pMsm := add(pMem, pMsm)

                mstore(add(_pMsm, 0), IC1_0)
                mstore(add(_pMsm, 32), IC1_1)
                mstore(add(_pMsm, 64), IC1_2)
                mstore(add(_pMsm, 96), IC1_3)
                mstore(add(_pMsm, 128), calldataload(add(pubSignals, 0)))

                mstore(add(_pMsm, 160), IC2_0)
                mstore(add(_pMsm, 192), IC2_1)
                mstore(add(_pMsm, 224), IC2_2)
                mstore(add(_pMsm, 256), IC2_3)
                mstore(add(_pMsm, 288), calldataload(add(pubSignals, 32)))

                mstore(add(_pMsm, 320), IC3_0)
                mstore(add(_pMsm, 352), IC3_1)
                mstore(add(_pMsm, 384), IC3_2)
                mstore(add(_pMsm, 416), IC3_3)
                mstore(add(_pMsm, 448), calldataload(add(pubSignals, 64)))

                mstore(add(_pMsm, 480), IC4_0)
                mstore(add(_pMsm, 512), IC4_1)
                mstore(add(_pMsm, 544), IC4_2)
                mstore(add(_pMsm, 576), IC4_3)
                mstore(add(_pMsm, 608), calldataload(add(pubSignals, 96)))

                mstore(add(_pMsm, 640), IC5_0)
                mstore(add(_pMsm, 672), IC5_1)
                mstore(add(_pMsm, 704), IC5_2)
                mstore(add(_pMsm, 736), IC5_3)
                mstore(add(_pMsm, 768), calldataload(add(pubSignals, 128)))

                mstore(add(_pMsm, 800), IC6_0)
                mstore(add(_pMsm, 832), IC6_1)
                mstore(add(_pMsm, 864), IC6_2)
                mstore(add(_pMsm, 896), IC6_3)
                mstore(add(_pMsm, 928), calldataload(add(pubSignals, 160)))

                callPrecompile(BLS12_G1MSM, _pMsm, 960, _pMsm, 128)

                mstore(add(_pMsm, 128), IC0_0)
                mstore(add(_pMsm, 160), IC0_1)
                mstore(add(_pMsm, 192), IC0_2)
                mstore(add(_pMsm, 224), IC0_3)

                callPrecompile(BLS12_G1ADD, _pMsm, 256, _pVk, 128)

                // A
                calldatacopy(_pPairing, pA, 128)

                // B
                calldatacopy(add(_pPairing, 128), pB, 256)

                // alpha1
                mstore(add(_pPairing, 384), alpha_0)
                mstore(add(_pPairing, 416), alpha_1)
                mstore(add(_pPairing, 448), alpha_2)
                mstore(add(_pPairing, 480), alpha_3)

                // -beta2
                mstore(add(_pPairing, 512), negBeta_0)
                mstore(add(_pPairing, 544), negBeta_1)
                mstore(add(_pPairing, 576), negBeta_2)
                mstore(add(_pPairing, 608), negBeta_3)
                mstore(add(_pPairing, 640), negBeta_4)
                mstore(add(_pPairing, 672), negBeta_5)
                mstore(add(_pPairing, 704), negBeta_6)
                mstore(add(_pPairing, 736), negBeta_7)

                // vk_x is already at _pPairing + 768

                // -gamma2
                mstore(add(_pPairing, 896), negGamma_0)
                mstore(add(_pPairing, 928), negGamma_1)
                mstore(add(_pPairing, 960), negGamma_2)
                mstore(add(_pPairing, 992), negGamma_3)
                mstore(add(_pPairing, 1024), negGamma_4)
                mstore(add(_pPairing, 1056), negGamma_5)
                mstore(add(_pPairing, 1088), negGamma_6)
                mstore(add(_pPairing, 1120), negGamma_7)

                // C
                calldatacopy(add(_pPairing, 1152), pC, 128)

                // -delta2
                mstore(add(_pPairing, 1280), negDelta_0)
                mstore(add(_pPairing, 1312), negDelta_1)
                mstore(add(_pPairing, 1344), negDelta_2)
                mstore(add(_pPairing, 1376), negDelta_3)
                mstore(add(_pPairing, 1408), negDelta_4)
                mstore(add(_pPairing, 1440), negDelta_5)
                mstore(add(_pPairing, 1472), negDelta_6)
                mstore(add(_pPairing, 1504), negDelta_7)

                callPrecompile(BLS12_PAIRING_CHECK, _pPairing, 1536, _pPairing, 32)

                isOk := eq(mload(_pPairing), 1)
            }

            let pMem := mload(0x40)
            mstore(0x40, add(pMem, pLastMem))

            // Validate that all the public signals ∈ F
            checkField(calldataload(add(_pubSignals, 0)))
            checkField(calldataload(add(_pubSignals, 32)))
            checkField(calldataload(add(_pubSignals, 64)))
            checkField(calldataload(add(_pubSignals, 96)))
            checkField(calldataload(add(_pubSignals, 128)))
            checkField(calldataload(add(_pubSignals, 160)))

            // Validate the proof
            let isValid := checkPairing(_pA, _pB, _pC, _pubSignals, pMem)

            mstore(0, isValid)
            return(0, 0x20)
        }
    }
}
