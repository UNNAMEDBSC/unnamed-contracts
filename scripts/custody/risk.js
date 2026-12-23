// Custody entry risk screening: denylist interception, limits, anomaly
// alerts. This guards the CUSTODIAL entry only (TG bot). Self-custody
// website mode talks to the pool contract directly and is out of scope.
//
// Denylist sources (hot-reloaded, no restart needed):
//   - env CUSTODY_DENYLIST_ADDRESSES=0x..,0x..   (any role: recipient/token/deposit)
//   - env CUSTODY_FROZEN_CHAT_IDS=123,456        (frozen TG accounts)
//   - file <CUSTODY_DIR>/denylist.json:
//       { "addresses": ["0x.."], "tokens": ["0x.."], "chatIds": ["123"] }
// Optional external risk provider (Chainalysis/TRM-style hook):
//   - env RISK_API_URL=https://provider/screen  (GET ?address=0x..)
//     response JSON: { "blocked": true } | { "riskScore": 0-100 } |
//                    { "risk": "low|medium|high|severe" }
//   - env RISK_API_KEY (sent as x-api-key), RISK_SCORE_THRESHOLD (80),
//     RISK_API_FAIL_CLOSED=1 to block when the provider is unreachable
//     (default fail-open + alert, so a provider outage cannot brick trades).
// Limits (env, BNB-denominated where applicable):
//   CUSTODY_MAX_TRADE_BNB=0.5        single buy cap
//   CUSTODY_DAILY_WITHDRAW_BNB=0.5   per-user daily withdraw cap
//   CUSTODY_DAILY_TRADE_COUNT=100    per-user daily trade count
//   CUSTODY_DAILY_WITHDRAW_COUNT=20  per-user daily withdraw count
//   CUSTODY_LARGE_DEPOSIT_ALERT_BNB=1  alert-only, deposits stay uncapped
// Alerts: appended to <CUSTODY_DIR>/risk-alerts.log (JSON lines, 600),
// console.warn("[risk] ...") for journald, optional POST to
// RISK_ALERT_WEBHOOK_URL, and onAlert callback (server forwards to the
// bot notify channel; bot forwards to ADMIN_CHAT_ID if configured).
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const norm = (a) => String(a || "").trim().toLowerCase();
const isAddr = (a) => /^0x[0-9a-f]{40}$/.test(norm(a));
const splitList = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
const bnbEnv = (env, key, dflt) => {
  const v = env[key];
  if (v === undefined || v === "") return ethers.parseEther(dflt);
  try { return ethers.parseEther(String(v)); } catch { return ethers.parseEther(dflt); }
};
const intEnv = (env, key, dflt) => {
  const n = Number(env[key]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
};

class RiskScreen {
  constructor(opts = {}) {
    const env = opts.env || process.env;
    this.dir = opts.dir || __dirname;
    this.onAlert = opts.onAlert || null;
    this.webhookUrl = env.RISK_ALERT_WEBHOOK_URL || "";
    this.apiUrl = env.RISK_API_URL || "";
    this.apiKey = env.RISK_API_KEY || "";
    this.scoreThreshold = intEnv(env, "RISK_SCORE_THRESHOLD", 80);
    this.failClosed = env.RISK_API_FAIL_CLOSED === "1";
    this.envAddresses = new Set(splitList(env.CUSTODY_DENYLIST_ADDRESSES).map(norm).filter(isAddr));
    this.envFrozen = new Set(splitList(env.CUSTODY_FROZEN_CHAT_IDS));
    this.limits = {
      maxTradeWei: bnbEnv(env, "CUSTODY_MAX_TRADE_BNB", "0.5"),
      dailyWithdrawCapWei: bnbEnv(env, "CUSTODY_DAILY_WITHDRAW_BNB", "0.5"),
      dailyTradeCount: intEnv(env, "CUSTODY_DAILY_TRADE_COUNT", 100),
      dailyWithdrawCount: intEnv(env, "CUSTODY_DAILY_WITHDRAW_COUNT", 20),
      largeDepositAlertWei: bnbEnv(env, "CUSTODY_LARGE_DEPOSIT_ALERT_BNB", "1"),
      // Structuring heuristic: many deposits in a day (alert only).
      depositCountAlertPerDay: intEnv(env, "CUSTODY_DEPOSIT_COUNT_ALERT_PER_DAY", 10),
    };
    this.denylistFile = path.join(this.dir, "denylist.json");
    this.alertLogFile = path.join(this.dir, "risk-alerts.log");
    this._fileCache = { mtimeMs: -1, addresses: new Set(), tokens: new Set(), chatIds: new Set() };
    this._apiCache = new Map(); // address -> {at, blocked}
    this._alertSeen = new Map(); // dedupe key -> last alert ms
  }

  _fileLists() {
    try {
      const st = fs.statSync(this.denylistFile);
      if (st.mtimeMs !== this._fileCache.mtimeMs) {
        const j = JSON.parse(fs.readFileSync(this.denylistFile, "utf8"));
        this._fileCache = {
          mtimeMs: st.mtimeMs,
          addresses: new Set((j.addresses || []).map(norm).filter(isAddr)),
          tokens: new Set((j.tokens || []).map(norm).filter(isAddr)),
          chatIds: new Set((j.chatIds || []).map(String)),
        };
      }
    } catch { /* missing/invalid file: env lists only */ }
    return this._fileCache;
  }
  isDeniedAddress(addr) {
    const a = norm(addr);
    return this.envAddresses.has(a) || this._fileLists().addresses.has(a);
  }
  isDeniedToken(addr) {
    const a = norm(addr);
    return this.isDeniedAddress(a) || this._fileLists().tokens.has(a);
  }
  isFrozenChat(chatId) {
    return this.envFrozen.has(String(chatId)) || this._fileLists().chatIds.has(String(chatId));
  }

  // Alert with dedupe: same key at most once per hour (watcher retries
  // every 15s must not spam the log / admin).
  alert(type, detail = {}) {
    const key = type + ":" + (detail.chatId || "") + ":" + norm(detail.address || detail.token || "");
    const now = Date.now();
    if (now - (this._alertSeen.get(key) || 0) < 3600_000) return false;
    this._alertSeen.set(key, now);
    const event = { at: new Date(now).toISOString(), type, ...detail };
    console.warn("[risk]", JSON.stringify(event));
    try { fs.appendFileSync(this.alertLogFile, JSON.stringify(event) + "\n", { mode: 0o600 }); } catch {}
    if (this.webhookUrl)
      fetch(this.webhookUrl, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(event) }).catch(() => {});
    if (this.onAlert) { try { this.onAlert(event); } catch {} }
    return true;
  }

  // External provider check. Returns true when the address is blocked.
  async apiBlocked(addr) {
    if (!this.apiUrl || !isAddr(addr)) return false;
    const a = norm(addr);
    const cached = this._apiCache.get(a);
    if (cached && Date.now() - cached.at < 600_000) return cached.blocked;
    let blocked = false;
    try {
      const url = this.apiUrl + (this.apiUrl.includes("?") ? "&" : "?") + "address=" + a;
      const r = await fetch(url, { headers: this.apiKey ? { "x-api-key": this.apiKey } : {},
        signal: AbortSignal.timeout(3000) });
      if (!r.ok) throw new Error("risk api " + r.status);
      const j = await r.json();
      blocked = j.blocked === true
        || (typeof j.riskScore === "number" && j.riskScore >= this.scoreThreshold)
        || ["high", "severe"].includes(String(j.risk || "").toLowerCase());
    } catch (e) {
      this.alert("risk_api_error", { address: a, error: e.message, failClosed: this.failClosed });
      blocked = this.failClosed;
    }
    this._apiCache.set(a, { at: Date.now(), blocked });
    return blocked;
  }

  // Screen one address in a role. Throws a user-facing error when blocked.
  async assertAddressAllowed(addr, role, chatId) {
    const denied = role === "token" ? this.isDeniedToken(addr) : this.isDeniedAddress(addr);
    if (denied || (await this.apiBlocked(addr))) {
      this.alert("blocked_address", { chatId: String(chatId || ""), role, address: norm(addr) });
      throw new Error("该地址被风控拦截，无法使用托管服务，如有疑问请联系客服");
    }
  }
  assertNotFrozen(chatId, action) {
    if (this.isFrozenChat(chatId)) {
      this.alert("blocked_frozen_account", { chatId: String(chatId), action });
      throw new Error("账户已被风控冻结，无法使用托管服务，如有疑问请联系客服");
    }
  }
}

module.exports = { RiskScreen };
