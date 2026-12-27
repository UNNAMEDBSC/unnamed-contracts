// UNNAMED BuybackVault keeper. Run every 30 min on the server (cron).
// Flow: vault BNB -> depositToPool (batch <=0.01) -> ZK privacy buy UNN
// via relayer -> ZK withdraw UNN to DEAD -> recordBurn attestation.
// Env: KEEPER_PRIVATE_KEY (server relayer account), VAULT_NOTE_SECRET_FILE,
//      VAULT_STATE_FILE (0600), RPC_URL optional. --check = read-only.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("./note-multi");
const P = require("./poseidon2");

const VAULT = "0xE3eF3Bc9598c28ea4b6DC775B462A17303105098"; // v2 owner-withdrawable; v1 0x5317...CC56 deprecated, never trigger
const ROUTER = "0x26C032BDa064b5a96b21bd3dB29266119adFB253";
const UNN = "0x3bd96570693f73d3e19a14a42f1a0763d6787777";
const DEAD = "0x000000000000000000000000000000000000dEaD";
const RELAY = process.env.RELAY_BASE || "https://relay.unnamed.meme";
const STATE_PATH = process.env.VAULT_STATE_FILE || path.join(__dirname, "..", "..", "mainnet-prep", "buyback-vault-state.json");
const SECRET_PATH = process.env.VAULT_NOTE_SECRET_FILE || path.join(__dirname, "..", "..", "mainnet-prep", "buyback-vault-note-secret.json");
const CHECK = process.argv.includes("--check");

