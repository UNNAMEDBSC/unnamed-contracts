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
contract VerifierSpendMulti {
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
    uint256 constant negDelta_0 = 0x00000000000000000000000000000000159aede5326fb54b49ffb22da4cbe417;
    uint256 constant negDelta_1 = 0xba53d2e2ddde39b82e4000c9cfa97d3dd5d8575eb95eea6b05e5b6c8ca9b606a;
    uint256 constant negDelta_2 = 0x0000000000000000000000000000000013da90d99bcec5fb78019afa6973486f;
    uint256 constant negDelta_3 = 0xc52e299f93aa795447b3b9c2c89b8491db9591234def7ec68cc05d9ee15dd727;
    uint256 constant negDelta_4 = 0x000000000000000000000000000000000c034663ca90758f0867cae47ef75bad;
    uint256 constant negDelta_5 = 0xbab069ad2926e06addd3c9b81454dfd30e43e7c8ee234bbcb3cddef08935d143;
    uint256 constant negDelta_6 = 0x0000000000000000000000000000000017715034ca1b2ffd42fb9c7b693f5601;
    uint256 constant negDelta_7 = 0xb7c25f93af3053715e9c54eae230ec25dd0cbdb1b10ec886a3aa8f7a7ff4d23d;

    uint256 constant IC0_0 = 0x000000000000000000000000000000000f41b7356eb0f0828e57d00a1c519460;
    uint256 constant IC0_1 = 0x8c9b94ae36470a963fe4a1285f8f8cca2e7eb636c6b4ca4a83e5907adc3fba9f;
    uint256 constant IC0_2 = 0x0000000000000000000000000000000005e2e7a6286f8f50b92210e80121852b;
    uint256 constant IC0_3 = 0x0dac0ea66e060e6e87ce1f10299853629e3c95bca5d5ba1e4619f5ac25bd731a;
    uint256 constant IC1_0 = 0x000000000000000000000000000000001426157f9d2674745092fe8b1a3a7ba1;
    uint256 constant IC1_1 = 0xd0a516462a451bc3790825c88ebd72de441907860eaac4c66900f5c6047803ad;
    uint256 constant IC1_2 = 0x000000000000000000000000000000000025394a507831f7f3c420725de1128f;
    uint256 constant IC1_3 = 0x4edf6ddea7e4a3753e4efe213e7960a9bfd161835a1cf95d2c7657c2eb69c698;
    uint256 constant IC2_0 = 0x0000000000000000000000000000000010ab513cd37c14c37f7515d59820cc76;
    uint256 constant IC2_1 = 0x3fd530a5e347c141bb54e8b79adc3cb64b364190cba227672a1dddd6c00a0705;
    uint256 constant IC2_2 = 0x00000000000000000000000000000000134d1b24b043e6cdebd147c372676d82;
    uint256 constant IC2_3 = 0x75df50ecf302509359b109bafd97ac9fda454b828548948bd61cbc027e9ad973;
    uint256 constant IC3_0 = 0x0000000000000000000000000000000002dc683376a0568121def870c57ebbf7;
    uint256 constant IC3_1 = 0x4c7e3607eb418421f8e0027662e0ccf7b21f90a5ceff2203ca364f7b224280bb;
    uint256 constant IC3_2 = 0x0000000000000000000000000000000019ff5e4d900e613904080f8c6c566299;
    uint256 constant IC3_3 = 0x5c21d81469a43d9eec00ec3180fae3108c3e9ec771534bec8a63142ebaae87d7;
    uint256 constant IC4_0 = 0x0000000000000000000000000000000016662f014ee402bb7144b50da6ca01c7;
    uint256 constant IC4_1 = 0x45bea0ae2ebf20c3c79160639afee8d4c2495f7a8b7490a35214ba236e642d99;
    uint256 constant IC4_2 = 0x0000000000000000000000000000000012ed55cb8026f8de7b8f6dc9d8ffdd8e;
    uint256 constant IC4_3 = 0x3f582faa40237c4cbb791911aedeee606bc348b71bf87abf90bda936cd7a3676;
    uint256 constant IC5_0 = 0x000000000000000000000000000000001257db4f9d838ff002c0274bd542f549;
    uint256 constant IC5_1 = 0xafb996f512aace6e95de587f2207515bb7b6a86512c2257f5e28ecbcfb36f1f1;
    uint256 constant IC5_2 = 0x000000000000000000000000000000000ddc5c1287e6db0016738eedbd04ecb6;
    uint256 constant IC5_3 = 0xaff980a41d4af2d4f1446910d9a5ab0eedfadf2f9eeedcb2b70d7a6692cc095b;
    uint256 constant IC6_0 = 0x0000000000000000000000000000000018065df9a9a4932e20a69c302249e6d7;
    uint256 constant IC6_1 = 0x5a802fb62dafdc0eead6f158b81c6c1325c407d3645fcb08f7101b53a9024784;
    uint256 constant IC6_2 = 0x0000000000000000000000000000000017773b985a562637bb23ef1c38bf8c42;
    uint256 constant IC6_3 = 0xd7af722a48db66ad1b12c548bb851f40637cca6a31a7c531f7514ceea16df7e7;
    uint256 constant IC7_0 = 0x0000000000000000000000000000000015bccd7e7187ab90c041dccd5f4545a1;
    uint256 constant IC7_1 = 0xba1d043250f79fce80849a08f475ee795dacea80d94353873077726d060526cb;
    uint256 constant IC7_2 = 0x00000000000000000000000000000000072bc5e7e3accce1f9c8fb82208b61dc;
    uint256 constant IC7_3 = 0xf0da9d554901888a16bd28368f50fd7b1adc3c7b791a267e3e3c3376b08e330f;
    uint256 constant IC8_0 = 0x0000000000000000000000000000000019e7f7f6de1e66c8a02abef94daacf7b;
    uint256 constant IC8_1 = 0x155e74c70b9948b0671dddc8301077b394d69ce5e88a8104c7df850c4357c2e3;
    uint256 constant IC8_2 = 0x000000000000000000000000000000000ac2698e40605f671cba8eadbfbd606a;
    uint256 constant IC8_3 = 0x00103a5fe0e08ed41b06aceebf23af7597c7a6aa35f82ec95818becd2bb71541;
    uint256 constant IC9_0 = 0x0000000000000000000000000000000018da4156a80c50e932b720d7c896964d;
    uint256 constant IC9_1 = 0x796f42c9b27d7fbaf27b5e19ac0dc6db55b92ea4ba5f9a803b36fd77e5ca3b7c;
    uint256 constant IC9_2 = 0x0000000000000000000000000000000007e38ebd619d407eb4c06b89434f153e;
    uint256 constant IC9_3 = 0x8644c5386258b855b29e3dba076c2ca93c5c1abdf556c7965000792404761b3e;
    uint256 constant IC10_0 = 0x0000000000000000000000000000000007461af7ced4512279cd0663ba461ab8;
    uint256 constant IC10_1 = 0xffa04802c74fc6e802f0a5715271595e6f8ce63adf95526ad8d4b07df42b19d0;
    uint256 constant IC10_2 = 0x000000000000000000000000000000000799e7489f93eabd28c2570e66e0d099;
    uint256 constant IC10_3 = 0x76625b6b5c4640f97d635af3b4fc3594ab700deab5efc431236c34fa5df905d6;

    // Memory data
    uint32 constant pPairing = 0;       // 4 pairs (G1, G2): 4 * 384 bytes
    uint32 constant pMsm = 1536;        // Buffer to compute vk_x: 1600 bytes

    uint32 constant pLastMem = 3136;

    function verifyProof(uint256[4] calldata _pA, uint256[8] calldata _pB, uint256[4] calldata _pC, uint256[10] calldata _pubSignals) external view returns (bool) {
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

                mstore(add(_pMsm, 960), IC7_0)
                mstore(add(_pMsm, 992), IC7_1)
                mstore(add(_pMsm, 1024), IC7_2)
                mstore(add(_pMsm, 1056), IC7_3)
                mstore(add(_pMsm, 1088), calldataload(add(pubSignals, 192)))

                mstore(add(_pMsm, 1120), IC8_0)
                mstore(add(_pMsm, 1152), IC8_1)
                mstore(add(_pMsm, 1184), IC8_2)
                mstore(add(_pMsm, 1216), IC8_3)
                mstore(add(_pMsm, 1248), calldataload(add(pubSignals, 224)))

                mstore(add(_pMsm, 1280), IC9_0)
                mstore(add(_pMsm, 1312), IC9_1)
                mstore(add(_pMsm, 1344), IC9_2)
                mstore(add(_pMsm, 1376), IC9_3)
                mstore(add(_pMsm, 1408), calldataload(add(pubSignals, 256)))

                mstore(add(_pMsm, 1440), IC10_0)
                mstore(add(_pMsm, 1472), IC10_1)
                mstore(add(_pMsm, 1504), IC10_2)
                mstore(add(_pMsm, 1536), IC10_3)
                mstore(add(_pMsm, 1568), calldataload(add(pubSignals, 288)))

                callPrecompile(BLS12_G1MSM, _pMsm, 1600, _pMsm, 128)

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
            checkField(calldataload(add(_pubSignals, 192)))
            checkField(calldataload(add(_pubSignals, 224)))
            checkField(calldataload(add(_pubSignals, 256)))
            checkField(calldataload(add(_pubSignals, 288)))

            // Validate the proof
            let isValid := checkPairing(_pA, _pB, _pC, _pubSignals, pMem)

            mstore(0, isValid)
            return(0, 0x20)
        }
    }
}
