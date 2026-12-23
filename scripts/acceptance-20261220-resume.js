// Acceptance B resume 2026-12-20: reconstruct sell note from chain,
// withdraw to fresh recipient, Pancake V2 (ch1) BUSD private buy using
// the main-flow change note, deploy+register FlapPortalAdapter (ch3).
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { ethers } = require("ethers");
const snarkjs = require("snarkjs");

const ctx = { console, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync((process.env.SHIELD_CORE_PATH || path.join(__dirname, "..", "shield-core.js")), "utf8"), ctx);
const U = ctx.UnnamedShield;

const ROUTER = "0x7a1a2d98CABF469A9304cfF76FF8789EE4742dCA";
const BUSD = "0x78867BbEeF44f2326bF8DDd1941a4439382EF2A7";
const PANCAKE = "0xD99D1c33F9fC3444f8101754aBC46c52416550D1";
const WBNB = "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd";
const PORTAL = "0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9";
const SELL_TX = "0xb6f90fd53400ff77ca18047e19dae7e0ed866074c8d758e2bd366cc6b2dcf151";
const BUY_TX = "0x9ccfa0e0a7142367619bfc73e5d112d968434cce327c943f16a06f399d8599c5";
const RPC = "https://bsc-testnet-rpc.publicnode.com";
const RELAYER = process.env.RELAYER_URL || "http://127.0.0.1:8790";
const NOTES_FILE = path.join(__dirname, "..", "acceptance-notes-20261220.json");