const VAULT_ABI = [
  "function available() view returns(uint256)", "function minBatch() view returns(uint256)",
  "function maxBatch() view returns(uint256)", "function nextDepositAt() view returns(uint256)",
  "function paused() view returns(bool)", "function keeper() view returns(address)",
  "function depositToPool(uint256,uint256) returns(uint256)",
  "function recordBurn(uint256,uint256,uint256,bytes32,bytes32)",
  "event DepositedToPool(uint256 indexed batchId,uint256 amount,uint256 commitment,uint256 blinding,address indexed caller)",
];
const ROUTER_ABI = [
  "event Deposit(uint256 indexed index,uint256 commitment,uint256 amount,address indexed depositor)",
  "event NoteMinted(uint256 indexed index,uint256 commitment)",
  "event Trade(uint256 indexed channelId,address indexed token,bool isBuy,uint256 amountX,uint256 amountY,uint256 fee)",
];

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, "utf8")); } catch { return { batches: [] }; }
}
function saveState(s) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.chmodSync(STATE_PATH, 0o600);
}
async function syncTree() {
  const r = await fetch(`${RELAY}/v1/notes/leaves?limit=100000`);
  if (!r.ok) throw new Error("leaves http " + r.status);
  const d = await r.json();
  return new N.MerkleTree(d.leaves.map(BigInt));
}
async function quote(amountWei) {
  const url = `${RELAY}/v1/quote?token=${UNN}&side=buy&amountInWei=${amountWei}&slippageBps=500`;
  const r = await fetch(url);
  if (!r.ok) throw new Error("quote http " + r.status);
  return r.json();
}
async function relayPost(kind, body) {
  const r = await fetch(`${RELAY}/relay/${kind}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ routerAddress: ROUTER, ...body }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.txHash) throw new Error(`relay ${kind} failed: ${d.error || r.status}`);
  return d.txHash;
}
const sArr = (a) => a.map((x) => BigInt(x).toString());

async function main() {
  const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || "https://bsc-dataseed.bnbchain.org", 56, { staticNetwork: true });
  const vaultRO = new ethers.Contract(VAULT, VAULT_ABI, provider);
  const [avail, minB, maxB, nextAt, paused, keeper] = await Promise.all([
    vaultRO.available(), vaultRO.minBatch(), vaultRO.maxBatch(), vaultRO.nextDepositAt(), vaultRO.paused(), vaultRO.keeper(),
  ]);
  console.log(`vault ${VAULT} available=${ethers.formatEther(avail)} BNB min=${ethers.formatEther(minB)} max=${ethers.formatEther(maxB)} paused=${paused} keeper=${keeper} nextDepositAt=${nextAt}`);
  const state = loadState();
  const pending = state.batches.filter((b) => b.stage !== "done" && b.stage !== "bought-lost");
  console.log(`batches total=${state.batches.length} pending=${pending.length}`);
  if (CHECK) { console.log("check only, no action"); return; }
  if (!process.env.KEEPER_PRIVATE_KEY) throw new Error("KEEPER_PRIVATE_KEY not set (server env)");
  const wallet = new ethers.Wallet(process.env.KEEPER_PRIVATE_KEY, provider);
  if (wallet.address.toLowerCase() !== keeper.toLowerCase()) throw new Error("keeper key mismatch");
  const secret = BigInt(JSON.parse(fs.readFileSync(SECRET_PATH, "utf8")).ownerSecret);
  const vault = vaultRO.connect(wallet);
  const router = new ethers.Contract(ROUTER, ROUTER_ABI, provider);

  // 1) deposit one batch if due
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (!paused && avail >= minB && now >= nextAt && !pending.length) {
    const amount = avail < maxB ? avail : maxB;
    const blinding = N.randomField(), originSalt = N.randomField();
    const batch = { stage: "depositing", amountWei: amount.toString(), blinding: blinding.toString(), originSalt: originSalt.toString(), at: new Date().toISOString() };
    state.batches.push(batch); saveState(state); // persist secrets BEFORE sending
    const tx = await vault.depositToPool(amount, blinding, { gasLimit: 1300000 });
    const rc = await tx.wait();
    for (const log of rc.logs) {
      try {
        const p = vault.interface.parseLog(log);
        if (p && p.name === "DepositedToPool") { batch.batchId = Number(p.args.batchId); batch.commitment = p.args.commitment.toString(); }
      } catch {}
      try {
        const rp = router.interface.parseLog(log);
        if (rp && (rp.name === "Deposit" || rp.name === "NoteMinted")) batch.noteIndex = Number(rp.args.index);
      } catch {}
    }
    batch.stage = "deposited"; batch.depositTx = rc.hash; saveState(state);
    console.log(`deposited batch ${batch.batchId} ${ethers.formatEther(amount)} BNB tx=${rc.hash}`);
  }

  // 2) privacy-buy UNN + withdraw to DEAD for the oldest pending batch
  const batch = state.batches.find((b) => b.stage === "deposited" || b.stage === "bought");
  if (!batch) { console.log("nothing to buy/burn this run"); return; }
  if (batch.stage === "deposited") {
    const amount = BigInt(batch.amountWei);
    const q = await quote(amount.toString());
    const minOut = (BigInt(q.estimatedOutWei) * 95n) / 100n; // 5% slippage floor
    const note = N.makeDepositNote({
      depositor: VAULT, amount, ownerSecret: secret,
      blinding: BigInt(batch.blinding), originSalt: BigInt(batch.originSalt),
    });
    if (note.commitment.toString() !== batch.commitment) throw new Error("note commitment mismatch, abort");
    const tree = await syncTree();
    if (batch.noteIndex == null) {
      const idx = tree.leaves.findIndex((l) => l.toString() === batch.commitment);
      if (idx < 0) throw new Error("commitment not in leaves yet, retry next run");
      batch.noteIndex = idx; saveState(state);
      console.log(`recovered noteIndex=${idx} from leaves`);
    }
    note.index = batch.noteIndex;
    const built = N.buildTradeInput({
      note, tree, amountX: amount, assetOutId: P.assetIdOf(UNN), tokenOut: UNN,
      channelId: q.channelId, extraData: q.extraData || "0x", minAmountOut: minOut,
    });
    const { proof, publicSignals } = await N.proveTrade(built.input);
    const { proof16 } = await N.proofToCalldata(proof, publicSignals);
    // Persist output-note secrets BEFORE broadcasting: losing them after
    // the trade lands makes the bought UNN note unspendable.
    batch.pendingOutNote = N.serializeNote(built.outNote);
    batch.pendingChangeNote = N.serializeNote(built.changeNote);
    saveState(state);
    const txHash = await relayPost("trade", {
      proof: sArr(proof16), publicSignals: sArr(publicSignals), token: UNN,
      minAmountOut: minOut.toString(), outOwnerId: built.outOwnerId.toString(),
      outBlinding: built.outBlinding.toString(), extraData: q.extraData || "0x",
    });
    const rc = await provider.waitForTransaction(txHash);
    let amountY = null; const minted = [];
    for (const log of rc.logs) {
      try {
        const p = router.interface.parseLog(log);
        if (p && p.name === "Trade") amountY = p.args.amountY;
        if (p && p.name === "NoteMinted") minted.push(Number(p.args.index));
      } catch {}
    }
    if (amountY == null) throw new Error("no Trade event in " + txHash);
    N.finalizeOutNote(built.outNote, amountY, minted[minted.length - 1]);
    batch.outNote = N.serializeNote(built.outNote);
    batch.unnBought = amountY.toString(); batch.tradeTx = txHash; batch.stage = "bought";
    saveState(state);
    console.log(`privacy-bought ${ethers.formatEther(amountY)} UNN tx=${txHash}`);
  }
  if (batch.stage === "bought") {
    const note = N.deserializeNote(batch.outNote);
    const tree = await syncTree();
    const built = N.buildWithdrawInput({ note, tree, recipient: DEAD, amountW: note.amount });
    const { proof, publicSignals } = await N.proveWithdraw(built.input);
    const { proof16 } = await N.proofToCalldata(proof, publicSignals);
    const txHash = await relayPost("withdraw", {
      proof: sArr(proof16), publicSignals: sArr(publicSignals), token: UNN,
      recipient: DEAD, amountW: note.amount.toString(),
    });
    await provider.waitForTransaction(txHash);
    batch.withdrawTx = txHash; batch.stage = "done"; saveState(state);
    console.log(`burned ${ethers.formatEther(note.amount)} UNN to DEAD tx=${txHash}`);
    try {
      const tx = await vault.recordBurn(batch.batchId || 0, BigInt(batch.amountWei), note.amount, batch.tradeTx, txHash);
      await tx.wait();
      console.log("recordBurn attested");
    } catch (e) { console.error("recordBurn failed (burn itself done):", e.shortMessage || e.message); }
  }
}
main().catch((e) => { console.error("keeper FAILED:", e.shortMessage || e.message); process.exit(1); });
