// Multi-asset note toolkit for the generic BSC privacy trading app.
// One Merkle tree, many assets: assetId 0 = BNB,
// assetId(token) = H4([24, tokenAddress, 0]).
// Circuits: spend_split_multi (10 public signals), withdraw_multi (6).
// Note: { assetId, token, amount, ownerSecret, blinding, origin,
// originType, originSalt, originBlinding, originSecret, index, commitment }
// Airdrop notes reuse trade output owner/origin, blinding H4([22,bl,2]).

const crypto = require("crypto");
const path = require("path");
const { ethers } = require("ethers");
const P = require("./poseidon2");

const DEPTH = 20;
const BUILD_DIR = path.join(__dirname, "..", "circuits", "build");
const CIRCUITS = {
  spendMulti: {
    wasm: path.join(BUILD_DIR, "spend_split_multi.wasm"),
    zkey: path.join(BUILD_DIR, "spend_multi_groth16_final.zkey"),
    vkey: path.join(BUILD_DIR, "spend_multi_verification_key.json"),
  },
  withdrawMulti: {
    wasm: path.join(BUILD_DIR, "withdraw_multi.wasm"),
    zkey: path.join(BUILD_DIR, "withdraw_multi_groth16_final.zkey"),
    vkey: path.join(BUILD_DIR, "withdraw_multi_verification_key.json"),
  },
};

function randomField() { return BigInt("0x" + crypto.randomBytes(31).toString("hex")) + 1n; }
function createNoteSecrets() { return { ownerSecret: randomField(), blinding: randomField() }; }
function commitmentOf(note) {
  return P.noteCommitment(note.assetId, note.amount, P.ownerId(note.ownerSecret), note.blinding, note.origin);
}
function nullifierOf(note) { return P.nullifier(note.ownerSecret, note.commitment ?? commitmentOf(note)); }
function routeHashOf(extraData) { return BigInt(ethers.keccak256(extraData || "0x")) % P.R; }

function makeDepositNote({ depositor, amount, ownerSecret, blinding, originSalt }) {
  const note = {
    assetId: 0n, token: null, amount: BigInt(amount),
    ownerSecret: ownerSecret ?? randomField(), blinding: blinding ?? randomField(),
    origin: P.originTag(BigInt(depositor)), originType: 0,
    originSalt: originSalt ?? randomField(), originBlinding: null, originSecret: null, index: null,
  };
  note.commitment = commitmentOf(note);
  return note;
}

function originSecretOf(note) {
  if (note.originSecret != null) return note.originSecret;
  if (note.originType === 0) return P.originSecret(note.origin, note.originSalt);
  throw new Error("type-1 note missing stored originSecret");
}

const ZEROS = (() => {
  const z = [0n];
  for (let i = 0; i < DEPTH; i++) z.push(P.merkleHash(z[i], z[i]));
  return z;
})();

class MerkleTree {
  constructor(leaves = []) { this.leaves = leaves.map(BigInt); }
  insert(leaf) { this.leaves.push(BigInt(leaf)); return this.leaves.length - 1; }
  get size() { return this.leaves.length; }
  root() {
    if (this.leaves.length === 0) return ZEROS[DEPTH];
    let nodes = this.leaves.slice();
    for (let l = 0; l < DEPTH; l++) {
      const next = [];
      for (let i = 0; i < nodes.length; i += 2) {
        const left = nodes[i];
        const right = i + 1 < nodes.length ? nodes[i + 1] : ZEROS[l];
        next.push(P.merkleHash(left, right));
      }
      nodes = next;
    }
    return nodes[0];
  }
  path(index) {
    if (index < 0 || index >= this.leaves.length) throw new Error("path index out of range");
    const pathElements = []; const pathIndices = [];
    let nodes = this.leaves.slice(); let idx = index;
    for (let l = 0; l < DEPTH; l++) {
      const bit = idx & 1;
      pathIndices.push(BigInt(bit));
      const siblingIdx = bit === 0 ? idx + 1 : idx - 1;
      pathElements.push(siblingIdx < nodes.length ? nodes[siblingIdx] : ZEROS[l]);
      const next = [];
      for (let i = 0; i < nodes.length; i += 2) {
        const left = nodes[i];
        const right = i + 1 < nodes.length ? nodes[i + 1] : ZEROS[l];
        next.push(P.merkleHash(left, right));
      }
      nodes = next; idx >>= 1;
    }
    return { pathElements, pathIndices, root: nodes[0] };
  }
}

const s = (x) => BigInt(x).toString();
const spendOriginAux = (note) => (note.originType === 0 ? note.originSalt : note.originBlinding);

