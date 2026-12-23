// UNNAMED custodial TG mode: per-user deposit address ->
// auto-sweep into ShieldRouter privacy pool -> note secrets encrypted
// at rest on the server (AES-256-GCM) -> buy/sell/withdraw inside bot.
// CUSTODY WARNING: server holds note secrets + deposit keys. If the
// server/master key is compromised, all custodied funds can be taken.
// This is the GMGN-style convenience tradeoff, disclosed to users.
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("../note-multi");
const P = require("../poseidon2");
const { RiskScreen } = require("./risk");

const ABI = [
  "function deposit(uint256 ownerId, uint256 blinding) payable returns (uint256)",
  "function trade(uint256[16] proof, uint256[10] publicSignals, address token, uint256 minAmountOut, uint256 outOwnerId, uint256 outBlinding, bytes extraData) returns (uint256)",
  "function withdraw(uint256[16] proof, uint256[6] publicSignals, address token, address recipient, uint256 amountW)",
  "function nextIndex() view returns (uint256)",
  "function currentRoot() view returns (uint256)",
  "function channels(uint256) view returns (address,uint8,bool)",
  "event Deposit(uint256 indexed index, uint256 commitment, uint256 amount, address indexed depositor)",
  "event NoteMinted(uint256 indexed index, uint256 commitment)",
  "event Trade(uint256 indexed channelId, address indexed token, bool isBuy, uint256 amountX, uint256 amountY, uint256 fee)",
  "event Withdraw(address indexed recipient, uint256 amountW, uint256 fee)",
];
const ERC20 = ["function symbol() view returns (string)", "function decimals() view returns (uint8)"];
const ROUTER_ABI = ["function getAmountsOut(uint256,address[]) view returns (uint256[])"];
const FLAP_ABI = ["function quoteExactInput((address,address,uint256)) view returns (uint256)"];
const QUOTER_ABI = ["function quoteExactInputSingle((address,address,uint256,uint24,uint160)) returns (uint256,uint160,uint32,uint256)"];
const V3_FEE_TIERS = [100, 500, 2500, 10000];
// UNNAMED privacy curve (launchpad channel 10): quoteBuy input is net
// BNB after the ShieldRouter 1% (enters curve in full), output net of
// buy tax; quoteSell output is gross BNB before the router 1%.
const CURVE_ABI = [
  "function getCurve(address) view returns (tuple(bool,address,uint256,bool,uint256,uint256,uint256,uint256,address,uint256,uint256,address,uint256,uint256,address,uint16,uint16,uint16,uint16,uint16,uint16,address,uint256,address))",
  "function quoteBuy(address,uint256) view returns (uint256)",
  "function quoteSell(address,uint256) view returns (uint256)",
];

// Network selected by env NETWORK=mainnet|testnet (default testnet).
// Mainnet: ShieldRouter deployed 2026-12-20, no mock pool.
const NET = (process.env.NETWORK || "testnet").toLowerCase() === "mainnet"
  ? {
      rpc: "https://bsc-dataseed.bnbchain.org",
      chainId: 56,
      router: "0x26C032BDa064b5a96b21bd3dB29266119adFB253",
      deployBlock: 140385000,
      wbnb: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
      mockToken: "",
      mockRouter: "",
      pancakeRouter: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
      flapPortal: "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0",
      // Multi-hop channel 4 (non-BNB-paired / coin-stock memes):
      usdt: "0x55d398326f99059fF775485246999027B3197955",
      v3Quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
      launchCurve: "0x790AC79eEAC20Ba796f5D660261F895E47565a82", // channel 10
    }
  : {
      rpc: "https://bsc-prebsc-dataseed.bnbchain.org",
      chainId: 97,
      router: require("../../deployments.testnet.json").addresses.ShieldRouter,
      deployBlock: 149430000,
      wbnb: "0xae13d989dac2f0debff460ac112a837c89baa7cd",
      mockToken: "0x0Bd65B560c5616f302635a4868FfceF3657f4848",
      mockRouter: "0xf5E8d5b01c747a4029e9937E7aE4Bb79aC7d1fe2",
      pancakeRouter: "0xD99D1c33F9fC3444f8101754aBC46c52416550D1",
      flapPortal: "0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9",
    };
const DEFAULTS = {
  ...NET,
  rpc: process.env.CUSTODY_RPC_URL || NET.rpc,
  flapPortal: process.env.FLAP_PORTAL || NET.flapPortal,
  minDepositWei: ethers.parseEther("0.0001"), // user: no deposit limit
  // Sweep gas is paid by the relayer, never deducted from the deposit:
  // the relayer tops up the deposit address, the full deposit amount is
  // credited, and leftover top-up stays as that user's gas float.
  sweepGasLimit: 1200000n, // deposit() measured ~1.03M gas on testnet (Poseidon insert)
  // Trade/withdraw limits come from RiskScreen env config (defaults
  // 0.5 BNB single buy / 0.5 BNB daily withdraw); deposits uncapped.
  confirmTtlMs: 5 * 60 * 1000,
  // Referral rebate: 20% of protocol income (the 1% trade fee) goes to
  // the trader's inviter = 0.2% of trade volume, funded from the 40%
  // operations share (effective split 50 buyback / 10 relayer /
  // 20 operations / 20 referral; on-chain buckets stay 50/10/40 and
  // the rebate is an off-chain custody ledger paid out of operations).
  referralRateBps: Number(process.env.REFERRAL_RATE_BPS || 2000),
  // No minimum claim (user 2026-12-21): any positive rebate balance is
  // claimable; only a zero balance is rejected. Kept as a config field
  // (default/env 0) so referralInfo can report minClaimWei=0.
  // Claim gas is paid by the relayer wallet, never deducted from rebate.
  referralMinClaimWei: BigInt(process.env.REFERRAL_MIN_CLAIM_WEI || "0"),
  // Anti-spam: at least 60s between claims by the same user. The last
  // claim time is persisted on the user record (refLastClaimAt in
  // custody-db.json via save()) so the cooldown survives restarts.
  // This matters more with no minimum: every claim costs the relayer
  // a deposit transaction.
  referralClaimCooldownMs: Number(process.env.REFERRAL_CLAIM_COOLDOWN_MS || 60000),
  // Early-bird tiers (user 2026-12-21): first 100 inviters claim with
  // no holding requirement, forever. From #101, claiming requires
  // holding UNN inside the privacy pool (shielded notes, checked
  // server-side; no external wallet linking). Accrual is never gated
  // -- rebate keeps accruing, only the claim waits for the holding.
  // Hold amount is a placeholder default pending user's number.
  referralEarlySlots: Number(process.env.REFERRAL_EARLY_SLOTS || 100),
  referralHoldToken: (process.env.REFERRAL_HOLD_TOKEN ||
    "0x3bd96570693f73d3e19a14a42f1a0763d6787777").toLowerCase(),
  referralHoldMinWei: BigInt(process.env.REFERRAL_HOLD_MIN_WEI ||
    ethers.parseEther("100000").toString()), // 100,000 UNN
};

function loadMasterKey(env, dir) {
  if (env.CUSTODY_MASTER_KEY) {
    const k = Buffer.from(env.CUSTODY_MASTER_KEY, "hex");
    if (k.length !== 32) throw new Error("CUSTODY_MASTER_KEY must be 32 bytes hex");
    return k;
  }
  const f = path.join(dir, "custody-master.key");
  if (fs.existsSync(f)) return Buffer.from(fs.readFileSync(f, "utf8").trim(), "hex");
  const k = crypto.randomBytes(32);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f, k.toString("hex"), { mode: 0o600 });
  console.warn("[custody] generated local master key file (testnet only):", f);
  return k;
}

class Vault {
  constructor(key) { this.key = key; }
  enc(obj) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
    return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
  }
  dec(rec) {
    const d = crypto.createDecipheriv("aes-256-gcm", this.key, Buffer.from(rec.iv, "base64"));
    d.setAuthTag(Buffer.from(rec.tag, "base64"));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(rec.ct, "base64")), d.final()]).toString("utf8"));
  }
}

// Map raw chain/RPC errors to plain language for users. Original error
// is logged server-side; users never see revert data / calldata dumps.
function humanError(e, what = "交易") {
  const m = String((e && (e.shortMessage || e.message)) || e || "");
  if (/[\u4e00-\u9fff]/.test(m) && m.length < 200) return e; // already plain Chinese
  console.error(`[custody] ${what} raw error:`, m.slice(0, 500));
  let msg;
  if (/SlippageExceeded|INSUFFICIENT_OUTPUT|insufficient output/i.test(m))
    msg = `${what}没成功：价格变动太大，到手会比预估少很多，已自动取消。你的钱没扣，稍后再试或减小金额。`;
  else if (/Cannot convert|proof calldata|rapidsnark|witness/i.test(m))
    msg = `${what}没成功：隐私证明生成出错，已自动取消。你的钱没扣，稍后再试一次；一直失败把币的合约地址发给运营。`;
  else if (/insufficient funds/i.test(m))
    msg = `${what}没成功：中继钱包 gas 不足，已通知运营补充。你的钱没扣，稍后再试。`;
  else if (/timeout|timed out|ETIMEDOUT|ECONNRESET|fetch failed|network|502|503|504/i.test(m))
    msg = `${what}没确认成功：网络繁忙。先发 /positions 看余额，确认没成交再重新下单，别重复点。`;
  else if (/nonce|replacement transaction|already known/i.test(m))
    msg = `${what}没成功：上一笔还在排队。等半分钟发 /positions 看结果，再决定要不要重新下单。`;
  else if (/revert|CALL_EXCEPTION|require\(false\)|execution reverted/i.test(m))
    msg = `${what}没成功：链上拒绝了这笔（可能是币的税费/限购规则，或池子流动性不够）。你的钱没扣，换小一点金额或稍后再试。`;
  else
    msg = `${what}没成功，钱没扣。稍后再试一次；一直失败把币的合约地址发给运营。`;
  return new Error(msg);
}

