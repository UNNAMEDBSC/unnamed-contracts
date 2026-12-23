// Referral rebate unit tests: binding rules, 20%-of-fee accrual, ledger.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ethers } = require("ethers");
const { Custody } = require("./custody");

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ref-test-"));
  const c = new Custody({ dir, relayerKey: ethers.Wallet.createRandom().privateKey });
  c.user("111"); c.user("222"); c.user("333");
  // self / unknown / ok / rebind
  assert.equal(c.bindReferrer("222", "222").bound, false);
  assert.equal(c.bindReferrer("222", "999").reason, "unknown_referrer");
  assert.equal(c.bindReferrer("222", "111").bound, true);
  assert.equal(c.bindReferrer("222", "333").reason, "already");
  // accrue: fee 0.001 BNB -> rebate 20% = 0.0002
  const fee = ethers.parseEther("0.001");
  const r = c.accrueReferral("222", fee, { txHash: "0xabc", isBuy: true });
  assert.equal(r.rebateWei, ethers.parseEther("0.0002").toString());
  let info = c.referralInfo("111");
  assert.equal(info.invitedCount, 1);
  assert.equal(info.claimableWei, ethers.parseEther("0.0002").toString());
  assert.equal(info.earnedWei, info.claimableWei);
  assert.equal(c.db.referralLedger.length, 1);
  // no referrer -> no rebate, but trade counted
  assert.equal(c.accrueReferral("333", fee, {}), null);
  assert.equal(c.bindReferrer("333", "111").reason, "already_traded");
  // no minimum claim (2026-12-21): tiny 0.0002 BNB is claimable;
  // it must not be rejected by a threshold (later stages may need
  // relayer funds / chain, which this unit test does not provide)
  assert.equal(info.minClaimWei, "0");
  await assert.rejects(() => c.claimReferral("111"),
    (e) => !/攒够|10U/.test(e.message));
  // tiers: first N inviters no holding, then UNN holding gates claim
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "ref-tier-"));
  const t = new Custody({ dir: dir2, relayerKey: ethers.Wallet.createRandom().privateKey,
    referralEarlySlots: 1, referralHoldMinWei: ethers.parseEther("100000") });
  t.user("a1"); t.user("a2"); t.user("b1"); t.user("b2");
  assert.equal(t.referralInfo("a1").slot, 1); // activation assigns slot
  assert.equal(t.referralInfo("a1").tier, "early");
  assert.equal(t.referralInfo("a1").slotsLeft, 0);
  t.bindReferrer("b1", "a1"); t.bindReferrer("b2", "a2"); // a2 slot via binding
  const i2 = t.referralInfo("a2");
  assert.equal(i2.slot, 2); assert.equal(i2.tier, "holder");
  assert.equal(i2.holdMet, false);
  // accrual is NOT gated: a2 still earns without holding
  t.accrueReferral("b2", ethers.parseEther("1"), {});
  assert.equal(t.referralInfo("a2").claimableWei, ethers.parseEther("0.2").toString());
  // claim IS gated until shielded UNN holding met
  await assert.rejects(() => t.claimReferral("a2"), /持有至少 100000\.0 UNN/);
  t.db.users["a2"].notes.push({ token: "0x3bD96570693f73d3e19a14A42F1a0763D6787777",
    amount: ethers.parseEther("100000").toString(), spent: false, pendingDeposit: false });
  assert.equal(t.referralInfo("a2").holdMet, true);
  assert.equal(t.referralInfo("a2").holdingWei, ethers.parseEther("100000").toString());
  // early inviter never needs holding
  assert.equal(t.referralInfo("a1").holdMet, true);
  // status path must not consume a slot
  t.user("zz"); assert.equal(t.referralInfo("zz", { activate: false }).slot, null);
  fs.rmSync(dir2, { recursive: true, force: true });
  // persistence: reload from disk
  const c2 = new Custody({ dir, relayerKey: ethers.Wallet.createRandom().privateKey });
  assert.equal(c2.referralInfo("111").claimableWei, ethers.parseEther("0.0002").toString());
  assert.equal(c2.referralInfo("222").referrer, "111");
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("referral.test.js OK");
})().catch((e) => { console.error(e); process.exit(1); });
