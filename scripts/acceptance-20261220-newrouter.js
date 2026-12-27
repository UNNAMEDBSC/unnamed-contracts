// Acceptance B supplement: full flow on NEW ShieldRouter
// 0xd7931429Ad66c04B792a3242Def78f410558FB44 (new any-recipient
// withdraw verifier 0x3d1A69130e1069c353a5d7C35d17001CEEEbEd06).
// deposit -> buy MTAX ch101 -> sell half -> withdraw to FRESH address.
// Direct submit at 0.05 gwei (relayer is bound to the old router).
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { ethers } = require("ethers");
const snarkjs = require("snarkjs");
const ctx = { console, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "..", "tg-app", "miniapp", "shield-core.js"), "utf8"), ctx);
const U = ctx.UnnamedShield;
const ROUTER = "0xd7931429Ad66c04B792a3242Def78f410558FB44";
const TOKEN = "0x0Bd65B560c5616f302635a4868FfceF3657f4848";
const MOCK_ROUTER = "0xf5E8d5b01c747a4029e9937E7aE4Bb79aC7d1fe2";
const WBNB = "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd";
const NOTES_FILE = path.join(__dirname, "..", "acceptance-notes-20261220.json");
const GAS = { gasPrice: ethers.parseUnits("0.05", "gwei") };
const ABI = [
  "function deposit(uint256 ownerId, uint256 blinding) payable returns (uint256)",
  "function trade(uint256[16] proof, uint256[10] publicSignals, address token, uint256 minAmountOut, uint256 outOwnerId, uint256 outBlinding, bytes extraData) returns (uint256)",
  "function withdraw(uint256[16] proof, uint256[6] publicSignals, address token, address recipient, uint256 amountW)",
  "function currentRoot() view returns (uint256)",
  "function channels(uint256) view returns (address,uint8,bool)",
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
const loadKey = () => fs.readFileSync(path.join(__dirname, "..", "..", "phase1", ".env.testnet"), "utf8").match(/^PRIVATE_KEY=(.+)$/m)[1].trim();
async function prove(kind, input) {
  const c = CIRCUITS[kind]; const t0 = Date.now();
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, c.wasm, c.zkey);
  const parts = JSON.parse("[" + (await snarkjs.groth16.exportSolidityCallData(proof, publicSignals)) + "]");
  return { proof16: [...parts[0], ...parts[1], ...parts[2]], publicSignals: parts[3], proveMs: Date.now() - t0 };
}
const eventsOf = (c, rc) => rc.logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
const assert = (cond, msg) => { if (!cond) throw new Error("ASSERT: " + msg); console.log("  ok:", msg); };
const J = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v)));

