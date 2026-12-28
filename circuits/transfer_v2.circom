pragma circom 2.2.2;

// Transfer v2: ZEC-style shielded transfer with a MANDATORY protocol
// fee of 0.1% (10 bps) enforced in-circuit.
// Spends one BNB note (assetId 0), creates recipient + change notes.
//   gross       = outAmount + protocolFee   (what the sender pays
//                 for the transfer itself; change is not charged)
//   protocolFee = floor(gross / 1000)       (0.1%, to protocol owner)
//   inAmount    = outAmount + changeAmount + relayerFee + protocolFee
// relayerFee is separate: chosen by the sender, paid to whoever
// submits the tx. protocolFee cannot be underpaid or skipped: the
// remainder constraint below pins it to exactly floor(gross/1000).
// Public signals (6): root, nullifierHash, outCommitment,
//   changeCommitment, relayerFee, protocolFee
// Amount, sender note and recipient stay hidden; both fees and the
// time are public. Note format identical to withdraw_multi.
// Single-party TEST setup only; unaudited.

include "common.circom";

template TransferV2(depth) {
    signal input root;
    signal input nullifierHash;
    signal input outCommitment;
    signal input changeCommitment;
    signal input relayerFee;
    signal input protocolFee;
    // private: input note (BNB, assetId 0)
    signal input ownerSecret;
    signal input inAmount;
    signal input inBlinding;
    signal input inOrigin;
    signal input inOriginType;
    signal input originSecretVal;
    signal input originAux;
    signal input pathElements[depth];
    signal input pathIndices[depth];
    // private: out note (recipient)
    signal input outAmount;
    signal input outOwnerId;
    signal input outBlinding;
    signal input outOriginSecret;
    signal input outOriginBlinding;
    // private: change note (sender)
    signal input changeOwnerId;
    signal input changeBlinding;
    signal input changeOriginBlinding;

    component hOwner = Hash(3, 2);
    hOwner.in[0] <== 11; hOwner.in[1] <== ownerSecret;

    component hNote = Hash(8, 6);
    hNote.in[0] <== 16; hNote.in[1] <== 0; hNote.in[2] <== inAmount;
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

    // Value conservation with 128-bit range checks (no wraparound).
    component nbIn = Num2Bits(128); nbIn.in <== inAmount;
    component nbOut = Num2Bits(128); nbOut.in <== outAmount;
    component nbRelayer = Num2Bits(128); nbRelayer.in <== relayerFee;
    component nbProtocol = Num2Bits(128); nbProtocol.in <== protocolFee;
    signal changeAmount <== inAmount - outAmount - relayerFee - protocolFee;
    component nbCh = Num2Bits(128); nbCh.in <== changeAmount;

    // Mandatory 0.1% protocol fee: protocolFee = floor(gross / 1000)
    // where gross = outAmount + protocolFee. Pin via remainder:
    // gross = protocolFee * 1000 + remainder, 0 <= remainder < 1000.
    // All amounts are 128-bit bounded, so no field wraparound can
    // satisfy this with a wrong protocolFee.
    signal gross <== outAmount + protocolFee;
    signal remainder <== gross - protocolFee * 1000;
    component ltRemainder = LessThan(11);
    ltRemainder.in[0] <== remainder;
    ltRemainder.in[1] <== 1000;
    ltRemainder.out === 1;

    // outAmount must be non-zero (no empty recipient notes).
    signal outInv;
    outInv <-- 1 / outAmount;
    outAmount * outInv === 1;

    // Out note: fresh origin, recipient ownerId.
    component hOutOrigin = Hash(4, 3);
    hOutOrigin.in[0] <== 15; hOutOrigin.in[1] <== outOriginSecret; hOutOrigin.in[2] <== outOriginBlinding;
    component hOut = Hash(8, 6);
    hOut.in[0] <== 16; hOut.in[1] <== 0; hOut.in[2] <== outAmount;
    hOut.in[3] <== outOwnerId; hOut.in[4] <== outBlinding; hOut.in[5] <== hOutOrigin.out;
    hOut.out === outCommitment;

    // Change note: sender lineage kept.
    component hChOrigin = Hash(4, 3);
    hChOrigin.in[0] <== 15; hChOrigin.in[1] <== originSecretVal; hChOrigin.in[2] <== changeOriginBlinding;
    component hChange = Hash(8, 6);
    hChange.in[0] <== 16; hChange.in[1] <== 0; hChange.in[2] <== changeAmount;
    hChange.in[3] <== changeOwnerId; hChange.in[4] <== changeBlinding; hChange.in[5] <== hChOrigin.out;

    component isZeroChange = IsZero();
    isZeroChange.in <== changeAmount;
    changeCommitment === (1 - isZeroChange.out) * hChange.out;
}

component main {public [root, nullifierHash, outCommitment, changeCommitment, relayerFee, protocolFee]} = TransferV2(20);
