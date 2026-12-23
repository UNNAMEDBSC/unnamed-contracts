// Unit tests for risk screening (no chain): node scripts/custody/risk.test.js
"use strict";
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { RiskScreen } = require("./risk");

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "risk-"));
  const DEAD = "0x000000000000000000000000000000000000dEaD";
  const CLEAN = "0x1111111111111111111111111111111111111111";

  // env denylist + frozen + limits
  let r = new RiskScreen({ dir, env: {
    CUSTODY_DENYLIST_ADDRESSES: DEAD, CUSTODY_FROZEN_CHAT_IDS: "42",
    CUSTODY_MAX_TRADE_BNB: "0.25", CUSTODY_DAILY_WITHDRAW_BNB: "1" } });
  assert(r.isDeniedAddress(DEAD.toLowerCase()));
  assert(!r.isDeniedAddress(CLEAN));
  assert(r.isFrozenChat("42") && !r.isFrozenChat("43"));
  assert(r.limits.maxTradeWei === 250000000000000000n);
  assert(r.limits.dailyWithdrawCapWei === 1000000000000000000n);
  await assert.rejects(() => r.assertAddressAllowed(DEAD, "recipient", "1"), /风控拦截/);
  await r.assertAddressAllowed(CLEAN, "recipient", "1");
  assert.throws(() => r.assertNotFrozen("42", "buy"), /冻结/);

  // denylist.json hot reload
  r = new RiskScreen({ dir, env: {} });
  assert(!r.isDeniedToken(CLEAN));
  fs.writeFileSync(path.join(dir, "denylist.json"),
    JSON.stringify({ addresses: [], tokens: [CLEAN], chatIds: ["7"] }));
  // mtime granularity: force a different mtime
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(dir, "denylist.json"), future, future);
  assert(r.isDeniedToken(CLEAN));
  assert(r.isFrozenChat("7"));

  // alert log + dedupe
  const before = fs.existsSync(path.join(dir, "risk-alerts.log"))
    ? fs.readFileSync(path.join(dir, "risk-alerts.log"), "utf8").trim().split("\n").length : 0;
  assert(r.alert("large_deposit", { chatId: "9", address: DEAD }));
  assert(!r.alert("large_deposit", { chatId: "9", address: DEAD })); // deduped 1h
  const lines = fs.readFileSync(path.join(dir, "risk-alerts.log"), "utf8").trim().split("\n");
  assert(lines.length === before + 1 && JSON.parse(lines[lines.length - 1]).type === "large_deposit");

  // external risk API: score threshold + fail-open/closed
  const srv = http.createServer((req, res) => {
    const a = new URL(req.url, "http://x").searchParams.get("address");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(a.endsWith("dead") ? { riskScore: 95 } : { riskScore: 5 }));
  });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  const api = `http://127.0.0.1:${srv.address().port}/screen`;
  r = new RiskScreen({ dir, env: { RISK_API_URL: api } });
  assert(await r.apiBlocked(DEAD));
  assert(!(await r.apiBlocked(CLEAN)));
  srv.close();
  r = new RiskScreen({ dir, env: { RISK_API_URL: "http://127.0.0.1:1/screen" } });
  assert(!(await r.apiBlocked(CLEAN))); // fail-open default
  r = new RiskScreen({ dir, env: { RISK_API_URL: "http://127.0.0.1:1/screen", RISK_API_FAIL_CLOSED: "1" } });
  assert(await r.apiBlocked(CLEAN)); // fail-closed when configured

  console.log("risk.test.js: all passed");
})().catch((e) => { console.error(e); process.exit(1); });
