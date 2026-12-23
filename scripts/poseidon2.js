// Poseidon2 over BLS12-381 scalar field, parameters parsed from
// @taceo/circom-lib poseidon2_constants_bls12_381.circom (HorizenLabs
// reference parameters, same as Rust poseidon2 crate).
const fs = require("fs");
const path = require("path");

const R = 52435875175126190479447740508185965837690552500527637822603658699938581184513n;
const mod = (x) => ((x % R) + R) % R;

function parseConstants() {
  const file = path.join(__dirname, "..", "node_modules", "@taceo", "circom-lib", "circuits", "poseidon2_constants_bls12_381.circom");
  const src = fs.readFileSync(file, "utf8");
  const funcs = {};
  const fnRe = /function (load\w+Bls12381)\(t\) \{([\s\S]*?)\n\}/g;
  let m;
  while ((m = fnRe.exec(src)) !== null) {
    const [, name, body] = m;
    const branches = {};
    const brRe = /(?:if|else if) \(t == (\d+)\) \{([\s\S]*?)(?=\} else if|\} else \{|$)/g;
    let b;
    while ((b = brRe.exec(body)) !== null) {
      const nums = [...b[2].matchAll(/0x[0-9a-fA-F]+/g)].map((x) => BigInt(x[0]));
      branches[Number(b[1])] = nums;
    }
    funcs[name] = branches;
  }
  return funcs;
}

const C = parseConstants();
const partialRounds = (t) => (t <= 4 ? 56 : 57);

function params(t) {
  const rc1 = C.loadRcFull1Bls12381[t];
  const rcp = C.loadRcPartialBls12381[t];
  const rc2 = C.loadRcFull2Bls12381[t];
  const diag = t >= 4 ? C.loadDiagBls12381[t] : null;
  if (!rc1 || !rcp || !rc2) throw new Error("no params t=" + t);
  if (rc1.length !== 4 * t || rc2.length !== 4 * t) throw new Error("rcFull len t=" + t);
  if (rcp.length !== partialRounds(t)) throw new Error("rcPartial len t=" + t + " got " + rcp.length);
  return { rc1, rcp, rc2, diag };
}

const sbox = (x) => { const x2 = mod(x * x); const x4 = mod(x2 * x2); return mod(x4 * x); };

function extMatMul(s) {
  const t = s.length;
  if (t === 2) { const sum = mod(s[0] + s[1]); return [mod(s[0] + sum), mod(s[1] + sum)]; }
  if (t === 3) { const sum = mod(s[0] + s[1] + s[2]); return s.map((x) => mod(x + sum)); }
  const m4 = (a) => {
    const t0 = mod(a[0] + a[1]), t1 = mod(a[2] + a[3]);
    const t2 = mod(2n * a[1] + t1), t3 = mod(2n * a[3] + t0);
    const t4 = mod(4n * t1 + t3), t5 = mod(4n * t0 + t2);
    return [mod(t3 + t5), t5, mod(t2 + t4), t4];
  };
  if (t === 4) return m4(s);
  const blocks = [];
  for (let i = 0; i < t / 4; i++) blocks.push(m4(s.slice(4 * i, 4 * i + 4)));
  const out = new Array(t);
  for (let i = 0; i < t / 4; i++)
    for (let j = 0; j < 4; j++) {
      let acc = 0n;
      for (let k = 0; k < t / 4; k++) acc = mod(acc + blocks[k][j]);
      out[4 * i + j] = mod(blocks[i][j] + acc);
    }
  return out;
}

function intMatMul(s, diag) {
  const t = s.length;
  const sum = s.reduce((a, x) => mod(a + x), 0n);
  if (t === 2) return [mod(s[0] + sum), mod(2n * s[1] + sum)];
  if (t === 3) return [mod(s[0] + sum), mod(s[1] + sum), mod(2n * s[2] + sum)];
  return s.map((x, i) => mod(x * diag[i] + sum));
}