class Custody {
  constructor(opts = {}) {
    this.cfg = { ...DEFAULTS, ...opts };
    this.dir = opts.dir || path.join(__dirname, "data");
    fs.mkdirSync(this.dir, { recursive: true });
    this.risk = new RiskScreen({ dir: this.dir, onAlert: opts.onRiskAlert });
    this.cfg.maxTradeWei = this.risk.limits.maxTradeWei;
    this.cfg.dailyWithdrawCapWei = this.risk.limits.dailyWithdrawCapWei;
    this.vault = new Vault(loadMasterKey(process.env, this.dir));
    this.dbFile = path.join(this.dir, "custody-db.json");
    this.db = fs.existsSync(this.dbFile)
      ? JSON.parse(fs.readFileSync(this.dbFile, "utf8"))
      : { users: {}, pending: {} };
    // RPC requests MUST time out: a hung fetch (seen 2026-12-20, a trade
    // chunk stuck in tx.wait() for 3h) otherwise blocks that user's
    // whole queue forever — including deposit sweeps, so a 0.15 BNB
    // deposit sat on the deposit address with no notification.
    const rpcReq = new ethers.FetchRequest(this.cfg.rpc);
    rpcReq.timeout = 12000;
    this.provider = new ethers.JsonRpcProvider(rpcReq, this.cfg.chainId, { staticNetwork: true });
    // ethers defaults to 4s block polling, which alone made every
    // broadcast+confirm take ~4.4s on a 0.75s-block chain.
    this.provider.pollingInterval = 800;
    // Read-only fallback for receipt/log checks when the primary public
    // RPC rate-limits or drops a tx from its mempool view (2026-12-21:
    // multi-chunk sells lost 3/4 then 2/4 chunks to dropped txs and a
    // 90s+30s waitReceipt timeout before the user heard anything).
    const fbUrl = process.env.CUSTODY_RPC_FALLBACK ||
      (this.cfg.chainId === 56 ? "https://bsc.drpc.org" : "");
    this.fallbackProvider = null;
    if (fbUrl && fbUrl !== this.cfg.rpc) {
      const fbReq = new ethers.FetchRequest(fbUrl);
      fbReq.timeout = 8000;
      this.fallbackProvider = new ethers.JsonRpcProvider(fbReq, this.cfg.chainId, { staticNetwork: true });
      this.fallbackProvider.pollingInterval = 800;
    }
    // Archive log providers (historical eth_getLogs, <=100-block
    // chunks): primary 48.club only serves latest ~250 blocks and
    // publicnode wants a paid token for archive, so after an outage
    // longer than the primary window leaf sync could never catch up.
    this.archiveProviders = (process.env.CUSTODY_RPC_ARCHIVE ||
      (this.cfg.chainId === 56
        ? "https://bsc.drpc.org,https://bsc-mainnet.gateway.tatum.io" : ""))
      .split(",").map((x) => x.trim()).filter(Boolean)
      .map((u) => { const r = new ethers.FetchRequest(u); r.timeout = 10000;
        return new ethers.JsonRpcProvider(r, this.cfg.chainId, { staticNetwork: true }); });
    this._metaCache = new Map(); // token -> {symbol, decimals}
    this._lastSyncAt = 0;
    if (!opts.relayerKey) throw new Error("relayerKey required (env RELAYER_PRIVATE_KEY)");
    this.relayer = new ethers.Wallet(opts.relayerKey, this.provider);
    this.shield = new ethers.Contract(this.cfg.router, ABI, this.relayer);
    this.tree = null;
    // Parallel queues: writes serialize per user only (note planning /
    // settlement for one user), different users run in parallel. The
    // single relayer wallet is protected by a broadcast lock held only
    // while a tx is being sent (nonce fetch + send), never during
    // tx.wait() or proving — one user's withdraw proof or a slow
    // confirmation no longer blocks everyone else's buy. Proofs stay
    // valid across intervening trades (64-deep root history on-chain),
    // and note reservations prevent double-spending the same note.
    this.userQueues = new Map();
    this._broadcastLock = Promise.resolve();
    this._nextNonce = null; // local nonce counter (see broadcast)
    // Realtime deposit UX: fired as soon as a deposit is seen on the
    // deposit address (before sweep txs confirm), deduped per amount.
    this.onDepositDetected = opts.onDepositDetected || null;
    this.onReferralEarned = opts.onReferralEarned || null;
    this._detectedSeen = new Map();
    this._sweepInFlight = new Set(); // dedupe queued sweeps per user
    // Route cache: token+side -> best route found by the last full
    // scan. Within the TTL a trade re-quotes only that route (1 call
    // instead of the multi-hop candidate scan), so the confirm card
    // shows sooner and pre-proving starts earlier. Expired/failed
    // cache falls back to the full scan.
    this.routeCache = new Map();
    this.routeCacheTtlMs = 180 * 1000; // route path is stable; price is re-quoted fresh
    // Warm circuit artifacts into the OS page cache + load snarkjs now,
    // so the first pre-prove does not pay cold disk/module load.
    try {
      require("snarkjs");
      for (const c of Object.values(N.CIRCUITS))
        for (const f of [c.wasm, c.zkey]) fs.readFile(f, () => {});
    } catch {}
    // Incremental tree sync: leaves + last scanned block persisted, so a
    // trade only scans blocks since the previous sync (was: full rescan
    // from deployBlock twice per trade, growing with chain height).
    this.treeCacheFile = path.join(this.dir, "tree-cache.json");
    this.leaves = [];
    this.lastScannedBlock = null;
    this._syncPromise = null;
    try {
      const c = JSON.parse(fs.readFileSync(this.treeCacheFile, "utf8"));
      if (c.router === this.cfg.router && Array.isArray(c.leaves)) {
        this.leaves = c.leaves.map(BigInt);
        this.lastScannedBlock = c.lastScannedBlock;
        this.tree = new N.MerkleTree(this.leaves);
      }
    } catch {}
    // Pre-generated proofs live in memory only; reservations from a
    // previous process are stale (confirm falls back to re-proving).
    this.prepared = new Map();
    let cleared = false;
    for (const u of Object.values(this.db.users))
      for (const n of u.notes) if (n.reservedBy) { delete n.reservedBy; cleared = true; }
    if (cleared) this.save();
    this.backfillReferralSlots();
  }
  save() {
    const tmp = this.dbFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.db), { mode: 0o600 });
    fs.renameSync(tmp, this.dbFile);
  }
  // Serialize per user; other users proceed in parallel.
  enqueueUser(chatId, fn) {
    const key = String(chatId);
    const prev = this.userQueues.get(key) || Promise.resolve();
    const run = prev.then(() => fn(), () => fn());
    this.userQueues.set(key, run.catch(() => {}));
    return run;
  }
  // Broadcast one relayer tx: lock only around send (ethers fetches the
  // pending nonce at send time, so the next sender sees this tx), then
  // release while the caller waits for confirmation in parallel. The
  // custody and relayer processes share one relayer wallet, so a
  // cross-process nonce race can still occur in a narrow window;
  // retry those with a fresh nonce fetch instead of failing the trade.
  broadcast(sendFn) {
    const attempt = async () => {
      for (let i = 0; ; i++) {
        const t0 = Date.now();
        try {
          // Local nonce counter: the RPC's pending count lags behind
          // just-broadcast txs (2026-12-23: 3 chunks all got nonce 130,
          // 2 dropped, 40s lost). Assign nonces ourselves under the
          // broadcast lock; resync from chain only on nonce errors.
          if (this._nextNonce == null)
            this._nextNonce = await this.provider.getTransactionCount(this.relayer.address, "pending");
          const nonce = this._nextNonce;
          const tx = await sendFn(nonce);
          this._nextNonce = nonce + 1;
          console.log(`[custody] broadcast nonce=${tx.nonce} ${Date.now() - t0}ms tx=${tx.hash}`);
          return tx;
        } catch (e) {
          const m = String((e && (e.shortMessage || e.message)) || e) +
            " " + String((e && e.info && e.info.error && e.info.error.message) || "");
          const nonceRace = /nonce|already known|already imported|known transaction|replacement transaction|transaction underpriced|txpool/i.test(m) &&
            !/revert|slippage|insufficient output/i.test(m);
          if (i >= 4 || !nonceRace) throw e;
          this._nextNonce = null; // resync (cross-process sender)
          console.warn("[custody] broadcast nonce race, retry", i + 1, m.slice(0, 160));
          await new Promise((r) => setTimeout(r, 800 * (i + 1)));
        }
      }
    };
    const run = this._broadcastLock.then(attempt, attempt);
    this._broadcastLock = run.catch(() => {});
    return run;
  }
  // Wait for a receipt with a hard bound. On timeout, reconcile by hash:
  // receipt found -> return it; tx unknown to the chain -> dropped,
  // safe to roll back; tx known but unmined -> TX_UNKNOWN, caller must
  // keep the pending notes (they may still land) instead of deleting
  // them, but must not block the user queue any longer.
  async waitReceipt(tx, timeoutMs = 35000) {
    // Poll the receipt directly every 700ms (BSC blocks ~0.75s) instead
    // of tx.wait(), whose 4s default polling dominated confirm time.
    // Hard bound: a dropped tx must surface in ~35s, not 90s+30s, so
    // the caller can retry the chunk / answer the user. On timeout,
    // reconcile on primary + fallback: receipt -> return it; tx known
    // but unmined -> TX_UNKNOWN (keep pending notes); tx unknown on
    // both -> dropped, safe to retry the same proof (nullifier unused).
    const deadline = Date.now() + timeoutMs;
    let tick = 0;
    while (Date.now() < deadline) {
      const r = await this.provider.getTransactionReceipt(tx.hash).catch(() => null);
      if (r) return r;
      if (this.fallbackProvider && (++tick % 4 === 0)) {
        const rf = await this.fallbackProvider.getTransactionReceipt(tx.hash).catch(() => null);
        if (rf) return rf;
      }
      await new Promise((res) => setTimeout(res, 700));
    }
    for (const prov of [this.provider, this.fallbackProvider].filter(Boolean)) {
      const r = await prov.getTransactionReceipt(tx.hash).catch(() => null);
      if (r) return r;
    }
    let known = null;
    for (const prov of [this.provider, this.fallbackProvider].filter(Boolean)) {
      known = await prov.getTransaction(tx.hash).catch(() => null);
      if (known) break;
    }
    if (!known) throw new Error("transaction dropped before mining: " + tx.hash);
    const err = new Error("transaction confirmation unknown, check positions: " + tx.hash);
    err.code = "TX_UNKNOWN"; err.txHash = tx.hash;
    throw err;
  }

  // ---- users / deposit addresses ----
  user(chatId) {
    let u = this.db.users[chatId];
    if (!u) {
      const w = ethers.Wallet.createRandom();
      u = { chatId, depositAddress: w.address, keyEnc: this.vault.enc({ pk: w.privateKey }),
            notes: [], createdAt: Date.now(), withdrawDay: "", withdrawnToday: "0" };
      this.db.users[chatId] = u; this.save();
    }
    return u;
  }
  makeRec(note, extra={}) {
    return { token: note.token || null, amount: note.amount.toString(),
             index: note.index ?? null, spent: false, pendingDeposit: true,
             secretEnc: this.vault.enc(N.serializeNote(note)), ...extra };
  }
  noteOf(rec) { const n = N.deserializeNote(this.vault.dec(rec.secretEnc)); n.index = rec.index; n.amount = BigInt(rec.amount); n.token = rec.token; return n; }
  depositWallet(u) {
    return new ethers.Wallet(this.vault.dec(u.keyEnc).pk, this.provider);
  }
  // Per-user daily risk counters (reset on UTC day change).
  riskCounters(u) {
    const today = new Date().toISOString().slice(0, 10);
    if (u.riskDay !== today) {
      u.riskDay = today;
      u.depositCountToday = 0; u.depositedTodayWei = "0";
      u.tradeCountToday = 0; u.withdrawCountToday = 0;
    }
    return u;
  }
  balances(u) {
    let bnb = 0n; const tokens = {};
    for (const n of u.notes) {
      // Pending (unsettled) notes are not spendable and may never land;
      // counting them inflates the displayed balance.
      if (n.spent || n.pendingDeposit) continue;
      if (!n.token) bnb += BigInt(n.amount);
      else tokens[n.token] = (tokens[n.token] || 0n) + BigInt(n.amount);
    }
    return { bnb, tokens };
  }
  async status(chatId) {
    const u = this.user(chatId);
    const { bnb, tokens } = this.balances(u);
    const addrBal = await this.provider.getBalance(u.depositAddress);
    const pendingWei = addrBal - BigInt(u.gasFloatWei || "0");
    // User-driven fast path (2026-12-23): if the watcher missed a
    // deposit, opening /positions kicks the sweep immediately instead
    // of showing "自动入池中" for minutes. Fire-and-forget; sweep()
    // dedupes per user.
    if (pendingWei >= this.cfg.minDepositWei)
      this.sweep(chatId).catch((e) => console.error("[custody] status-triggered sweep", e.message));
    const tokenList = [];
    for (const [token, amount] of Object.entries(tokens)) {
      let meta = this._metaCache.get(token.toLowerCase());
      if (!meta) {
        let symbol = "TOKEN", decimals = 18;
        try { const c = new ethers.Contract(token, ERC20, this.provider);
          [symbol, decimals] = await Promise.all([c.symbol(), c.decimals()]); } catch {}
        meta = { symbol, decimals: Number(decimals) };
        if (symbol !== "TOKEN") this._metaCache.set(token.toLowerCase(), meta);
      }
      tokenList.push({ token, ...meta, amount: amount.toString() });
    }
    this.riskCounters(u);
    return { depositAddress: u.depositAddress, pendingWei: (pendingWei > 0n ? pendingWei : 0n).toString(),
             shieldedBnbWei: bnb.toString(), tokens: tokenList,
             referral: this.referralInfo(chatId, { activate: false }),
             limits: { maxTradeWei: this.cfg.maxTradeWei.toString(),
                       dailyWithdrawCapWei: this.cfg.dailyWithdrawCapWei.toString(),
                       withdrawnTodayWei: u.withdrawnToday || "0",
                       frozen: this.risk.isFrozenChat(chatId) } };
  }

  // ---- tree sync (incremental, deduped, persisted) ----
  saveTreeCache() {
    const tmp = this.treeCacheFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ router: this.cfg.router,
      lastScannedBlock: this.lastScannedBlock,
      leaves: this.leaves.map(String) }), { mode: 0o600 });
    fs.renameSync(tmp, this.treeCacheFile);
  }
  syncTree() {
    if (!this._syncPromise) {
      this._syncPromise = this._syncTree().finally(() => { this._syncPromise = null; });
    }
    return this._syncPromise;
  }
  async _scanLeaves(fromBlock, head) {
    const iface = this.shield.interface;
    const found = new Map();
    for (let from = fromBlock; from <= head; from += 100) {
      const query = { address: this.cfg.router,
        topics: [[iface.getEvent("Deposit").topicHash, iface.getEvent("NoteMinted").topicHash]],
        fromBlock: from, toBlock: Math.min(head, from + 99) };
      let logs, lastErr;
      // Recent chunks: primary first (2 quick retries), then fallback.
      // Old chunks (outside primary's ~250-block log window): archive
      // providers first, they are the only ones that can serve them.
      const provs = query.toBlock < head - 200
        ? [...(this.archiveProviders || []), this.fallbackProvider, this.provider]
        : [this.provider, this.provider, this.fallbackProvider];
      for (const prov of provs.filter(Boolean)) {
        try { logs = await prov.getLogs(query); lastErr = null; break; }
        catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 700)); }
      }
      if (!logs) throw lastErr;
      for (const l of logs) { const p = iface.parseLog(l); found.set(Number(p.args.index), BigInt(p.args.commitment)); }
    }
    return found;
  }
  async _syncTree() {
    const t0 = Date.now();
    // The 5s interval keeps the tree warm; a prepare() landing right
    // after a sync should not pay another scan+root check. Root
    // history is 64 deep on-chain, a few seconds of staleness is fine.
    if (this.tree && Date.now() - this._lastSyncAt < 2500) return this.leaves.length;
    const head = await this.provider.getBlockNumber();
    const fromBlock = this.lastScannedBlock == null
      ? this.cfg.deployBlock : this.lastScannedBlock + 1;
    // Outage longer than the primary RPC log window: if the chain
    // shows no new leaves (nextIndex == cached leaves) and our tree
    // root matches the chain root, nothing was missed -- advance the
    // scan cursor instead of archive-scanning thousands of empty
    // blocks (2026-12-22: DNS outage, sync stuck on archive 403).
    if (fromBlock <= head && head - fromBlock > 200 && this.leaves.length) {
      const next = Number(await this.shield.nextIndex());
      if (next === this.leaves.length) {
        this.tree = new N.MerkleTree(this.leaves);
        if (this.tree.root() === await this.shield.currentRoot()) {
          console.log(`[custody] syncTree gap-skip leaves=${this.leaves.length} from=${fromBlock} head=${head} (nextIndex/root match, no missed leaves)`);
          this.lastScannedBlock = head;
          this.saveTreeCache();
          this._lastSyncAt = Date.now();
          return this.leaves.length;
        }
      }
    }
    if (fromBlock <= head) {
      const found = await this._scanLeaves(fromBlock, head);
      for (const [idx, leaf] of found) {
        if (idx < this.leaves.length) {
          if (this.leaves[idx] !== leaf) throw new Error("leaf conflict at " + idx);
        } else if (idx === this.leaves.length) this.leaves.push(leaf);
        else throw new Error("missing leaf " + this.leaves.length);
      }
      this.lastScannedBlock = head;
    }
    this.tree = new N.MerkleTree(this.leaves);
    const root = await this.shield.currentRoot();
    if (this.tree.root() !== root) {
      // New leaf landed after our head snapshot: just scan the tail again.
      const next = Number(await this.shield.nextIndex());
      if (next > this.leaves.length) return this._syncTree();
      // Cache stale/corrupt (or deep reorg): one full rescan, then give up.
      if (fromBlock === this.cfg.deployBlock) throw new Error("tree root mismatch vs chain");
      console.warn("[custody] tree root mismatch, full rescan");
      this.leaves = []; this.lastScannedBlock = null;
      return this._syncTree();
    }
    this.saveTreeCache();
    this._lastSyncAt = Date.now();
    const ms = Date.now() - t0;
    if (ms > 2000 || fromBlock === this.cfg.deployBlock)
      console.log(`[custody] syncTree ${ms}ms leaves=${this.leaves.length} from=${fromBlock} head=${head}`);
    return this.leaves.length;
  }
  events(receipt) {
    return receipt.logs.map((l) => { try { return this.shield.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
  }
  applyLeaves(receipt) {
    for (const ev of this.events(receipt)) {
      if (ev.name === "Deposit" || ev.name === "NoteMinted") {
        const idx = this.tree.insert(ev.args.commitment);
        if (BigInt(idx) !== ev.args.index) throw new Error("leaf index mismatch");
      }
    }
  }

  // ---- auto sweep: deposit address -> privacy pool ----
  async sweep(chatId) {
    // One queued/running sweep per user: the watcher fires every few
    // seconds, and piling sweeps behind a slow trade only grows the
    // queue (2026-12-20: hours of queued sweeps behind a hung trade).
    const key = String(chatId);
    if (this._sweepInFlight.has(key)) return { swept: false, queued: true };
    this._sweepInFlight.add(key);
    try {
    return await this.enqueueUser(chatId, async () => {
      const u = this.user(chatId);
      const bal = await this.provider.getBalance(u.depositAddress);
      // gasFloatWei = relayer top-up left on the address from earlier
      // sweeps; everything above it is the user's deposit, credited in full.
      const floatWei = BigInt(u.gasFloatWei || "0");
      const amount = bal - floatWei;
      if (amount < this.cfg.minDepositWei)
        return { swept: false, pendingWei: (amount > 0n ? amount : 0n).toString() };
      // Entry screening: frozen account / denylisted deposit address is
      // NOT swept into the pool; funds stay on the deposit address.
      if (this.risk.isFrozenChat(chatId) || this.risk.isDeniedAddress(u.depositAddress)
          || (await this.risk.apiBlocked(u.depositAddress))) {
        this.risk.alert("blocked_deposit_sweep", { chatId: String(chatId),
          address: u.depositAddress, amountWei: amount.toString() });
        return { swept: false, blocked: true, pendingWei: amount.toString() };
      }
      // Tell the user immediately; sweep confirmation takes 2 txs.
      const seenKey = String(chatId) + ":" + amount.toString();
      if (this.onDepositDetected && Date.now() - (this._detectedSeen.get(seenKey) || 0) > 120000) {
        this._detectedSeen.set(seenKey, Date.now());
        try { this.onDepositDetected(chatId, amount); } catch {}
      }
      // Top up sweep gas from the relayer so the deposit is not touched.
      const fee = await this.provider.getFeeData();
      const gasPrice = fee.gasPrice ?? fee.maxFeePerGas;
      if (!gasPrice) throw new Error("no gas price from RPC");
      const gasBudget = this.cfg.sweepGasLimit * gasPrice;
      if (floatWei < gasBudget) {
        const topUp = gasBudget - floatWei;
        const topTx = await this.broadcast((nonce) => this.relayer.sendTransaction({ to: u.depositAddress, value: topUp, nonce }));
        await this.waitReceipt(topTx, 35000);
        u.gasFloatWei = gasBudget.toString(); this.save();
      }
      const note = N.makeDepositNote({ depositor: u.depositAddress, amount });
      // persist encrypted secrets BEFORE sending tx (crash recovery)
      const rec = this.makeRec(note, { createdAt: Date.now() });
      u.notes.push(rec); this.save();
      try {
        const w = this.depositWallet(u);
        const tx = await this.shield.connect(w).deposit(P.ownerId(note.ownerSecret), note.blinding,
          { value: amount, gasLimit: this.cfg.sweepGasLimit, gasPrice });
        rec.depositTx = tx.hash; this.save();
        const receipt = await this.waitReceipt(tx, 35000);
        const ev = this.events(receipt).find((e) => e.name === "Deposit");
        rec.index = Number(ev.args.index); rec.pendingDeposit = false;
        // Whatever top-up remains is the float for the next sweep.
        u.gasFloatWei = (await this.provider.getBalance(u.depositAddress)).toString();
        // Anomaly alerts (deposits remain uncapped): large single deposit,
        // many deposits in a day (possible structuring).
        this.riskCounters(u);
        u.depositCountToday++; u.depositedTodayWei =
          (BigInt(u.depositedTodayWei) + amount).toString();
        if (amount >= this.risk.limits.largeDepositAlertWei)
          this.risk.alert("large_deposit", { chatId: String(chatId),
            address: u.depositAddress, amountWei: amount.toString(), txHash: tx.hash });
        if (u.depositCountToday >= this.risk.limits.depositCountAlertPerDay)
          this.risk.alert("many_deposits_today", { chatId: String(chatId),
            address: u.depositAddress, count: u.depositCountToday,
            depositedTodayWei: u.depositedTodayWei });
        this.syncTree().catch(()=>{}); this.save(); // background: never block the user queue
        return { swept: true, amountWei: amount.toString(), txHash: tx.hash, index: rec.index,
          shieldedBnbWei: this.balances(u).bnb.toString() };
      } catch (e) {
        // If the deposit tx was broadcast it may still land; keep the
        // encrypted note secret for recovery instead of deleting it.
        if (!rec.depositTx) { u.notes = u.notes.filter((n) => n !== rec); }
        this.save();
        throw e;
      }
    });
    } finally { this._sweepInFlight.delete(key); }
  }
  // Balance scan over any provider (WS provider on the realtime path
  // so per-block checks do not burn HTTP RPC quota). Returns only
  // users whose deposit address holds a sweepable amount.
  async scanDeposits(provider = this.provider) {
    const ids = Object.keys(this.db.users);
    const out = [];
    out.errors = 0; // surfaced to watcher log; silent catch hid RPC rate limits
    let i = 0;
    const worker = async () => {
      while (i < ids.length) {
        const chatId = ids[i++];
        const u = this.db.users[chatId];
        try {
          const bal = await provider.getBalance(u.depositAddress);
          const amount = bal - BigInt(u.gasFloatWei || "0");
          if (amount >= this.cfg.minDepositWei) {
            out.push({ chatId, amountWei: amount.toString() });
            // Prompt the user now, before the sweep queues behind any
            // in-flight trade for this user.
            const seenKey = String(chatId) + ":" + amount.toString();
            if (this.onDepositDetected && Date.now() - (this._detectedSeen.get(seenKey) || 0) > 120000) {
              this._detectedSeen.set(seenKey, Date.now());
              try { this.onDepositDetected(chatId, amount); } catch {}
            }
          }
        } catch { out.errors++; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(10, ids.length) }, worker));
    return out;
  }
  async sweepAll(onSweep) {
    // Parallel across users (per-user queue still prevents double
    // sweep of the same deposit address); cap concurrency for RPC.
    const ids = Object.keys(this.db.users);
    let i = 0;
    const worker = async () => {
      while (i < ids.length) {
        const chatId = ids[i++];
        try { const r = await this.sweep(chatId); if (r.swept && onSweep) onSweep(chatId, r); }
        catch (e) { console.error("[custody] sweep", chatId, e.message); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, ids.length) }, worker));
  }

  // ---- trading ----
  // Route across every venue the pool supports and take the best quote:
  // PancakeSwap V2 (channel 1, migrated/external coins), flap Portal
  // (channel 3, curve-stage flap coins — no Pancake pair yet), and the
  // testnet simulated pool (channel 101). A flap coin quoted only on
  // Pancake reverts getAmountsOut, which is how Marvin failed on mainnet.
  // flap Portal token state: status (1 = curve, 4 = migrated to DEX)
  // and quote token (word 9 of getTokenV8Safe). Null when not a flap coin.
  async flapState(token) {
    if (!this.cfg.flapPortal) return null;
    try {
      const data = "0x62fafcca" + token.replace(/^0x/, "").toLowerCase().padStart(64, "0");
      const r = await this.provider.call({ to: this.cfg.flapPortal, data });
      const hex = r.replace(/^0x/, "");
      if (hex.length < 15 * 64) return null;
      const word = (i) => hex.slice(i * 64, (i + 1) * 64);
      return { status: Number(BigInt("0x" + word(0))),
               quoteToken: "0x" + word(9).slice(24) };
    } catch { return null; }
  }
  // Quote one multi-hop leg. venue 0=V2, 1=V3, 2=flap; 0-address = BNB.
  async hopQuote(hop, amountIn) {
    const { venue, tokenIn, tokenOut } = hop;
    const a = tokenIn === ethers.ZeroAddress ? this.cfg.wbnb : tokenIn;
    const b = tokenOut === ethers.ZeroAddress ? this.cfg.wbnb : tokenOut;
    if (venue === 0) {
      const v2 = new ethers.Contract(this.cfg.pancakeRouter, ROUTER_ABI, this.provider);
      return (await v2.getAmountsOut(amountIn, [a, b]))[1];
    }
    if (venue === 1) {
      const q = new ethers.Contract(this.cfg.v3Quoter, QUOTER_ABI, this.provider);
      const [out] = await q.quoteExactInputSingle.staticCall([a, b, amountIn, hop.fee, 0]);
      return out;
    }
    const flap = new ethers.Contract(this.cfg.flapPortal, FLAP_ABI, this.provider);
    return flap.quoteExactInput([tokenIn, tokenOut, amountIn]);
  }
  async hopsQuote(hops, amountIn) {
    let amount = amountIn;
    for (const hop of hops) {
      amount = await this.hopQuote(hop, amount);
      if (!amount || amount === 0n) return null;
    }
    return amount;
  }
  // Multi-hop candidates (channel 4) for non-BNB-paired coins, e.g.
  // coin-stock memes paired with a stock token: BNB -> USDT -> quote
  // -> token (V2/V3/flap legs), and the reverse for sells. The hop
  // path is abi-encoded into extraData, bound by the proof routeHash.
  async multiHopRoutes(token, isBuy, amountIn, tryQuote) {
    if (!this.cfg.usdt || !this.cfg.v3Quoter) return [];
    const Z = ethers.ZeroAddress, U = this.cfg.usdt;
    const st = await this.flapState(token);
    const quotes = [U];
    if (st && st.quoteToken !== Z &&
        st.quoteToken.toLowerCase() !== this.cfg.wbnb.toLowerCase() &&
        !quotes.some((q) => q.toLowerCase() === st.quoteToken.toLowerCase()))
      quotes.push(st.quoteToken);
    const H = (venue, tokenIn, tokenOut, fee = 0) => ({ venue, tokenIn, tokenOut, fee });
    const candidates = [];
    for (const Q of quotes) {
      // Leg between quote token and the coin: V2 pair (migrated) and/or
      // flap curve (still bonding). Quote both, keep whichever fills.
      // Final leg: flap curve only while bonding (status 1); migrated
      // or non-flap coins trade on the V2 token/quote pair.
      const onCurve = st && st.status === 1 &&
        Q.toLowerCase() === st.quoteToken.toLowerCase();
      const finals = onCurve
        ? [isBuy ? H(2, Q, token) : H(2, token, Q)]
        : [isBuy ? H(0, Q, token) : H(0, token, Q)];
      const prefixes = isBuy
        ? [[H(0, Z, Q)],
           ...(Q !== U ? [[H(0, Z, U), H(0, U, Q)],
                          [H(0, Z, U), H(1, U, Q, 500)],
                          [H(0, Z, U), H(1, U, Q, 2500)],
                          [H(1, Z, Q, 500)]] : [])]
        : [[H(0, Q, Z)],
           ...(Q !== U ? [[H(0, Q, U), H(0, U, Z)],
                          [H(1, Q, U, 500), H(0, U, Z)],
                          [H(1, Q, U, 2500), H(0, U, Z)],
                          [H(1, Q, Z, 500)]] : [])];
      for (const fin of finals)
        for (const pre of prefixes) {
          const hops = isBuy ? [...pre, fin] : [fin, ...pre];
          candidates.push(hops);
        }
    }
    const coder = ethers.AbiCoder.defaultAbiCoder();
    // Quote in small batches: dozens of parallel eth_calls get
    // throttled by public RPCs and every route looks dead.
    const quoted = [];
    for (let i = 0; i < candidates.length; i += 4) {
      const batch = await Promise.all(candidates.slice(i, i + 4).map(async (hops) => {
        const out = await tryQuote(() => this.hopsQuote(hops, amountIn));
        if (!out) return null;
        return { channelId: 4n, route: "多跳（币股/非BNB配对）", quoted: out, hops,
                 extraData: coder.encode(["tuple(uint8,address,address,uint24)[]"],
                   [hops.map((h) => [h.venue, h.tokenIn, h.tokenOut, h.fee])]) };
      }));
      quoted.push(...batch.filter(Boolean));
    }
    return quoted;
  }
  // Direct Pancake V3 routes (channel 2, registered 2026-12-23):
  // WBNB <-> token exactInputSingle across all fee tiers, quoted via
  // the V3 quoter. extraData = abi.encode(uint24 feeTier), matching
  // PancakeV3Adapter and bound into the proof via routeHash. This is
  // what unlocks V3-main-pool coins (SOL/AVAX/NIAO) at main-pool price
  // instead of the dust V2 pair.
  async v3Routes(token, isBuy, amountIn, tryQuote) {
    if (!this.cfg.v3Quoter || !this.cfg.wbnb) return [];
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const quoted = await Promise.all(V3_FEE_TIERS.map(async (fee) => {
      const out = await tryQuote(() => this.hopQuote(
        { venue: 1, tokenIn: isBuy ? ethers.ZeroAddress : token,
          tokenOut: isBuy ? token : ethers.ZeroAddress, fee }, amountIn));
      if (!out) return null;
      return { channelId: 2n, route: "PancakeSwap V3", quoted: out, fee,
               extraData: coder.encode(["uint24"], [fee]) };
    }));
    return quoted.filter(Boolean);
  }
  // Privacy-curve route (channel 10). Returns null when the token is
  // not a curve coin, is stock-based, or already graduated (then the
  // Pancake routes below take over). Pre-graduation this is the ONLY
  // venue: a dust Pancake pair someone created must not win the quote.
  async curveRoute(token, isBuy, amountIn, tryQuote) {
    if (!this.cfg.launchCurve) return null;
    const curve = new ethers.Contract(this.cfg.launchCurve, CURVE_ABI, this.provider);
    let c;
    try { c = await curve.getCurve(token); } catch { return null; }
    if (!c[0] || c[1] !== ethers.ZeroAddress || c[3]) return null;
    const out = await tryQuote(() => isBuy
      ? curve.quoteBuy(token, amountIn)
      : curve.quoteSell(token, amountIn));
    if (!out) return null;
    return { channelId: 10n, route: "隐私曲线（内盘）", quoted: out, extraData: "0x" };
  }
  // Re-quote only the cached best route (fresh price, same path).
  async requoteRoute(cached, token, isBuy, amountIn) {
    const ch = Number(cached.channelId);
    if (ch === 10) {
      const curve = new ethers.Contract(this.cfg.launchCurve, CURVE_ABI, this.provider);
      return isBuy ? curve.quoteBuy(token, amountIn)
                   : curve.quoteSell(token, amountIn);
    }
    if (ch === 2) return this.hopQuote(
      { venue: 1, tokenIn: isBuy ? ethers.ZeroAddress : token,
        tokenOut: isBuy ? token : ethers.ZeroAddress, fee: cached.fee }, amountIn);
    if (ch === 4) return this.hopsQuote(cached.hops, amountIn);
    if (ch === 3)
      return new ethers.Contract(this.cfg.flapPortal, FLAP_ABI, this.provider)
        .quoteExactInput([isBuy ? ethers.ZeroAddress : token,
                          isBuy ? token : ethers.ZeroAddress, amountIn]);
    const router = ch === 101 ? this.cfg.mockRouter : this.cfg.pancakeRouter;
    const path = isBuy ? [this.cfg.wbnb, token] : [token, this.cfg.wbnb];
    return (await new ethers.Contract(router, ROUTER_ABI, this.provider)
      .getAmountsOut(amountIn, path))[1];
  }
  async routeQuote(token, isBuy, amountIn) {
    const tryQuote = async (fn) => {
      try { const x = await fn(); return x > 0n ? x : null; } catch { return null; }
    };
    const cacheKey = token.toLowerCase() + ":" + (isBuy ? "buy" : "sell");
    const cached = this.routeCache.get(cacheKey);
    if (cached && Date.now() - cached.at < this.routeCacheTtlMs) {
      const out = await tryQuote(() => this.requoteRoute(cached, token, isBuy, amountIn));
      if (out) return { ...cached, quoted: out };
      this.routeCache.delete(cacheKey); // route died: full rescan below
    }
    const routes = [];
    if (this.cfg.mockToken && token.toLowerCase() === this.cfg.mockToken.toLowerCase()) {
      const mock = new ethers.Contract(this.cfg.mockRouter, ROUTER_ABI, this.provider);
      const path = isBuy ? [this.cfg.wbnb, token] : [token, this.cfg.wbnb];
      const o = await tryQuote(async () => (await mock.getAmountsOut(amountIn, path))[1]);
      if (o) routes.push({ channelId: 101n, route: "模拟池", quoted: o, extraData: "0x" });
    } else if (await this.curveRoute(token, isBuy, amountIn, tryQuote)
        .then((r) => { if (r) routes.push(r); return !!r; }).catch(() => false)) {
      // curve coin pre-graduation: channel 10 only, skip other venues
    } else {
      const v2 = new ethers.Contract(this.cfg.pancakeRouter, ROUTER_ABI, this.provider);
      const path = isBuy ? [this.cfg.wbnb, token] : [token, this.cfg.wbnb];
      const [pancakeOut, flapOut, multi, v3] = await Promise.all([
        tryQuote(async () => (await v2.getAmountsOut(amountIn, path))[1]),
        this.cfg.flapPortal
          ? tryQuote(() => new ethers.Contract(this.cfg.flapPortal, FLAP_ABI, this.provider)
              .quoteExactInput([isBuy ? ethers.ZeroAddress : token,
                                isBuy ? token : ethers.ZeroAddress, amountIn]))
          : Promise.resolve(null),
        this.multiHopRoutes(token, isBuy, amountIn, tryQuote).catch(() => []),
        this.v3Routes(token, isBuy, amountIn, tryQuote).catch(() => []),
      ]);
      if (pancakeOut) routes.push({ channelId: 1n, route: "PancakeSwap", quoted: pancakeOut, extraData: "0x" });
      if (flapOut) routes.push({ channelId: 3n, route: "flap Portal", quoted: flapOut, extraData: "0x" });
      routes.push(...multi);
      routes.push(...v3);
    }
    if (!routes.length) return null;
    routes.sort((a, b) => (b.quoted > a.quoted ? 1 : -1));
    const best = routes[0];
    this.routeCache.set(cacheKey, { at: Date.now(), channelId: best.channelId,
      route: best.route, extraData: best.extraData, hops: best.hops, fee: best.fee });
    return best;
  }
  pickNote(u, token, amount) {
    const cands = u.notes.filter((n) => !n.spent && !n.pendingDeposit && !n.reservedBy &&
      (token ? (n.token || "").toLowerCase() === token.toLowerCase() : !n.token) &&
      BigInt(n.amount) >= amount);
    cands.sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : 1));
    return cands[0] || null;
  }
  // Note-merge plan: one proof spends one note, so a buy bigger than
  // every single note (balance split across small notes, e.g. 0.0143
  // across several) is split into chunk trades that together spend
  // exactly `amount`. Prefer one covering note; otherwise largest
  // notes first (fewest chunks/proofs). Returns [{rec, amount}] or
  // null when total balance is insufficient.
  planNotes(u, token, amount) {
    const avail = u.notes.filter((n) => !n.spent && !n.pendingDeposit && !n.reservedBy &&
      (token ? (n.token || "").toLowerCase() === token.toLowerCase() : !n.token) &&
      BigInt(n.amount) > 0n);
    const total = avail.reduce((a, n) => a + BigInt(n.amount), 0n);
    if (total < amount) return null;
    const covering = avail.filter((n) => BigInt(n.amount) >= amount)
      .sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : 1))[0];
    if (covering) return [{ rec: covering, amount }];
    const plan = [];
    let remaining = amount;
    for (const rec of [...avail].sort((a, b) => (BigInt(a.amount) > BigInt(b.amount) ? -1 : 1))) {
      if (remaining <= 0n || plan.length >= 8) break;
      const chunk = BigInt(rec.amount) < remaining ? BigInt(rec.amount) : remaining;
      plan.push({ rec, amount: chunk });
      remaining -= chunk;
    }
    return remaining === 0n ? plan : null; // >8 dust notes: too fragmented
  }
  releaseReservation(pendingId) {
    let changed = false;
    for (const u of Object.values(this.db.users))
      for (const n of u.notes)
        if (n.reservedBy === pendingId) { delete n.reservedBy; changed = true; }
    if (changed) this.save();
  }
  // Two-step confirm: prepare() -> pendingId, confirm() executes.
  // For buy/sell, prepare reserves the note and starts proving in the
  // background while the user reads the confirm card, so confirm only
  // broadcasts. Root history is 64 deep on-chain, so the pre-generated
  // proof stays valid across intervening trades.
  // Prove all chunks with bounded concurrency: one worker per core
  // (rapidsnark subprocesses; on 1 core this stays sequential, on
  // 2/4 cores chunks and users stop queueing behind each other).
  async proveChunks(chunks) {
    const conc = Math.max(1, Math.min(chunks.length,
      Number(process.env.PROVE_CONCURRENCY || require("os").cpus().length)));
    const proofs = new Array(chunks.length);
    let next = 0;
    await Promise.all(Array.from({ length: conc }, async () => {
      while (next < chunks.length) {
        const i = next++;
        const { proof, publicSignals } = await N.proveTrade(chunks[i].built.input);
        const { proof16 } = await N.proofToCalldata(proof, publicSignals);
        proofs[i] = { proof16, publicSignals };
      }
    }));
    return proofs;
  }
  async prepare(chatId, action) {
    // Risk screening before any confirm card is issued.
    this.risk.assertNotFrozen(chatId, action.kind);
    const u = this.riskCounters(this.user(chatId));
    if (action.kind === "buy" || action.kind === "sell") {
      await this.risk.assertAddressAllowed(action.token, "token", chatId);
      if (action.kind === "buy" && BigInt(action.amountWei) > this.cfg.maxTradeWei)
        throw new Error("超过单笔限额");
      if (u.tradeCountToday >= this.risk.limits.dailyTradeCount)
        throw new Error("超过每日交易次数限额");
    } else if (action.kind === "withdraw") {
      if (!ethers.isAddress(action.recipient)) throw new Error("收款地址不对");
      await this.risk.assertAddressAllowed(action.recipient, "recipient", chatId);
      const today = new Date().toISOString().slice(0, 10);
      const withdrawn = u.withdrawDay === today ? BigInt(u.withdrawnToday || "0") : 0n;
      if (withdrawn + BigInt(action.amountWei) > this.cfg.dailyWithdrawCapWei)
        throw new Error("超过每日提现限额");
      if (u.withdrawCountToday >= this.risk.limits.dailyWithdrawCount)
        throw new Error("超过每日提现次数限额");
    }
    const id = crypto.randomBytes(8).toString("hex");
    this.db.pending[id] = { chatId, action, at: Date.now() };
    this._prepareChunks = 1;
    this.save();
    if (action.kind === "buy" || action.kind === "sell") {
      try {
        const built = await this.buildTrade(chatId, action.token,
          action.kind === "buy", BigInt(action.amountWei), id);
        const t0 = Date.now();
        // Pre-prove every chunk while the user reads the confirm card.
        // Sequential on purpose: the server is 1 core, parallel snarkjs
        // would only contend for CPU/memory. Confirm then just
        // broadcasts (all chunks in parallel, see executeTrade).
        const proofPromise = (async () => {
          const proofs = await this.proveChunks(built.chunks);
          console.log(`[custody] pre-prove ${id} chunks=${built.chunks.length} ${Date.now() - t0}ms`);
          return proofs;
        })();
        proofPromise.catch(() => {}); // surfaced at confirm
        this.prepared.set(id, { ...built, proofPromise, preparedAt: Date.now() });
        this._prepareChunks = built.chunks.length;
        if (this.db.pending[id]) { this.db.pending[id].chunks = built.chunks.length; this.save(); }
      } catch (e) {
        delete this.db.pending[id]; this.releaseReservation(id); this.save();
        throw e;
      }
    }
    return id;
  }
  // Abandoned confirm cards must not reserve notes forever (the user
  // then can never trade: every prepare says "上一笔还在确认中").
  // Called on an interval from server.js.
  expirePrepared(now = Date.now()) {
    let n = 0;
    for (const [id, rec] of Object.entries(this.db.pending)) {
      if (now - rec.at > this.cfg.confirmTtlMs) {
        delete this.db.pending[id];
        this.prepared.delete(id);
        this.releaseReservation(id);
        n++;
      }
    }
    if (n) { this.save(); console.log(`[custody] expired ${n} stale confirm card(s), reservations released`); }
    return n;
  }
  prepareInfo(pendingId) {
    const rec = this.db.pending[pendingId];
    const chunks = (rec && rec.chunks) || 1;
    // Proving estimate: rapidsnark ~2s/chunk, snarkjs ~12s/chunk,
    // divided by prove concurrency; + broadcast/confirm.
    const per = process.env.RAPIDSNARK_BIN ? 2 : 12;
    const conc = Math.max(1, Math.min(chunks,
      Number(process.env.PROVE_CONCURRENCY || require("os").cpus().length)));
    return { pendingId, chunks, estSec: Math.ceil(chunks / conc) * per + 3 };
  }
  async confirm(chatId, pendingId) {
    const p = this.db.pending[pendingId];
    if (!p || p.chatId !== chatId) throw new Error("确认已失效，请重新下单");
    delete this.db.pending[pendingId]; this.save();
    const prep = this.prepared.get(pendingId);
    this.prepared.delete(pendingId);
    if (Date.now() - p.at > this.cfg.confirmTtlMs) {
      this.releaseReservation(pendingId);
      throw new Error("确认超时（5分钟），请重新下单");
    }
    const a = p.action;
    if (a.kind === "buy" || a.kind === "sell") {
      if (prep) {
        const t0 = Date.now();
        let proofData;
        try { proofData = await prep.proofPromise; }
        catch (e) { this.releaseReservation(pendingId); throw e; }
        console.log(`[custody] confirm ${pendingId} proof wait ${Date.now() - t0}ms`);
        return this.executeTrade(chatId, prep, proofData);
      }
      // Proof lost (restart): release and re-prove via the direct path.
      this.releaseReservation(pendingId);
      return this.trade(chatId, a.token, a.kind === "buy", BigInt(a.amountWei));
    }
    if (a.kind === "withdraw") return this.withdraw(chatId, BigInt(a.amountWei), a.recipient);
    throw new Error("unknown action");
  }
  cancel(chatId, pendingId) {
    const p = this.db.pending[pendingId];
    if (p && p.chatId === chatId) {
      delete this.db.pending[pendingId];
      this.prepared.delete(pendingId);
      this.releaseReservation(pendingId);
      this.save();
    }
    return { cancelled: true };
  }

  // Validate + reserve note(s) + build circuit input(s) (no proving).
  // A buy/sell larger than any single note is split across notes
  // (planNotes); each chunk is its own proof/tx, together spending
  // exactly amountX. Fee is 1% per chunk = 1% total.
  async buildTrade(chatId, token, isBuy, amountX, reserveId = null) {
    this.risk.assertNotFrozen(chatId, isBuy ? "buy" : "sell");
    await this.risk.assertAddressAllowed(token, "token", chatId);
    const u = this.riskCounters(this.user(chatId));
    if (isBuy && amountX > this.cfg.maxTradeWei) throw new Error("超过单笔限额");
    if (u.tradeCountToday >= this.risk.limits.dailyTradeCount)
      throw new Error("超过每日交易次数限额");
    const plan = this.planNotes(u, isBuy ? null : token, amountX);
    if (!plan) {
      const reserved = u.notes.some((n) => !n.spent && n.reservedBy &&
        (isBuy ? !n.token : (n.token || "").toLowerCase() === token.toLowerCase()));
      const total = u.notes.filter((n) => !n.spent && !n.pendingDeposit &&
        (isBuy ? !n.token : (n.token || "").toLowerCase() === token.toLowerCase()))
        .reduce((a, n) => a + BigInt(n.amount), 0n);
      throw new Error(reserved && total >= amountX ? "上一笔还在确认中，先确认或取消"
        : total >= amountX ? "票据太碎了（拆在太多小票据里），先提现再重新充值合并，或减小金额"
        : isBuy ? "隐私 BNB 不足，先充值" : "该代币持仓不足");
    }
    if (reserveId) { for (const c of plan) c.rec.reservedBy = reserveId; this.save(); }
    try {
      const fee = isBuy ? amountX / 100n : 0n;
      const swapIn = isBuy ? amountX - fee : amountX;
      // Tree sync and route quote are independent: run in parallel so
      // pre-proving (started by prepare) begins sooner.
      const [, route] = await Promise.all([
        this.syncTree(),
        this.routeQuote(token, isBuy, swapIn),
      ]);
      if (!route) throw new Error(isBuy
        ? "这个币暂时买不了：Pancake、flap 和多跳路由都没查到交易池。确认合约地址没发错、是 BSC 上的币，再试一次。你的钱没扣。"
        : "这个币暂时卖不了：Pancake、flap 和多跳路由都没查到交易池。你的持仓没动。");
      const { channelId, quoted } = route;
      const extraData = route.extraData || "0x";
      const chunks = plan.map(({ rec, amount }) => {
        // Per-chunk minOut from the total quote, pro-rata by chunk
        // swap input, same 90% floor as single-note trades.
        const chunkSwapIn = isBuy ? amount - amount / 100n : amount;
        const minOut = swapIn > 0n ? (quoted * chunkSwapIn * 90n) / (swapIn * 100n) : 0n;
        const built = N.buildTradeInput({
          note: this.noteOf(rec), tree: this.tree, amountX: amount,
          assetOutId: isBuy ? P.assetIdOf(token) : 0n,
          tokenOut: isBuy ? token : null, channelId, extraData, minAmountOut: minOut,
        });
        return { rec, built, minOut, amountX: amount };
      });
      return { chunks, rec: chunks[0].rec, built: chunks[0].built,
               token, isBuy, amountX, minOut: (quoted * 90n) / 100n,
               channelId, extraData, route: route.route, quoted };
    } catch (e) {
      if (reserveId) {
        for (const c of plan) if (c.rec.reservedBy === reserveId) delete c.rec.reservedBy;
        this.save();
      }
      throw e;
    }
  }
  // Broadcast built+proven chunk(s). Per-user queue only: other users
  // trade in parallel. Chunks of one order broadcast back-to-back
  // (broadcast lock serializes sends/nonces) and confirm in parallel,
  // so a multi-note buy lands in about one block time, not N.
  async executeTrade(chatId, prep, proofs) {
    if (!Array.isArray(proofs)) proofs = [proofs];
    const tEnqueue = Date.now();
    return this.enqueueUser(chatId, async () => {
      const t0 = Date.now();
      if (t0 - tEnqueue > 3000)
        console.log(`[custody] trade queue wait ${t0 - tEnqueue}ms chunks=${prep.chunks.length}`);
      const u = this.user(chatId);
      const { token, isBuy } = prep;
      // Persist every chunk's output secrets before any broadcast.
      const jobs = prep.chunks.map((chunk, i) => {
        const changeRec = this.makeRec(chunk.built.changeNote);
        const outRec = this.makeRec({ ...chunk.built.outNote, amount: 0n });
        u.notes.push(changeRec, outRec);
        return { chunk, proof: proofs[i], changeRec, outRec };
      });
      this.save();
      const settleOnce = async (job) => {
        const { chunk, proof, changeRec, outRec } = job;
        const tx = await this.broadcast((nonce) => this.shield.trade(
          proof.proof16, proof.publicSignals, token, chunk.minOut,
          chunk.built.outOwnerId, chunk.built.outBlinding, job.extraData || prep.extraData || "0x", { nonce }));
        changeRec.txHash = tx.hash; outRec.txHash = tx.hash; this.save();
        const receipt = await this.waitReceipt(tx, 30000);
        if (receipt.status !== 1) throw new Error("execution reverted");
        const evs = this.events(receipt);
        const tradeEv = evs.find((e) => e.name === "Trade");
        const minted = evs.filter((e) => e.name === "NoteMinted");
        chunk.rec.spent = true; delete chunk.rec.reservedBy;
        changeRec.index = Number(minted[0].args.index); changeRec.pendingDeposit = false;
        N.finalizeOutNote(chunk.built.outNote, tradeEv.args.amountY, Number(minted[1].args.index));
        Object.assign(outRec, this.makeRec(chunk.built.outNote), { spent: false, pendingDeposit: false });
        this.save();
        return { ok: true, txHash: tx.hash,
                 amountY: tradeEv.args.amountY, fee: tradeEv.args.fee,
                 amountX: tradeEv.args.amountX };
      };
      const settle = async (job, idx) => {
        const { chunk, changeRec, outRec } = job;
        for (let attempt = 0; ; attempt++) {
          try { return await settleOnce(job); }
          catch (e) {
            const m = String((e && (e.shortMessage || e.message)) || e);
            console.error(`[custody] chunk ${idx + 1}/${jobs.length} attempt ${attempt + 1} failed:`, m.slice(0, 300));
            if (e && e.code === "TX_UNKNOWN") {
              // May still land: keep pending notes + reservation for
              // reconciliation, but unblock the user queue (sweeps!).
              this.save();
              return { ok: false, unknown: true, error: e };
            }
            // Dropped / nonce-race tx never mined, so the note is
            // unspent and the same proof is still valid (64-deep root
            // history): rebroadcast instead of reporting a partial
            // fill after a 2-minute wait (2026-12-21: 1/4 and 2/4).
            const retryable = /dropped before mining|nonce|already known|already imported|replacement transaction|transaction underpriced|txpool|timeout|timed out|fetch failed|network/i.test(m) &&
              !/revert|slippage|insufficient/i.test(m);
            // Reverted chunk (stale root/minOut after sibling chunks
            // landed): rebuild once with fresh tree+quote+proof.
            if (/execution reverted/i.test(m) && attempt < 1) {
              try {
                await this.syncTree();
                const swapIn = isBuy ? chunk.amountX - chunk.amountX / 100n : chunk.amountX;
                const route = await this.routeQuote(token, isBuy, swapIn);
                if (route) {
                  const minOut = (route.quoted * 90n) / 100n;
                  const built = N.buildTradeInput({
                    note: this.noteOf(chunk.rec), tree: this.tree, amountX: chunk.amountX,
                    assetOutId: isBuy ? P.assetIdOf(token) : 0n,
                    tokenOut: isBuy ? token : null, channelId: route.channelId,
                    extraData: route.extraData || "0x", minAmountOut: minOut,
                  });
                  job.chunk = { ...chunk, built, minOut };
                  job.extraData = route.extraData || "0x";
                  Object.assign(changeRec, this.makeRec(built.changeNote));
                  Object.assign(outRec, this.makeRec({ ...built.outNote, amount: 0n }));
                  this.save();
                  job.proof = (await this.proveChunks([job.chunk]))[0];
                  console.log(`[custody] chunk ${idx + 1}/${jobs.length} rebuilt fresh, retrying`);
                  continue;
                }
              } catch (e2) { console.error("[custody] chunk rebuild failed:", String(e2.message || e2).slice(0, 200)); }
            }
            if (!retryable || attempt >= 2) {
              u.notes = u.notes.filter((n) => n !== changeRec && n !== outRec);
              delete chunk.rec.reservedBy; this.save();
              return { ok: false, error: e };
            }
            await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          }
        }
      };
      // Chunks settle in parallel: broadcast() lock serializes the
      // actual sends (nonce fetched under lock, sequential nonces),
      // only the confirmation waits overlap. Sequential settle paid
      // ~1-1.7s confirm per chunk (8 chunks ~10s); parallel pays one
      // confirm window for all. Dropped-tx retry in settle() unchanged.
      const results = await Promise.all(jobs.map((job, i) => settle(job, i)));
      const done = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);
      if (!done.length) throw humanError(failed[0].error, isBuy ? "买入" : "卖出");
      this.riskCounters(u); u.tradeCountToday++;
      const amountY = done.reduce((a, r) => a + r.amountY, 0n);
      const feeWei = done.reduce((a, r) => a + r.fee, 0n);
      const amountXDone = done.reduce((a, r) => a + r.amountX, 0n);
      if (isBuy && amountXDone >= (this.cfg.maxTradeWei * 4n) / 5n)
        this.risk.alert("large_trade", { chatId: String(chatId), token,
          amountWei: amountXDone.toString(), txHash: done[0].txHash });
      const referral = this.accrueReferral(chatId, feeWei,
        { txHash: done[done.length - 1].txHash, isBuy, token });
      this.save();
      this.syncTree().catch(()=>{}); // background; don't block the reply
      console.log(`[custody] trade broadcast+confirm ${Date.now() - t0}ms chunks=${done.length}/${results.length} tx=${done[0].txHash}`);
      return { txHash: done[done.length - 1].txHash,
               txHashes: done.map((r) => r.txHash),
               chunks: done.length, failedChunks: failed.length,
               partial: failed.length > 0,
               amountY: amountY.toString(), feeWei: feeWei.toString(), isBuy, token,
               referralRebateWei: referral ? referral.rebateWei : "0" };
    });
  }
  async trade(chatId, token, isBuy, amountX) {
    const prep = await this.buildTrade(chatId, token, isBuy, amountX);
    const proofs = await this.proveChunks(prep.chunks);
    return this.executeTrade(chatId, prep, proofs);
  }

  // ---- referral rebate (20% of protocol income) ----
  // Binding: one inviter per user, set from the TG deep link
  // (?start=ref_<chatId>) before the user's first trade. Self-referral
  // and rebinding are rejected; the inviter must already be a user.
  bindReferrer(chatId, referrerId) {
    const me = String(chatId), ref = String(referrerId || "");
    if (!ref || ref === me) return { bound: false, reason: "self" };
    const u = this.user(me);
    if (u.referrer) return { bound: false, reason: "already", referrer: u.referrer };
    if ((u.tradeCountTotal || 0) > 0) return { bound: false, reason: "already_traded" };
    if (!this.db.users[ref]) return { bound: false, reason: "unknown_referrer" };
    u.referrer = ref; u.referrerBoundAt = Date.now();
    this.ensureReferralSlot(this.db.users[ref]);
    this.save();
    return { bound: true, referrer: ref };
  }
  // Slot = order of first referral activation (opening /referral, or
  // first invitee binding / first rebate). Persisted, never reused.
  ensureReferralSlot(u) {
    if (!u || u.refSlot) return u && u.refSlot;
    const max = Object.values(this.db.users)
      .reduce((m, x) => Math.max(m, x.refSlot || 0), this.db.refSlotCounter || 0);
    u.refSlot = max + 1; u.refSlotAt = Date.now();
    this.db.refSlotCounter = u.refSlot;
    return u.refSlot;
  }
  // Pre-tier inviters (already invited someone / earned) get the
  // earliest slots in account-creation order, before new activations.
  backfillReferralSlots() {
    const inviters = new Set(Object.values(this.db.users)
      .map((x) => x.referrer).filter(Boolean));
    const legacy = Object.values(this.db.users)
      .filter((u) => !u.refSlot &&
        (inviters.has(String(u.chatId)) || BigInt(u.refEarnedWei || "0") > 0n))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (!legacy.length) return;
    for (const u of legacy) this.ensureReferralSlot(u);
    this.save();
  }
  // Shielded UNN holding (settled notes only), for the #101+ gate.
  referralHoldingWei(u) {
    const { tokens } = this.balances(u);
    let sum = 0n;
    for (const [t, amt] of Object.entries(tokens))
      if (t.toLowerCase() === this.cfg.referralHoldToken) sum += amt;
    return sum;
  }
  referralTier(u) {
    const slot = u.refSlot || null;
    const early = slot !== null && slot <= this.cfg.referralEarlySlots;
    const holdingWei = this.referralHoldingWei(u);
    return { slot, earlySlots: this.cfg.referralEarlySlots,
      tier: slot === null ? "unactivated" : early ? "early" : "holder",
      holdToken: this.cfg.referralHoldToken,
      holdMinWei: this.cfg.referralHoldMinWei.toString(),
      holdingWei: holdingWei.toString(),
      holdMet: early || holdingWei >= this.cfg.referralHoldMinWei,
      slotsLeft: Math.max(0, this.cfg.referralEarlySlots -
        Math.max(this.db.refSlotCounter || 0,
          ...Object.values(this.db.users).map((x) => x.refSlot || 0))) };
  }
  userStats() { return computeUserStats(this.db); }
  referralInfo(chatId, opts = {}) {
    const u = this.user(chatId);
    if (opts.activate !== false && !u.refSlot) {
      this.ensureReferralSlot(u); this.save();
    }
    const invited = Object.values(this.db.users)
      .filter((x) => x.referrer === String(chatId)).length;
    return { rateBps: this.cfg.referralRateBps,
      minClaimWei: this.cfg.referralMinClaimWei.toString(),
      claimCooldownMs: this.cfg.referralClaimCooldownMs,
      lastClaimAt: u.refLastClaimAt || null,
      nextClaimAt: u.refLastClaimAt
        ? u.refLastClaimAt + this.cfg.referralClaimCooldownMs : null,
      referrer: u.referrer || null, invitedCount: invited,
      earnedWei: u.refEarnedWei || "0",
      claimableWei: u.refClaimableWei || "0",
      claimedWei: u.refClaimedWei || "0",
      rebateTrades: u.refRebateTrades || 0,
      ...this.referralTier(u) };
  }
  // Called after a trade settles with the on-chain fee actually taken.
  // Credits the inviter's claimable balance; never touches user notes.
  accrueReferral(chatId, feeWei, meta = {}) {
    const u = this.user(chatId);
    u.tradeCountTotal = (u.tradeCountTotal || 0) + 1;
    if (!u.referrer || feeWei <= 0n) return null;
    const rebate = (feeWei * BigInt(this.cfg.referralRateBps)) / 10000n;
    if (rebate <= 0n) return null;
    const inviter = this.db.users[u.referrer];
    if (!inviter || this.risk.isFrozenChat(u.referrer)) return null;
    this.ensureReferralSlot(inviter);
    inviter.refEarnedWei = (BigInt(inviter.refEarnedWei || "0") + rebate).toString();
    inviter.refClaimableWei = (BigInt(inviter.refClaimableWei || "0") + rebate).toString();
    inviter.refRebateTrades = (inviter.refRebateTrades || 0) + 1;
    (this.db.referralLedger ||= []).push({ at: Date.now(),
      trader: String(chatId), referrer: u.referrer,
      feeWei: feeWei.toString(), rebateWei: rebate.toString(), ...meta });
    this.save();
    if (this.onReferralEarned) {
      try { this.onReferralEarned(u.referrer, rebate,
        BigInt(inviter.refClaimableWei)); } catch {}
    }
    return { referrer: u.referrer, rebateWei: rebate.toString() };
  }
  // Claim: pay the accrued rebate into the privacy pool as a shielded
  // BNB note for the claimer, funded by the relayer wallet (operations
  // tops it up from the on-chain operations bucket; user liabilities
  // are never used). Claim gas is paid by the relayer wallet on top of
  // the full rebate amount — nothing is deducted from the user.
  async claimReferral(chatId) {
    this.risk.assertNotFrozen(chatId, "referral_claim");
    return this.enqueueUser(chatId, async () => {
      const u = this.user(chatId);
      const amount = BigInt(u.refClaimableWei || "0");
      // No minimum: any positive amount claims; only zero is rejected.
      if (amount <= 0n)
        throw new Error("暂无可领取的返佣（可领取 0 BNB）。邀请好友交易，你拿协议收入的 20%，任意金额可提、没有最低门槛，提现手续费由中继钱包出、不扣你的返佣。");
      const cooldownMs = this.cfg.referralClaimCooldownMs;
      const sinceLast = Date.now() - Number(u.refLastClaimAt || 0);
      if (u.refLastClaimAt && sinceLast < cooldownMs)
        throw new Error(`领取太频繁：两次领取至少间隔 ${Math.round(cooldownMs / 1000)} 秒，请 ${Math.ceil((cooldownMs - sinceLast) / 1000)} 秒后再领。你的返佣余额已记账，不会丢。`);
      if (!u.refSlot) { this.ensureReferralSlot(u); this.save(); }
      const tier = this.referralTier(u);
      if (!tier.holdMet)
        throw new Error(`你是第 ${tier.slot} 位邀请人（前 ${tier.earlySlots} 名无门槛名额已满）：领取返佣需先在隐私池持有至少 ${ethers.formatEther(this.cfg.referralHoldMinWei)} UNN，你现在持有 ${ethers.formatEther(BigInt(tier.holdingWei))} UNN。在 bot 里买入 UNN（合约 ${this.cfg.referralHoldToken}）后即可领取，返佣已记账、不会丢。`);
      const bal = await this.provider.getBalance(this.relayer.address);
      const fee = await this.provider.getFeeData();
      const gasPrice = fee.gasPrice ?? fee.maxFeePerGas;
      if (bal < amount + this.cfg.sweepGasLimit * gasPrice)
        throw new Error("返佣池待补充，稍后再领。你的返佣余额已记账，不会丢。");
      const note = N.makeDepositNote({ depositor: this.relayer.address, amount });
      const rec = this.makeRec(note, { createdAt: Date.now(), referralClaim: true });
      u.notes.push(rec);
      u.refClaimableWei = "0";
      u.refClaimedWei = (BigInt(u.refClaimedWei || "0") + amount).toString();
      // Persist the cooldown start with the ledger debit, before
      // broadcast; kept even if the tx fails and the ledger rolls
      // back, so failed claims cannot be retried in a spam loop.
      u.refLastClaimAt = Date.now();
      this.save();
      try {
        const tx = await this.broadcast((nonce) => this.shield.deposit(
          P.ownerId(note.ownerSecret), note.blinding,
          { value: amount, gasLimit: this.cfg.sweepGasLimit, gasPrice, nonce }));
        rec.depositTx = tx.hash; this.save();
        const receipt = await this.waitReceipt(tx, 35000);
        if (receipt.status !== 1) throw new Error("execution reverted");
        const ev = this.events(receipt).find((e) => e.name === "Deposit");
        rec.index = Number(ev.args.index); rec.pendingDeposit = false;
        this.save();
        this.syncTree().catch(() => {});
        return { claimedWei: amount.toString(), txHash: tx.hash,
                 shieldedBnbWei: this.balances(u).bnb.toString() };
      } catch (e) {
        if (e && e.code === "TX_UNKNOWN") { this.save(); throw humanError(e, "领取返佣"); }
        // Roll the ledger back so the user can retry.
        u.notes = u.notes.filter((n) => n !== rec);
        u.refClaimableWei = amount.toString();
        u.refClaimedWei = (BigInt(u.refClaimedWei) - amount).toString();
        this.save();
        throw humanError(e, "领取返佣");
      }
    });
  }

  // User credential (like a private key): exports deposit key + all
  // unspent note secrets. Whoever holds it can import on the website
  // and withdraw without the bot/server. Losing it + losing TG access
  // = funds unrecoverable. Treat exactly like a private key.
  exportCredential(chatId) {
    // Frozen accounts cannot export either: the credential would bypass
    // the freeze via website self-custody withdrawal. Operator unfreezes
    // by removing the chatId from denylist.json / env.
    this.risk.assertNotFrozen(chatId, "export");
    const u = this.user(chatId);
    const payload = { v: 1, kind: "unnamed-credential", router: this.cfg.router,
      chainId: this.cfg.chainId, depositAddress: u.depositAddress,
      depositKey: this.vault.dec(u.keyEnc).pk,
      notes: u.notes.filter((n) => !n.spent && !n.pendingDeposit)
        .map((n) => ({ token: n.token, amount: n.amount, index: n.index,
                       secret: this.vault.dec(n.secretEnc) })) };
    return Buffer.from(JSON.stringify(payload)).toString("base64");
  }
  importCredential(chatId, credentialB64) {
    this.risk.assertNotFrozen(chatId, "import");
    const p = JSON.parse(Buffer.from(credentialB64, "base64").toString("utf8"));
    if (p.kind !== "unnamed-credential") throw new Error("凭证格式不对");
    const u = this.user(chatId);
    let added = 0;
    for (const n of p.notes) {
      if (u.notes.some((x) => x.index === n.index)) continue;
      const note = N.deserializeNote(n.secret);
      u.notes.push({ token: n.token, amount: n.amount, index: n.index,
        spent: false, pendingDeposit: false, secretEnc: this.vault.enc(n.secret) });
      added++;
    }
    this.save();
    return { added };
  }

  async withdraw(chatId, amountW, recipient) {
    if (!ethers.isAddress(recipient)) throw new Error("收款地址不对");
    // Re-screen at execution time (denylist may have changed since prepare).
    this.risk.assertNotFrozen(chatId, "withdraw");
    await this.risk.assertAddressAllowed(recipient, "recipient", chatId);
    // Per-user queue: proving here no longer blocks other users' buys.
    return this.enqueueUser(chatId, async () => {
      const u = this.riskCounters(this.user(chatId));
      const today = new Date().toISOString().slice(0, 10);
      if (u.withdrawDay !== today) { u.withdrawDay = today; u.withdrawnToday = "0"; }
      if (BigInt(u.withdrawnToday) + amountW > this.cfg.dailyWithdrawCapWei)
        throw new Error("超过每日提现限额");
      if (u.withdrawCountToday >= this.risk.limits.dailyWithdrawCount)
        throw new Error("超过每日提现次数限额");
      // split across multiple notes if needed
      let remaining = amountW; const txHashes = [];
      while (remaining > 0n) {
        const cands = u.notes.filter((n) => !n.spent && !n.pendingDeposit && !n.reservedBy && !n.token)
          .sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : -1));
        if (!cands.length) throw new Error("隐私 BNB 不足");
        const rec = cands[0];
        const chunk = BigInt(rec.amount) < remaining ? BigInt(rec.amount) : remaining;
        let done = false, lastErr = null;
        for (let attempt = 0; attempt < 4 && !done; attempt++) {
          await this.syncTree();
          const note = this.noteOf(rec);
          const built = N.buildWithdrawInput({ note, tree: this.tree, recipient, amountW: chunk });
          const { proof, publicSignals } = await N.proveWithdraw(built.input);
          const { proof16 } = await N.proofToCalldata(proof, publicSignals);
          let changeRec = null;
          if (built.changeNote) {
            changeRec = this.makeRec(built.changeNote);
            u.notes.push(changeRec); this.save();
          }
          try {
            const tx = await this.broadcast((nonce) => this.shield.withdraw(proof16, publicSignals, ethers.ZeroAddress, recipient, chunk, { nonce }));
            if (changeRec) { changeRec.txHash = tx.hash; this.save(); }
            const receipt = await this.waitReceipt(tx);
            rec.spent = true;
            if (changeRec) {
              const minted = this.events(receipt).filter((e) => e.name === "NoteMinted");
              changeRec.index = Number(minted[0].args.index); changeRec.pendingDeposit = false;
            }
            txHashes.push(tx.hash); remaining -= chunk; this.save(); done = true;
          } catch (e) {
            if (e && e.code === "TX_UNKNOWN") { this.save(); throw humanError(e, "提现"); }
            if (changeRec) u.notes = u.notes.filter((n) => n !== changeRec);
            this.save(); lastErr = e; // stale root from concurrent trades -> retry
          }
        }
        if (!done) throw humanError(lastErr, "提现");
      }
      u.withdrawnToday = (BigInt(u.withdrawnToday) + amountW).toString();
      u.withdrawCountToday++;
      if (amountW >= (this.cfg.dailyWithdrawCapWei * 4n) / 5n)
        this.risk.alert("large_withdraw", { chatId: String(chatId), address: recipient,
          amountWei: amountW.toString(), txHash: txHashes[txHashes.length - 1] });
      this.save();
      return { txHash: txHashes[txHashes.length - 1], txHashes, amountWei: amountW.toString(), recipient };
    });
  }
}

