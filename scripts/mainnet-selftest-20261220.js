// UNNAMED mainnet small self-test: deposit 0.005 BNB -> buy USDT ->
// sell all USDT -> withdraw all shielded BNB back to deployer.
// Notes persist in ../mainnet-selftest-data (custody DB, encrypted secrets,
// saved before every broadcast). State file makes reruns resume, not redo.
"use strict";
process.env.NETWORK = "mainnet";
// 48.club serves recent logs (tree cache pre-seeded with leaf 0);
// publicnode rejects archive/tx-count requests, dataseed rejects getLogs.
process.env.CUSTODY_RPC_URL = process.env.CUSTODY_RPC_URL || "https://rpc-bsc.48.club";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { Custody } = require("./custody/custody");

const USDT = "0x55d398326f99059fF775485246999027B3197955";
const DEPOSIT = ethers.parseEther("0.005");
const key = fs.readFileSync((process.env.DEPLOYER_ENV_FILE || path.join(__dirname, "..", ".env.mainnet-deployer")), "utf8")
  .match(/^DEPLOYER_PRIVATE_KEY=(.+)$/m)[1].trim();
const dir = path.join(__dirname, "..", "mainnet-selftest-data");
fs.mkdirSync(dir, { recursive: true });
const stateFile = path.join(dir, "selftest-state.json");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
const saveState = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
const assert = (c, m) => { if (!c) throw new Error("ASSERT " + m); console.log("  ok:", m); };

(async () => {
  const c = new Custody({ relayerKey: key, dir });
  const chatId = "mainnet-selftest-20261220";
  const funder = new ethers.Wallet(key, c.provider);
  console.log("router", c.cfg.router, "chainId", c.cfg.chainId, "rpc", c.cfg.rpc);
  console.log("funder/relayer", funder.address, "bal", ethers.formatEther(await c.provider.getBalance(funder.address)));
  const s0 = await c.status(chatId);
  console.log("deposit address", s0.depositAddress, "shielded", ethers.formatEther(BigInt(s0.shieldedBnbWei)),
    "pending", ethers.formatEther(BigInt(s0.pendingWei)), "tokens", s0.tokens);
  state.depositAddress = s0.depositAddress; saveState();

  // 1) deposit 0.005 (fund personal address, sweep into pool)
  if (!state.depositTx) {
    let t = Date.now();
    if (BigInt(s0.shieldedBnbWei) === 0n && BigInt(s0.pendingWei) === 0n) {
      const fundTx = await funder.sendTransaction({ to: s0.depositAddress, value: DEPOSIT });
      await fundTx.wait();
      state.fundTx = fundTx.hash; saveState();
      console.log("fund tx", fundTx.hash, Date.now() - t, "ms");
    }
    t = Date.now();
    const swept = await c.sweep(chatId);
    console.log("sweep", swept, Date.now() - t, "ms");
    assert(swept.swept && BigInt(swept.amountWei) === DEPOSIT, "swept full 0.005, gas on relayer");
    state.depositTx = swept.txHash; state.depositMs = Date.now() - t; saveState();
  } else console.log("deposit already done", state.depositTx);
  const s1 = await c.status(chatId);
  console.log("shielded after deposit", ethers.formatEther(BigInt(s1.shieldedBnbWei)));

  // 2) buy USDT with full 0.005 (1% fee)
  if (!state.buyTx) {
    let t = Date.now();
    const p = await c.prepare(chatId, { kind: "buy", token: USDT, amountWei: DEPOSIT.toString() });
    const prepareMs = Date.now() - t;
    t = Date.now();
    const buy = await c.confirm(chatId, p);
    const confirmMs = Date.now() - t;
    console.log("buy", buy, "prepareMs", prepareMs, "confirmMs", confirmMs);
    assert(BigInt(buy.feeWei) === DEPOSIT / 100n, "buy fee exactly 1%");
    assert(BigInt(buy.amountY) > 0n, "bought USDT > 0");
    Object.assign(state, { buyTx: buy.txHash, buyAmountY: buy.amountY, buyFeeWei: buy.feeWei, buyPrepareMs: prepareMs, buyConfirmMs: confirmMs });
    saveState();
  } else console.log("buy already done", state.buyTx);
  const s2 = await c.status(chatId);
  console.log("position", s2.tokens, "shieldedBNB", ethers.formatEther(BigInt(s2.shieldedBnbWei)));
  const usdtPos = s2.tokens.find((x) => x.token.toLowerCase() === USDT.toLowerCase());
  assert(usdtPos && BigInt(usdtPos.amount) > 0n, "USDT position held");

  // 3) sell all USDT
  if (!state.sellTx) {
    let t = Date.now();
    const p = await c.prepare(chatId, { kind: "sell", token: USDT, amountWei: usdtPos.amount });
    const prepareMs = Date.now() - t;
    t = Date.now();
    const sell = await c.confirm(chatId, p);
    const confirmMs = Date.now() - t;
    console.log("sell", sell, "prepareMs", prepareMs, "confirmMs", confirmMs);
    assert(BigInt(sell.amountY) > 0n, "sell produced shielded BNB");
    Object.assign(state, { sellTx: sell.txHash, sellAmountY: sell.amountY, sellFeeWei: sell.feeWei, sellPrepareMs: prepareMs, sellConfirmMs: confirmMs });
    saveState();
  } else console.log("sell already done", state.sellTx);
  const s3 = await c.status(chatId);
  console.log("after sell shieldedBNB", ethers.formatEther(BigInt(s3.shieldedBnbWei)), "tokens", s3.tokens);

  // 4) withdraw all shielded BNB to deployer (arbitrary address, zero fee)
  if (!state.withdrawTx) {
    const amt = BigInt(s3.shieldedBnbWei);
    assert(amt > 0n, "shielded BNB to withdraw > 0");
    const before = await c.provider.getBalance(funder.address);
    const t = Date.now();
    const p = await c.prepare(chatId, { kind: "withdraw", amountWei: amt.toString(), recipient: funder.address });
    const wd = await c.confirm(chatId, p);
    const ms = Date.now() - t;
    const after = await c.provider.getBalance(funder.address);
    console.log("withdraw", wd, ms, "ms destDelta", ethers.formatEther(after - before));
    // dest is also relayer paying gas, so delta = amount - gas
    assert(after - before <= amt && after - before > amt - ethers.parseEther("0.001"), "withdraw landed (minus relayer gas)");
    Object.assign(state, { withdrawTx: wd.txHash, withdrawTxHashes: wd.txHashes, withdrawAmountWei: amt.toString(), withdrawMs: ms });
    saveState();
  } else console.log("withdraw already done", state.withdrawTx);
  const s4 = await c.status(chatId);
  console.log("final shieldedBNB", ethers.formatEther(BigInt(s4.shieldedBnbWei)), "tokens", s4.tokens,
    "funder bal", ethers.formatEther(await c.provider.getBalance(funder.address)));
  console.log("STATE", JSON.stringify(state, null, 2));
  console.log("MAINNET SELFTEST PASS deposit->buy USDT->sell->withdraw");
})().catch((e) => { console.error("MAINNET SELFTEST FAIL", e); saveState(); process.exit(1); });
