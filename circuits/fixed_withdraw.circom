pragma circom 2.2.2;

// FixedWithdraw: Tornado-style fixed-denomination withdrawal.
// Spends one whole BNB note whose amount is exactly one of the five
// denominations (0.01 / 0.05 / 0.1 / 0.5 / 1 BNB); the note is
// consumed entirely
// (one-time nullifier, no change note) and the denomination is paid
// out minus a mandatory 0.1% protocol fee and a sender-chosen
// relayer fee:
//   protocolFee = floor(denomination / 1000)   (0.1%, hardcoded
//                 recipient in the pool contract)
//   recipient   receives denomination - protocolFee - relayerFee
//   relayerFee  goes to whoever submits the tx; it is a public
//                 signal bound into the proof, so a relayer cannot
//                 raise it or redirect the payout.
// Public signals (6): root, nullifierHash, recipient, denomination,
//   relayerFee, protocolFee
// Deposit (address + denomination) and withdrawal (recipient +
// denomination + both fees + time) are public; the link between a
// deposit and a withdrawal is hidden inside the anonymity set of
// same-denomination deposits. Note format identical to
// withdraw_multi (assetId 0 = BNB, origin lineage as there).
// Single-party TEST Groth16 setup only; UNAUDITED. The setup
// contributor knows the toxic waste and could forge proofs.

include "common.circom";

template FixedWithdraw(depth) {
    signal input root;
    signal input nullifierHash;
    signal input recipient;
    signal input denomination;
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

    component nbRecipient = Num2Bits(160);
    nbRecipient.in <== recipient;
    // recipient must be non-zero
    signal recipientInv;
    recipientInv <-- 1 / recipient;
    recipient * recipientInv === 1;

    // denomination must be exactly 0.01, 0.05, 0.1, 0.5 or 1 BNB
    // (wei). (d-a)(d-b)(d-c)(d-e)(d-f) === 0 via quadratic
    // intermediates.
    signal denomProd1 <== (denomination - 10000000000000000)
        * (denomination - 50000000000000000);
    signal denomProd2 <== (denomination - 100000000000000000)
        * (denomination - 500000000000000000);
    signal denomProd <== denomProd1 * denomProd2;
    denomProd * (denomination - 1000000000000000000) === 0;

    // The spent note is worth exactly the denomination: no partial
    // spends, no change, nothing left behind.
    inAmount === denomination;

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

    // Origin lineage (same construction as withdraw_multi): proves
    // knowledge of the note's origin secret. Deposit notes are
    // type 0 (origin = originTag(depositor), aux = origin salt).
    inOriginType * (inOriginType - 1) === 0;
    component hCand0 = Hash(4, 3);
    hCand0.in[0] <== 14; hCand0.in[1] <== inOrigin; hCand0.in[2] <== originAux;
    component hCand1 = Hash(4, 3);
    hCand1.in[0] <== 15; hCand1.in[1] <== originSecretVal; hCand1.in[2] <== originAux;
    (1 - inOriginType) * (hCand0.out - originSecretVal) === 0;
    inOriginType * (hCand1.out - inOrigin) === 0;

    // Range checks (no field wraparound).
    component nbDenom = Num2Bits(128); nbDenom.in <== denomination;
    component nbIn = Num2Bits(128); nbIn.in <== inAmount;
    component nbRelayer = Num2Bits(128); nbRelayer.in <== relayerFee;
    component nbProtocol = Num2Bits(128); nbProtocol.in <== protocolFee;

    // Mandatory 0.1% protocol fee: protocolFee =
    // floor(denomination / 1000), pinned via remainder:
    // denomination = protocolFee * 1000 + remainder,
    // 0 <= remainder < 1000. denomination is pinned to five values
    // and protocolFee is 128-bit bounded, so no wraparound can
    // satisfy this with a wrong protocolFee.
    signal remainder <== denomination - protocolFee * 1000;
    component ltRemainder = LessThan(11);
    ltRemainder.in[0] <== remainder;
    ltRemainder.in[1] <== 1000;
    ltRemainder.out === 1;

    // Recipient must receive a positive amount:
    // relayerFee + protocolFee < denomination.
    component ltFees = LessThan(128);
    ltFees.in[0] <== relayerFee + protocolFee;
    ltFees.in[1] <== denomination;
    ltFees.out === 1;
}

component main {public [root, nullifierHash, recipient, denomination, relayerFee, protocolFee]} = FixedWithdraw(20);
