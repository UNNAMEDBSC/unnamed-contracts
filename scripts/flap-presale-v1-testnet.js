// UNNAMED flap-route privacy presale v1 bounds: BSC testnet (97) run.
// Verifies the 2026-12-23 v1 decisions on chain: min subscribe
// 0.01 BNB gross (below-min reverts, exact-min lands, below-min
// exact-fill lands), small-subscribe batch signal, exit 1%,
// fill -> launch (small target, curve stage) -> redeem -> flush
// creator fees -> sell flap note -> withdraw. ZK redemption is
// phase 2; v1 redemption is split + random delay (frontend queue).
// Testnet only; aborts on 56. Recovers leftover BNB notes from the
// 2026-12-22 runs first (testnet tBNB is scarce; faucets dead).
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("./note-multi");
const P = require("./poseidon2");
const { deployContract, loadArtifact } = require("./deploy");
const { Client } = require("./flow");

const ROOT = path.join(__dirname, "..");
const GAS = { gasPrice: 100_000_000n }; // 0.1 gwei, as prior testnet runs
const SHIELD = process.env.SHIELD || "0xd7931429Ad66c04B792a3242Def78f410558FB44";
const PORTAL = "0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9";
const TOKEN_IMPL_V3 = "0x8888b50ecf597d1c00d51d33a55161095a793333";
const RECORD = path.join(ROOT, process.env.RECORD || "deployments.flap-presale-v1-testnet.json");
const NOTES = path.join(ROOT, process.env.NOTES || "flap-presale-v1-testnet-notes.json");
const TARGET = ethers.parseEther("0.015"); // curve stage; tBNB scarce

function keyFrom(file, wantAddr) {
  const s = fs.readFileSync(file, "utf8");
  for (const k of s.match(/0x[0-9a-fA-F]{64}/g) || []) {
    if (new ethers.Wallet(k).address.toLowerCase() === wantAddr.toLowerCase()) return k;
  }
  throw new Error("key not found for " + wantAddr);
}
const ser = (o) => JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);

function predictToken(salt) {
  const bc = "0x3d602d80600a3d3981f3363d3d373d3d3d363d73" +
    TOKEN_IMPL_V3.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
  return ethers.getCreate2Address(PORTAL, salt, ethers.keccak256(bc));
}
function grindSalt(seed) {
  let salt = ethers.keccak256(ethers.toUtf8Bytes(seed));
  let i = 0;
  while (!predictToken(salt).toLowerCase().endsWith("8888")) { salt = ethers.keccak256(salt); i++; }
  return { salt, token: predictToken(salt), iterations: i };
}
function grossForPool(wanted) {
  let gross = (wanted * 10000n) / 9880n;
  while (true) {
    const net = gross - gross / 100n;
    const poolIn = net - (net * 20n) / 9900n;
    if (poolIn === wanted) return gross;
    gross += poolIn < wanted ? (wanted - poolIn) + 1n : -1n;
  }
}

