// E2E: website/TG shared shield core against BSC testnet ShieldRouter.
// deposit (free) -> quote mock pool -> private buy MTAX (via local
// relayer-shield HTTP endpoint) -> sell half -> withdraw to origin.
// Uses the phase1 testnet wallet key from .env.testnet (never printed).
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { spawn } = require("child_process");
const { ethers } = require("ethers");
const snarkjs = require("snarkjs");

// Load the exact bundle shipped to the TG Mini App (shared with website).
const ctx = { console, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, "..", "..", "tg-app", "miniapp", "shield-core.js"), "utf8"),
  ctx
);
const U = ctx.UnnamedShield;

const dep = require("../deployments.testnet.json");
const ROUTER = dep.addresses.ShieldRouter;
const TOKEN = dep.addresses.MockTaxToken;
const MOCK_ROUTER = dep.addresses.MockPancakeV2Router;
const WBNB = dep.venues.wbnb;
const RPC = "https://bsc-testnet-rpc.publicnode.com";
const RELAYER_PORT = 8791;
const RELAYER_URL = (process.env.RELAYER_URL||"").replace(/\/$/,"");

const ABI = [
  "function deposit(uint256 ownerId, uint256 blinding) payable returns (uint256)",
  "function trade(uint256[16] proof, uint256[10] publicSignals, address token, uint256 minAmountOut, uint256 outOwnerId, uint256 outBlinding, bytes extraData) returns (uint256)",
  "function withdraw(uint256[16] proof, uint256[6] publicSignals, address token, address recipient, uint256 amountW)",
  "function nextIndex() view returns (uint256)",
  "function currentRoot() view returns (uint256)",
  "function channels(uint256) view returns (address,uint8,bool)",
  "event Deposit(uint256 indexed index, uint256 commitment, uint256 amount, address indexed depositor)",
  "event NoteMinted(uint256 indexed index, uint256 commitment)",
  "event Trade(uint256 indexed channelId, address indexed token, bool isBuy, uint256 amountX, uint256 amountY, uint256 fee)",
  "event Withdraw(address indexed recipient, uint256 amountW, uint256 fee)",
];
const BUILD = path.join(__dirname, "..", "circuits", "build");
const CIRCUITS = {
  trade: { wasm: path.join(BUILD, "spend_split_multi.wasm"), zkey: path.join(BUILD, "spend_multi_groth16_final.zkey") },
  withdraw: { wasm: path.join(BUILD, "withdraw_multi.wasm"), zkey: path.join(BUILD, "withdraw_multi_groth16_final.zkey") },
};

