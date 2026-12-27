// UNNAMED flap-route privacy presale, NON-BNB quote: BSC testnet (97)
// real run with flap's testnet USD quote token
// (0x190C989D5665a0e404B444b53CAE9AbCfb600157, anyone-can-mint).
// Deploy FlapPrivacyPresale (with Pancake V2 conversion router),
// register ShieldRouter channel, create USD-quote project (target
// 100 USD, curve stage), then:
//   privacy subscribe (BNB note -> Pancake conversion -> USD pool ->
//   share note) -> privacy exit 20 shares (USD sold back to BNB note,
//   router 1%) -> public subscribe USD to fill exactly -> launch()
//   (Portal.newTokenV7 quoteToken=USD, dividendToken=USD) -> redeem
//   share note to flap privacy note (unwrap+permit+dust) ->
//   claimPublic -> flushCreatorFees (USD sold to BNB note) -> try
//   selling flap note via flap Portal channel 3 (records result,
//   USD-quote coin may not route to BNB) -> withdraw.
// Testnet only; aborts on chain != 97.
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
const USD = "0x190C989D5665a0e404B444b53CAE9AbCfb600157"; // flap testnet quote token (symbol USD)
const WBNB = "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd";
const PANCAKE_V2 = "0xD99D1c33F9fC3444f8101754aBC46c52416550D1"; // testnet router
const RECORD = path.join(ROOT, process.env.RECORD || "deployments.flap-presale-usd-testnet.json");
const NOTES = path.join(ROOT, process.env.NOTES || "flap-presale-usd-testnet-notes.json");
const TARGET = ethers.parseEther("100"); // 100 USD, curve stage