async function main() {
  const provider = new ethers.JsonRpcProvider(
    "https://bsc-testnet-rpc.publicnode.com", 97, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 97n) throw new Error("not testnet");
  const owner = new ethers.Wallet(keyFrom(
    path.join(ROOT, "..", "phase1", ".env.testnet"),
    "0xb089dDdcC8483FcFED0CC13Dea7a85ab84D86457"), provider);
  const record = { chainId: 97, shield: SHIELD, portal: PORTAL, tokenImplV3: TOKEN_IMPL_V3, txs: {} };
  const save = () => fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  const notes = {};
  const saveNotes = () => fs.writeFileSync(NOTES, ser(notes) + "\n", { mode: 0o600 });
  console.log("owner", owner.address, ethers.formatEther(await provider.getBalance(owner.address)));

  // --- consolidate funder tBNB (keep a gas reserve there) ---
  const funder = new ethers.Wallet(keyFrom(
    path.join(process.env.HOME, "workspace/sanyang-bsc/.mainnet-deployer.json"),
    "0xdA7ca138B4102baaf6039E2fe8b589Cf95f737bC"), provider);
  const funderBal = await provider.getBalance(funder.address);
  if (funderBal > ethers.parseEther("0.0003")) {
    const amt = funderBal - ethers.parseEther("0.0002");
    const ftx = await funder.sendTransaction({ to: owner.address, value: amt, ...GAS });
    record.txs.fund = ftx.hash; await ftx.wait(); save();
    console.log("funded", ethers.formatEther(amt), ftx.hash);
  }

  const shield = new ethers.Contract(SHIELD,
    loadArtifact("ShieldRouter.sol/ShieldRouter.json").abi, owner);

  // --- sync merkle leaves ---
  const iface = shield.interface;
  const latest = await provider.getBlockNumber();
  const byIndex = new Map();
  const ranges = [];
  for (let from = 149400000; from <= latest; from += 9000) {
    ranges.push([from, Math.min(from + 8999, latest)]);
  }
  for (let i = 0; i < ranges.length; i += 10) {
    const results = await Promise.all(ranges.slice(i, i + 10).map(([from, to]) =>
      provider.getLogs({
        address: SHIELD, fromBlock: from, toBlock: to,
        topics: [[iface.getEvent("Deposit").topicHash, iface.getEvent("NoteMinted").topicHash]],
      })));
    for (const logs of results) for (const l of logs) {
      const ev = iface.parseLog(l);
      byIndex.set(Number(ev.args.index), ev.args.commitment);
    }
  }
  const leaves = [...byIndex.keys()].sort((a, b) => a - b).map((i) => byIndex.get(i));
  console.log("leaves", leaves.length, "nextIndex", (await shield.nextIndex()).toString());
  if (BigInt(leaves.length) !== (await shield.nextIndex())) throw new Error("leaf sync mismatch");
  const client = new Client(shield, owner, owner);
  client.tree = new N.MerkleTree(leaves);

  // --- recover leftover BNB notes from 2026-12-22 runs ---
  const recoverSpecs = [
    ["v2-sub2-change", "flap-presale-testnet-v2-notes.json", (d) => d.sub2.changeNote],
    ["v2-redeem-change", "flap-presale-testnet-v2-notes.json", (d) => d.redeem.changeNote],
    ["usd-sub1-change", "flap-presale-usd-testnet-notes.json", (d) => d.sub1.changeNote],
  ];
  record.recovered = [];
  if (fs.existsSync(RECORD)) {
    try { record.recovered = JSON.parse(fs.readFileSync(RECORD, "utf8")).recovered || []; } catch {}
  }
  for (const [label, file, pick] of recoverSpecs) {
    const d = JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const note = N.deserializeNote(pick(d));
    if (leaves[note.index] !== note.commitment) throw new Error(label + " leaf mismatch");
    if (await shield.nullifierUsed(N.nullifierOf(note))) {
      console.log("recover skip (spent)", label); continue;
    }
    const wd = await client.withdraw({
      note, token: null, amountW: note.amount, recipient: owner.address, overrides: GAS,
    });
    if (!record.recovered.some((r) => r.label === label)) {
      record.recovered.push({ label, amount: ethers.formatEther(note.amount), tx: wd.receipt.hash });
    }
    save();
    console.log("recovered", label, ethers.formatEther(note.amount), wd.receipt.hash);
  }
  console.log("owner after recovery", ethers.formatEther(await provider.getBalance(owner.address)));

  // --- deploy presale + register channel ---
  const dep = await deployContract(owner,
    loadArtifact("FlapPresale.sol/FlapPrivacyPresale.json"), {},
    [SHIELD, PORTAL, owner.address, "0xD99D1c33F9fC3444f8101754aBC46c52416550D1", "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd"], GAS);
  record.presale = dep.address; record.txs.deployPresale = dep.txHash;
  record.deployGas = dep.gasUsed.toString(); save();
  console.log("presale", dep.address, dep.txHash, "gas", dep.gasUsed.toString());
  const presale = dep.contract;
  let channel = 7;
  while ((await shield.channels(channel))[0] !== ethers.ZeroAddress) channel++;
  const regTx = await shield.registerChannel(channel, dep.address, 4, GAS);
  record.channel = channel; record.txs.registerChannel = regTx.hash;
  const regRc = await regTx.wait(); record.registerGas = regRc.gasUsed.toString(); save();
  console.log("channel", channel, regTx.hash, "gas", regRc.gasUsed.toString());

  record.constants = {
    minSubscribeGrossBnb: ethers.formatEther(await presale.MIN_SUBSCRIBE_GROSS_BNB()),
    // internal constants (no getters, contract-size limit); values
    // mirrored here and in the v1 report for frontend config:
    minSubscribeNetBnb: "0.0099", maxSubscribeNetBnb: "1.002024291497975708",
    maxShareNotePoolBnb: "1.0", smallSubscribeGrossBnb: "0.05",
    batchTriggerCount: "10", batchMaxWait: "86400",
    deployedBytecodeSize: ((await provider.getCode(dep.address)).length - 2) / 2,
  };
  save();
  console.log("constants", record.constants);

  // --- create project ---
  const g = grindSalt("unnamed-presale-v1-testnet-" + Date.now());
  const creatorSecret = N.randomField();
  const creatorOwnerId = P.ownerId(creatorSecret);
  const creatorBlinding = N.randomField();
  notes.creator = { creatorSecret, creatorBlinding };
  record.salt = g.salt; record.predictedFlapToken = g.token;
  record.saltIterations = g.iterations; save(); saveNotes();
  const meta = process.env.META || "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
  const createTx = await presale.createProject({
    name: "Unnamed Presale V1 Test", symbol: "UPV1", meta, salt: g.salt, dexId: 0,
    quoteToken: ethers.ZeroAddress, targetQuote: TARGET, minSubscribeQuote: 0,
    duration: 7 * 24 * 3600, creatorOwnerId, creatorBlinding,
  }, GAS);
  const createRc = await createTx.wait();
  const pid = await presale.projectCount();
  const proj0 = await presale.getProject(pid);
  record.projectId = pid.toString(); record.shareToken = proj0.shareToken;
  record.txs.createProject = createRc.hash; record.createGas = createRc.gasUsed.toString();
  record.minSubscribeQuote = ethers.formatEther(proj0.minSubscribeQuote);
  record.bounds = {
    minSubscribeQuote: ethers.formatEther(proj0.minSubscribeQuote),
    remainingPool: ethers.formatEther(await presale.remaining(pid)),
    maxRedeemShares: ethers.formatEther(await presale.maxRedeemShares(pid)),
  };
  save();
  console.log("project", pid.toString(), "share", proj0.shareToken, "bounds", record.bounds);

  // --- deposit 0.02 ---
  const dep1 = await client.deposit(ethers.parseEther("0.02"), GAS);
  notes.depositNote = dep1.note; saveNotes();
  record.txs.deposit = dep1.receipt.hash; save();
  console.log("deposit", dep1.receipt.hash);

  // --- below-min subscribe must revert on chain (gross 0.005) ---
  // client.trade sends the tx; a revert surfaces as a thrown wait.
  // The note is not spent (whole tx rolls back).
  try {
    await client.trade({
      note: dep1.note, token: proj0.shareToken, isBuy: true, channelId: BigInt(channel),
      amountX: ethers.parseEther("0.005"), minAmountOut: 1n, overrides: { ...GAS, gasLimit: 2000000 },
    });
    throw new Error("below-min subscribe unexpectedly succeeded");
  } catch (e) {
    if (String(e.message).includes("unexpectedly")) throw e;
    record.belowMin = { gross: "0.005", reverted: true, error: String(e.message).slice(0, 200) };
    if (e.receipt) record.belowMin.tx = e.receipt.hash;
    save();
    console.log("below-min reverted as expected:", record.belowMin.error);
  }
  const poolAfterBelowMin = (await presale.getProject(pid)).poolRaised;
  if (poolAfterBelowMin !== 0n) throw new Error("below-min took funds");
  // tree unchanged by the reverted tx; deposit note still spendable

  // --- exact-min subscribe: gross 0.01 -> pool 0.00988, small class ---
  const sub1 = await client.trade({
    note: dep1.note, token: proj0.shareToken, isBuy: true, channelId: BigInt(channel),
    amountX: ethers.parseEther("0.01"), minAmountOut: ethers.parseEther("0.00988"), overrides: GAS,
  });
  notes.sub1 = { changeNote: sub1.changeNote, outNote: sub1.outNote }; saveNotes();
  record.txs.subscribeMin = sub1.receipt.hash;
  record.subscribeMin = {
    gross: "0.01", shares: ethers.formatEther(sub1.amountY),
    fee: ethers.formatEther(sub1.fee),
    smallSubscribed: sub1.receipt.logs.some((l) => {
      try { return presale.interface.parseLog(l)?.name === "SmallSubscribed"; } catch { return false; }
    }),
  };
  save();
  console.log("subscribeMin", record.subscribeMin);
  if (!record.subscribeMin.smallSubscribed) throw new Error("SmallSubscribed not emitted");

  // --- partial exit: sell 0.004 shares, router 1% is the exit fee ---
  const exit = await client.trade({
    note: sub1.outNote, token: proj0.shareToken, isBuy: false, channelId: BigInt(channel),
    amountX: ethers.parseEther("0.004"), minAmountOut: 1n, overrides: GAS,
  });
  notes.exit = { changeNote: exit.changeNote, outNote: exit.outNote }; saveNotes();
  record.txs.exit = exit.receipt.hash;
  record.exit = { shares: "0.004", grossOut: "0.004", netBnbNote: ethers.formatEther(exit.amountY), fee: ethers.formatEther(exit.fee) };
  save();
  console.log("exit", record.exit);

  // --- exact-fill below minimum: remaining 0.00912 pool, gross < 0.01 ---
  const remaining = await presale.remaining(pid);
  const gross2 = grossForPool(remaining);
  console.log("remaining", ethers.formatEther(remaining), "fill gross", ethers.formatEther(gross2));
  if (gross2 >= ethers.parseEther("0.01")) throw new Error("fill gross not below min; adjust target");
  const sub2 = await client.trade({
    note: sub1.changeNote, token: proj0.shareToken, isBuy: true, channelId: BigInt(channel),
    amountX: gross2, minAmountOut: remaining, overrides: GAS,
  });
  notes.sub2 = { changeNote: sub2.changeNote, outNote: sub2.outNote }; saveNotes();
  record.txs.subscribeExactFill = sub2.receipt.hash;
  record.subscribeExactFill = {
    gross: ethers.formatEther(gross2), shares: ethers.formatEther(sub2.amountY),
    fee: ethers.formatEther(sub2.fee), belowMin: gross2 < ethers.parseEther("0.01"),
  };
  save();
  console.log("subscribeExactFill", record.subscribeExactFill,
    "state", (await presale.stateOf(pid)).toString());

  // --- launch ---
  const launchTx = await presale.launch(pid, { ...GAS, gasLimit: 4000000 });
  const launchRc = await launchTx.wait();
  const proj1 = await presale.getProject(pid);
  record.txs.launch = launchRc.hash; record.launchGas = launchRc.gasUsed.toString();
  record.flapToken = proj1.flapToken;
  record.flapTotal = ethers.formatEther(proj1.flapTotal);
  record.launchRefund = ethers.formatEther(proj1.launchRefund);
  record.creatorPending = ethers.formatEther(proj1.creatorPending);
  save();
  console.log("launch", launchRc.hash, "flap", proj1.flapToken, "total", record.flapTotal,
    "gas", record.launchGas);
  if (proj1.flapToken.toLowerCase() !== g.token.toLowerCase()) throw new Error("flap token != predicted");

  // --- redeem: unwrap both share notes to fresh, permit, dust buy ---
  const fresh = ethers.Wallet.createRandom();
  notes.fresh = { address: fresh.address, privateKey: fresh.privateKey }; saveNotes();
  const shareNotes = [exit.changeNote, sub2.outNote]; // 0.00588 + 0.00912 = 0.015
  record.txs.unwrap = [];
  for (const sn of shareNotes) {
    const w = await client.withdraw({
      note: sn, token: proj0.shareToken, amountW: sn.amount, recipient: fresh.address, overrides: GAS,
    });
    record.txs.unwrap.push(w.receipt.hash); save();
    console.log("unwrap", ethers.formatEther(sn.amount), w.receipt.hash);
  }
  const shareTok = new ethers.Contract(proj0.shareToken,
    loadArtifact("FlapPresale.sol/PresaleShareToken.json").abi, provider);
  const freshShares = await shareTok.balanceOf(fresh.address);
  console.log("fresh shares", ethers.formatEther(freshShares));
  const deadline = Math.floor(Date.now() / 1000) + 3600;
  const sig = await fresh.signTypedData(
    { name: await shareTok.name(), version: "1", chainId: 97, verifyingContract: proj0.shareToken },
    { Permit: [
      { name: "owner", type: "address" }, { name: "spender", type: "address" },
      { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" }] },
    { owner: fresh.address, spender: dep.address, value: freshShares, nonce: 0, deadline });
  const { v, r, s } = ethers.Signature.from(sig);
  const extra = ethers.AbiCoder.defaultAbiCoder().encode(
    ["uint256", "address", "uint256", "uint256", "uint8", "bytes32", "bytes32"],
    [pid, fresh.address, freshShares, deadline, v, r, s]);
  const redeem = await client.trade({
    note: exit.outNote, token: proj1.flapToken, isBuy: true, channelId: BigInt(channel),
    extraData: extra, amountX: ethers.parseEther("0.0001"), minAmountOut: 1n, overrides: GAS,
  });
  notes.redeem = { changeNote: redeem.changeNote, outNote: redeem.outNote }; saveNotes();
  record.txs.redeem = redeem.receipt.hash;
  record.redeem = {
    shares: ethers.formatEther(freshShares), flapNote: ethers.formatEther(redeem.amountY),
    fee: ethers.formatEther(redeem.fee),
    smallRedeemed: redeem.receipt.logs.some((l) => {
      try { return presale.interface.parseLog(l)?.name === "SmallRedeemed"; } catch { return false; }
    }),
  };
  save();
  console.log("redeem", record.redeem);

  // --- flush creator fees ---
  const flushTx = await presale.flushCreatorFees(pid, 0, GAS);
  const flushRc = await flushTx.wait();
  client.sync(flushRc);
  record.txs.flushCreator = flushRc.hash; save();
  console.log("flushCreator", flushRc.hash, "amount", record.creatorPending);

  // --- sell half the flap note via flap Portal channel 3 ---
  const sellAmt = redeem.amountY / 2n;
  const sell = await client.trade({
    note: redeem.outNote, token: proj1.flapToken, isBuy: false, channelId: 3n,
    amountX: sellAmt, minAmountOut: 1n, overrides: GAS,
  });
  notes.sell = { changeNote: sell.changeNote, outNote: sell.outNote }; saveNotes();
  record.txs.sellFlap = sell.receipt.hash;
  record.sellFlap = { flapIn: ethers.formatEther(sellAmt), netBnbNote: ethers.formatEther(sell.amountY), fee: ethers.formatEther(sell.fee) };
  save();
  console.log("sellFlap", record.sellFlap);

  // --- withdraw the BNB note to owner ---
  const wd = await client.withdraw({
    note: sell.outNote, token: null, amountW: sell.outNote.amount, recipient: owner.address, overrides: GAS,
  });
  record.txs.withdraw = wd.receipt.hash; save();
  console.log("withdraw", wd.receipt.hash, ethers.formatEther(sell.outNote.amount));

  record.ownerBalanceAfter = ethers.formatEther(await provider.getBalance(owner.address));
  record.presaleBalanceAfter = ethers.formatEther(await provider.getBalance(dep.address));
  const projF = await presale.getProject(pid);
  record.finalProject = {
    launched: projF.launched, flapRemaining: ethers.formatEther(projF.flapRemaining),
    creatorPending: ethers.formatEther(projF.creatorPending),
    launchRefundRemaining: ethers.formatEther(projF.launchRefundRemaining),
  };
  save();
  console.log("DONE", JSON.stringify(record, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
