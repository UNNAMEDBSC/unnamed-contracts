// BSC testnet (97 ONLY) redeploy: withdraw to ANY recipient.
// New VerifierWithdrawMulti (circuit no longer binds recipient to
// deposit origin) + new ShieldRouter; reuses spend verifier,
// adapters, mock pool. Flow withdraws to a FRESH address != depositor.
// No mainnet, no real funds.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("./note-multi");
const { deployContract, loadArtifact, contractAt } = require("./deploy");
const { Client, assertInvariant } = require("./flow");

const ROOT = path.join(__dirname, "..");
const RECORD = path.join(ROOT, "deployments.testnet.json");
const GAS = { gasPrice: 100_000_000n }; // 0.1 gwei
const REUSE = {
  Poseidon2T4: "0x798357A7D1Ab2A13BD13b538358BEDe2c6543eB5",
  Poseidon2T8: "0x2c53f208a22e154cdC8e005740371Ebe2dbAE6eE",
};
const fmt = (x) => ethers.formatEther(x);

function loadEnvFile(p) {
  const env = {};
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
  return env;
}

async function main() {
  if (!process.argv.includes("--network") ||
      process.argv[process.argv.indexOf("--network") + 1] !== "bscTestnet") {
    throw new Error("only --network bscTestnet; mainnet forbidden");
  }
  const rpc = process.env.BSC_TESTNET_RPC || "https://bsc-testnet-rpc.publicnode.com";
  const provider = new ethers.JsonRpcProvider(rpc, 97, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 97n) throw new Error("expected 97");
  const env = loadEnvFile(path.join(ROOT, "..", "phase1", ".env.testnet"));
  const wallet = new ethers.Wallet(env.PRIVATE_KEY, provider);
  const bal = async (a = wallet.address) =>
    BigInt(await provider.send("eth_getBalance", [a, "latest"]));
  console.log("wallet", wallet.address, "bal", fmt(await bal()));

  // top up from faucet wallet if needed (testnet only)
  if ((await bal()) < ethers.parseEther("0.002")) {
    const faucets = JSON.parse(fs.readFileSync(
      path.join(ROOT, "..", "..", "sanyang-bsc", ".faucet-wallets.json"), "utf8"));
    const fw = new ethers.Wallet(faucets[0].privateKey, provider);
    console.log("faucet", fw.address, "bal", fmt(await bal(fw.address)));
    const tx = await fw.sendTransaction({ to: wallet.address, value: ethers.parseEther("0.005"), ...GAS });
    await tx.wait();
    console.log("topped up 0.005 tBNB, tx", tx.hash, "bal", fmt(await bal()));
  }

  const record = JSON.parse(fs.readFileSync(RECORD, "utf8"));
  const assert = (c, label) => { if (!c) throw new Error("ASSERT " + label); console.log("  ✓", label); };
  const txInfo = (r) => ({ txHash: r.hash, blockNumber: r.blockNumber, gasUsed: r.gasUsed.toString() });

  const vw = await deployContract(wallet, loadArtifact("VerifierWithdrawMulti.sol/VerifierWithdrawMulti.json"), {}, [], GAS);
  console.log("VerifierWithdrawMulti(any-recipient)", vw.address, "tx", vw.txHash);
  const r = await deployContract(wallet, loadArtifact("ShieldRouter.sol/ShieldRouter.json"),
    REUSE, [record.addresses.VerifierSpendMulti, vw.address,
      wallet.address, wallet.address, wallet.address], GAS);
  const shield = r.contract;
  console.log("ShieldRouter(any-recipient)", r.address, "gas", r.gasUsed.toString(), "tx", r.txHash);
  assert((await shield.DEPOSIT_FEE_BPS()) === 0n, "deposit fee bps 0");
  assert((await shield.WITHDRAW_FEE_BPS()) === 0n, "withdraw fee bps 0");
  assert((await shield.TRADE_FEE_BPS()) === 100n, "trade fee 1%");
  assert((await shield.BUYBACK_SHARE_BPS()) === 5000n, "buyback share 50%");
  assert((await shield.RELAYER_SHARE_BPS()) === 1000n, "relayer share 10%");
  assert((await shield.DEV_SHARE_BPS()) === 4000n, "ops share 40%");

  const reg101 = (await shield.channels(101)).adapter === ethers.ZeroAddress
    ? await (await shield.registerChannel(101, record.addresses.AdapterMockV2, 1, GAS)).wait() : { hash: "already", gasUsed: 0n };
  const reg1 = (await shield.channels(1)).adapter === ethers.ZeroAddress
    ? await (await shield.registerChannel(1, record.addresses.AdapterPancakeV2, 1, GAS)).wait() : { hash: "already", gasUsed: 0n };
  const setBb = (await shield.buybackToken()) === record.addresses.MockTaxToken
    ? { hash: "already", gasUsed: 0n }
    : await (await shield.setBuybackToken(record.addresses.MockTaxToken, GAS)).wait();
  assert((await shield.buybackToken()) === record.addresses.MockTaxToken, "buyback token owner-configured");
  console.log("registered 101+1, buyback token set");

  const token = contractAt("MockTaxToken", "Mocks.sol/MockTaxToken.json", record.addresses.MockTaxToken, wallet);
  // reseed mock pool if drained
  if ((await bal(record.addresses.MockPancakeV2Router)) === 0n) {
    const mockV2 = contractAt("MockPancakeV2Router", "Mocks.sol/MockPancakeV2Router.json", record.addresses.MockPancakeV2Router, wallet);
    await (await token.approve(record.addresses.MockPancakeV2Router, ethers.parseEther("50000000"), GAS)).wait();
    const seed = await (await mockV2.seed(ethers.parseEther("50000000"), { value: ethers.parseEther("0.0005"), ...GAS })).wait();
    console.log("reseeded mock pool tx", seed.hash);
  }
  const client = new Client(shield, wallet, wallet);
  // rebuild local tree from chain (earlier deposits on this router)
  {
    const depLogs = await shield.queryFilter(shield.filters.Deposit(), (await provider.getBlockNumber()) - 9000, "latest");
    const mintLogs = await shield.queryFilter(shield.filters.NoteMinted(), (await provider.getBlockNumber()) - 9000, "latest");
    const all = [...depLogs, ...mintLogs].sort((a, b) => Number(a.args.index - b.args.index));
    for (const ev of all) client.tree.insert(ev.args.commitment);
    console.log("tree rebuilt, leaves", client.tree.size, "nextIndex", (await shield.nextIndex()).toString());
  }

  const dep = await client.deposit(ethers.parseEther("0.0002"), GAS);
  assert(dep.fee === 0n && dep.note.amount === ethers.parseEther("0.0002"), "deposit free: note == 0.0002");
  assert((await shield.bnbNoteOutstanding()) >= ethers.parseEther("0.0002"), "outstanding includes deposit");
  console.log("deposit tx", dep.receipt.hash);

  const buy = await client.trade({ note: dep.note, token: record.addresses.MockTaxToken,
    isBuy: true, channelId: 101, amountX: ethers.parseEther("0.0001"), minAmountOut: 1n, overrides: GAS });
  assert(buy.fee === ethers.parseEther("0.000001"), "buy fee 1% exact");
  let bk = await shield.protocolBuckets();
  assert(bk[0] === buy.fee / 2n && bk[1] === buy.fee / 10n && bk[2] === (buy.fee * 4n) / 10n,
    "buckets 50/10/40 exact after buy");
  console.log("buy tx", buy.receipt.hash, "amountY", fmt(buy.amountY), "buckets", bk.map(fmt).join("/"));
  await assertInvariant(shield, token, assert, "after buy");

  const sell = await client.trade({ note: buy.outNote, token: record.addresses.MockTaxToken,
    isBuy: false, channelId: 101, amountX: buy.amountY / 2n, minAmountOut: 1n, overrides: GAS });
  bk = await shield.protocolBuckets();
  const totalFees = await shield.totalProtocolFees();
  assert(bk[0] + bk[1] + bk[2] === totalFees, "buckets sum == total trade fees");
  console.log("sell tx", sell.receipt.hash, "netOut", fmt(sell.amountY), "fee", fmt(sell.fee),
    "buckets", bk.map(fmt).join("/"));
  await assertInvariant(shield, token, assert, "after sell");

  const fresh = ethers.Wallet.createRandom().address; // != depositor
  assert(fresh.toLowerCase() !== wallet.address.toLowerCase(), "fresh recipient != depositor");
  const wd = await client.withdraw({ note: sell.outNote, token: null, amountW: sell.outNote.amount, recipient: fresh, overrides: GAS });
  assert((await bal(fresh)) === sell.outNote.amount, "withdraw free to ANY address: exact");
  console.log("withdraw tx", wd.receipt.hash, "to fresh", fresh);
  await assertInvariant(shield, token, assert, "after withdraw");

  const balBefore2 = await bal();
  const ow = await (await shield.ownerWithdrawBuckets(wallet.address, GAS)).wait();
  const owGas = ow.gasUsed * (ow.gasPrice ?? GAS.gasPrice);
  assert((await bal()) - balBefore2 === totalFees - owGas, "owner withdrew all buckets exact");
  assert((await shield.protocolBuckets()).every((x) => x === 0n), "buckets emptied");
  console.log("ownerWithdrawBuckets tx", ow.hash);
  await assertInvariant(shield, token, assert, "final");

  record.addresses.ShieldRouterFeeV2 = record.addresses.ShieldRouter;
  record.addresses.VerifierWithdrawMultiFeeV2 = record.addresses.VerifierWithdrawMulti;
  record.addresses.ShieldRouter = r.address;
  record.addresses.VerifierWithdrawMulti = vw.address;
  record.anyRecipient = {
    note: "withdraw/unwrap to ANY recipient chosen by note owner (proof-bound); deposit/withdraw free; trade 1% 50/10/40",
    verifierWithdraw: { address: vw.address, txHash: vw.txHash, gasUsed: vw.gasUsed.toString() },
    deploy: { txHash: r.txHash, blockNumber: r.blockNumber, gasUsed: r.gasUsed.toString() },
    register101: txInfo(reg101), register1: txInfo(reg1), setBuybackToken: txInfo(setBb),
    flow: {
      deposit: { ...txInfo(dep.receipt), value: "0.0002", fee: "0" },
      buy: { ...txInfo(buy.receipt), amountX: "0.0001", fee: buy.fee.toString() },
      sell: { ...txInfo(sell.receipt), netOut: sell.amountY.toString(), fee: sell.fee.toString() },
      withdraw: { ...txInfo(wd.receipt), amount: sell.outNote.amount.toString(), fee: "0", recipient: fresh, recipientIsDepositor: false },
      ownerWithdrawBuckets: { ...txInfo(ow), amount: totalFees.toString() },
    },
    walletBalanceAfter: fmt(await bal()),
  };
  fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  // persist remaining notes (change) so nothing is lost
  fs.writeFileSync(path.join(ROOT, "testnet-demo-notes.json"), JSON.stringify({
    changeNote: N.serializeNote(buy.changeNote), tokenChangeNote: N.serializeNote(sell.changeNote),
    leaves: client.tree.leaves.map(String),
  }, null, 2) + "\n", { mode: 0o600 });
  console.log("DONE bal", fmt(await bal()));
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
