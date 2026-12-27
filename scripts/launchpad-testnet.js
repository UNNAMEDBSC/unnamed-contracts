// UNNAMED privacy launchpad testnet (97 ONLY) deploy + live flow.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("./note-multi");
const P = require("./poseidon2");
const { deployContract, loadArtifact } = require("./deploy");
const { Client } = require("./flow");

const ROOT = path.join(__dirname, "..");
const GAS = { gasPrice: 100_000_000n };
const SHIELD = "0x7a1a2d98CABF469A9304cfF76FF8789EE4742dCA";
const PANCAKE = "0xD99D1c33F9fC3444f8101754aBC46c52416550D1";
const BUSD = "0x78867BbEeF44f2326bF8DDd1941a4439382EF2A7"; // testnet quote token stand-in for stock base
const RECORD = path.join(ROOT, "deployments.launchpad-testnet.json");

function keyFrom(file, wantAddr) {
  const s = fs.readFileSync(file, "utf8");
  for (const k of s.match(/0x[0-9a-fA-F]{64}/g) || []) {
    if (new ethers.Wallet(k).address.toLowerCase() === wantAddr.toLowerCase()) return k;
  }
  throw new Error("key not found for " + wantAddr);
}

async function main() {
  const provider = new ethers.JsonRpcProvider("https://bsc-testnet-rpc.publicnode.com", 97, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 97n) throw new Error("not testnet");
  const owner = new ethers.Wallet(keyFrom(path.join(ROOT, "..", "phase1", ".env.testnet"),
    "0xb089dDdcC8483FcFED0CC13Dea7a85ab84D86457"), provider);
  const funder = new ethers.Wallet(keyFrom(path.join(process.env.HOME, "workspace/sanyang-bsc/.mainnet-deployer.json"),
    "0xdA7ca138B4102baaf6039E2fe8b589Cf95f737bC"), provider);
  const record = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8"))
    : { chainId: 97, shield: SHIELD, pancakeRouter: PANCAKE, txs: {} };
  const save = () => fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  console.log("owner", owner.address, ethers.formatEther(await provider.getBalance(owner.address)));
  if ((await provider.getBalance(owner.address)) < ethers.parseEther("0.03")) {
    const tx = await funder.sendTransaction({ to: owner.address, value: ethers.parseEther("0.05"), ...GAS });
    record.txs.fund = tx.hash; await tx.wait(); save();
    console.log("funded", tx.hash);
  }

  const shield = new ethers.Contract(SHIELD, loadArtifact("ShieldRouter.sol/ShieldRouter.json").abi, owner);
  // deploy curve (production params: 16 BNB graduation)
  let dep;
  if (record.curve) {
    dep = { address: record.curve, contract: new ethers.Contract(record.curve,
      loadArtifact("Launchpad.sol/LaunchpadCurve.json").abi, owner) };
  } else {
    dep = await deployContract(owner, loadArtifact("Launchpad.sol/LaunchpadCurve.json"), {},
      [SHIELD, PANCAKE, ethers.parseEther("16")], GAS);
    record.curve = dep.address; record.txs.deployCurve = dep.txHash; save();
  }
  console.log("curve", dep.address, dep.txHash);
  const curve = dep.contract;
  const ch = await shield.channels(6);
  if (ch[0] === ethers.ZeroAddress) {
    const tx = await shield.registerChannel(6, dep.address, 5, GAS);
    record.txs.registerChannel5 = tx.hash; await tx.wait(); save();
    console.log("registered ch5", tx.hash);
  }

  // sync merkle tree leaves
  const iface = shield.interface;
  const latest = await provider.getBlockNumber();
  const byIndex = new Map();
  for (let from = 149400000; from <= latest; from += 9000) {
    const logs = await provider.getLogs({
      address: SHIELD, fromBlock: from, toBlock: Math.min(from + 8999, latest),
      topics: [[iface.getEvent("Deposit").topicHash, iface.getEvent("NoteMinted").topicHash]],
    });
    for (const l of logs) {
      const ev = iface.parseLog(l);
      byIndex.set(Number(ev.args.index), ev.args.commitment);
    }
  }
  const leaves = [...byIndex.keys()].sort((a, b) => a - b).map((i) => byIndex.get(i));
  console.log("leaves", leaves.length, "nextIndex", await shield.nextIndex());
  const client = new Client(shield, owner, owner);
  client.tree = new N.MerkleTree(leaves);

  const dep1 = await client.deposit(ethers.parseEther("0.01"), GAS);
  record.txs.deposit = dep1.receipt.hash; save();
  console.log("deposit", dep1.receipt.hash);

  // creator secrets (saved 0600, never printed)
  const creatorSecret = N.randomField();
  const creatorOwnerId = P.ownerId(creatorSecret);
  const feeBlinding = N.randomField();
  const salt = ethers.keccak256(ethers.toUtf8Bytes("unnamed-launch-" + Date.now()));
  const name = "Unnamed Launch Test", symbol = "ULT";
  const predicted = await curve.predictToken(name, symbol, salt);
  const extra = ethers.AbiCoder.defaultAbiCoder().encode(
    ["string", "string", "bytes32", "uint256", "uint256", "address", "uint256"],
    [name, symbol, salt, creatorOwnerId, feeBlinding, ethers.ZeroAddress, 0]);
  record.token = predicted; save();
  const createTx = await curve.createToken(extra, GAS);
  record.txs.createToken = createTx.hash; await createTx.wait(); save();
  console.log("created", predicted, createTx.hash);
  const buy1 = await client.trade({
    note: dep1.note, token: predicted, isBuy: true, channelId: 6n,
    extraData: extra, amountX: ethers.parseEther("0.004"), minAmountOut: 1n, overrides: GAS,
  });
  record.txs.launchBuy = buy1.receipt.hash;
  record.launchBuyTokens = ethers.formatEther(buy1.amountY);
  record.launchBuyFee = ethers.formatEther(buy1.fee); save();
  console.log("launch+firstbuy", buy1.receipt.hash, "tokens", record.launchBuyTokens, "fee", record.launchBuyFee);

  const buy2 = await client.trade({
    note: buy1.changeNote, token: predicted, isBuy: true, channelId: 6n,
    amountX: ethers.parseEther("0.002"), minAmountOut: 1n, overrides: GAS,
  });
  record.txs.buy2 = buy2.receipt.hash; record.buy2Tokens = ethers.formatEther(buy2.amountY); save();
  console.log("buy2", buy2.receipt.hash, record.buy2Tokens);

  const sell = await client.trade({
    note: buy1.outNote, token: predicted, isBuy: false, channelId: 6n,
    amountX: buy1.amountY / 2n, minAmountOut: 1n, overrides: GAS,
  });
  record.txs.sell = sell.receipt.hash; record.sellBnb = ethers.formatEther(sell.amountY);
  record.sellFee = ethers.formatEther(sell.fee); save();
  console.log("sell", sell.receipt.hash, record.sellBnb, "fee", record.sellFee);

  const flushTx = await curve.flushCreatorFees(predicted, GAS);
  record.txs.flushCreator = flushTx.hash; await flushTx.wait(); save();
  const c = await curve.curves(predicted);
  record.curveState = {
    baseAsset: c.baseAsset, target: ethers.formatEther(c.target),
    graduated: c.graduated, raised: ethers.formatEther(c.raised),
    sold: ethers.formatEther(c.sold), creatorFeesPaid: ethers.formatEther(c.creatorFeesPaid),
  };
  console.log("curve state", record.curveState);

  // scaled graduation demo: same code, tiny target, real Pancake testnet LP
  const dep2 = await deployContract(owner, loadArtifact("Launchpad.sol/LaunchpadCurve.json"), {},
    [SHIELD, PANCAKE, ethers.parseEther("0.0001")], GAS);
  record.scaledCurve = dep2.address; record.txs.deployScaled = dep2.txHash; save();
  const salt2 = ethers.keccak256(ethers.toUtf8Bytes("unnamed-grad-" + Date.now()));
  const pred2 = await dep2.contract.predictToken("Grad Test", "GRDT", salt2);
  const extra2 = ethers.AbiCoder.defaultAbiCoder().encode(
    ["string", "string", "bytes32", "uint256", "uint256", "address", "uint256"],
    ["Grad Test", "GRDT", salt2, creatorOwnerId, feeBlinding, ethers.ZeroAddress, 0]);
  const netIn = (ethers.parseEther("0.0001") * 9900n) / 9880n;
  const gtx = await dep2.contract.swap(address0(), pred2, netIn, 0, owner.address, extra2,
    { value: netIn, ...GAS });
  record.txs.graduation = gtx.hash; await gtx.wait();
  const c2 = await dep2.contract.curves(pred2);
  record.gradToken = pred2;
  record.gradState = { graduated: c2.graduated, pair: c2.pair, sold: ethers.formatEther(c2.sold) };
  save();
  console.log("graduation", gtx.hash, record.gradState);

  // stock-base demo on scaled curve: BUSD as quote stand-in
  const salt3 = ethers.keccak256(ethers.toUtf8Bytes("unnamed-stock-" + Date.now()));
  const pred3 = await dep2.contract.predictToken("Stock Test", "STKT", salt3);
  const extra3 = ethers.AbiCoder.defaultAbiCoder().encode(
    ["string", "string", "bytes32", "uint256", "uint256", "address", "uint256"],
    ["Stock Test", "STKT", salt3, creatorOwnerId, feeBlinding, BUSD, ethers.parseEther("0.05")]);
  const stx = await dep2.contract.swap(address0(), pred3, ethers.parseEther("0.00005"), 0,
    owner.address, extra3, { value: ethers.parseEther("0.00005"), ...GAS });
  record.txs.stockLaunchBuy = stx.hash; await stx.wait();
  const c3 = await dep2.contract.curves(pred3);
  record.stockToken = pred3;
  record.stockState = {
    baseAsset: c3.baseAsset, target: ethers.formatEther(c3.target),
    raised: ethers.formatEther(c3.raised), sold: ethers.formatEther(c3.sold),
  };
  save();
  console.log("stock base", stx.hash, record.stockState);

  fs.writeFileSync(path.join(ROOT, "launchpad-testnet-notes.json"), JSON.stringify({
    creatorSecret: String(creatorSecret), feeBlinding: String(feeBlinding),
  }), { mode: 0o600 });
  console.log("DONE", JSON.stringify(record, null, 2));
}
function address0() { return ethers.ZeroAddress; }
main().catch((e) => { console.error(e); process.exit(1); });
