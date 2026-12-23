pragma circom 2.2.2;

// Shared templates for Phase 1 circuits (Withdraw / DevAnchor).
// Identical hash construction to Phase 0 spend_split.circom:
// Poseidon2 (HorizenLabs params via @taceo/circom-lib) over BLS12-381,
// state = inputs padded with zeros to width t, last slot = input count,
// output = state[0]. Mirrors scripts/poseidon2.js exactly.
// Domain tags: owner=11, nullifier=12, originTag=13, originSecret=14,
// originCommit=15, note=16, merkle=17, tradeParams=18.

include "@taceo/circom-lib/circuits/poseidon2.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";

template Hash(t, n) {
    signal input in[n];
    signal output out;
    component p = Poseidon2Bls12381(t);
    for (var i = 0; i < n; i++) { p.in[i] <== in[i]; }
    for (var i = n; i < t - 1; i++) { p.in[i] <== 0; }
    p.in[t - 1] <== n;
    out <== p.out[0];
}

template MerkleRoot(depth) {
    signal input leaf;
    signal input pathElements[depth];
    signal input pathIndices[depth];
    signal output root;
    signal cur[depth + 1];
    cur[0] <== leaf;
    component h[depth];
    signal left[depth];
    signal right[depth];
    for (var i = 0; i < depth; i++) {
        pathIndices[i] * (pathIndices[i] - 1) === 0;
        left[i] <== cur[i] + pathIndices[i] * (pathElements[i] - cur[i]);
        right[i] <== pathElements[i] + pathIndices[i] * (cur[i] - pathElements[i]);
        h[i] = Hash(4, 3);
        h[i].in[0] <== 17; // DOM.MERKLE
        h[i].in[1] <== left[i];
        h[i].in[2] <== right[i];
        cur[i + 1] <== h[i].out;
    }
    root <== cur[depth];
}
