// BSC testnet (chain 97 ONLY) deploy + live demo for the generic BSC
// privacy trading app. No mainnet, no real funds.
//   node scripts/testnet-demo.js --network bscTestnet
// Wallet: phase1/.env.testnet (key never printed). Balance is tiny
// (~0.0017 tBNB at 0.1 gwei), so deployment is staged:
//   A) verifiers + ShieldRouter + mock tax token + mock Pancake-V2-style
//      pool + its adapter (channel 101), seed, then live flow
//      deposit -> privacy buy -> sell -> withdraw with real proofs.
//   B) after principal recovery, deploy/register the real-venue
//      adapters: channel 1 PancakeSwap V2 (testnet router),
//      channel 2 PancakeSwap V3 (testnet router), channel 3 flap
//      Portal (testnet). Real-venue live trades only if balance allows
//      (Pancake V2 BUSD pool quote is checked either way).
// Progress is recorded in deployments.testnet.json after every step;
// a re-run resumes instead of redeploying.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("./note-multi");
const P = require("./poseidon2");
const { deployContract, loadArtifact, contractAt } = require("./deploy");
const { Client, assertInvariant } = require("./flow");

const ROOT = path.join(__dirname, "..");
const RECORD = path.join(ROOT, "deployments.testnet.json");
const NOTES_FILE = path.join(ROOT, "testnet-demo-notes.json");
const GAS = { gasPrice: 100_000_000n }; // 0.1 gwei, BSC testnet floor

const REUSE = {
  Poseidon2T4: "0x798357A7D1Ab2A13BD13b538358BEDe2c6543eB5",
  Poseidon2T8: "0x2c53f208a22e154cdC8e005740371Ebe2dbAE6eE",
};
const VENUES = {
  pancakeV2Router: "0xD99D1c33F9fC3444f8101754aBC46c52416550D1",
  pancakeV3Router: "0x1b81D678ffb9C0263b24A97847620C99d213eB14",
  wbnb: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd",
  flapPortal: "0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9",
  busd: "0x78867BbEeF44f2326bF8DDd1941a4439382EF2A7",
};

function loadEnvFile(p) {
  const env = {};
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
  return env;
}
function loadRecord() {
  if (!fs.existsSync(RECORD)) return { chainId: 97, addresses: {}, deployments: {}, steps: {} };
  return JSON.parse(fs.readFileSync(RECORD, "utf8"));
}
function saveRecord(r) { fs.writeFileSync(RECORD, JSON.stringify(r, null, 2) + "\n"); }
const fmt = (x) => ethers.formatEther(x);