(async () => {
  const provider = new ethers.JsonRpcProvider("https://bsc-testnet-rpc.publicnode.com", 97, { staticNetwork: true });
  const wallet = new ethers.Wallet(loadKey(), provider);
  const router = new ethers.Contract(ROUTER, ABI, wallet);
  const state = JSON.parse(fs.readFileSync(NOTES_FILE, "utf8"));
  const fresh = ethers.Wallet.createRandom();
  state.newRouter = { router: ROUTER, freshRecipient: fresh.address, freshRecipientKey: fresh.privateKey, notes: {}, steps: {} };
  const save = () => { fs.writeFileSync(NOTES_FILE, JSON.stringify(J(state), null, 2), { mode: 0o600 }); fs.chmodSync(NOTES_FILE, 0o600); };
  save();
  console.log("wallet bal", ethers.formatEther(await provider.getBalance(wallet.address)), "fresh", fresh.address);
  const txInfo = async (hash) => {
    const tx = await provider.getTransaction(hash); const rc = await provider.getTransactionReceipt(hash);
    return { hash, block: rc.blockNumber, gasUsed: rc.gasUsed.toString(),
      gasPriceGwei: ethers.formatUnits(tx.gasPrice, "gwei"),
      gasCostTbnb: ethers.formatEther(rc.gasUsed * tx.gasPrice), status: rc.status };
  };
  const splitOf = (rc, label) => {
    const ev = eventsOf(router, rc).find((e) => e.name === "FeeSplit");
    const fee = BigInt(ev.args.fee);
    const expDev = (fee * 4000n) / 10000n, expRel = (fee * 1000n) / 10000n, expBuy = fee - expDev - expRel;
    assert(BigInt(ev.args.buyback) === expBuy && BigInt(ev.args.relayer) === expRel && BigInt(ev.args.dev) === expDev,
      `${label} FeeSplit 50/10/40 exact fee=${fee}`);
    return { fee: fee.toString(), buyback: ev.args.buyback.toString(), relayer: ev.args.relayer.toString(), dev: ev.args.dev.toString() };
  };
  const fetchLeaves = async () => {
    const head = await provider.getBlockNumber(); const iface = router.interface; const logs = [];
    for (let from = head - 20000; from <= head; from += 9000)
      logs.push(...await provider.getLogs({ address: ROUTER,
        topics: [[iface.getEvent("Deposit").topicHash, iface.getEvent("NoteMinted").topicHash]],
        fromBlock: from, toBlock: Math.min(head, from + 8999) }));
    const by = new Map();
    for (const l of logs) { const p = iface.parseLog(l); by.set(Number(p.args.index), BigInt(p.args.commitment)); }
    const leaves = []; for (let i = 0; i < by.size; i++) leaves.push(by.get(i));
    return leaves;
  };
  const freshTree = async () => {
    const leaves = await fetchLeaves(); const tree = new U.ShieldMerkleTree(leaves);
    assert(tree.root() === (await router.currentRoot()), `new router tree root matches (${leaves.length} leaves)`);
    return tree;
  };
  const routeHash = BigInt(ethers.keccak256("0x")) % U.FIELD_R;
  const mock = new ethers.Contract(MOCK_ROUTER, ["function getAmountsOut(uint256,address[]) view returns (uint256[])"], provider);

  // deposit 0.000045 free full
  const DEPOSIT = ethers.parseEther("0.000045"), BUY_X = ethers.parseEther("0.00002");
  const depNote = U.makeDepositNote({ routerAddress: ROUTER, depositor: wallet.address, amountWei: DEPOSIT, originSalt: U.randomField() });
  state.newRouter.notes.depositNote = depNote; save();
  const depTx = await router.deposit(U.ownerId(BigInt(depNote.ownerSecret)), BigInt(depNote.blinding), { value: DEPOSIT, ...GAS, gasLimit: 1200000 });
  const depRc = await depTx.wait();
  const depEv = eventsOf(router, depRc).find((e) => e.name === "Deposit");
  depNote.index = Number(depEv.args.index); depNote.status = "unspent";
  state.newRouter.notes.depositNote = depNote;
  assert(BigInt(depEv.args.amount) === DEPOSIT, "new router deposit full amount zero fee");
  state.newRouter.steps.deposit = { ...(await txInfo(depTx.hash)), amountWei: DEPOSIT.toString(), noteIndex: depNote.index, feeWei: "0" };
  save(); console.log("deposit", JSON.stringify(state.newRouter.steps.deposit));

  // buy MTAX ch101
  const feeBuy = BUY_X / 100n;
  const quoted = (await mock.getAmountsOut(BUY_X - feeBuy, [WBNB, TOKEN]))[1];
  const minOutBuy = (quoted * 85n) / 100n;
  let tree = await freshTree();
  const built = U.buildTradeInput({ note: depNote, tree, amountX: BUY_X, tokenOut: TOKEN,
    tokenOutSymbol: "MTAX", tokenOutDecimals: 18, channelId: 101n, routeHash, minAmountOut: minOutBuy });
  state.newRouter.notes.buyChangeTemplate = built.changeNote; state.newRouter.notes.buyOutTemplate = built.outTemplate; save();
  const p1 = await prove("trade", built.input);
  const buyTx = await router.trade(p1.proof16.map(BigInt), p1.publicSignals.map(BigInt), TOKEN, minOutBuy,
    built.outOwnerId, built.outBlinding, "0x", { ...GAS, gasLimit: 2500000 });
  const buyRc = await provider.getTransactionReceipt(buyTx.hash) || await buyTx.wait();
  const buyEvs = eventsOf(router, buyRc);
  const tradeEv = buyEvs.find((e) => e.name === "Trade");
  const minted = buyEvs.filter((e) => e.name === "NoteMinted");
  assert(BigInt(tradeEv.args.fee) === feeBuy, "new router buy fee 1%");
  const changeNote = { ...built.changeNote, index: Number(minted[0].args.index), status: "unspent" };
  const posNote = U.finalizeOutNote(built.outTemplate, BigInt(tradeEv.args.amountY), Number(minted[1].args.index));
  state.newRouter.notes.changeNote = changeNote; state.newRouter.notes.posNote = posNote;
  state.newRouter.steps.buy = { ...(await txInfo(buyTx.hash)), proveMs: p1.proveMs, channelId: 101,
    amountXWei: BUY_X.toString(), feeWei: feeBuy.toString(), split: splitOf(buyRc, "buy"),
    amountYMTAX: ethers.formatEther(BigInt(tradeEv.args.amountY)), quotedGrossMTAX: ethers.formatEther(quoted) };
  save(); console.log("buy", JSON.stringify(state.newRouter.steps.buy));

  // sell half
  const sellAmt = BigInt(posNote.amount) / 2n;
  const sellQuote = (await mock.getAmountsOut(sellAmt, [TOKEN, WBNB]))[1];
  const minOutSell = (sellQuote * 85n) / 100n;
  tree = await freshTree();
  const built2 = U.buildTradeInput({ note: posNote, tree, amountX: sellAmt, tokenOut: null,
    channelId: 101n, routeHash, minAmountOut: minOutSell });
  state.newRouter.notes.sellChangeTemplate = built2.changeNote; state.newRouter.notes.sellOutTemplate = built2.outTemplate; save();
  const p2 = await prove("trade", built2.input);
  const sellTx = await router.trade(p2.proof16.map(BigInt), p2.publicSignals.map(BigInt), TOKEN, minOutSell,
    built2.outOwnerId, built2.outBlinding, "0x", { ...GAS, gasLimit: 2500000 });
  const sellRc = await sellTx.wait();
  const sellEvs = eventsOf(router, sellRc);
  const sellEv = sellEvs.find((e) => e.name === "Trade");
  const sellMinted = sellEvs.filter((e) => e.name === "NoteMinted");
  const bnbNote = U.finalizeOutNote(built2.outTemplate, BigInt(sellEv.args.amountY), Number(sellMinted[1].args.index));
  const posChange = { ...built2.changeNote, index: Number(sellMinted[0].args.index), status: "unspent" };
  state.newRouter.notes.bnbNote = bnbNote; state.newRouter.notes.posChangeNote = posChange;
  state.newRouter.steps.sell = { ...(await txInfo(sellTx.hash)), proveMs: p2.proveMs, channelId: 101,
    amountXMTAX: ethers.formatEther(sellAmt), feeWei: sellEv.args.fee.toString(), split: splitOf(sellRc, "sell"),
    amountYWei: sellEv.args.amountY.toString(), amountYTbnb: ethers.formatEther(BigInt(sellEv.args.amountY)) };
  save(); console.log("sell", JSON.stringify(state.newRouter.steps.sell));

  // withdraw to fresh address + tamper negative test
  const amountW = BigInt(bnbNote.amount);
  tree = await freshTree();
  const built3 = U.buildWithdrawInput({ note: bnbNote, tree, recipient: fresh.address, amountW });
  const p3 = await prove("withdraw", built3.input);
  const proof16 = p3.proof16.map(BigInt), signals = p3.publicSignals.map(BigInt);
  let tamperReverted = false, tamperData = "";
  try { await router.withdraw.staticCall(proof16, signals, ethers.ZeroAddress, wallet.address, amountW); }
  catch (e) { tamperReverted = true; tamperData = e.data || ""; }
  console.log("tampered recipient staticCall reverted:", tamperReverted, tamperData);
  assert(tamperReverted, "recipient bound in proof (tamper reverts)");
  const freshBefore = await provider.getBalance(fresh.address);
  const wdTx = await router.withdraw(proof16, signals, ethers.ZeroAddress, fresh.address, amountW, { ...GAS, gasLimit: 800000 });
  const wdRc = await wdTx.wait();
  assert(wdRc.status === 1, "withdraw tx success");
  const wdEv = eventsOf(router, wdRc).find((e) => e.name === "Withdraw");
  const freshAfter = await provider.getBalance(fresh.address);
  assert(freshAfter - freshBefore === amountW, `fresh delta = amountW exactly ${amountW} wei`);
  assert(wdEv && BigInt(wdEv.args.fee) === 0n && wdEv.args.recipient === fresh.address, "Withdraw event recipient=fresh fee=0");
  state.newRouter.steps.withdraw = { ...(await txInfo(wdTx.hash)), proveMs: p3.proveMs, recipient: fresh.address,
    amountWWei: amountW.toString(), amountWTbnb: ethers.formatEther(amountW), feeWei: "0",
    freshBalBefore: freshBefore.toString(), freshBalAfter: freshAfter.toString(), tamperStaticCallReverted: true, tamperData };
  state.newRouter.walletBalAfter = ethers.formatEther(await provider.getBalance(wallet.address));
  save(); console.log("withdraw", JSON.stringify(state.newRouter.steps.withdraw));
  console.log("NEW ROUTER FULL FLOW PASS");
  process.exit(0);
})().catch((e) => { console.error("NEW ROUTER FAIL", e); process.exit(1); });