function keyFrom(file, wantAddr) {
  const s = fs.readFileSync(file, "utf8");
  for (const k of s.match(/0x[0-9a-fA-F]{64}/g) || []) {
    if (new ethers.Wallet(k).address.toLowerCase() === wantAddr.toLowerCase()) return k;
  }
  throw new Error("key not found for " + wantAddr);
}
const ser = (o) => JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const fmt = (x) => ethers.formatEther(x);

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
// gross USD so public poolIn == wanted (protocol 1% + creator 0.2%)
function grossPublicForPool(wanted) {
  let gross = (wanted * 10000n) / 9880n;
  while (true) {
    const poolIn = gross - gross / 100n - (gross * 20n) / 10000n;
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
  const record = { chainId: 97, shield: SHIELD, portal: PORTAL, quoteToken: USD, pancakeV2: PANCAKE_V2, wbnb: WBNB, txs: {} };
  const save = () => fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  const notes = {};
  const saveNotes = () => fs.writeFileSync(NOTES, ser(notes) + "\n", { mode: 0o600 });
  console.log("owner", owner.address, fmt(await provider.getBalance(owner.address)));
  if ((await provider.getBalance(owner.address)) < ethers.parseEther("0.02")) {
    const funder = new ethers.Wallet(keyFrom(
      path.join(process.env.HOME, "workspace/sanyang-bsc/.mainnet-deployer.json"),
      "0xdA7ca138B4102baaf6039E2fe8b589Cf95f737bC"), provider);
    const ftx = await funder.sendTransaction({ to: owner.address, value: ethers.parseEther("0.03"), ...GAS });
    record.txs.fund = ftx.hash; await ftx.wait(); save();
    console.log("funded", ftx.hash);
  }
  const usd = new ethers.Contract(USD, [
    "function balanceOf(address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)",
    "function mint(address,uint256)",
    "function symbol() view returns (string)",
  ], owner);
  const pancake = new ethers.Contract(PANCAKE_V2, [
    "function getAmountsOut(uint256,address[]) view returns (uint256[])",
    "function getAmountsIn(uint256,address[]) view returns (uint256[])",
  ], provider);
  console.log("quote symbol", await usd.symbol(),
    "0.001 BNB -> USD", fmt((await pancake.getAmountsOut(ethers.parseEther("0.001"), [WBNB, USD]))[1]));

  // --- deploy presale + register channel ---
  const dep = await deployContract(owner,
    loadArtifact("FlapPresale.sol/FlapPrivacyPresale.json"), {},
    [SHIELD, PORTAL, owner.address, PANCAKE_V2, WBNB], GAS);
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

  // --- create USD-quote project ---
  const g = grindSalt("unnamed-presale-usd-testnet-" + Date.now());
  const creatorSecret = N.randomField();
  const creatorOwnerId = P.ownerId(creatorSecret);
  const creatorBlinding = N.randomField();
  notes.creator = { creatorSecret, creatorBlinding };
  record.salt = g.salt; record.predictedFlapToken = g.token;
  record.saltIterations = g.iterations; save(); saveNotes();
  const meta = process.env.META || "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
  const createTx = await presale.createProject({
    name: "Unnamed USD Presale Test", symbol: "UUPT", meta, salt: g.salt, dexId: 0,
    quoteToken: USD, targetQuote: TARGET, minSubscribeQuote: ethers.parseEther("0.5"), duration: 7 * 24 * 3600,
    creatorOwnerId, creatorBlinding,
  }, GAS);
  const createRc = await createTx.wait();
  const pid = await presale.projectCount();
  const proj0 = await presale.getProject(pid);
  record.projectId = pid.toString(); record.shareToken = proj0.shareToken;
  record.txs.createProject = createRc.hash; save();
  console.log("project", pid.toString(), "share", proj0.shareToken, "predicted flap", g.token);

  // --- deposit BNB + privacy subscribe (conversion) ~60 USD pool ---
  const dep1 = await client.deposit(ethers.parseEther("0.005"), GAS);
  notes.depositNote = dep1.note; saveNotes();
  record.txs.deposit = dep1.receipt.hash; save();
  console.log("deposit", dep1.receipt.hash);
  const [quoteTotal] = await presale.quoteForPool(ethers.parseEther("60"));
  const netNeeded = (await pancake.getAmountsIn(quoteTotal, [WBNB, USD]))[0];
  const grossBnb = (netNeeded * 10000n) / 9900n + 1n;
  console.log("privacy subscribe gross BNB", fmt(grossBnb), "for ~60 USD pool");
  const sub1 = await client.trade({
    note: dep1.note, token: proj0.shareToken, isBuy: true, channelId: BigInt(channel),
    amountX: grossBnb, minAmountOut: ethers.parseEther("57"), overrides: GAS,
  });
  notes.sub1 = { changeNote: sub1.changeNote, outNote: sub1.outNote }; saveNotes();
  record.txs.subscribePrivacy = sub1.receipt.hash;
  let proj = await presale.getProject(pid);
  record.subscribePrivacy = {
    grossBnb: fmt(grossBnb), protocolFeeBnb: fmt(sub1.fee),
    sharesUsd: fmt(sub1.amountY), poolRaisedUsd: fmt(proj.poolRaised),
    creatorPendingUsd: fmt(proj.creatorPending),
    presaleUsdBal: fmt(await usd.balanceOf(dep.address)),
  };
  save(); console.log("subscribePrivacy", record.subscribePrivacy);

  // --- privacy exit 20 shares: USD slice sold back to BNB note ---
  const exitShares = ethers.parseEther("20");
  const expectedBnb = (await pancake.getAmountsOut(exitShares, [USD, WBNB]))[1];
  const exit = await client.trade({
    note: sub1.outNote, token: proj0.shareToken, isBuy: false, channelId: BigInt(channel),
    amountX: exitShares, minAmountOut: (expectedBnb * 90n) / 100n, overrides: GAS,
  });
  notes.exit = { changeNote: exit.changeNote, outNote: exit.outNote }; saveNotes();
  record.txs.exitPrivacy = exit.receipt.hash;
  proj = await presale.getProject(pid);
  record.exitPrivacy = {
    sharesUsd: "20", expectedGrossBnb: fmt(expectedBnb),
    netBnbNote: fmt(exit.amountY), protocolFeeBnb: fmt(exit.fee),
    poolRaisedUsd: fmt(proj.poolRaised),
  };
  save(); console.log("exitPrivacy", record.exitPrivacy);

  // --- public subscribe USD to fill exactly ---
  const remaining = await presale.remaining(pid);
  const grossUsd = grossPublicForPool(remaining);
  await (await usd.mint(owner.address, grossUsd, GAS)).wait();
  await (await usd.approve(dep.address, grossUsd, GAS)).wait();
  const feeBalBefore = await usd.balanceOf(owner.address); // feeRecipient == owner here
  const pubTx = await presale.subscribePublic(pid, grossUsd, owner.address, GAS);
  const pubRc = await pubTx.wait();
  record.txs.subscribePublic = pubRc.hash;
  proj = await presale.getProject(pid);
  record.subscribePublic = {
    grossUsd: fmt(grossUsd), poolInUsd: fmt(remaining),
    poolRaisedUsd: fmt(proj.poolRaised), creatorPendingUsd: fmt(proj.creatorPending),
    state: (await presale.stateOf(pid)).toString(),
    ownerUsdAfter: fmt(await usd.balanceOf(owner.address)),
    feeRecipientNote: "feeRecipient==owner, protocol 1% returned to owner balance",
    ownerUsdBeforeSubscribe: fmt(feeBalBefore),
  };
  save(); console.log("subscribePublic", record.subscribePublic);

  // --- launch: Portal.newTokenV7 quoteToken=USD ---
  const launchTx = await presale.launch(pid, { ...GAS, gasLimit: 6000000 });
  const launchRc = await launchTx.wait();
  const proj1 = await presale.getProject(pid);
  record.txs.launch = launchRc.hash;
  record.flapToken = proj1.flapToken;
  record.flapTotal = fmt(proj1.flapTotal);
  record.launchRefundUsd = fmt(proj1.launchRefund);
  record.creatorPendingUsdAtLaunch = fmt(proj1.creatorPending);
  record.presaleUsdAfterLaunch = fmt(await usd.balanceOf(dep.address));
  save(); console.log("launch", launchRc.hash, "flap", proj1.flapToken,
    "flapTotal", record.flapTotal, "refundUsd", record.launchRefundUsd,
    "presaleUsd", record.presaleUsdAfterLaunch);

  // --- redeem privacy share note (change note from exit) ---
  const fresh = ethers.Wallet.createRandom();
  notes.fresh = { address: fresh.address, privateKey: fresh.privateKey }; saveNotes();
  const shareNote = exit.changeNote;
  const w = await client.withdraw({
    note: shareNote, token: proj0.shareToken, amountW: shareNote.amount,
    recipient: fresh.address, overrides: GAS,
  });
  record.txs.unwrap = w.receipt.hash; save();
  const shareTok = new ethers.Contract(proj0.shareToken,
    loadArtifact("FlapPresale.sol/PresaleShareToken.json").abi, provider);
  const freshShares = await shareTok.balanceOf(fresh.address);
  console.log("fresh shares USD", fmt(freshShares));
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
  record.redeem = { sharesUsd: fmt(freshShares), flapNote: fmt(redeem.amountY), feeBnb: fmt(redeem.fee) };
  save(); console.log("redeem", record.redeem);

  // --- claimPublic for owner's public shares ---
  const ownerShares = await shareTok.balanceOf(owner.address);
  const claimTx = await presale.claimPublic(pid, ownerShares, owner.address, GAS);
  const claimRc = await claimTx.wait();
  record.txs.claimPublic = claimRc.hash;
  const flapTok = new ethers.Contract(proj1.flapToken,
    ["function balanceOf(address) view returns (uint256)"], provider);
  record.claimPublic = { sharesUsd: fmt(ownerShares), flapToOwner: fmt(await flapTok.balanceOf(owner.address)) };
  save(); console.log("claimPublic", record.claimPublic);

  // --- flush creator fees: USD -> BNB note ---
  const creatorPending = (await presale.getProject(pid)).creatorPending;
  const expectedFlushBnb = (await pancake.getAmountsOut(creatorPending, [USD, WBNB]))[1];
  const flushTx = await presale.flushCreatorFees(pid, (expectedFlushBnb * 95n) / 100n, GAS);
  const flushRc = await flushTx.wait();
  client.sync(flushRc);
  record.txs.flushCreator = flushRc.hash;
  record.flushCreator = { creatorPendingUsd: fmt(creatorPending), expectedBnb: fmt(expectedFlushBnb) };
  save(); console.log("flushCreator", record.flushCreator);

  // --- try selling half the flap note via flap Portal channel 3 ---
  try {
    const sellAmt = redeem.amountY / 2n;
    const sell = await client.trade({
      note: redeem.outNote, token: proj1.flapToken, isBuy: false, channelId: 3n,
      amountX: sellAmt, minAmountOut: 1n, overrides: GAS,
    });
    notes.sell = { changeNote: sell.changeNote, outNote: sell.outNote }; saveNotes();
    record.txs.sellFlap = sell.receipt.hash;
    record.sellFlap = { flapIn: fmt(sellAmt), netBnbNote: fmt(sell.amountY), feeBnb: fmt(sell.fee) };
    console.log("sellFlap OK", record.sellFlap);
  } catch (e) {
    record.sellFlap = { error: (e.shortMessage || e.message || String(e)).slice(0, 300) };
    console.log("sellFlap FAILED (recorded)", record.sellFlap.error);
  }
  save();

  // --- withdraw a BNB note (redeem change) to owner ---
  const wdNote = redeem.changeNote;
  if (wdNote.amount > 0n) {
    const wd = await client.withdraw({
      note: wdNote, token: null, amountW: wdNote.amount, recipient: owner.address, overrides: GAS,
    });
    record.txs.withdraw = wd.receipt.hash;
    record.withdrawBnb = fmt(wdNote.amount);
    save(); console.log("withdraw", wd.receipt.hash, record.withdrawBnb);
  }

  record.ownerBalanceAfter = fmt(await provider.getBalance(owner.address));
  record.presaleUsdAfter = fmt(await usd.balanceOf(dep.address));
  record.presaleBnbAfter = fmt(await provider.getBalance(dep.address));
  const projF = await presale.getProject(pid);
  record.finalProject = {
    launched: projF.launched, flapRemaining: fmt(projF.flapRemaining),
    creatorPendingUsd: fmt(projF.creatorPending),
    launchRefundRemainingUsd: fmt(projF.launchRefundRemaining),
  };
  save();
  console.log("DONE", JSON.stringify(record, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
