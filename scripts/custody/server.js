// Custody HTTP API (localhost only, shared-secret header).
// Bot -> POST /custody/{status,prepare,confirm,cancel,sweep}
// Watcher: polls deposit addresses, auto-sweeps, notifies bot via callback URL.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Custody, humanError } = require("./custody");
const { XChain } = require("./xchain");

const PORT = Number(process.env.CUSTODY_PORT || 8792);
const SECRET = process.env.CUSTODY_API_SECRET || "";
const NOTIFY_URL = process.env.CUSTODY_NOTIFY_URL || ""; // bot webhook for sweep alerts
if (!SECRET) { console.error("CUSTODY_API_SECRET required"); process.exit(1); }
if (!process.env.RELAYER_PRIVATE_KEY) { console.error("RELAYER_PRIVATE_KEY required"); process.exit(1); }

const notifyBot = (payload) => {
  if (!NOTIFY_URL) return;
  fetch(NOTIFY_URL, { method: "POST", signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json", "x-custody-secret": SECRET },
    body: JSON.stringify(payload) }).catch(() => {});
};
const custody = new Custody({ relayerKey: process.env.RELAYER_PRIVATE_KEY,
  onReferralEarned: (chatId, rebateWei, claimableWei) =>
    notifyBot({ kind: "referral_earned", chatId: String(chatId),
      rebateWei: rebateWei.toString(), claimableWei: claimableWei.toString() }),
  onDepositDetected: (chatId, amountWei) =>
    notifyBot({ kind: "deposit_detected", chatId: String(chatId), amountWei: amountWei.toString() }),
  onTokenDeposit: (c) => notifyBot({ kind: "token_deposit", ...c }),
  dir: process.env.CUSTODY_DIR || undefined,
  // Risk alerts -> bot notify channel (bot forwards to ADMIN_CHAT_ID).
  onRiskAlert: (event) => {
    if (NOTIFY_URL) fetch(NOTIFY_URL, { method: "POST",
      headers: { "content-type": "application/json", "x-custody-secret": SECRET },
      body: JSON.stringify({ kind: "risk_alert", ...event }) }).catch(() => {});
  } });

// Cross-chain custodial delegated trading + Relay in/out (2026-12-23).
// Money-moving routes are called by the bot only after user confirm.
const xchain = new XChain(custody);

const json = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
  if (req.headers["x-custody-secret"] !== SECRET) return json(res, 403, { error: "forbidden" });
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    try {
      const b = body ? JSON.parse(body) : {};
      // Aggregate headcounts only (no chatId needed, none returned).
      if (req.url === "/custody/stats") return json(res, 200, custody.userStats());
      const chatId = String(b.chatId || "");
      if (!chatId) return json(res, 400, { error: "chatId required" });
      if (req.url === "/custody/status") return json(res, 200, await custody.status(chatId));
      if (req.url === "/custody/sweep") return json(res, 200, await custody.sweep(chatId));
      if (req.url === "/custody/prepare") {
        // action: {kind:buy|sell|withdraw, token?, amountWei, recipient?}
        const pendingId = await custody.prepare(chatId, b.action);
        return json(res, 200, custody.prepareInfo(pendingId));
      }
      if (req.url === "/custody/confirm") return json(res, 200, await custody.confirm(chatId, b.pendingId));
      if (req.url === "/custody/cancel") return json(res, 200, custody.cancel(chatId, b.pendingId));
      if (req.url === "/custody/bindref") return json(res, 200, custody.bindReferrer(chatId, b.referrer));
      if (req.url === "/custody/referral") return json(res, 200, custody.referralInfo(chatId));
      if (req.url === "/custody/claimref") return json(res, 200, await custody.claimReferral(chatId));
      if (req.url === "/custody/bindpromo") return json(res, 200, custody.bindPromo(chatId));
      if (req.url === "/custody/promo") return json(res, 200, custody.promoInfo(chatId));
      if (req.url === "/custody/claimpromo") return json(res, 200, await custody.claimPromo(chatId));
      // Custodial token deposits (public leg): register/scan/sell/withdraw.
      if (req.url === "/custody/token/register")
        return json(res, 200, await custody.registerToken(chatId, b.token));
      if (req.url === "/custody/token/quote")
        return json(res, 200, await custody.tokenQuote(chatId, b.token, b.amountWei));
      if (req.url === "/custody/token/sell")
        return json(res, 200, await custody.sellCustodialToken(chatId, b.token, b.amountWei));
      if (req.url === "/custody/token/withdraw")
        return json(res, 200, await custody.withdrawCustodialToken(chatId, b.token, b.amountWei, b.recipient));
      if (req.url === "/custody/export") return json(res, 200, { credential: custody.exportCredential(chatId) });
      // Cross-chain (托管代买 + Relay). Body: {chatId, chain, token?,
      // amountWei, side?, direction?, recipient?, create?}
      if (req.url === "/custody/xchain/balances")
        return json(res, 200, await xchain.balances(chatId, { create: b.create !== false }));
      if (req.url === "/custody/xchain/quote")
        return json(res, 200, b.side === "sell"
          ? await xchain.quoteSell(b.chain, b.token, b.amountWei)
          : await xchain.quoteBuy(b.chain, b.token, b.amountWei));
      if (req.url === "/custody/xchain/buy")
        return json(res, 200, await xchain.buy(chatId, b.chain, b.token, b.amountWei));
      if (req.url === "/custody/xchain/sell")
        return json(res, 200, await xchain.sell(chatId, b.chain, b.token, b.amountWei));
      if (req.url === "/custody/xchain/withdraw")
        return json(res, 200, await xchain.withdraw(chatId, b.chain, b.token || null, b.amountWei, b.recipient));
      if (req.url === "/custody/xchain/relayquote")
        return json(res, 200, await xchain.relayQuote(b.direction, b.chain, b.amountWei, chatId, b.recipient));
      if (req.url === "/custody/xchain/relayin")
        return json(res, 200, await xchain.relayIn(chatId, b.chain, b.amountWei));
      if (req.url === "/custody/xchain/relayout")
        return json(res, 200, await xchain.relayOut(chatId, b.chain, b.amountWei, b.recipient));
      return json(res, 404, { error: "not found" });
    } catch (e) { return json(res, 500, { error: humanError(e).message }); }
  });
});
server.listen(PORT, "127.0.0.1", () => console.log("[custody] listening 127.0.0.1:" + PORT));

