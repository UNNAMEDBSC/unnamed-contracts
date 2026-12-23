// Acceptance B 2026-12-20: BSC testnet (97) full flow on ShieldRouter
// 0x7a1a2d98CABF469A9304cfF76FF8789EE4742dCA via remote relayer.
// deposit (free, full) -> buy MTAX ch101 (1% fee, 50/10/40 buckets)
// -> sell half -> withdraw sell proceeds to a FRESH address (not the
// depositor; recipient bound in proof, tamper checked via eth_call).
// Note secrets + fresh recipient key saved 0600 after every step.
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { ethers } = require("ethers");
const snarkjs = require("snarkjs");

const ctx = { console, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(
  fs.readFileSync((process.env.SHIELD_CORE_PATH || path.join(__dirname, "..", "shield-core.js")), "utf8"),
  ctx
);
const U = ctx.UnnamedShield;

const ROUTER = "0x7a1a2d98CABF469A9304cfF76FF8789EE4742dCA";
const TOKEN = "0x0Bd65B560c5616f302635a4868FfceF3657f4848"; // MTAX mock
const MOCK_ROUTER = "0xf5E8d5b01c747a4029e9937E7aE4Bb79aC7d1fe2";
const WBNB = "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd";
const RPC = "https://bsc-testnet-rpc.publicnode.com";
const RELAYER = process.env.RELAYER_URL || "http://127.0.0.1:8790";
const NOTES_FILE = path.join(__dirname, "..", "acceptance-notes-20261220.json");
const DEPOSIT = ethers.parseEther("0.000045");
const BUY_X = ethers.parseEther("0.00002");

const ABI = [
  "function deposit(uint256 ownerId, uint256 blinding) payable returns (uint256)",
  "function trade(uint256[16] proof, uint256[10] publicSignals, address token, uint256 minAmountOut, uint256 outOwnerId, uint256 outBlinding, bytes extraData) returns (uint256)",
  "function withdraw(uint256[16] proof, uint256[6] publicSignals, address token, address recipient, uint256 amountW)",
  "function nextIndex() view returns (uint256)",
  "function currentRoot() view returns (uint256)",
  "function channels(uint256) view returns (address,uint8,bool)",
  "function feeBucketBuyback() view returns (uint256)",
  "function feeBucketRelayer() view returns (uint256)",
  "function feeBucketDev() view returns (uint256)",
  "event Deposit(uint256 indexed index, uint256 commitment, uint256 amount, address indexed depositor)",
  "event NoteMinted(uint256 indexed index, uint256 commitment)",
  "event Trade(uint256 indexed channelId, address indexed token, bool isBuy, uint256 amountX, uint256 amountY, uint256 fee)",
  "event FeeSplit(uint8 source, uint256 fee, uint256 buyback, uint256 relayer, uint256 dev)",
  "event Withdraw(address indexed recipient, uint256 amountW, uint256 fee)",
];
const BUILD = path.join(__dirname, "..", "circuits", "build");
const CIRCUITS = {
  trade: { wasm: path.join(BUILD, "spend_split_multi.wasm"), zkey: path.join(BUILD, "spend_multi_groth16_final.zkey") },
  withdraw: { wasm: path.join(BUILD, "withdraw_multi.wasm"), zkey: path.join(BUILD, "withdraw_multi_groth16_final.zkey") },
};

function loadKey() {
  const env = fs.readFileSync(path.join(__dirname, "..", ".env.testnet"), "utf8");
  return env.match(/^PRIVATE_KEY=(.+)$/m)[1].trim();
}
async function prove(kind, input) {
  const c = CIRCUITS[kind];
  const t0 = Date.now();
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, c.wasm, c.zkey);
  const raw = await snarkjs.groth16.exportSolidityCallData(proof, publicSignals);
  const parts = JSON.parse("[" + raw + "]");
  return { proof16: [...parts[0], ...parts[1], ...parts[2]], publicSignals: parts[3], proveMs: Date.now() - t0 };
}
const eventsOf = (c, rc) => rc.logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
const assert = (cond, msg) => { if (!cond) throw new Error("ASSERT: " + msg); console.log("  ok:", msg); };
const J = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v)));

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC, 97, { staticNetwork: true });
  const wallet = new ethers.Wallet(loadKey(), provider);
  const router = new ethers.Contract(ROUTER, ABI, wallet);
  const fresh = ethers.Wallet.createRandom(); // withdraw recipient, never funded
  const state = { startedAt: new Date().toISOString(), router: ROUTER, depositor: wallet.address,
    freshRecipient: fresh.address, freshRecipientKey: fresh.privateKey, notes: {}, steps: {} };
  const save = () => { fs.writeFileSync(NOTES_FILE, JSON.stringify(J(state), null, 2), { mode: 0o600 }); fs.chmodSync(NOTES_FILE, 0o600); };
  save();
  console.log("depositor", wallet.address, "bal", ethers.formatEther(await provider.getBalance(wallet.address)));
  console.log("freshRecipient", fresh.address, "bal", ethers.formatEther(await provider.getBalance(fresh.address)));
  const health = await (await fetch(`${RELAYER}/health`)).json();
  console.log("relayer health", JSON.stringify(health));
  assert(health.ok && health.chainId === 97, "relayer ok chain97");
  const ch101 = await router.channels(101);
  assert(ch101[2], "channel 101 enabled adapter " + ch101[0]);

  const buckets = async () => ({
    buyback: await router.feeBucketBuyback(),
    relayer: await router.feeBucketRelayer(),
    dev: await router.feeBucketDev(),
  });
  const checkSplit = async (before, fee, label, receipt) => {
    // FeeSplit event is authoritative per-tx (bucket deltas race with
    // other concurrent testnet users of the same router).
    const ev = receipt ? eventsOf(router, receipt).find((e) => e.name === "FeeSplit") : null;
    const after = await buckets();
    const d = ev ? { buyback: BigInt(ev.args.buyback), relayer: BigInt(ev.args.relayer), dev: BigInt(ev.args.dev) }
      : { buyback: after.buyback - before.buyback, relayer: after.relayer - before.relayer, dev: after.dev - before.dev };
    const expDev = (fee * 4000n) / 10000n, expRel = (fee * 1000n) / 10000n, expBuy = fee - expDev - expRel;
    console.log(`${label} fee=${fee} split buyback=${d.buyback} relayer=${d.relayer} dev/ops=${d.dev}`);
    assert(d.buyback === expBuy && d.relayer === expRel && d.dev === expDev, `${label} split 50/10/40 exact to wei`);
    return d;
  };
  const submitViaRelayer = async (kind, payload) => {
    const r = await fetch(`${RELAYER}/relay/${kind}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ routerAddress: ROUTER, ...payload }),
    });
    const j = await r.json();
    if (!r.ok || !j.txHash) throw new Error("relayer: " + JSON.stringify(j));
    return j;
  };
  const txInfo = async (hash) => {
    const tx = await provider.getTransaction(hash);
    const rc = await provider.getTransactionReceipt(hash);
    return { hash, block: rc.blockNumber, gasUsed: rc.gasUsed.toString(),
      gasPriceGwei: ethers.formatUnits(tx.gasPrice, "gwei"),
      gasCostTbnb: ethers.formatEther(rc.gasUsed * tx.gasPrice), from: tx.from, status: rc.status };
  };
  const fetchLeaves = async () => {
    const head = await provider.getBlockNumber();
    const iface = router.interface;
    const logs = [];
    for (let from = 149414932; from <= head; from += 9000) {
      logs.push(...await provider.getLogs({
        address: ROUTER,
        topics: [[iface.getEvent("Deposit").topicHash, iface.getEvent("NoteMinted").topicHash]],
        fromBlock: from, toBlock: Math.min(head, from + 8999),
      }));
    }
    const byIndex = new Map();
    for (const l of logs) { const p = iface.parseLog(l); byIndex.set(Number(p.args.index), BigInt(p.args.commitment)); }
    const leaves = [];
    for (let i = 0; i < byIndex.size; i++) leaves.push(byIndex.get(i));
    return leaves;
  };
  const freshTree = async () => {
    const leaves = await fetchLeaves();
    const tree = new U.ShieldMerkleTree(leaves);
    assert(tree.root() === (await router.currentRoot()), `tree root matches chain (${leaves.length} leaves)`);
    return tree;
  };

  // 1) Deposit (free, full amount) direct at 0.05 gwei to save testnet gas
  const depNote = U.makeDepositNote({ routerAddress: ROUTER, depositor: wallet.address,
    amountWei: DEPOSIT, originSalt: U.randomField() });
  state.notes.depositNote = depNote; save();
  const balBeforeDep = await provider.getBalance(wallet.address);
  const depTx = await router.deposit(U.ownerId(BigInt(depNote.ownerSecret)), BigInt(depNote.blinding),
    { value: DEPOSIT, gasPrice: ethers.parseUnits("0.05", "gwei"), gasLimit: 1200000 });
  console.log("deposit tx sent", depTx.hash);
  const depRc = await depTx.wait();
  const depEv = eventsOf(router, depRc).find((e) => e.name === "Deposit");
  depNote.index = Number(depEv.args.index); depNote.status = "unspent";
  state.notes.depositNote = depNote;
  assert(BigInt(depEv.args.amount) === DEPOSIT, `deposit note = full ${DEPOSIT} wei, zero fee`);
  state.steps.deposit = { ...(await txInfo(depTx.hash)), amountWei: DEPOSIT.toString(), noteIndex: depNote.index, feeWei: "0" };
  save(); console.log("deposit", JSON.stringify(state.steps.deposit));

  // 2) Buy MTAX via relayer, channel 101
  const mock = new ethers.Contract(MOCK_ROUTER, ["function getAmountsOut(uint256,address[]) view returns (uint256[])"], provider);
  const feeBuy = BUY_X / 100n;
  const quoted = (await mock.getAmountsOut(BUY_X - feeBuy, [WBNB, TOKEN]))[1];
  const minOutBuy = (quoted * 85n) / 100n;
  console.log("MTAX quote gross", ethers.formatEther(quoted), "minOut(85%)", ethers.formatEther(minOutBuy));
  let tree = await freshTree();
  const routeHash = BigInt(ethers.keccak256("0x")) % U.FIELD_R;
  const built = U.buildTradeInput({ note: depNote, tree, amountX: BUY_X, tokenOut: TOKEN,
    tokenOutSymbol: "MTAX", tokenOutDecimals: 18, channelId: 101n, routeHash, minAmountOut: minOutBuy });
  state.notes.buyChangeTemplate = built.changeNote; state.notes.buyOutTemplate = built.outTemplate; save();
  const p1 = await prove("trade", built.input);
  console.log("buy proveMs", p1.proveMs);
  const bucketsBeforeBuy = await buckets();
  const buyRes = await submitViaRelayer("trade", { proof: p1.proof16, publicSignals: p1.publicSignals,
    token: TOKEN, minAmountOut: minOutBuy.toString(), outOwnerId: built.outOwnerId.toString(),
    outBlinding: built.outBlinding.toString(), extraData: "0x" });
  const buyRc = await provider.getTransactionReceipt(buyRes.txHash);
  const buyEvs = eventsOf(router, buyRc);
  const tradeEv = buyEvs.find((e) => e.name === "Trade");
  const minted = buyEvs.filter((e) => e.name === "NoteMinted");
  assert(tradeEv && minted.length === 2, "buy Trade + 2 NoteMinted");
  assert(BigInt(tradeEv.args.fee) === feeBuy, "buy fee = 1% of BNB in");
  assert(BigInt(tradeEv.args.amountX) === BUY_X, "buy amountX exact");
  const changeNote = { ...built.changeNote, index: Number(minted[0].args.index), status: "unspent" };
  const posNote = U.finalizeOutNote(built.outTemplate, BigInt(tradeEv.args.amountY), Number(minted[1].args.index));
  state.notes.changeNote = changeNote; state.notes.posNote = posNote;
  const splitBuy = await checkSplit(bucketsBeforeBuy, feeBuy, "buy", buyRc);
  state.steps.buy = { ...(await txInfo(buyRes.txHash)), proveMs: p1.proveMs, channelId: 101,
    amountXWei: BUY_X.toString(), feeWei: feeBuy.toString(), split: J(splitBuy),
    amountYMTAX: ethers.formatEther(BigInt(tradeEv.args.amountY)), amountYWei: tradeEv.args.amountY.toString(),
    quotedGrossMTAX: ethers.formatEther(quoted), changeNoteWei: changeNote.amount.toString(),
    changeIndex: changeNote.index, posIndex: posNote.index };
  save(); console.log("buy", JSON.stringify(state.steps.buy));

  // 3) Sell half the MTAX position via relayer
  const sellAmt = BigInt(posNote.amount) / 2n;
  const sellQuote = (await mock.getAmountsOut(sellAmt, [TOKEN, WBNB]))[1];
  const minOutSell = (sellQuote * 85n) / 100n;
  console.log("sell", ethers.formatEther(sellAmt), "MTAX quote gross BNB", ethers.formatEther(sellQuote));
  tree = await freshTree();
  const built2 = U.buildTradeInput({ note: posNote, tree, amountX: sellAmt, tokenOut: null,
    channelId: 101n, routeHash, minAmountOut: minOutSell });
  state.notes.sellChangeTemplate = built2.changeNote; state.notes.sellOutTemplate = built2.outTemplate; save();
  const p2 = await prove("trade", built2.input);
  console.log("sell proveMs", p2.proveMs);
  const bucketsBeforeSell = await buckets();
  const sellRes = await submitViaRelayer("trade", { proof: p2.proof16, publicSignals: p2.publicSignals,
    token: TOKEN, minAmountOut: minOutSell.toString(), outOwnerId: built2.outOwnerId.toString(),
    outBlinding: built2.outBlinding.toString(), extraData: "0x" });
  const sellRc = await provider.getTransactionReceipt(sellRes.txHash);
  const sellEvs = eventsOf(router, sellRc);
  const sellEv = sellEvs.find((e) => e.name === "Trade");
  const sellMinted = sellEvs.filter((e) => e.name === "NoteMinted");
  const sellFee = BigInt(sellEv.args.fee);
  const bnbNote = U.finalizeOutNote(built2.outTemplate, BigInt(sellEv.args.amountY), Number(sellMinted[1].args.index));
  const posChange = { ...built2.changeNote, index: Number(sellMinted[0].args.index), status: "unspent" };
  state.notes.bnbNote = bnbNote; state.notes.posChangeNote = posChange;
  const splitSell = await checkSplit(bucketsBeforeSell, sellFee, "sell", sellRc);
  assert(BigInt(bnbNote.amount) > 0n, "sell produced shielded BNB note");
  state.steps.sell = { ...(await txInfo(sellRes.txHash)), proveMs: p2.proveMs, channelId: 101,
    amountXMTAX: ethers.formatEther(sellAmt), feeWei: sellFee.toString(), split: J(splitSell),
    amountYWei: sellEv.args.amountY.toString(), amountYTbnb: ethers.formatEther(BigInt(sellEv.args.amountY)),
    quotedGrossTbnb: ethers.formatEther(sellQuote), bnbNoteIndex: bnbNote.index, posChangeIndex: posChange.index };
  save(); console.log("sell", JSON.stringify(state.steps.sell));

  // 4) Withdraw sell proceeds to FRESH address (not depositor)
  const amountW = BigInt(bnbNote.amount);
  tree = await freshTree();
  const built3 = U.buildWithdrawInput({ note: bnbNote, tree, recipient: fresh.address, amountW });
  const p3 = await prove("withdraw", built3.input);
  console.log("withdraw proveMs", p3.proveMs, "publicSignals", p3.publicSignals.join(","));
  // recipient binding negative test via eth_call (free): tampered recipient must revert
  const proof16 = p3.proof16.map(BigInt), signals = p3.publicSignals.map(BigInt);
  let tamperReverted = false, tamperMsg = "";
  try {
    await router.withdraw.staticCall(proof16, signals, ethers.ZeroAddress, wallet.address, amountW);
  } catch (e) { tamperReverted = true; tamperMsg = (e.shortMessage || e.message || "").slice(0, 200); }
  console.log("tampered-recipient staticCall reverted:", tamperReverted, tamperMsg);
  assert(tamperReverted, "withdraw proof binds recipient (tamper reverts)");
  await router.withdraw.staticCall(proof16, signals, ethers.ZeroAddress, fresh.address, amountW);
  console.log("  ok: correct-recipient staticCall succeeds");
  const freshBefore = await provider.getBalance(fresh.address);
  const wdRes = await submitViaRelayer("withdraw", { proof: p3.proof16, publicSignals: p3.publicSignals,
    token: ethers.ZeroAddress, recipient: fresh.address, amountW: amountW.toString() });
  const wdRc = await provider.getTransactionReceipt(wdRes.txHash);
  assert(wdRc.status === 1, "withdraw tx success");
  const wdEv = eventsOf(router, wdRc).find((e) => e.name === "Withdraw");
  const freshAfter = await provider.getBalance(fresh.address);
  console.log("fresh bal before", freshBefore.toString(), "after", freshAfter.toString(), "delta", (freshAfter - freshBefore).toString());
  assert(freshAfter - freshBefore === amountW, "fresh recipient received exact amountW, zero withdraw fee");
  assert(wdEv && BigInt(wdEv.args.fee) === 0n && wdEv.args.recipient === fresh.address, "Withdraw event recipient=fresh fee=0");
  state.steps.withdraw = { ...(await txInfo(wdRes.txHash)), proveMs: p3.proveMs,
    recipient: fresh.address, amountWWei: amountW.toString(), amountWTbnb: ethers.formatEther(amountW),
    feeWei: "0", freshBalBefore: freshBefore.toString(), freshBalAfter: freshAfter.toString(),
    tamperStaticCallReverted: true };
  state.walletBalAfter = ethers.formatEther(await provider.getBalance(wallet.address));
  state.bucketsAfter = J(await buckets());
  save();
  console.log("withdraw", JSON.stringify(state.steps.withdraw));
  console.log("wallet bal after", state.walletBalAfter, "bucketsAfter", JSON.stringify(state.bucketsAfter));
  console.log("ACCEPTANCE MAIN FLOW PASS");
})().catch((e) => { console.error("ACCEPTANCE FAIL", e); process.exit(1); });