// Aggregate headcounts ONLY — never chatIds, addresses or balances.
// Published for the operator dashboard via a stats file the relayer
// serves read-only at GET /v1/users/stats. depositedUsers counts users
// with at least one swept deposit note (depositTx set, referral claims
// excluded); holdingUsers counts users with a settled unspent note.
function computeUserStats(db, now = Date.now()) {
  const users = Object.values((db && db.users) || {});
  const day = 24 * 3600 * 1000;
  let depositedUsers = 0, holdingUsers = 0, tradedUsers = 0, totalTrades = 0;
  let invitedUsers = 0, inviters = 0, referralEarners = 0;
  let newUsers24h = 0, newUsers7d = 0;
  for (const u of users) {
    const notes = Array.isArray(u.notes) ? u.notes : [];
    if (notes.some((n) => n.depositTx && !n.referralClaim)) depositedUsers++;
    if (notes.some((n) => !n.spent && !n.pendingDeposit)) holdingUsers++;
    const trades = Number(u.tradeCountTotal || 0);
    if (trades > 0) tradedUsers++;
    totalTrades += trades;
    if (u.referrer) invitedUsers++;
    if (u.refSlot) inviters++;
    if (BigInt(u.refEarnedWei || "0") > 0n) referralEarners++;
    const age = now - Number(u.createdAt || 0);
    if (u.createdAt && age <= day) newUsers24h++;
    if (u.createdAt && age <= 7 * day) newUsers7d++;
  }
  return { totalUsers: users.length, newUsers24h, newUsers7d,
    depositedUsers, holdingUsers, tradedUsers, totalTrades,
    invitedUsers, inviters, referralEarners, updatedAt: now };
}

module.exports = { Custody, Vault, DEFAULTS, humanError, computeUserStats };