// Publish aggregate headcounts for the operator dashboard: the relayer
// serves this file read-only at GET /v1/users/stats. Counts only —
// no chatIds, addresses or balances ever leave this process.
const STATS_FILE = process.env.CUSTODY_STATS_FILE || path.join(custody.dir, "user-stats.json");
function publishStats() {
  try {
    const tmp = STATS_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(custody.userStats()), { mode: 0o644 });
    fs.renameSync(tmp, STATS_FILE);
  } catch (e) { console.error("[custody] publish stats", e.message); }
}
publishStats();
setInterval(publishStats, 30000);

// Keep the note tree warm: incremental sync every 5s so prepare/confirm
// never pay a history scan. First run builds/persists the leaf cache.
custody.syncTree().then((n) => console.log("[custody] tree synced, leaves:", n))
  .catch((e) => console.error("[custody] initial sync", e.message));
setInterval(() => custody.syncTree().catch(() => {}), 5000);

// Realtime deposit watcher. Native BNB transfers emit no logs, so the
// fastest reliable trigger is: WS newHeads -> balance-scan deposit
// addresses over the same socket -> sweep only users with funds.
// Free public WS endpoint by default (no paid RPC needed); override
// with CUSTODY_WS_URL. HTTP poll stays as fallback if WS drops.
let sweeping = false, sweepAgain = false, sweepAgainProvider = null, lastScanAt = 0, lastScanDoneAt = 0, lastScanLogAt = 0;
let scanAgg = { scans: 0, errors: 0, maxMs: 0, fallbacks: 0 };
async function sweepOnce(provider) {
  if (sweeping) { sweepAgain = true; sweepAgainProvider = provider; return; }
  sweeping = true;
  const scanT0 = Date.now();
  try {
    // Scan first, sweep only funded users. The old fallback swept
    // EVERY user every 5s, enqueueing a no-op sweep behind any
    // in-flight trade for that user (watchdog noise + queue delay).
    // Scan watchdog (2026-12-23): a hung/rate-limited scan held the
    // sweeping flag forever, WS triggers were lost and the HTTP
    // fallback starved behind it — a 0.15 BNB deposit sat unswept
    // ~3min with zero log lines. Cap the scan at 20s.
    const withTimeout = (pr, ms, what) => Promise.race([pr,
      new Promise((_, rej) => setTimeout(() => rej(new Error(what + " watchdog timeout")), ms))]);
    const pending = await withTimeout(
      custody.scanDeposits(provider || custody.provider), 20000, "scan");
    const targets = pending.map((x) => x.chatId);
    const scanMs = Date.now() - scanT0;
    // Log aggregation: errors used to make this fire every scan
    // (~8000 lines/6h). Log immediately only for pending deposits,
    // slow scans, or heavy errors; otherwise a 5-min summary.
    scanAgg.scans++; scanAgg.errors += pending.errors || 0;
    scanAgg.maxMs = Math.max(scanAgg.maxMs, scanMs);
    if (pending.fallback) scanAgg.fallbacks++;
    if (targets.length || scanMs > 5000 || (pending.errors || 0) >= 10 ||
        Date.now() - lastScanLogAt > 300000) {
      console.log("[custody] scan", scanMs + "ms", "via", provider ? "ws" : "http",
        "pending", targets.length, "errors", pending.errors || 0,
        "| since last log: scans", scanAgg.scans, "errors", scanAgg.errors,
        "maxMs", scanAgg.maxMs, "multicallFallbacks", scanAgg.fallbacks);
      lastScanLogAt = Date.now();
      scanAgg = { scans: 0, errors: 0, maxMs: 0, fallbacks: 0 };
    }
    await Promise.all(targets.map(async (chatId) => {
      try {
        const r = await withTimeout(custody.sweep(chatId), 90000, "sweep");
        if (r.swept) { console.log("[custody] swept", chatId, r.amountWei, r.txHash); notifyBot({ chatId, ...r }); }
      } catch (e) { console.error("[custody] sweep", chatId, e.message); }
    }));
  } catch (e) { console.error("[custody] watcher", e.message); }
  lastScanDoneAt = Date.now();
  sweeping = false;
  // Rerun with the LATEST caller's provider (WS realtime wins over a
  // stale HTTP fallback rerun loop).
  if (sweepAgain) { sweepAgain = false; const p = sweepAgainProvider; sweepAgainProvider = null; sweepOnce(p); }
}
// Free public WS endpoints, rotated on reconnect (any one suffices;
// a paid/dedicated WS RPC can replace them via CUSTODY_WS_URL).
const WS_URLS = (process.env.CUSTODY_WS_URL ||
  ((process.env.NETWORK || "testnet").toLowerCase() === "mainnet"
    ? "wss://bsc-rpc.publicnode.com,wss://bsc.drpc.org,wss://bsc.publicnode.com" : ""))
  .split(",").map((x) => x.trim()).filter(Boolean);