function freshNote({ assetId, token, amount, secrets, originSecret, originSalt }) {
  const originBlinding = randomField();
  const note = {
    assetId, token: token ?? null, amount,
    ownerSecret: secrets.ownerSecret, blinding: secrets.blinding,
    origin: P.originCommit(originSecret, originBlinding), originType: 1,
    originSalt, originBlinding, originSecret, index: null,
  };
  note.commitment = amount == null ? null : commitmentOf(note);
  return note;
}

function buildTradeInput({ note, tree, amountX, assetOutId, tokenOut, channelId, extraData, minAmountOut, changeSecrets, outSecrets }) {
  amountX = BigInt(amountX); assetOutId = BigInt(assetOutId);
  channelId = BigInt(channelId); minAmountOut = BigInt(minAmountOut);
  if (amountX <= 0n || amountX > note.amount) throw new Error("amountX out of range");
  const routeHash = routeHashOf(extraData);
  const oSecret = originSecretOf(note);
  const cs = changeSecrets ?? createNoteSecrets();
  const os = outSecrets ?? createNoteSecrets();
  const changeNote = freshNote({ assetId: note.assetId, token: note.token, amount: note.amount - amountX, secrets: cs, originSecret: oSecret, originSalt: note.originSalt });
  const outNote = freshNote({ assetId: assetOutId, token: tokenOut ?? null, amount: null, secrets: os, originSecret: oSecret, originSalt: note.originSalt });
  const { pathElements, pathIndices, root } = tree.path(note.index);
  const outOwnerId = P.ownerId(os.ownerSecret);
  const paramsHash = P.tradeParamsHashMulti(assetOutId, minAmountOut, outOwnerId, os.blinding, channelId, routeHash);
  const nullifierHash = nullifierOf(note);
  const input = {
    root: s(root), nullifierHash: s(nullifierHash), assetInId: s(note.assetId), amountX: s(amountX),
    changeCommitment: s(changeNote.commitment), outOriginCommit: s(outNote.origin),
    tradeParamsHash: s(paramsHash), assetOutId: s(assetOutId), channelId: s(channelId), routeHash: s(routeHash),
    ownerSecret: s(note.ownerSecret), inAmount: s(note.amount), inBlinding: s(note.blinding),
    inOrigin: s(note.origin), inOriginType: s(note.originType), originSecretVal: s(oSecret),
    originAux: s(spendOriginAux(note)),
    pathElements: pathElements.map(s), pathIndices: pathIndices.map(s),
    changeOwnerId: s(P.ownerId(cs.ownerSecret)), changeBlinding: s(cs.blinding),
    changeOriginBlinding: s(changeNote.originBlinding),
    outOriginBlinding: s(outNote.originBlinding), minAmountOut: s(minAmountOut),
    outOwnerId: s(outOwnerId), outBlinding: s(os.blinding),
  };
  return {
    input,
    publicSignals: [root, nullifierHash, note.assetId, amountX, changeNote.commitment, outNote.origin, paramsHash, assetOutId, channelId, routeHash],
    changeNote, outNote, outOwnerId, outBlinding: os.blinding, routeHash,
  };
}

function finalizeOutNote(outNote, amountY, index) {
  outNote.amount = BigInt(amountY); outNote.index = index;
  outNote.commitment = commitmentOf(outNote);
  return outNote;
}

function buildWithdrawInput({ note, tree, recipient, amountW, changeSecrets }) {
  amountW = BigInt(amountW);
  if (amountW <= 0n || amountW > note.amount) throw new Error("amountW out of range");
  const recipientBig = BigInt(recipient); // ANY recipient chosen by owner
  const oSecret = originSecretOf(note);
  const changeAmount = note.amount - amountW;
  const cs = changeSecrets ?? createNoteSecrets();
  let changeNote = null; let changeCommitment = 0n;
  if (changeAmount > 0n) {
    changeNote = freshNote({ assetId: note.assetId, token: note.token, amount: changeAmount, secrets: cs, originSecret: oSecret, originSalt: note.originSalt });
    changeCommitment = changeNote.commitment;
  }
  const { pathElements, pathIndices, root } = tree.path(note.index);
  const nullifierHash = nullifierOf(note);
  const input = {
    root: s(root), nullifierHash: s(nullifierHash), recipient: s(recipientBig),
    amountW: s(amountW), changeCommitment: s(changeCommitment), assetId: s(note.assetId),
    ownerSecret: s(note.ownerSecret), inAmount: s(note.amount), inBlinding: s(note.blinding),
    inOrigin: s(note.origin), inOriginType: s(note.originType),
    originSecretVal: s(oSecret), originAux: s(spendOriginAux(note)),
    pathElements: pathElements.map(s), pathIndices: pathIndices.map(s),
    changeOwnerId: s(P.ownerId(cs.ownerSecret)), changeBlinding: s(cs.blinding),
    changeOriginBlinding: s(changeNote ? changeNote.originBlinding : randomField()),
  };
  return { input, publicSignals: [root, nullifierHash, recipientBig, amountW, changeCommitment, note.assetId], changeNote };
}

