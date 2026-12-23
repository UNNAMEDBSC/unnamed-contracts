pragma circom 2.2.2;

// WithdrawMulti: spend a note of any asset (assetId 0 = BNB withdraw,
// assetId(token) = H4([24, tokenAddress, 0]) = unwrap to a public
// wallet) to ANY `recipient` chosen by the note owner. Recipient is a
// public signal bound into the proof, so a relayer cannot redirect it.
// Withdrawing to a fresh address is more private, but amount/time and
// the recipient address itself are public on-chain.
// Public signals (6): root, nullifierHash, recipient, amountW,
//   changeCommitment, assetId
// changeCommitment == 0 iff changeAmount == 0.
// Single-party TEST setup only.

include "common.circom";

template WithdrawMulti(depth) {
    signal input root;
    signal input nullifierHash;
    signal input recipient;
    signal input amountW;
    signal input changeCommitment;
    signal input assetId;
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

    component nbRecipient = Num2Bits(160);
    nbRecipient.in <== recipient;

    component hOwner = Hash(3, 2);
    hOwner.in[0] <== 11; hOwner.in[1] <== ownerSecret;

    component hNote = Hash(8, 6);
    hNote.in[0] <== 16; hNote.in[1] <== assetId; hNote.in[2] <== inAmount;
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

    // Origin lineage (same construction as spend): proves knowledge of
    // the note's origin secret so the change note keeps its lineage.
    // It no longer constrains `recipient` at all.
    inOriginType * (inOriginType - 1) === 0;
    component hCand0 = Hash(4, 3);
    hCand0.in[0] <== 14; hCand0.in[1] <== inOrigin; hCand0.in[2] <== originAux;
    component hCand1 = Hash(4, 3);
    hCand1.in[0] <== 15; hCand1.in[1] <== originSecretVal; hCand1.in[2] <== originAux;
    (1 - inOriginType) * (hCand0.out - originSecretVal) === 0;
    inOriginType * (hCand1.out - inOrigin) === 0;

    component nbIn = Num2Bits(128); nbIn.in <== inAmount;
    component nbW = Num2Bits(128); nbW.in <== amountW;
    signal changeAmount <== inAmount - amountW;
    component nbCh = Num2Bits(128); nbCh.in <== changeAmount;

    component hChOrigin = Hash(4, 3);
    hChOrigin.in[0] <== 15; hChOrigin.in[1] <== originSecretVal; hChOrigin.in[2] <== changeOriginBlinding;
    component hChange = Hash(8, 6);
    hChange.in[0] <== 16; hChange.in[1] <== assetId; hChange.in[2] <== changeAmount;
    hChange.in[3] <== changeOwnerId; hChange.in[4] <== changeBlinding; hChange.in[5] <== hChOrigin.out;

    component isZeroChange = IsZero();
    isZeroChange.in <== changeAmount;
    changeCommitment === (1 - isZeroChange.out) * hChange.out;
}

component main {public [root, nullifierHash, recipient, amountW, changeCommitment, assetId]} = WithdrawMulti(20);