function permute(stateIn) {
  const t = stateIn.length;
  const { rc1, rcp, rc2, diag } = params(t);
  let s = extMatMul(stateIn.map(mod));
  for (let r = 0; r < 4; r++) {
    s = s.map((x, i) => sbox(mod(x + rc1[r * t + i])));
    s = extMatMul(s);
  }
  for (let r = 0; r < rcp.length; r++) {
    s[0] = sbox(mod(s[0] + rcp[r]));
    s = intMatMul(s, diag);
  }
  for (let r = 0; r < 4; r++) {
    s = s.map((x, i) => sbox(mod(x + rc2[r * t + i])));
    s = extMatMul(s);
  }
  return s;
}

// Hash construction (Phase 0 spec): state = inputs padded with zeros to
// width t, last slot = input count (length encoding); output = state[0].
// Caller picks t in {3,4,8} with inputs.length < t.
function hash(inputs, t) {
  if (inputs.length >= t) throw new Error("inputs must be < t");
  const state = new Array(t).fill(0n);
  inputs.forEach((x, i) => (state[i] = mod(BigInt(x))));
  state[t - 1] = BigInt(inputs.length);
  return permute(state)[0];
}

// Domain tags
const DOM = { OWNER: 11n, NULLIFIER: 12n, ORIGIN_TAG: 13n, ORIGIN_SECRET: 14n, ORIGIN_COMMIT: 15n, NOTE: 16n, MERKLE: 17n, TRADE_PARAMS: 18n, MINING_TAG: 19n, DIVIDEND_TAG: 21n, REWARD_BLINDING: 22n, CREATOR_TAX_BLINDING: 23n, ASSET_ID: 24n };
const ownerId = (secret) => hash([DOM.OWNER, secret], 3);
const nullifier = (secret, commitment) => hash([DOM.NULLIFIER, secret, commitment], 4);
const originTag = (address) => hash([DOM.ORIGIN_TAG, BigInt(address), 0n], 4);
const originSecret = (tag, salt) => hash([DOM.ORIGIN_SECRET, tag, salt], 4);
const originCommit = (secret, blinding) => hash([DOM.ORIGIN_COMMIT, secret, blinding], 4);
const noteCommitment = (asset, amount, owner, blinding, origin) =>
  hash([DOM.NOTE, asset, amount, owner, blinding, origin], 8);
const merkleHash = (l, r) => hash([DOM.MERKLE, l, r], 4);
const miningTag = (originSecretVal, miningEpoch) => hash([DOM.MINING_TAG, originSecretVal, miningEpoch], 4);
const tradeParamsHash = (assetOut, minAmountOut, outOwnerId, outBlinding) =>
  hash([DOM.TRADE_PARAMS, assetOut, minAmountOut, outOwnerId, outBlinding], 8);
const dividendTag = (originSecretVal, epoch) => hash([DOM.DIVIDEND_TAG, originSecretVal, epoch], 4);
const rewardBlinding = (outBlinding, kind) => hash([DOM.REWARD_BLINDING, outBlinding, BigInt(kind)], 4); // kind 1=mining 2=airdrop
const creatorTaxBlinding = (creatorOwnerId, index) => hash([DOM.CREATOR_TAX_BLINDING, creatorOwnerId, index], 4);

const assetIdOf = (token) => (BigInt(token) === 0n ? 0n : hash([DOM.ASSET_ID, BigInt(token), 0n], 4));
const tradeParamsHashMulti = (assetOutId, minAmountOut, outOwnerId, outBlinding, channelId, routeHash) =>
  hash([DOM.TRADE_PARAMS, assetOutId, minAmountOut, outOwnerId, outBlinding, channelId, routeHash], 8);
module.exports = { R, mod, permute, hash, params, DOM, ownerId, nullifier, originTag, originSecret, originCommit, noteCommitment, merkleHash, tradeParamsHash, miningTag, dividendTag, rewardBlinding, creatorTaxBlinding, assetIdOf, tradeParamsHashMulti };

if (require.main === module) {
  for (const t of [3, 4, 8]) {
    const p = params(t);
    console.log(`t=${t} rcFull1=${p.rc1.length} rcPartial=${p.rcp.length} rcFull2=${p.rc2.length} diag=${p.diag ? p.diag.length : "-"}`);
  }
  console.log("H([1,2],t3) =", hash([1n, 2n], 3).toString());
  console.log("note example =", noteCommitment(1n, 1000n, ownerId(42n), 7n, originTag(0x1234n)).toString());
}