async function main() {
  const args = process.argv.slice(2);
  const netIdx = args.indexOf("--network");
  if ((netIdx >= 0 ? args[netIdx + 1] : "") !== "bscTestnet") {
    throw new Error("only --network bscTestnet is supported; mainnet is forbidden");
  }
  const rpc = process.env.BSC_TESTNET_RPC || "https://bsc-testnet-rpc.publicnode.com";
  const provider = new ethers.JsonRpcProvider(rpc, 97, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 97n) throw new Error("expected chainId 97");
  const env = loadEnvFile(path.join(ROOT, "..", "phase1", ".env.testnet"));
  if (!env.PRIVATE_KEY) throw new Error("no PRIVATE_KEY in phase1/.env.testnet");
  const wallet = new ethers.Wallet(env.PRIVATE_KEY, provider);
  const bal = async () => BigInt(await provider.send("eth_getBalance", [wallet.address, "latest"]));
  console.log("wallet", wallet.address, "balance", fmt(await bal()), "tBNB");
  const feeData = await provider.getFeeData();
  console.log("gasPrice gwei", feeData.gasPrice ? ethers.formatUnits(feeData.gasPrice, "gwei") : "?");
  if (feeData.gasPrice && feeData.gasPrice > ethers.parseUnits("1", "gwei")) {
    throw new Error("gas price above 1 gwei guard; aborting to preserve test balance");
  }
  for (const [name, addr] of Object.entries({ ...REUSE, ...VENUES })) {
    const code = await provider.getCode(addr);
    console.log(name, addr, "codeBytes", (code.length - 2) / 2);
    if (code === "0x") throw new Error(name + " has no code");
  }

  const record = loadRecord();
  record.reused = { ...REUSE, note: "Poseidon2 T4/T8 libraries reused from phase1-3 testnet deployments" };
  record.venues = VENUES;
  record.wallet = wallet.address;
  saveRecord(record);
  const libs = { ...REUSE };

  async function ensure(name, rel, deployArgs = []) {
    if (record.addresses[name] && (await provider.getCode(record.addresses[name])) !== "0x") {
      console.log("reuse", name, record.addresses[name]);
      return contractAt(name, rel, record.addresses[name], wallet);
    }
    const r = await deployContract(wallet, loadArtifact(rel), libs, deployArgs, GAS);
    record.addresses[name] = r.address;
    record.deployments[name] = { txHash: r.txHash, blockNumber: r.blockNumber, gasUsed: r.gasUsed.toString() };
    saveRecord(record);
    console.log("deployed", name, r.address, "gas", r.gasUsed.toString(), "tx", r.txHash, "bal", fmt(await bal()));
    return r.contract;
  }
  async function step(name, fn) {
    if (record.steps[name]) { console.log("skip step", name); return record.steps[name]; }
    const out = await fn();
    record.steps[name] = out;
    saveRecord(record);
    console.log("step", name, JSON.stringify(out), "bal", fmt(await bal()));
    return out;
  }
  const txInfo = (receipt) => ({ txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() });

  // ---- Phase A: core + mock venue ----
  const vSpend = await ensure("VerifierSpendMulti", "VerifierSpendMulti.sol/VerifierSpendMulti.json");
  const vWithdraw = await ensure("VerifierWithdrawMulti", "VerifierWithdrawMulti.sol/VerifierWithdrawMulti.json");
  const shield = await ensure("ShieldRouter", "ShieldRouter.sol/ShieldRouter.json", [
    record.addresses.VerifierSpendMulti, record.addresses.VerifierWithdrawMulti,
    wallet.address, wallet.address, wallet.address,
  ]);
  const token = await ensure("MockTaxToken", "Mocks.sol/MockTaxToken.json", [ethers.parseEther("1000000000"), 500]);
  const mockV2 = await ensure("MockPancakeV2Router", "Mocks.sol/MockPancakeV2Router.json", [
    VENUES.wbnb, record.addresses.MockTaxToken,
  ]);
  const adapterMock = await ensure("AdapterMockV2", "Adapters.sol/PancakeV2Adapter.json", [record.addresses.MockPancakeV2Router]);

  await step("register101", async () => {
    const ch = await shield.channels(101);
    if (ch.adapter !== ethers.ZeroAddress) return { already: true };
    const receipt = await (await shield.registerChannel(101, record.addresses.AdapterMockV2, 1, GAS)).wait();
    return txInfo(receipt);
  });
  await step("setTaxedCounterparty", async () => {
    if (await token.taxedCounterparty(record.addresses.MockPancakeV2Router)) return { already: true };
    const receipt = await (await token.setTaxedCounterparty(record.addresses.MockPancakeV2Router, true, GAS)).wait();
    return txInfo(receipt);
  });
  await step("seedMockPool", async () => {
    const approveReceipt = await (await token.approve(record.addresses.MockPancakeV2Router, ethers.parseEther("50000000"), GAS)).wait();
    const seedReceipt = await (await mockV2.seed(ethers.parseEther("50000000"), { value: ethers.parseEther("0.00005"), ...GAS })).wait();
    return { approve: txInfo(approveReceipt), seed: txInfo(seedReceipt), seedBnb: "0.00005", seedToken: "50000000" };
  });

  // ---- Live flow with real proofs (mock Pancake-style pool + tax token) ----
  if (!record.steps.liveFlow) {
    const client = new Client(shield, wallet, wallet);
    const assert = (c, label) => { if (!c) throw new Error("ASSERT " + label); console.log("  ✓", label); };
    console.log("== deposit 0.00015 tBNB ==");
    const dep = await client.deposit(ethers.parseEther("0.00015"), GAS);
    console.log("deposit tx", dep.receipt.hash, "gas", dep.receipt.gasUsed.toString(), "note", fmt(dep.note.amount));
    fs.writeFileSync(NOTES_FILE, JSON.stringify({ depositNote: N.serializeNote(dep.note), leaves: client.tree.leaves.map(String) }, null, 2) + "\n", { mode: 0o600 });
    console.log("== privacy buy 0.00009 tBNB of MTAX via channel 101 ==");
    const buy = await client.trade({
      note: dep.note, token: record.addresses.MockTaxToken, isBuy: true, channelId: 101,
      amountX: ethers.parseEther("0.00009"), minAmountOut: 1n, overrides: GAS,
    });
    console.log("buy tx", buy.receipt.hash, "gas", buy.receipt.gasUsed.toString(), "proveMs", buy.proveMs,
      "amountY", fmt(buy.amountY), "fee", fmt(buy.fee), "airdrop", fmt(buy.reward));
    fs.writeFileSync(NOTES_FILE, JSON.stringify({ changeNote: N.serializeNote(buy.changeNote), tokenNote: N.serializeNote(buy.outNote), airdropNote: buy.rewardNote ? N.serializeNote(buy.rewardNote) : null, leaves: client.tree.leaves.map(String) }, null, 2) + "\n", { mode: 0o600 });
    await assertInvariant(shield, token, assert, "after buy");
    console.log("== sell half ==");
    const sell = await client.trade({
      note: buy.outNote, token: record.addresses.MockTaxToken, isBuy: false, channelId: 101,
      amountX: buy.amountY / 2n, minAmountOut: 1n, overrides: GAS,
    });
    console.log("sell tx", sell.receipt.hash, "gas", sell.receipt.gasUsed.toString(), "proveMs", sell.proveMs,
      "netOut", fmt(sell.amountY), "fee", fmt(sell.fee), "airdrop", fmt(sell.reward));
    await assertInvariant(shield, token, assert, "after sell");
    console.log("== withdraw sell note to deposit address ==");
    const balBefore = await bal();
    const wd = await client.withdraw({ note: sell.outNote, token: null, amountW: sell.outNote.amount, overrides: GAS });
    const wdFee = (sell.outNote.amount * 10n) / 10000n;
    console.log("withdraw tx", wd.receipt.hash, "gas", wd.receipt.gasUsed.toString(), "proveMs", wd.proveMs,
      "amount", fmt(sell.outNote.amount), "fee", fmt(wdFee));
    await assertInvariant(shield, token, assert, "after withdraw");
    const buckets = await shield.protocolBuckets();
    const notes = {
      changeNote: N.serializeNote(buy.changeNote),
      tokenNote: N.serializeNote(sell.changeNote),
      airdropNote: buy.rewardNote ? N.serializeNote(buy.rewardNote) : null,
      sellAirdropNote: sell.rewardNote ? N.serializeNote(sell.rewardNote) : null,
      leaves: client.tree.leaves.map(String),
      note: "remaining testnet notes (change/token/airdrop), secrets included - testnet only",
    };
    fs.writeFileSync(NOTES_FILE, JSON.stringify(notes, null, 2) + "\n", { mode: 0o600 });
    record.steps.liveFlow = {
      deposit: { ...txInfo(dep.receipt), value: "0.00015", noteAmount: dep.note.amount.toString(), fee: dep.fee.toString() },
      buy: { ...txInfo(buy.receipt), amountX: ethers.parseEther("0.00009").toString(), amountY: buy.amountY.toString(), fee: buy.fee.toString(), airdrop: buy.reward.toString(), proveMs: buy.proveMs },
      sell: { ...txInfo(sell.receipt), amountX: (buy.amountY / 2n).toString(), netOut: sell.amountY.toString(), fee: sell.fee.toString(), airdrop: sell.reward.toString(), proveMs: sell.proveMs },
      withdraw: { ...txInfo(wd.receipt), amount: sell.outNote.amount.toString(), fee: wdFee.toString(), proveMs: wd.proveMs },
      bucketsAfter: buckets.map(String),
      bnbNoteOutstandingAfter: (await shield.bnbNoteOutstanding()).toString(),
      tokenNoteOutstandingAfter: (await shield.tokenNoteOutstanding(record.addresses.MockTaxToken)).toString(),
      cumulativeVolume: (await shield.cumulativeVolume()).toString(),
      walletBalBeforeWithdraw: balBefore.toString(),
    };
    saveRecord(record);
    console.log("liveFlow recorded; bal", fmt(await bal()));
  } else {
    console.log("skip liveFlow (already recorded)");
  }

  // ---- Recover mock pool seed ----
  await step("recoverSeed", async () => {
    const before = await bal();
    const receipt = await (await mockV2.withdrawLiquidity(wallet.address, GAS)).wait();
    return { ...txInfo(receipt), balBefore: before.toString(), balAfter: (await bal()).toString() };
  });

  // ---- Phase B: real-venue adapters ----
  if ((await bal()) <= ethers.parseEther("0.00009") && !record.addresses.AdapterPancakeV2) {
    console.log("balance too low for PancakeV2 adapter deploy; deferred. bal", fmt(await bal()));
    record.deferred = { ...(record.deferred || {}), AdapterPancakeV2: "balance" };
    saveRecord(record);
  } else {
  const adapterV2 = await ensure("AdapterPancakeV2", "Adapters.sol/PancakeV2Adapter.json", [VENUES.pancakeV2Router]);
  await step("register1", async () => {
    const ch = await shield.channels(1);
    if (ch.adapter !== ethers.ZeroAddress) return { already: true };
    return txInfo(await (await shield.registerChannel(1, record.addresses.AdapterPancakeV2, 1, GAS)).wait());
  });
  }
  if ((await bal()) > ethers.parseEther("0.00012")) {
    await ensure("AdapterPancakeV3", "Adapters.sol/PancakeV3Adapter.json", [VENUES.pancakeV3Router, VENUES.wbnb]);
    await step("register2", async () => {
      const ch = await shield.channels(2);
      if (ch.adapter !== ethers.ZeroAddress) return { already: true };
      return txInfo(await (await shield.registerChannel(2, record.addresses.AdapterPancakeV3, 2, GAS)).wait());
    });
  } else {
    console.log("balance too low for V3 adapter deploy; deferred. bal", fmt(await bal()));
    record.deferred = { ...(record.deferred || {}), AdapterPancakeV3: "balance" };
    saveRecord(record);
  }
  if ((await bal()) > ethers.parseEther("0.00012")) {
    await ensure("AdapterFlapPortal", "Adapters.sol/FlapPortalAdapter.json", [VENUES.flapPortal]);
    await step("register3", async () => {
      const ch = await shield.channels(3);
      if (ch.adapter !== ethers.ZeroAddress) return { already: true };
      return txInfo(await (await shield.registerChannel(3, record.addresses.AdapterFlapPortal, 3, GAS)).wait());
    });
  } else {
    console.log("balance too low for flap adapter deploy; deferred. bal", fmt(await bal()));
    record.deferred = { ...(record.deferred || {}), AdapterFlapPortal: "balance" };
    saveRecord(record);
  }

  // ---- Real Pancake V2 quote check (BUSD pool) ----
  const pancake = new ethers.Contract(VENUES.pancakeV2Router,
    ["function getAmountsOut(uint,address[]) view returns(uint[])"], provider);
  const quote = await pancake.getAmountsOut(ethers.parseEther("0.001"), [VENUES.wbnb, VENUES.busd]);
  record.pancakeV2BusdQuote = { inBnb: "0.001", outBusd: quote[1].toString(), at: new Date().toISOString() };
  saveRecord(record);
  console.log("Pancake V2 testnet quote 0.001 BNB ->", fmt(quote[1]), "BUSD");

  console.log("\nfinal balance", fmt(await bal()), "tBNB");
  console.log(JSON.stringify(record.addresses, null, 2));
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
