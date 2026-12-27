// Resume flap-presale testnet run after launch (redeem onwards).
// Reads deployments.flap-presale-testnet.json + notes (0600).
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("./note-multi");
const { loadArtifact } = require("./deploy");
const { Client } = require("./flow");

const ROOT = path.join(__dirname, "..");
const GAS = { gasPrice: 100_000_000n };
const SHIELD = "0x7a1a2d98CABF469A9304cfF76FF8789EE4742dCA";
const RECORD = path.join(ROOT, "deployments.flap-presale-testnet.json");
const NOTES = path.join(ROOT, "flap-presale-testnet-notes.json");
const ser = (o) => JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
function deser(o) {
  const n = { ...o };
  for (const k of ["assetId", "amount", "ownerSecret", "blinding", "origin",
    "originSalt", "originBlinding", "originSecret", "commitment"]) {
    if (n[k] != null) n[k] = BigInt(n[k]);
  }
  return n;
}
function keyFrom(file, wantAddr) {
  const s = fs.readFileSync(file, "utf8");
  for (const k of s.match(/0x[0-9a-fA-F]{64}/g) || []) {
    if (new ethers.Wallet(k).address.toLowerCase() === wantAddr.toLowerCase()) return k;
  }
  throw new Error("key not found");
}

async function main() {
  const provider = new ethers.JsonRpcProvider(
    "https://bsc-testnet-rpc.publicnode.com", 97, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 97n) throw new Error("not testnet");
  const owner = new ethers.Wallet(keyFrom(
    path.join(ROOT, "..", "phase1", ".env.testnet"),
    "0xb089dDdcC8483FcFED0CC13Dea7a85ab84D86457"), provider);
  const record = JSON.parse(fs.readFileSync(RECORD, "utf8"));
  const notes = JSON.parse(fs.readFileSync(NOTES, "utf8"));
  const save = () => fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  const saveNotes = () => fs.writeFileSync(NOTES, ser(notes) + "\n", { mode: 0o600 });
  const shield = new ethers.Contract(SHIELD,
    loadArtifact("ShieldRouter.sol/ShieldRouter.json").abi, owner);
  const presale = new ethers.Contract(record.presale,
    loadArtifact("FlapPresale.sol/FlapPrivacyPresale.json").abi, owner);
  const pid = BigInt(record.projectId);
  const proj = await presale.getProject(pid);
  console.log("presale", record.presale, "flap", proj.flapToken,
    "flapTotal", ethers.formatEther(proj.flapTotal));

  // sync leaves (parallel chunks)
  const iface = shield.interface;
  const latest = await provider.getBlockNumber();
  const ranges = [];
  for (let from = 149400000; from <= latest; from += 9000) {
    ranges.push([from, Math.min(from + 8999, latest)]);
  }
  const byIndex = new Map();
  for (let i = 0; i < ranges.length; i += 10) {
    const batch = ranges.slice(i, i + 10);
    const results = await Promise.all(batch.map(([from, to]) => provider.getLogs({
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
  const client = new Client(shield, owner, owner);
  client.tree = new N.MerkleTree(leaves);

  const fresh = new ethers.Wallet(notes.fresh.privateKey);
  const shareNotes = [deser(notes.exit.changeNote), deser(notes.sub2.outNote)];
  record.txs.unwrap = record.txs.unwrap || [];
  for (const sn of shareNotes) {
    const w = await client.withdraw({
      note: sn, token: record.shareToken, amountW: sn.amount,
      recipient: fresh.address, overrides: GAS,
    });
    record.txs.unwrap.push(w.receipt.hash); save();
    console.log("unwrap", ethers.formatEther(sn.amount), w.receipt.hash);
  }
  const shareTok = new ethers.Contract(record.shareToken,
    loadArtifact("FlapPresale.sol/PresaleShareToken.json").abi, provider);
  const freshShares = await shareTok.balanceOf(fresh.address);
  console.log("fresh shares", ethers.formatEther(freshShares));
  const deadline = Math.floor(Date.now() / 1000) + 3600;
  const sig = await fresh.signTypedData(
    { name: await shareTok.name(), version: "1", chainId: 97, verifyingContract: record.shareToken },
    { Permit: [
      { name: "owner", type: "address" }, { name: "spender", type: "address" },
      { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" }] },
    { owner: fresh.address, spender: record.presale, value: freshShares, nonce: 0, deadline });
  const { v, r, s } = ethers.Signature.from(sig);
  const extra = ethers.AbiCoder.defaultAbiCoder().encode(
    ["uint256", "address", "uint256", "uint256", "uint8", "bytes32", "bytes32"],
    [pid, fresh.address, freshShares, deadline, v, r, s]);
  const redeem = await client.trade({
    note: deser(notes.exit.outNote), token: proj.flapToken, isBuy: true,
    channelId: BigInt(record.channel), extraData: extra,
    amountX: ethers.parseEther("0.0001"), minAmountOut: 1n, overrides: GAS,
  });
  notes.redeem = { changeNote: redeem.changeNote, outNote: redeem.outNote }; saveNotes();
  record.txs.redeem = redeem.receipt.hash;
  record.redeem = { shares: ethers.formatEther(freshShares),
    flapNote: ethers.formatEther(redeem.amountY), fee: ethers.formatEther(redeem.fee) };
  save(); console.log("redeem", record.redeem);

  const flushTx = await presale.flushCreatorFees(pid, GAS);
  const flushRc = await flushTx.wait();
  client.sync(flushRc);
  record.txs.flushCreator = flushRc.hash; save();
  console.log("flushCreator", flushRc.hash);

  const sellAmt = redeem.amountY / 2n;
  const sell = await client.trade({
    note: redeem.outNote, token: proj.flapToken, isBuy: false, channelId: 3n,
    amountX: sellAmt, minAmountOut: 1n, overrides: GAS,
  });
  notes.sell = { changeNote: sell.changeNote, outNote: sell.outNote }; saveNotes();
  record.txs.sellFlap = sell.receipt.hash;
  record.sellFlap = { flapIn: ethers.formatEther(sellAmt),
    netBnbNote: ethers.formatEther(sell.amountY), fee: ethers.formatEther(sell.fee) };
  save(); console.log("sellFlap", record.sellFlap);

  const wd = await client.withdraw({
    note: sell.outNote, token: null, amountW: sell.outNote.amount,
    recipient: owner.address, overrides: GAS,
  });
  record.txs.withdraw = wd.receipt.hash; save();
  console.log("withdraw", wd.receipt.hash, ethers.formatEther(sell.outNote.amount));

  record.ownerBalanceAfter = ethers.formatEther(await provider.getBalance(owner.address));
  record.presaleBalanceAfter = ethers.formatEther(await provider.getBalance(record.presale));
  const projF = await presale.getProject(pid);
  record.finalProject = {
    launched: projF.launched, flapRemaining: ethers.formatEther(projF.flapRemaining),
    creatorPending: ethers.formatEther(projF.creatorPending),
    launchRefundRemaining: ethers.formatEther(projF.launchRefundRemaining),
  };
  save();
  console.log("DONE", JSON.stringify(record, null, 2));
}
main().catch((e) => { console.error(e.shortMessage || e.message, e.data || ""); process.exit(1); });
