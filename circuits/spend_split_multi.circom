pragma circom 2.2.2;

// SpendSplitMulti: multi-asset note spend for the generic BSC privacy
// trading app (one Merkle tree, many assets). assetId 0 = BNB;
// assetId(token) = H4([24, tokenAddress, 0]) (Poseidon2, domain 24).
//
// Public signals (10): root, nullifierHash, assetInId, amountX,
//   changeCommitment, outOriginCommit, tradeParamsHash, assetOutId,
//   channelId, routeHash
// tradeParamsHash = H8([18, assetOutId, minAmountOut, outOwnerId,
//   outBlinding, channelId, routeHash]) binds the output asset, the
//   slippage floor, the output-note secrets, the DEX channel and the
//   route parameters (routeHash = keccak256(extraData) mod FIELD_R,
//   checked by the contract) so a relayer cannot reroute a proof.
// Note commitment = H8([16, assetId, amount, ownerId, blinding, origin])
// Origin construction identical to phase3 (type0 deposit tag /
// type1 origin commitment). Single-party TEST setup only.

include "common.circom";

template SpendSplitMulti(depth) {
    signal input root;
    signal input nullifierHash;
    signal input assetInId;
    signal input amountX;
    signal input changeCommitment;
    signal input outOriginCommit;
    signal input tradeParamsHash;
    signal input assetOutId;
    signal input channelId;
    signal input routeHash;
    // private: input note
    signal input ownerSecret;
    signal input inAmount;
    signal input inBlinding;
    signal input inOrigin;
    signal input inOriginType;
    signal input originSecretVal;
    signal input originAux;
    signal input pathElements[depth];
    signal input pathIndices[depth];
    // private: change note
    signal input changeOwnerId;
    signal input changeBlinding;
    signal input changeOriginBlinding;
    // private: output origin + trade params
    signal input outOriginBlinding;
    signal input minAmountOut;
    signal input outOwnerId;
    signal input outBlinding;

    component hOwner = Hash(3, 2);
    hOwner.in[0] <== 11; hOwner.in[1] <== ownerSecret;

    component hNote = Hash(8, 6);
    hNote.in[0] <== 16; hNote.in[1] <== assetInId; hNote.in[2] <== inAmount;
    hNote.in[3] <== hOwner.out; hNote.in[4] <== inBlinding; hNote.in[5] <== inOrigin;

    component mr = MerkleRoot(depth);
    mr.leaf <== hNote.out;
    for (var i = 0; i < depth; i++) {
        mr.pathElements[i] <== pathElements[i];
        mr.pathIndices[i] <== pathIndices[i];
    }
    mr.root === root;

    component hNull = Hash(4, 3);
    hNull.in[0] <== 12; hNull.in[1] <== ownerSecret; hNull.in[2] <== hNote.out;
    hNull.out === nullifierHash;

    inOriginType * (inOriginType - 1) === 0;
    component hCand0 = Hash(4, 3);
    hCand0.in[0] <== 14; hCand0.in[1] <== inOrigin; hCand0.in[2] <== originAux;
    component hCand1 = Hash(4, 3);
    hCand1.in[0] <== 15; hCand1.in[1] <== originSecretVal; hCand1.in[2] <== originAux;
    (1 - inOriginType) * (hCand0.out - originSecretVal) === 0;
    inOriginType * (hCand1.out - inOrigin) === 0;

    component nbIn = Num2Bits(128); nbIn.in <== inAmount;
    component nbX = Num2Bits(128); nbX.in <== amountX;
    signal changeAmount <== inAmount - amountX;
    component nbCh = Num2Bits(128); nbCh.in <== changeAmount;

    component hChOrigin = Hash(4, 3);
    hChOrigin.in[0] <== 15; hChOrigin.in[1] <== originSecretVal; hChOrigin.in[2] <== changeOriginBlinding;
    component hChange = Hash(8, 6);
    hChange.in[0] <== 16; hChange.in[1] <== assetInId; hChange.in[2] <== changeAmount;
    hChange.in[3] <== changeOwnerId; hChange.in[4] <== changeBlinding; hChange.in[5] <== hChOrigin.out;
    hChange.out === changeCommitment;

    component hOutOrigin = Hash(4, 3);
    hOutOrigin.in[0] <== 15; hOutOrigin.in[1] <== originSecretVal; hOutOrigin.in[2] <== outOriginBlinding;
    hOutOrigin.out === outOriginCommit;

    component hParams = Hash(8, 7);
    hParams.in[0] <== 18; hParams.in[1] <== assetOutId; hParams.in[2] <== minAmountOut;
    hParams.in[3] <== outOwnerId; hParams.in[4] <== outBlinding;
    hParams.in[5] <== channelId; hParams.in[6] <== routeHash;
    hParams.out === tradeParamsHash;
}

component main {public [root, nullifierHash, assetInId, amountX, changeCommitment, outOriginCommit, tradeParamsHash, assetOutId, channelId, routeHash]} = SpendSplitMulti(20);