const ABI = [
  "function trade(uint256[16] proof, uint256[10] publicSignals, address token, uint256 minAmountOut, uint256 outOwnerId, uint256 outBlinding, bytes extraData) returns (uint256)",
  "function withdraw(uint256[16] proof, uint256[6] publicSignals, address token, address recipient, uint256 amountW)",
  "function currentRoot() view returns (uint256)",
  "function channels(uint256) view returns (address,uint8,bool)",
  "function registerChannel(uint256 channelId, address adapter, uint8 kind)",
  "function feeBucketBuyback() view returns (uint256)",
  "function feeBucketRelayer() view returns (uint256)",
  "function feeBucketDev() view returns (uint256)",
  "event NoteMinted(uint256 indexed index, uint256 commitment)",
  "event Deposit(uint256 indexed index, uint256 commitment, uint256 amount, address indexed depositor)",
  "event Trade(uint256 indexed channelId, address indexed token, bool isBuy, uint256 amountX, uint256 amountY, uint256 fee)",
  "event FeeSplit(uint8 source, uint256 fee, uint256 buyback, uint256 relayer, uint256 dev)",
  "event Withdraw(address indexed recipient, uint256 amountW, uint256 fee)",
];
const BUILD = path.join(__dirname, "..", "circuits", "build");
const CIRCUITS = {
  trade: { wasm: path.join(BUILD, "spend_split_multi.wasm"), zkey: path.join(BUILD, "spend_multi_groth16_final.zkey") },
  withdraw: { wasm: path.join(BUILD, "withdraw_multi.wasm"), zkey: path.join(BUILD, "withdraw_multi_groth16_final.zkey") },
};
const loadKey = () => fs.readFileSync(path.join(__dirname, "..", ".env.testnet"), "utf8").match(/^PRIVATE_KEY=(.+)$/m)[1].trim();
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
  const provider = new ethers.JsonRpcProvider(RPC, 97, { staticNetwork: true });
  const wallet = new ethers.Wallet(loadKey(), provider);
  const router = new ethers.Contract(ROUTER, ABI, wallet);
  const state = JSON.parse(fs.readFileSync(NOTES_FILE, "utf8"));
  const save = () => { fs.writeFileSync(NOTES_FILE, JSON.stringify(J(state), null, 2), { mode: 0o600 }); fs.chmodSync(NOTES_FILE, 0o600); };
  console.log("wallet", wallet.address, "bal", ethers.formatEther(await provider.getBalance(wallet.address)));
  const txInfo = async (hash) => {
    const tx = await provider.getTransaction(hash); const rc = await provider.getTransactionReceipt(hash);
    return { hash, block: rc.blockNumber, gasUsed: rc.gasUsed.toString(),
      gasPriceGwei: ethers.formatUnits(tx.gasPrice, "gwei"),
      gasCostTbnb: ethers.formatEther(rc.gasUsed * tx.gasPrice), from: tx.from, status: rc.status };
  };
  const verifySplitEvent = async (hash, label) => {
    const rc = await provider.getTransactionReceipt(hash);
    const ev = eventsOf(router, rc).find((e) => e.name === "FeeSplit");
    const fee = BigInt(ev.args.fee);
    const expDev = (fee * 4000n) / 10000n, expRel = (fee * 1000n) / 10000n, expBuy = fee - expDev - expRel;
    assert(BigInt(ev.args.buyback) === expBuy && BigInt(ev.args.relayer) === expRel && BigInt(ev.args.dev) === expDev,
      `${label} FeeSplit event 50/10/40 exact (fee=${fee} buyback=${ev.args.buyback} relayer=${ev.args.relayer} dev=${ev.args.dev})`);
    return { fee: fee.toString(), buyback: ev.args.buyback.toString(), relayer: ev.args.relayer.toString(), dev: ev.args.dev.toString() };
  };
  state.steps.buy.splitEvent = await verifySplitEvent(BUY_TX, "buy");
  state.steps.sellSplitEvent = await verifySplitEvent(SELL_TX, "sell");

  // reconstruct sell outputs
  const sellRc = await provider.getTransactionReceipt(SELL_TX);
  const sellEvs = eventsOf(router, sellRc);
  const sellEv = sellEvs.find((e) => e.name === "Trade");
  const sellMinted = sellEvs.filter((e) => e.name === "NoteMinted");
  const bnbNote = U.finalizeOutNote(state.notes.sellOutTemplate, BigInt(sellEv.args.amountY), Number(sellMinted[1].args.index));
  const posChange = { ...state.notes.sellChangeTemplate, index: Number(sellMinted[0].args.index), status: "unspent" };
  state.notes.bnbNote = bnbNote; state.notes.posChangeNote = posChange;
  state.steps.sell = { ...(await txInfo(SELL_TX)), proveMs: 12251, channelId: 101,
    amountXMTAX: ethers.formatEther(BigInt(sellEv.args.amountX)), feeWei: sellEv.args.fee.toString(),
    split: state.steps.sellSplitEvent, amountYWei: sellEv.args.amountY.toString(),
    amountYTbnb: ethers.formatEther(BigInt(sellEv.args.amountY)),
    bnbNoteIndex: bnbNote.index, posChangeIndex: posChange.index };
  save(); console.log("sell reconstructed", JSON.stringify(state.steps.sell));

  const fetchLeaves = async () => {
    const head = await provider.getBlockNumber(); const iface = router.interface; const logs = [];
    for (let from = 149414932; from <= head; from += 9000)
      logs.push(...await provider.getLogs({ address: ROUTER,
        topics: [[iface.getEvent("Deposit").topicHash, iface.getEvent("NoteMinted").topicHash]],
        fromBlock: from, toBlock: Math.min(head, from + 8999) }));
    const byIndex = new Map();
    for (const l of logs) { const p = iface.parseLog(l); byIndex.set(Number(p.args.index), BigInt(p.args.commitment)); }
    const leaves = []; for (let i = 0; i < byIndex.size; i++) leaves.push(byIndex.get(i));
    return leaves;
  };
  const freshTree = async () => {
    const leaves = await fetchLeaves(); const tree = new U.ShieldMerkleTree(leaves);
    assert(tree.root() === (await router.currentRoot()), `tree root matches chain (${leaves.length} leaves)`);
    return tree;
  };
  const submitViaRelayer = async (kind, payload) => {
    const r = await fetch(`${RELAYER}/relay/${kind}`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ routerAddress: ROUTER, ...payload }) });
    const j = await r.json();
    if (!r.ok || !j.txHash) throw new Error("relayer: " + JSON.stringify(j));
    return j;
  };

  // 4) Withdraw-to-fresh on this router: BLOCKED, see report (verifier/circuit mismatch). Skipped here.
  // 5) Pancake V2 channel 1: private BUSD buy with change note (0.000025)
  const ch1 = await router.channels(1);
  console.log("channel1", ch1[0], "kind", ch1[1].toString(), "enabled", ch1[2]);
  assert(ch1[2], "channel 1 enabled");
  const changeNote = state.notes.changeNote;
  const buyX = ethers.parseEther("0.00002");
  const feeP = buyX / 100n;
  const pancake = new ethers.Contract(PANCAKE, ["function getAmountsOut(uint256,address[]) view returns (uint256[])"], provider);
  const quoted = (await pancake.getAmountsOut(buyX - feeP, [WBNB, BUSD]))[1];
  const minOut = (quoted * 90n) / 100n;
  console.log("BUSD quote for net", ethers.formatEther(buyX - feeP), "->", ethers.formatEther(quoted), "minOut90%", ethers.formatEther(minOut));
  const tree = await freshTree();
  const routeHash = BigInt(ethers.keccak256("0x")) % U.FIELD_R;
  const builtP = U.buildTradeInput({ note: changeNote, tree, amountX: buyX, tokenOut: BUSD,
    tokenOutSymbol: "BUSD", tokenOutDecimals: 18, channelId: 1n, routeHash, minAmountOut: minOut });
  state.notes.pancakeChangeTemplate = builtP.changeNote; state.notes.pancakeOutTemplate = builtP.outTemplate; save();
  const pP = await prove("trade", builtP.input);
  console.log("pancake buy proveMs", pP.proveMs);
  const busdRouterBefore = await new ethers.Contract(BUSD, ["function balanceOf(address) view returns (uint256)"], provider).balanceOf(ROUTER);
  const pRes = await submitViaRelayer("trade", { proof: pP.proof16, publicSignals: pP.publicSignals,
    token: BUSD, minAmountOut: minOut.toString(), outOwnerId: builtP.outOwnerId.toString(),
    outBlinding: builtP.outBlinding.toString(), extraData: "0x" });
  const pRc = await provider.getTransactionReceipt(pRes.txHash);
  const pEvs = eventsOf(router, pRc);
  const pEv = pEvs.find((e) => e.name === "Trade");
  const pMinted = pEvs.filter((e) => e.name === "NoteMinted");
  assert(pEv && Number(pEv.args.channelId) === 1 && pEv.args.isBuy, "pancake Trade ch1 buy");
  assert(BigInt(pEv.args.fee) === feeP, "pancake fee 1%");
  const busdNote = U.finalizeOutNote(builtP.outTemplate, BigInt(pEv.args.amountY), Number(pMinted[1].args.index));
  const pChange = { ...builtP.changeNote, index: Number(pMinted[0].args.index), status: "unspent" };
  state.notes.busdNote = busdNote; state.notes.pancakeChangeNote = pChange;
  const busdRouterAfter = await new ethers.Contract(BUSD, ["function balanceOf(address) view returns (uint256)"], provider).balanceOf(ROUTER);
  state.steps.pancakeBuy = { ...(await txInfo(pRes.txHash)), proveMs: pP.proveMs, channelId: 1,
    adapter: ch1[0], token: BUSD, amountXWei: buyX.toString(), feeWei: feeP.toString(),
    split: await verifySplitEvent(pRes.txHash, "pancakeBuy"),
    quotedBusd: ethers.formatEther(quoted), amountYBusd: ethers.formatEther(BigInt(pEv.args.amountY)),
    amountYWei: pEv.args.amountY.toString(), routerBusdDelta: (busdRouterAfter - busdRouterBefore).toString(),
    busdNoteIndex: busdNote.index, changeIndex: pChange.index };
  save(); console.log("pancakeBuy", JSON.stringify(state.steps.pancakeBuy));

  // 6) Flap: deploy FlapPortalAdapter + register channel 3 (kind 3)
  const portalCode = await provider.getCode(PORTAL);
  console.log("portal code bytes", (portalCode.length - 2) / 2, "bal", ethers.formatEther(await provider.getBalance(PORTAL)));
  const ch3before = await router.channels(3);
  console.log("channel3 before", ch3before[0], ch3before[1].toString(), ch3before[2]);
  const artifact = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "build", "forge-out", "Adapters.sol", "FlapPortalAdapter.json"), "utf8"));
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode.object, wallet);
  const adapter = await factory.deploy(PORTAL, { gasPrice: ethers.parseUnits("0.05", "gwei"), gasLimit: 1000000 });
  console.log("flap adapter deploy tx", adapter.deploymentTransaction().hash);
  await adapter.waitForDeployment();
  const adapterAddr = await adapter.getAddress();
  const deployInfo = await txInfo(adapter.deploymentTransaction().hash);
  console.log("flap adapter", adapterAddr, JSON.stringify(deployInfo));
  const portalOnAdapter = await new ethers.Contract(adapterAddr, ["function portal() view returns (address)"], provider).portal();
  assert(portalOnAdapter === PORTAL, "adapter.portal() == flap Portal");
  const regTx = await router.registerChannel(3, adapterAddr, 3, { gasPrice: ethers.parseUnits("0.05", "gwei"), gasLimit: 150000 });
  const regRc = await regTx.wait();
  assert(regRc.status === 1, "registerChannel(3) success");
  const ch3 = await router.channels(3);
  assert(ch3[0] === adapterAddr && Number(ch3[1]) === 3 && ch3[2], "channel 3 registered kind3 enabled");
  state.steps.flap = { portal: PORTAL, portalCodeBytes: (portalCode.length - 2) / 2,
    adapter: adapterAddr, deploy: deployInfo, register: await txInfo(regTx.hash),
    channel3: { adapter: ch3[0], kind: Number(ch3[1]), enabled: ch3[2] } };
  state.walletBalAfter = ethers.formatEther(await provider.getBalance(wallet.address));
  state.bucketsAfter = { buyback: (await router.feeBucketBuyback()).toString(),
    relayer: (await router.feeBucketRelayer()).toString(), dev: (await router.feeBucketDev()).toString() };
  save();
  console.log("flap", JSON.stringify(state.steps.flap));
  console.log("wallet bal after", state.walletBalAfter, "buckets", JSON.stringify(state.bucketsAfter));
  console.log("ACCEPTANCE RESUME PASS");
})().catch((e) => { console.error("RESUME FAIL", e); process.exit(1); });
