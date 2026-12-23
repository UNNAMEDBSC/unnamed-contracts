// UNNAMED mainnet multi-hop (channel 4) small self-test:
// deposit 0.003 BNB -> buy 0.002 BNB of 善绵绵 (POPMARTB-paired
// coin-stock meme) -> sell all -> withdraw shielded BNB to deployer.
// Resumable via state file; notes persist in mainnet-selftest-data.
"use strict";
process.env.NETWORK = "mainnet";
process.env.CUSTODY_RPC_URL = process.env.CUSTODY_RPC_URL || "https://rpc-bsc.48.club";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { Custody } = require("./custody/custody");

const TOKEN = "0x5384d176485abf7bfa98c97092771c6db24e7777"; // 善绵绵 / POPMARTB
const DEPOSIT = ethers.parseEther("0.003");
const BUY = ethers.parseEther("0.002");
const key = fs.readFileSync((process.env.DEPLOYER_ENV_FILE || path.join(__dirname, "..", ".env.mainnet-deployer")), "utf8")
  .match(/^DEPLOYER_PRIVATE_KEY=(.+)$/m)[1].trim();
const dir = path.join(__dirname, "..", "mainnet-selftest-data");
const stateFile = path.join(dir, "multihop-selftest-state.json");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
const assert = (c, m) => { if (!c) throw new Error("ASSERT " + m); console.log("  ok:", m); };

(async () => {
  const c = new Custody({ relayerKey: key, dir });
  const chatId = "multihop-selftest-20261220";
  const funder = new ethers.Wallet(key, c.provider);
  console.log("funder", funder.address, "bal", ethers.formatEther(await c.provider.getBalance(funder.address)));
  const s0 = await c.status(chatId);
  console.log("depositAddress", s0.depositAddress, "shielded", ethers.formatEther(BigInt(s0.shieldedBnbWei)), "tokens", s0.tokens);

  if (!state.depositTx) {
    if (BigInt(s0.shieldedBnbWei) < BUY && BigInt(s0.pendingWei) === 0n) {
      const tx = await funder.sendTransaction({ to: s0.depositAddress, value: DEPOSIT });
      await tx.wait(); state.fundTx = tx.hash; save();
      console.log("fund tx", tx.hash);
    }
    const swept = await c.sweep(chatId);
    console.log("sweep", swept);
    assert(swept.swept, "deposit swept into pool");
    state.depositTx = swept.txHash; save();
  }
  if (!state.buyTx) {
    const t = Date.now();
    const p = await c.prepare(chatId, { kind: "buy", token: TOKEN, amountWei: BUY.toString() });
    const buy = await c.confirm(chatId, p);
    console.log("buy", buy, "ms", Date.now() - t);
    assert(BigInt(buy.amountY) > 0n, "bought 善绵绵 > 0 via multi-hop");
    Object.assign(state, { buyTx: buy.txHash, buyAmountY: buy.amountY }); save();
  }
  const s1 = await c.status(chatId);
  console.log("after buy shielded", ethers.formatEther(BigInt(s1.shieldedBnbWei)), "tokens", s1.tokens);
  const pos = s1.tokens.find((x) => x.token.toLowerCase() === TOKEN.toLowerCase());
  if (!state.sellTx) {
    assert(pos && BigInt(pos.amount) > 0n, "position held");
    const t = Date.now();
    const p = await c.prepare(chatId, { kind: "sell", token: TOKEN, amountWei: pos.amount });
    const sell = await c.confirm(chatId, p);
    console.log("sell", sell, "ms", Date.now() - t);
    assert(BigInt(sell.amountY) > 0n, "sold back to shielded BNB > 0");
    Object.assign(state, { sellTx: sell.txHash, sellAmountY: sell.amountY }); save();
  }
  const s2 = await c.status(chatId);
  console.log("after sell shielded", ethers.formatEther(BigInt(s2.shieldedBnbWei)), "tokens", s2.tokens);
  if (!state.withdrawTx && BigInt(s2.shieldedBnbWei) > 0n) {
    const w = await c.withdraw(chatId, BigInt(s2.shieldedBnbWei), funder.address);
    console.log("withdraw", w);
    state.withdrawTx = w.txHash; save();
  }
  console.log("funder bal after", ethers.formatEther(await c.provider.getBalance(funder.address)));
  console.log("DONE", state);
})().catch((e) => { console.error(e); process.exit(1); });