function rewardNoteTemplate({ outNote, amount, index }) {
  const note = {
    assetId: 0n, token: null, amount: BigInt(amount),
    ownerSecret: outNote.ownerSecret, blinding: P.rewardBlinding(outNote.blinding, 2),
    origin: outNote.origin, originType: 1, originSalt: outNote.originSalt,
    originBlinding: outNote.originBlinding, originSecret: outNote.originSecret, index,
  };
  note.commitment = commitmentOf(note);
  return note;
}

// Native prover (rapidsnark) when RAPIDSNARK_BIN points at the binary:
// witness via snarkjs WASM (~0.4s), Groth16 prove in C++/asm instead of
// snarkjs JS/WASM (~12s/chunk on the 1-core server). Witness contains
// note secrets: keep it on tmpfs (/dev/shm), mode 0600, delete after.
// Any failure falls back to snarkjs fullProve so a broken binary can
// never block trades.
async function proveRapidsnark(bin, c, input) {
  const snarkjs = require("snarkjs");
  const fs = require("fs");
  const os = require("os");
  const { execFile } = require("child_process");
  const dir = fs.mkdtempSync(require("path").join(
    fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir(), "unnamed-prove-"));
  try {
    const wtns = require("path").join(dir, "witness.wtns");
    await snarkjs.wtns.calculate(input, c.wasm, wtns);
    const proofFile = require("path").join(dir, "proof.json");
    const publicFile = require("path").join(dir, "public.json");
    await new Promise((resolve, reject) => {
      execFile(bin, [c.zkey, wtns, proofFile, publicFile],
        { timeout: 120000 }, (e, stdout, stderr) =>
          e ? reject(new Error("rapidsnark: " + (stderr || e.message))) : resolve());
    });
    const proof = JSON.parse(fs.readFileSync(proofFile, "utf8"));
    // rapidsnark proof.json omits the curve field; without it snarkjs
    // exportSolidityCallData formats as BN128 and calldata conversion
    // crashes (2026-12-23 sell failures). Our circuits are BLS12-381.
    if (!proof.curve) proof.curve = "bls12381";
    const publicSignals = JSON.parse(fs.readFileSync(publicFile, "utf8"));
    return { proof, publicSignals: publicSignals.map(BigInt) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function prove(circuitName, input) {
  const snarkjs = require("snarkjs");
  const c = CIRCUITS[circuitName];
  if (!c) throw new Error("unknown circuit " + circuitName);
  const bin = process.env.RAPIDSNARK_BIN;
  if (bin) {
    try { return await proveRapidsnark(bin, c, input); }
    catch (e) { console.error("[prove] rapidsnark failed, snarkjs fallback:", e.message); }
  }
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, c.wasm, c.zkey);
  return { proof, publicSignals: publicSignals.map(BigInt) };
}
const proveTrade = (input) => prove("spendMulti", input);
const proveWithdraw = (input) => prove("withdrawMulti", input);

async function proofToCalldata(proof, publicSignals) {
  const snarkjs = require("snarkjs");
  const raw = await snarkjs.groth16.exportSolidityCallData(proof, publicSignals.map(String));
  const parts = JSON.parse("[" + raw + "]");
  const [pA, pB, pC, pub] = parts;
  const proof16 = [...pA, ...pB, ...pC].flat(Infinity).map(BigInt);
  if (proof16.length !== 16) throw new Error("proof calldata malformed: " + proof16.length);
  return { proof16, publicSignals: pub.map(BigInt) };
}

function serializeNote(note) {
  const out = {};
  for (const [k, v] of Object.entries(note)) out[k] = typeof v === "bigint" ? v.toString() : v;
  return out;
}
function deserializeNote(obj) {
  const note = { ...obj };
  for (const k of ["assetId", "amount", "ownerSecret", "blinding", "origin", "originSalt", "originBlinding", "originSecret", "commitment"]) {
    if (note[k] != null) note[k] = BigInt(note[k]);
  }
  return note;
}

module.exports = {
  DEPTH, CIRCUITS, ZEROS,
  randomField, createNoteSecrets, commitmentOf, nullifierOf, routeHashOf,
  makeDepositNote, originSecretOf, MerkleTree,
  buildTradeInput, finalizeOutNote, buildWithdrawInput, rewardNoteTemplate,
  prove, proveTrade, proveWithdraw, proofToCalldata,
  serializeNote, deserializeNote,
};