function loadKey() {
  const env = fs.readFileSync(path.join(__dirname, "..", "..", "phase1", ".env.testnet"), "utf8");
  const m = env.match(/^PRIVATE_KEY=(.+)$/m);
  if (!m) throw new Error("PRIVATE_KEY not found in phase1/.env.testnet");
  return m[1].trim();
}
async function prove(kind, input) {
  const c = CIRCUITS[kind];
  const t0 = Date.now();
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, c.wasm, c.zkey);
  const raw = await snarkjs.groth16.exportSolidityCallData(proof, publicSignals);
  const parts = JSON.parse("[" + raw + "]");
  return {
    proof16: [...parts[0], ...parts[1], ...parts[2]],
    publicSignals: parts[3],
    proveMs: Date.now() - t0,
  };
}
function eventsOf(contract, receipt) {
  return receipt.logs
    .map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } })
    .filter(Boolean);
}
const assert = (cond, msg) => { if (!cond) throw new Error("ASSERT: " + msg); console.log("  ok:", msg); };

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC, 97, { staticNetwork: true });
  const wallet = new ethers.Wallet(loadKey(), provider);
  const router = new ethers.Contract(ROUTER, ABI, wallet);
  console.log("wallet", wallet.address, "bal", ethers.formatEther(await provider.getBalance(wallet.address)));
  console.log("router", ROUTER, "token MTAX", TOKEN);
  const ch101 = await router.channels(101);
  assert(ch101[2], "channel 101 (mock pool) enabled");

  // Start the shield relayer (same test wallet pays gas) to verify the
  // exact HTTP payload the website/TG submit.
  const relayer = RELAYER_URL ? null : spawn("node", [path.join(__dirname, "relayer-shield.js")], {
    env: { ...process.env, PORT: String(RELAYER_PORT), RELAYER_PRIVATE_KEY: loadKey(), SHIELD_ROUTER: ROUTER },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (relayer) {
    relayer.stdout.on("data", (d) => process.stdout.write("[relayer] " + d));
    relayer.stderr.on("data", (d) => process.stdout.write("[relayer-err] " + d));
  }
  const relayerBase = RELAYER_URL || `http://127.0.0.1:${RELAYER_PORT}`;
  const submitViaRelayer = async (kind, payload) => {
    const r = await fetch(`${relayerBase}/relay/${kind}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ routerAddress: ROUTER, ...payload }),
    });
    const j = await r.json();
    if (!r.ok || !j.txHash) throw new Error("relayer: " + JSON.stringify(j));
    return j.txHash;
  };
  try {
    for (let i = 0; i < 30; i++) {
      try {
        const h = await (await fetch(`${relayerBase}/health`)).json();
        if (h.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }

    const fetchLeaves = async () => {
      const head = await provider.getBlockNumber();
      const iface = router.interface;
      const logs = [];
      for (let from = 149417610; from <= head; from += 9000) {
        logs.push(...await provider.getLogs({
          address: ROUTER,
          topics: [[iface.getEvent("Deposit").topicHash, iface.getEvent("NoteMinted").topicHash]],
          fromBlock: from, toBlock: Math.min(head, from + 8999),
        }));
      }
      const byIndex = new Map();
      for (const l of logs) {
        const p = iface.parseLog(l);
        byIndex.set(Number(p.args.index), BigInt(p.args.commitment));
      }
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

    // 1) Deposit 0.0002 tBNB (free)
    const salt = U.randomField();
    const depNote = U.makeDepositNote({
      routerAddress: ROUTER, depositor: wallet.address,
      amountWei: ethers.parseEther("0.0002"), originSalt: salt,
    });
    const depTx = await router.deposit(U.ownerId(BigInt(depNote.ownerSecret)), BigInt(depNote.blinding),
      { value: ethers.parseEther("0.0002") });
    const depRc = await depTx.wait();
    const depEv = eventsOf(router, depRc).find((e) => e.name === "Deposit");
    depNote.index = Number(depEv.args.index);
    depNote.status = "unspent";
    assert(BigInt(depEv.args.amount) === ethers.parseEther("0.0002"), "deposit note = full amount, zero fee");
    console.log("deposit tx", depTx.hash, "index", depNote.index);

    // 2) Quote mock pool + private buy 0.0001 BNB of MTAX via relayer
    const mock = new ethers.Contract(MOCK_ROUTER,
      ["function getAmountsOut(uint256,address[]) view returns (uint256[])"], provider);
    const amountIn = ethers.parseEther("0.0001");
    const fee = amountIn / 100n;
    const quoted = (await mock.getAmountsOut(amountIn - fee, [WBNB, TOKEN]))[1];
    console.log("quote MTAX out (gross, pre-tax):", ethers.formatUnits(quoted, 18));
    let tree = await freshTree();
    const routeHash = BigInt(ethers.keccak256("0x")) % U.FIELD_R;
    const built = U.buildTradeInput({
      note: depNote, tree, amountX: amountIn, tokenOut: TOKEN,
      tokenOutSymbol: "MTAX", tokenOutDecimals: 18,
      channelId: 101n, routeHash, minAmountOut: (quoted * 90n) / 100n,
    });
    const p1 = await prove("trade", built.input);
    console.log("buy proof ms", p1.proveMs);
    const buyHash = await submitViaRelayer("trade", {
      proof: p1.proof16, publicSignals: p1.publicSignals, token: TOKEN,
      minAmountOut: ((quoted * 90n) / 100n).toString(),
      outOwnerId: built.outOwnerId.toString(), outBlinding: built.outBlinding.toString(),
      extraData: "0x",
    });
    const buyRc = await provider.getTransactionReceipt(buyHash);
    const buyEvs = eventsOf(router, buyRc);
    const tradeEv = buyEvs.find((e) => e.name === "Trade");
    const minted = buyEvs.filter((e) => e.name === "NoteMinted");
    assert(tradeEv && minted.length === 2, "buy Trade + 2 NoteMinted events");
    assert(BigInt(tradeEv.args.fee) === fee, "buy fee = 1% of BNB in");
    const changeNote = { ...built.changeNote, index: Number(minted[0].args.index), status: "unspent" };
    const posNote = U.finalizeOutNote(built.outTemplate, BigInt(tradeEv.args.amountY), Number(minted[1].args.index));
    console.log("buy tx", buyHash, "MTAX note", ethers.formatUnits(BigInt(posNote.amount), 18),
      "change BNB note", ethers.formatEther(BigInt(changeNote.amount)));

    // 3) Sell half the position via relayer
    const sellAmt = BigInt(posNote.amount) / 2n;
    const sellQuote = (await mock.getAmountsOut(sellAmt, [TOKEN, WBNB]))[1];
    tree = await freshTree();
    const built2 = U.buildTradeInput({
      note: posNote, tree, amountX: sellAmt, tokenOut: null,
      channelId: 101n, routeHash, minAmountOut: (sellQuote * 85n) / 100n,
    });
    const p2 = await prove("trade", built2.input);
    console.log("sell proof ms", p2.proveMs);
    const sellHash = await submitViaRelayer("trade", {
      proof: p2.proof16, publicSignals: p2.publicSignals, token: TOKEN,
      minAmountOut: ((sellQuote * 85n) / 100n).toString(),
      outOwnerId: built2.outOwnerId.toString(), outBlinding: built2.outBlinding.toString(),
      extraData: "0x",
    });
    const sellRc = await provider.getTransactionReceipt(sellHash);
    const sellEvs = eventsOf(router, sellRc);
    const sellEv = sellEvs.find((e) => e.name === "Trade");
    const sellMinted = sellEvs.filter((e) => e.name === "NoteMinted");
    const bnbNote = U.finalizeOutNote(built2.outTemplate, BigInt(sellEv.args.amountY), Number(sellMinted[1].args.index));
    console.log("sell tx", sellHash, "BNB note out", ethers.formatEther(BigInt(bnbNote.amount)),
      "fee", ethers.formatEther(BigInt(sellEv.args.fee)));
    assert(BigInt(bnbNote.amount) > 0n, "sell produced shielded BNB note");

    // 4) Withdraw the sell proceeds to the original deposit address
    const balBefore = await provider.getBalance(wallet.address);
    tree = await freshTree();
    const built3 = U.buildWithdrawInput({
      note: bnbNote, tree, recipient: wallet.address, amountW: BigInt(bnbNote.amount),
    });
    const p3 = await prove("withdraw", built3.input);
    console.log("withdraw proof ms", p3.proveMs);
    const wdHash = await submitViaRelayer("withdraw", {
      proof: p3.proof16, publicSignals: p3.publicSignals,
      token: ethers.ZeroAddress, recipient: wallet.address, amountW: bnbNote.amount,
    });
    const wdRc = await provider.getTransactionReceipt(wdHash);
    assert(wdRc.status === 1, "withdraw tx success");
    const balAfter = await provider.getBalance(wallet.address);
    console.log("withdraw tx", wdHash, "wallet delta (relayer gas paid by same wallet):",
      ethers.formatEther(balAfter - balBefore));
    console.log("E2E PASS deposit/buy/sell/withdraw via shared core + relayer");
  } finally {
    if (relayer) relayer.kill();
  }
})().catch((e) => { console.error("E2E FAIL", e); process.exit(1); });
