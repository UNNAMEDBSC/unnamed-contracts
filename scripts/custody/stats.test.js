"use strict";
const assert = require("assert");
const { computeUserStats } = require("./custody");

const now = 1_800_000_000_000;
const db = { users: {
  a: { createdAt: now - 3600e3, tradeCountTotal: 3, refSlot: 1,
       refEarnedWei: "100",
       notes: [{ depositTx: "0x1", spent: true }, { spent: false, pendingDeposit: false }] },
  b: { createdAt: now - 3 * 24 * 3600e3, referrer: "a",
       notes: [{ depositTx: "0x2", referralClaim: true, spent: false, pendingDeposit: false }] },
  c: { createdAt: now - 30 * 24 * 3600e3, notes: [] },
} };
const s = computeUserStats(db, now);
assert.strictEqual(s.totalUsers, 3);
assert.strictEqual(s.newUsers24h, 1);
assert.strictEqual(s.newUsers7d, 2);
assert.strictEqual(s.depositedUsers, 1); // referral-claim note is not a deposit
assert.strictEqual(s.holdingUsers, 2);
assert.strictEqual(s.tradedUsers, 1);
assert.strictEqual(s.totalTrades, 3);
assert.strictEqual(s.invitedUsers, 1);
assert.strictEqual(s.inviters, 1);
assert.strictEqual(s.referralEarners, 1);
assert.strictEqual(s.updatedAt, now);
// Counts only: no identity fields leak.
assert.ok(!JSON.stringify(s).includes('"a"'));
assert.deepStrictEqual(computeUserStats({}, now).totalUsers, 0);
console.log("stats.test.js OK");