let wsIdx = 0;
// Minimal WS JSON-RPC client (global WebSocket on Node>=22, else the
// ws package ethers already depends on). Balance checks ride the same
// socket, so per-block scans do not burn HTTP RPC quota.
const WsImpl = typeof WebSocket !== "undefined" ? WebSocket : require("ws");
let wsProvider = null, wsBackoff = 1000;
function connectWs() {
  if (!WS_URLS.length) return;
  const WS_URL = WS_URLS[wsIdx++ % WS_URLS.length];
  let sock, nextId = 1;
  const pending = new Map();
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    sock.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    setTimeout(() => { if (pending.delete(id)) reject(new Error("ws rpc timeout")); }, 10000);
  });
  try { sock = new WsImpl(WS_URL); } catch (e) {
    console.error("[custody] ws connect", e.message);
    setTimeout(connectWs, wsBackoff); wsBackoff = Math.min(wsBackoff * 2, 30000); return;
  }
  const on = (ev, fn) => (sock.addEventListener ? sock.addEventListener(ev, fn) : sock.on(ev, fn));
  on("open", async () => {
    wsBackoff = 1000;
    wsProvider = {
      getBalance: async (addr) => BigInt(await rpc("eth_getBalance", [addr, "latest"])),
      // eth_call for Multicall3 batch balance scans (one call for all users).
      call: async ({ to, data }) => rpc("eth_call", [{ to, data }, "latest"]),
    };
    try { await rpc("eth_subscribe", ["newHeads"]); console.log("[custody] realtime WS watcher on", WS_URL); }
    catch (e) { console.error("[custody] ws subscribe", e.message); try { sock.close(); } catch {} }
  });
  on("message", (ev) => {
    let m; try { m = JSON.parse(String(ev.data !== undefined ? ev.data : ev)); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id); pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message || "ws rpc error")); else resolve(m.result);
      return;
    }
    if (m.method === "eth_subscription") {
      const now = Date.now();
      if (now - lastScanAt < 2500) return; // scan 62+ addrs; ~2.5s cadence keeps public WS under rate limit
      lastScanAt = now;
      sweepOnce(wsProvider);
    }
  });
  on("error", (e) => console.error("[custody] ws error", (e && e.message) || e));
  on("close", () => {
    wsProvider = null;
    for (const { reject } of pending.values()) reject(new Error("ws closed"));
    pending.clear();
    console.error("[custody] ws closed, reconnect in", wsBackoff);
    setTimeout(connectWs, wsBackoff); wsBackoff = Math.min(wsBackoff * 2, 30000);
  });
}
connectWs();
sweepOnce(null); // catch anything that arrived while we were down
// HTTP fallback scan (WS newHeads is the realtime path): 15s is plenty
// and cuts public-RPC balance-scan load by 3x vs the old 5s all-user sweep.
setInterval(() => {
  // Fallback only when the WS watcher has not completed a scan
  // recently; otherwise it just competes for the sweeping flag.
  if (Date.now() - lastScanDoneAt < 20000) return;
  sweepOnce(null);
}, Number(process.env.CUSTODY_SWEEP_INTERVAL_MS || 15000));
// Custodial token-deposit scan: whitelist + registered tokens on
// every deposit address (one multicall per user). 45s cadence is
// plenty; /positions also scans the requesting user immediately.
custody.scanAllTokenDeposits().catch((e) => console.error("[custody] token scan", e.message));
setInterval(() => custody.scanAllTokenDeposits()
  .catch((e) => console.error("[custody] token scan", e.message)), 45000);
// Release note reservations from abandoned confirm cards (>5min).
setInterval(() => { try { custody.expirePrepared(); } catch {} }, 30000);
