// UNNAMED flap-route privacy presale: BSC testnet (97) real run.
// Deploy FlapPrivacyPresale, register ShieldRouter channel, then
// deposit -> subscribe -> partial exit (1%) -> fill -> launch()
// (Portal.newTokenV7, small target, curve stage) -> redeem shares
// to a flap privacy note -> flush creator fees -> sell flap note
// via flap Portal channel -> withdraw. Testnet only; aborts on 56.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("./note-multi");
const P = require("./poseidon2");
const { deployContract, loadArtifact } = require("./deploy");
const { Client } = require("./flow");

const ROOT = path.join(__dirname, "..");
const GAS = { gasPrice: 100_000_000n }; // 0.1 gwei, as prior testnet runs
const SHIELD = process.env.SHIELD || "0xd7931429Ad66c04B792a3242Def78f410558FB44"; // any-recipient router
const PORTAL = "0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9";
const TOKEN_IMPL_V3 = "0x8888b50ecf597d1c00d51d33a55161095a793333"; // verified 2026-12-22
const RECORD = path.join(ROOT, process.env.RECORD || "deployments.flap-presale-testnet.json");
const NOTES = path.join(ROOT, process.env.NOTES || "flap-presale-testnet-notes.json");
const TARGET = ethers.parseEther("0.02");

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
// gross BNB note spend so poolIn == wanted (router 1% + creator 0.2%)
function grossForPool(presale, wanted) {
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
  if ((await provider.getBalance(owner.address)) < ethers.parseEther("0.045")) {
    const funder = new ethers.Wallet(keyFrom(
      path.join(process.env.HOME, "workspace/sanyang-bsc/.mainnet-deployer.json"),
      "0xdA7ca138B4102baaf6039E2fe8b589Cf95f737bC"), provider);
    const ftx = await funder.sendTransaction({ to: owner.address, value: ethers.parseEther("0.03"), ...GAS });
    record.txs.fund = ftx.hash; await ftx.wait(); save();
    console.log("funded", ftx.hash);
  }

  // --- deploy presale + register channel ---
  const dep = await deployContract(owner,
    loadArtifact("FlapPresale.sol/FlapPrivacyPresale.json"), {},
    [SHIELD, PORTAL, owner.address, "0xD99D1c33F9fC3444f8101754aBC46c52416550D1", "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd"], GAS);
  record.presale = dep.address; record.txs.deployPresale = dep.txHash;
  record.deployGas = dep.gasUsed.toString(); save();
  console.log("presale", dep.address, dep.txHash);
  const presale = dep.contract;
  const shield = new ethers.Contract(SHIELD,
    loadArtifact("ShieldRouter.sol/ShieldRouter.json").abi, owner);
  let channel = 7;
  while ((await shield.channels(channel))[0] !== ethers.ZeroAddress) channel++;
  const regTx = await shield.registerChannel(channel, dep.address, 4, GAS); // KIND_OTHER
  record.channel = channel; record.txs.registerChannel = regTx.hash;
  await regTx.wait(); save();
  console.log("channel", channel, regTx.hash);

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

  // --- create project (salt ground for 8888 against tokenImplV3) ---
  const g = grindSalt("unnamed-presale-testnet-" + Date.now());
  const creatorSecret = N.randomField();
  const creatorOwnerId = P.ownerId(creatorSecret);
  const creatorBlinding = N.randomField();
  notes.creator = { creatorSecret, creatorBlinding };
  record.salt = g.salt; record.predictedFlapToken = g.token;
  record.saltIterations = g.iterations; save(); saveNotes();
  const meta = process.env.META || "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
  const createTx = await presale.createProject({
    name: "Unnamed Presale Test", symbol: "UPT", meta, salt: g.salt, dexId: 0, quoteToken: ethers.ZeroAddress,
    targetQuote: TARGET, minSubscribeQuote: 0, duration: 7 * 24 * 3600,
    creatorOwnerId, creatorBlinding,
  }, GAS);
  const createRc = await createTx.wait();
  const pid = await presale.projectCount();
  const proj0 = await presale.getProject(pid);
  record.projectId = pid.toString(); record.shareToken = proj0.shareToken;
  record.txs.createProject = createRc.hash; save();
  console.log("project", pid.toString(), "share", proj0.shareToken, "predicted flap", g.token);

  // --- deposit + subscribe partial ---
  const dep1 = await client.deposit(ethers.parseEther("0.035"), GAS);
  notes.depositNote = dep1.note; saveNotes();
  record.txs.deposit = dep1.receipt.hash; save();
  console.log("deposit", dep1.receipt.hash);

  const gross1 = grossForPool(presale, ethers.parseEther("0.012"));
  const sub1 = await client.trade({
    note: dep1.note, token: proj0.shareToken, isBuy: true, channelId: BigInt(channel),
    amountX: gross1, minAmountOut: ethers.parseEther("0.012"), overrides: GAS,
  });
  notes.sub1 = { changeNote: sub1.changeNote, outNote: sub1.outNote }; saveNotes();
  record.txs.subscribe1 = sub1.receipt.hash;
  record.subscribe1 = { gross: ethers.formatEther(gross1), shares: ethers.formatEther(sub1.amountY), fee: ethers.formatEther(sub1.fee) };
  save(); console.log("subscribe1", record.subscribe1);

  // --- partial exit: sell half the shares, router 1% is the exit fee ---
  const exit = await client.trade({
    note: sub1.outNote, token: proj0.shareToken, isBuy: false, channelId: BigInt(channel),
    amountX: ethers.parseEther("0.006"), minAmountOut: 1n, overrides: GAS,
  });
  notes.exit = { changeNote: exit.changeNote, outNote: exit.outNote }; saveNotes();
  record.txs.exit = exit.receipt.hash;
  record.exit = { shares: "0.006", grossOut: "0.006", netBnbNote: ethers.formatEther(exit.amountY), fee: ethers.formatEther(exit.fee) };
  save(); console.log("exit", record.exit);

  // --- fill exactly to target ---
  const remaining = await presale.remaining(pid);
  const gross2 = grossForPool(presale, remaining);
  const sub2 = await client.trade({
    note: sub1.changeNote, token: proj0.shareToken, isBuy: true, channelId: BigInt(channel),
    amountX: gross2, minAmountOut: remaining, overrides: GAS,
  });
  notes.sub2 = { changeNote: sub2.changeNote, outNote: sub2.outNote }; saveNotes();
  record.txs.subscribe2 = sub2.receipt.hash;
  record.subscribe2 = { gross: ethers.formatEther(gross2), shares: ethers.formatEther(sub2.amountY), fee: ethers.formatEther(sub2.fee) };
  save(); console.log("subscribe2", record.subscribe2,
    "state", (await presale.stateOf(pid)).toString());

  // --- launch: Portal.newTokenV7 atomic first buy (curve stage at 0.02) ---
  const presaleBalBefore = await provider.getBalance(dep.address);
  const launchTx = await presale.launch(pid, { ...GAS, gasLimit: 4000000 });
  const launchRc = await launchTx.wait();
  const proj1 = await presale.getProject(pid);
  record.txs.launch = launchRc.hash;
  record.flapToken = proj1.flapToken;
  record.flapTotal = ethers.formatEther(proj1.flapTotal);
  record.launchRefund = ethers.formatEther(proj1.launchRefund);
  record.presaleBalBeforeLaunch = ethers.formatEther(presaleBalBefore);
  record.presaleBalAfterLaunch = ethers.formatEther(await provider.getBalance(dep.address));
  record.creatorPending = ethers.formatEther(proj1.creatorPending);
  save(); console.log("launch", launchRc.hash, "flap", proj1.flapToken,
    "flapTotal", record.flapTotal, "refund", record.launchRefund);

  // --- redeem: unwrap both share notes to a fresh address, permit, dust buy ---
  const fresh = ethers.Wallet.createRandom();
  notes.fresh = { address: fresh.address, privateKey: fresh.privateKey }; saveNotes();
  const shareNotes = [exit.changeNote, sub2.outNote]; // 0.006 + 0.014 = 0.02
  record.txs.unwrap = [];
  for (const sn of shareNotes) {
    const w = await client.withdraw({
      note: sn, token: proj0.shareToken, amountW: sn.amount, recipient: fresh.address, overrides: GAS,
    });
    record.txs.unwrap.push(w.receipt.hash); save();
    console.log("unwrap", sn.amount.toString(), w.receipt.hash);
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
  record.redeem = { shares: ethers.formatEther(freshShares), flapNote: ethers.formatEther(redeem.amountY), fee: ethers.formatEther(redeem.fee) };
  save(); console.log("redeem", record.redeem);

  // --- flush creator fees into a privacy BNB note ---
  const flushTx = await presale.flushCreatorFees(pid, 0, GAS);
  const flushRc = await flushTx.wait();
  client.sync(flushRc);
  record.txs.flushCreator = flushRc.hash; save();
  console.log("flushCreator", flushRc.hash, "amount", record.creatorPending);

  // --- sell half the flap note via flap Portal channel 3 (curve stage) ---
  const sellAmt = redeem.amountY / 2n;
  const sell = await client.trade({
    note: redeem.outNote, token: proj1.flapToken, isBuy: false, channelId: 3n,
    amountX: sellAmt, minAmountOut: 1n, overrides: GAS,
  });
  notes.sell = { changeNote: sell.changeNote, outNote: sell.outNote }; saveNotes();
  record.txs.sellFlap = sell.receipt.hash;
  record.sellFlap = { flapIn: ethers.formatEther(sellAmt), netBnbNote: ethers.formatEther(sell.amountY), fee: ethers.formatEther(sell.fee) };
  save(); console.log("sellFlap", record.sellFlap);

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
