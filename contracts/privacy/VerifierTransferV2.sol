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
contract VerifierTransferV2 {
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
    uint256 constant negDelta_0 = 0x000000000000000000000000000000000a3d1b4dcdfa5c057c623e267e961518;
    uint256 constant negDelta_1 = 0x7d9e8c3ac808bafd6afffd7f949818f8fe582d3a2de5265ca3a5c6e01566222d;
    uint256 constant negDelta_2 = 0x00000000000000000000000000000000160c0c93cc251abd246cb8322cf1c973;
    uint256 constant negDelta_3 = 0xd31610170d11a6c0559f9b03dc6ef4bdf8c807324b1169ee1bf8b379bde3fff1;
    uint256 constant negDelta_4 = 0x000000000000000000000000000000000b041df11eb4fcfbb831ef5abf7f3835;
    uint256 constant negDelta_5 = 0x6072d85afd205d740a633b09c19c530cdf4ae140a20b3e5e4707088815a38561;
    uint256 constant negDelta_6 = 0x00000000000000000000000000000000088bea35ee22c379d67c1d35fd7124c9;
    uint256 constant negDelta_7 = 0xba5bd02b9bada5f4ef1df410650178b6b001537b39585d39948947af29c30df2;

    uint256 constant IC0_0 = 0x00000000000000000000000000000000145cad602bc8929d1ffd9ccac6e03f57;
    uint256 constant IC0_1 = 0x271c38977aaea536a63c936635050725dbd60c041808be7a614a0767bea28604;
    uint256 constant IC0_2 = 0x000000000000000000000000000000001397a6026ac32714ae8c33216b6d3e25;
    uint256 constant IC0_3 = 0x5db2f04579b1f8830ac05f8ac9a14c49cb739c2a85151786e21085589d8040ca;
    uint256 constant IC1_0 = 0x0000000000000000000000000000000015712cbd71a8e2c0507a2663191fb522;
    uint256 constant IC1_1 = 0x64a880a9dcd111628093b9cfcc858632b35299afd5ee34e80ab10b3e61659aeb;
    uint256 constant IC1_2 = 0x00000000000000000000000000000000016314072fcfc380fc5344b8f93c125a;
    uint256 constant IC1_3 = 0xd560fa7e0ddd5a79fda13617d59356c462c73641967ba052f120a7fd8b9f3532;
    uint256 constant IC2_0 = 0x0000000000000000000000000000000011793c9716fc3cf5e42db96577ce63ed;
    uint256 constant IC2_1 = 0xb14d6071a971a03a200d62f72740642adda0df07eef34b2667e32f8759467561;
    uint256 constant IC2_2 = 0x0000000000000000000000000000000009c16503a73ca83fd20a9a26235bacfc;
    uint256 constant IC2_3 = 0x5998b789b9183c8f8f4dc6a008707d683ef508081175955d96f9ea6c218ec6a2;
    uint256 constant IC3_0 = 0x000000000000000000000000000000000cff5e25369801c66acbcb75873c2b89;
    uint256 constant IC3_1 = 0x3329e886dceb97abbcea900f770d99899ccfcce385a4048867217b7f38ef8d97;
    uint256 constant IC3_2 = 0x000000000000000000000000000000000ecc317e83e199b42b528e39c1092c6f;
    uint256 constant IC3_3 = 0x4607a4ef09c5c7749fe3abbf703f23e8f9bc43ff9acbc954e8c844c0806e2cc1;
    uint256 constant IC4_0 = 0x0000000000000000000000000000000003da982ed2484812a158edb2b4625347;
    uint256 constant IC4_1 = 0x6303a7984b16766ccee0cd147e4d58b91692a1bb7abacaac2bf1d8921e252a4a;
    uint256 constant IC4_2 = 0x00000000000000000000000000000000177a90c90d9a82b8eceaf5f4cf9f655f;
    uint256 constant IC4_3 = 0xb8652aa955cfe6fe3a72805b132412081a28b69f11bff9d6e8a28dd941582b7e;
    uint256 constant IC5_0 = 0x000000000000000000000000000000000bfdb7d404e1d127022112b24fd43ed6;
    uint256 constant IC5_1 = 0x880b08bc4fd35fb120537b357b53c007ecb1edbe7e619106dcf508ba37d48ebb;
    uint256 constant IC5_2 = 0x000000000000000000000000000000001341e40cb3756b75a87c44361efaedcb;
    uint256 constant IC5_3 = 0x90b14f9931125bc1522cd9980b47009f978fcb7b0d366619a0c5fbef2df9f77f;
    uint256 constant IC6_0 = 0x000000000000000000000000000000000e8f945d96c7fb44d68e2f5cda75552b;
    uint256 constant IC6_1 = 0xebf20e06114bf476a0ed259bc3192188bf2516d8c0a8e0cc72a1d3788d2d2747;
    uint256 constant IC6_2 = 0x00000000000000000000000000000000131b588033973e1dc608cdece587d2a1;
    uint256 constant IC6_3 = 0x3cbae60eae5b6bcbd3c33e399acfead2e052d7cb925a4cd29609b7a67ec9f53b;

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
