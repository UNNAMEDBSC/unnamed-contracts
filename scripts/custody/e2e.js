// E2E custodial TG flow on BSC testnet: new user -> deposit address ->
// fund it (simulating user transfer) -> auto sweep into pool ->
// buy MTAX -> sell half -> withdraw to arbitrary fresh address.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { Custody } = require("./custody");

const key = fs.readFileSync(path.join(__dirname, "..", "..", "..", "phase1", ".env.testnet"), "utf8")
  .match(/^PRIVATE_KEY=(.+)$/m)[1].trim();
const assert = (c, m) => { if (!c) throw new Error("ASSERT " + m); console.log("  ok:", m); };

(async () => {
  const dir = fs.mkdtempSync("/tmp/custody-e2e-");
  const c = new Custody({ relayerKey: key, dir,
    minDepositWei: ethers.parseEther("0.0001"),
    gasReserveWei: ethers.parseEther("0.00015") });
  const chatId = "e2e-user-1";
  const s0 = await c.status(chatId);
  console.log("deposit address", s0.depositAddress);
  assert(BigInt(s0.shieldedBnbWei) === 0n, "new user zero balance");

  // simulate user sending tBNB to personal deposit address
  const funder = new ethers.Wallet(key, c.provider);
  console.log("funder bal", ethers.formatEther(await c.provider.getBalance(funder.address)));
  const fundTx = await funder.sendTransaction({ to: s0.depositAddress, value: ethers.parseEther("0.00045") });
  await fundTx.wait();
  console.log("funded tx", fundTx.hash);

  const swept = await c.sweep(chatId);
  console.log("sweep", swept);
  assert(swept.swept && BigInt(swept.amountWei) === ethers.parseEther("0.0003"), "auto-swept 0.0003 into pool");
  const s1 = await c.status(chatId);
  assert(BigInt(s1.shieldedBnbWei) === ethers.parseEther("0.0003"), "shielded balance 0.0003");

  // buy 0.0001 BNB of MTAX (mock pool channel 101), two-step confirm
  const p1 = c.prepare(chatId, { kind: "buy", token: c.cfg.mockToken, amountWei: ethers.parseEther("0.0001").toString() });
  const buy = await c.confirm(chatId, p1);
  console.log("buy", buy);
  assert(BigInt(buy.feeWei) === ethers.parseEther("0.000001"), "buy fee exactly 1%");
  const s2 = await c.status(chatId);
  assert(s2.tokens.length === 1 && BigInt(s2.tokens[0].amount) > 0n, "token position held unnamed");
  console.log("position", s2.tokens[0].symbol, ethers.formatEther(BigInt(s2.tokens[0].amount)));

  // sell half
  const sellAmt = BigInt(s2.tokens[0].amount) / 2n;
  const p2 = c.prepare(chatId, { kind: "sell", token: c.cfg.mockToken, amountWei: sellAmt.toString() });
  const sell = await c.confirm(chatId, p2);
  console.log("sell", sell);
  assert(BigInt(sell.amountY) > 0n, "sell produced shielded BNB");

  // withdraw all shielded BNB to arbitrary fresh address
  const s3 = await c.status(chatId);
  const dest = ethers.Wallet.createRandom().address;
  const p3 = c.prepare(chatId, { kind: "withdraw", amountWei: s3.shieldedBnbWei, recipient: dest });
  const wd = await c.confirm(chatId, p3);
  console.log("withdraw", wd, "dest", dest);
  const destBal = await c.provider.getBalance(dest);
  assert(destBal === BigInt(s3.shieldedBnbWei), "arbitrary-address withdraw exact, zero fee");
  const s4 = await c.status(chatId);
  assert(BigInt(s4.shieldedBnbWei) === 0n, "shielded BNB drained");
  console.log("CUSTODY E2E PASS deposit->sweep->buy->sell->withdraw-any");
})().catch((e) => { console.error("CUSTODY E2E FAIL", e); process.exit(1); });
