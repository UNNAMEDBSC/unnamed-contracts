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
contract VerifierFixedWithdraw {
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
    uint256 constant negDelta_0 = 0x0000000000000000000000000000000001db56e531a8104792bf96829a13a632;
    uint256 constant negDelta_1 = 0x6093e562414bba0ed12c4757e44fc9eaa040e3566a52f0023f11cf1980f1a1d4;
    uint256 constant negDelta_2 = 0x0000000000000000000000000000000000d7986a57ff62d6839c75d44bfc6102;
    uint256 constant negDelta_3 = 0x4e640e37a0f701c505d071747acaf963a5214806aab4f154584f980b9c91a756;
    uint256 constant negDelta_4 = 0x00000000000000000000000000000000110a3e0de0ba73399ba80bf912a6d81e;
    uint256 constant negDelta_5 = 0xc01221949e715e3ee23b0569f05fa4311099fe400d7fdadb734f8e8d8e70e5f8;
    uint256 constant negDelta_6 = 0x0000000000000000000000000000000016bd43cd3be2c43745a46eef4a02ca14;
    uint256 constant negDelta_7 = 0xf4fb1d16982a790e52faed358d4490618674038dfee9ec2e0b4896acb73b1d8e;

    uint256 constant IC0_0 = 0x000000000000000000000000000000000f794deed46b63db9634a94f9e6b97b6;
    uint256 constant IC0_1 = 0x18173cd1dcbfac4a6802d93940811ae0f7a6a471a77f6c58f14b5589c5f3d4ff;
    uint256 constant IC0_2 = 0x0000000000000000000000000000000001b8fade8534ebc1e0a18afdc6899f63;
    uint256 constant IC0_3 = 0xd1594c861d7e4808239827c7cb8cf85ae2f44728675b8777756f9502bef95711;
    uint256 constant IC1_0 = 0x0000000000000000000000000000000017503cf173e522fdfe940ac2b9591b2f;
    uint256 constant IC1_1 = 0x917f15658899f420f865322baaa6ba482090e0c00574a5fe93b447a2b3e667b5;
    uint256 constant IC1_2 = 0x000000000000000000000000000000001638f0a66d248d27a0991c0767685e4e;
    uint256 constant IC1_3 = 0x29888e2be9fd2b3c70657b5bf07a76b1fd6f36915231957520505c579e633c46;
    uint256 constant IC2_0 = 0x000000000000000000000000000000001950ed553a83f37a0661f49131c4aed6;
    uint256 constant IC2_1 = 0x1dd77dc593eae5156d912950740c7b1fd98a66180da0ebf19da764c3e6616afe;
    uint256 constant IC2_2 = 0x000000000000000000000000000000000762eb9cdb3e2750a9cf1c29eadf6191;
    uint256 constant IC2_3 = 0x1f363f3d16556967a449f5394e6da8684be2b5eb36d3f89b14c476f85f38cca7;
    uint256 constant IC3_0 = 0x0000000000000000000000000000000019f76e1203920de3fe6b189f003e342e;
    uint256 constant IC3_1 = 0xbb632a802a2984bef63a39ef81f37b439e37e26d1577cb6cd6593a7a527e58a9;
    uint256 constant IC3_2 = 0x000000000000000000000000000000000855ce1a6bfc6fd4707435266deac516;
    uint256 constant IC3_3 = 0x865ef386823609b035b7d40aae8b03a1412c6b8b9e8066f7c52c5d0782cdbdf8;
    uint256 constant IC4_0 = 0x0000000000000000000000000000000010e8a9b40e472373217ce1c2dbbd2365;
    uint256 constant IC4_1 = 0xef27562d58f033fcb14e78d66a483bd47951f150d459851c946e5d82d2fb6751;
    uint256 constant IC4_2 = 0x0000000000000000000000000000000002a5289555b7d44d3bcf0c1456a51f14;
    uint256 constant IC4_3 = 0x55b1944c88ff16ecf557a9b0da1f6627732f2a2d5a5ded5bff67cbebb56b6e78;
    uint256 constant IC5_0 = 0x00000000000000000000000000000000037c5246593820f3806ac7311e103d08;
    uint256 constant IC5_1 = 0x6b88d05bd08caf303a7cc81c88b52c441647a7b5707b82f7a3fb2f4462da7790;
    uint256 constant IC5_2 = 0x00000000000000000000000000000000021a2898e23ac0df74110eb16da67fda;
    uint256 constant IC5_3 = 0xbdb069f56bfb070de7a8955dcf8028e099413ae40dee05e575f7aeec925d6557;
    uint256 constant IC6_0 = 0x000000000000000000000000000000000d0c7de34d38444834878e021c598187;
    uint256 constant IC6_1 = 0xea29a7b66f24eba37690295289c24c5d7bcf924e2f532e1743865a99fc29c87e;
    uint256 constant IC6_2 = 0x0000000000000000000000000000000016c3da601002d082c5859b107c87c1fb;
    uint256 constant IC6_3 = 0x05f838b01db6145e205d614c339b5120ac4941d90a53e2a826131d9e23a312dc;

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
