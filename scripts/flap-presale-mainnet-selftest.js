// UNNAMED flap-route privacy presale v1: BSC MAINNET (56) small self-test.
// Adapted from flap-presale-v1-testnet.js (2026-12-23) with mainnet params:
// presale 0x9B4836747C6ce8d094517561675BAbB2690a452f on ShieldRouter
// channel 11, Portal + tokenImplV3 mainnet addresses for the 8888 salt.
// Flow: create small-target BNB project (target = MIN_TARGET 0.01 BNB,
// curve stage, never fills) -> deposit 0.01 BNB note -> privacy
// subscribe gross 0.01 (router 1% + creator 0.2% -> pool 0.00988) ->
// exit all shares (router 1% exit fee -> 0.0097812 BNB note) ->
// withdraw note to deployer. Verifies fees/balances at each step.
// NOTE SECRETS ARE PERSISTED (0600) BEFORE EVERY BROADCAST: deposit
// note, trade change/out notes (built input first), withdraw intent.
// Resumable: state + notes files make reruns continue, not redo.
// DRY-RUN BY DEFAULT. Real run requires --confirm-mainnet.
// Deployer key read from .env.mainnet-deployer (or $DEPLOYER_ENV_FILE),
// never printed.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("./note-multi");
const P = require("./poseidon2");
const { loadArtifact } = require("./deploy");

const ROOT = path.join(__dirname, "..");
const SHIELD = "0x26C032BDa064b5a96b21bd3dB29266119adFB253";
const PRESALE = "0x9B4836747C6ce8d094517561675BAbB2690a452f";
const CHANNEL = 11n;
const PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";
const TOKEN_IMPL_V3 = "0x88881b6f03090462a969eC7f48385744Eeb63333"; // mainnet
const TARGET = ethers.parseEther("0.01"); // MIN_TARGET, smallest allowed
const SUB_GROSS = ethers.parseEther("0.01"); // MIN_SUBSCRIBE_GROSS_BNB
const EXP = {
  routerFeeSub: ethers.parseEther("0.0001"),   // 1% of 0.01
  netIn: ethers.parseEther("0.0099"),
  creatorFee: ethers.parseEther("0.00002"),    // 0.2% of gross
  poolIn: ethers.parseEther("0.00988"),        // shares minted
  exitGross: ethers.parseEther("0.00988"),
  routerFeeExit: ethers.parseEther("0.0000988"), // 1% of exit gross
  exitNet: ethers.parseEther("0.0097812"),
};
const RECORD = path.join(ROOT, "flap-presale-mainnet-selftest.json");
const NOTES = path.join(ROOT, "flap-presale-mainnet-selftest-notes.json");
const LEAVES_API = "https://relay.unnamed.meme/v1/notes/leaves?fromIndex=0&limit=5000";
const ser = (o) => JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const fmt = (x) => ethers.formatEther(x);
const assert = (c, m) => { if (!c) throw new Error("ASSERT " + m); console.log("  ok:", m); };

function predictToken(salt) {
  const bc = "0x3d602d80600a3d3981f3363d3d373d3d3d363d73" +
    TOKEN_IMPL_V3.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
  return ethers.getCreate2Address(PORTAL, salt, ethers.keccak256(bc));
}
function grindSalt(seed) {
  let salt = ethers.keccak256(ethers.toUtf8Bytes(seed));
  let i = 0;
  while (!predictToken(salt).toLowerCase().endsWith("8888")) { salt = ethers.keccak256(salt); i++; }
  return { salt, token: predictToken(salt), iterations: i };
}

async function main() {
  const confirm = process.argv.includes("--confirm-mainnet");
  const rpc = process.env.BSC_MAINNET_RPC || "https://bsc-dataseed.bnbchain.org";
  const provider = new ethers.JsonRpcProvider(rpc, 56, { staticNetwork: true });
  provider.pollingInterval = 800;
  if ((await provider.getNetwork()).chainId !== 56n) throw new Error("expected chainId 56");

  const shield = new ethers.Contract(SHIELD,
    loadArtifact("ShieldRouter.sol/ShieldRouter.json").abi, provider);
  const presale = new ethers.Contract(PRESALE,
    loadArtifact("FlapPresale.sol/FlapPrivacyPresale.json").abi, provider);

  const [adapter, kind, enabled] = await shield.channels(CHANNEL);
  console.log("channel", CHANNEL.toString(), adapter, "kind", kind.toString(), "enabled", enabled);
  assert(adapter.toLowerCase() === PRESALE.toLowerCase() && Number(kind) === 4 && enabled,
    "channel 11 = presale, kind 4, enabled");
  console.log("projectCount", (await presale.projectCount()).toString(),
    "MIN_SUBSCRIBE", fmt(await presale.MIN_SUBSCRIBE_GROSS_BNB()),
    "presaleBal", fmt(await provider.getBalance(PRESALE)));

  // --- leaf sync from relay API, verified against chain root ---
  async function syncTree() {
    for (let attempt = 0; attempt < 10; attempt++) {
      const r = await fetch(LEAVES_API);
      if (!r.ok) throw new Error("leaves API " + r.status);
      const d = await r.json();
      const leaves = d.leaves.map(BigInt);
      const tree = new N.MerkleTree(leaves);
      const [next, root] = await Promise.all([shield.nextIndex(), shield.currentRoot()]);
      if (BigInt(leaves.length) === next && tree.root() === root) {
        console.log("tree synced leaves", leaves.length, "root matches chain");
        return tree;
      }
      console.log("tree sync retry", attempt, "apiLeaves", leaves.length,
        "nextIndex", next.toString(), "rootMatch", tree.root() === root);
      await new Promise((res) => setTimeout(res, 2000));
    }
    throw new Error("tree sync failed: leaves API vs chain mismatch");
  }
  let tree = await syncTree();

  if (!confirm) {
    const g = grindSalt("unnamed-presale-mainnet-selftest-dryrun");
    console.log("dry-run salt grind ok:", g.iterations, "iters ->", g.token);
    console.log("plan: createProject target", fmt(TARGET), "BNB, duration 86400,",
      "deposit", fmt(SUB_GROSS), "-> subscribe gross", fmt(SUB_GROSS),
      "-> exit all shares -> withdraw to deployer");
    console.log("DRY-RUN only. Add --confirm-mainnet to execute.");
    return;
  }

  const key = fs.readFileSync((process.env.DEPLOYER_ENV_FILE || path.join(ROOT, ".env.mainnet-deployer")), "utf8")
    .match(/^DEPLOYER_PRIVATE_KEY=(.+)$/m)[1].trim();
  const wallet = new ethers.Wallet(key, provider);
  const shieldW = shield.connect(wallet);
  const presaleW = presale.connect(wallet);
  const bal0 = await provider.getBalance(wallet.address);
  console.log("deployer", wallet.address, "bal", fmt(bal0));
  assert(bal0 > ethers.parseEther("0.03"), "deployer balance > 0.03 BNB");

  // --- resumable state + notes (0600) ---
  const record = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8"))
    : { chainId: 56, presale: PRESALE, channel: 11, shield: SHIELD, txs: {}, gas: {} };
  const notes = fs.existsSync(NOTES) ? JSON.parse(fs.readFileSync(NOTES, "utf8")) : {};
  const save = () => fs.writeFileSync(RECORD, ser(record) + "\n");
  const saveNotes = () => {
    fs.writeFileSync(NOTES, ser(notes) + "\n", { mode: 0o600 });
    fs.chmodSync(NOTES, 0o600);
  };
  if (!record.deployerBalBefore) { record.deployerBalBefore = fmt(bal0); save(); }
  const buckets0 = await shield.protocolBuckets();
  if (!record.bucketsBefore) { record.bucketsBefore = buckets0.map(fmt); save(); }

  async function waitTx(hash) {
    const rc = await provider.waitForTransaction(hash, 1, 180000);
    if (!rc || rc.status !== 1) throw new Error("tx failed " + hash);
    return rc;
  }
  const gasOf = (rc) => (rc.gasUsed * rc.gasPrice).toString();
  const eventsOf = (contract, rc) => rc.logs
    .map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } })
    .filter(Boolean);

  // --- 1) create project (creator secret persisted before broadcast) ---
  if (!record.projectId) {
    if (!notes.creator) {
      const g = grindSalt("unnamed-presale-mainnet-selftest-" + Date.now());
      const creatorSecret = N.randomField();
      notes.creator = {
        creatorSecret, creatorBlinding: N.randomField(),
        salt: g.salt, predictedFlapToken: g.token, saltIterations: g.iterations,
      };
      saveNotes(); // BEFORE broadcast
      record.salt = g.salt; record.predictedFlapToken = g.token;
      record.saltIterations = g.iterations; save();
      console.log("salt ground", g.iterations, "iters ->", g.token, "(secrets persisted 0600)");
    }
    if (!record.txs.createProject) {
      const tx = await presaleW.createProject({
        name: "UNNAMED Presale Selftest", symbol: "UPST",
        meta: "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        salt: notes.creator.salt, dexId: 0, quoteToken: ethers.ZeroAddress,
        targetQuote: TARGET, minSubscribeQuote: 0, duration: 86400,
        creatorOwnerId: P.ownerId(BigInt(notes.creator.creatorSecret)),
        creatorBlinding: BigInt(notes.creator.creatorBlinding),
      }, { gasLimit: 1500000 });
      record.txs.createProject = tx.hash; save(); // hash saved before wait
      console.log("createProject broadcast", tx.hash);
    }
    const rc = await waitTx(record.txs.createProject);
    record.gas.createProject = gasOf(rc);
    const ev = eventsOf(presale, rc).find((e) => e.name === "ProjectCreated");
    record.projectId = ev.args.projectId.toString();
    record.shareToken = ev.args.shareToken;
    record.createBlock = rc.blockNumber; save();
    console.log("project", record.projectId, "shareToken", record.shareToken, "gas", rc.gasUsed.toString());
  }
  const pid = BigInt(record.projectId);
  const shareTokenAddr = record.shareToken;
  const proj = await presale.getProject(pid);
  console.log("project target", fmt(proj.target), "poolRaised", fmt(proj.poolRaised),
    "state", (await presale.stateOf(pid)).toString(), "deadline", proj.deadline.toString());
  assert(proj.target === TARGET && proj.quoteToken === ethers.ZeroAddress, "BNB project, target 0.01");

  // --- 2) deposit 0.01 BNB note (note persisted before broadcast) ---
  if (!notes.depositNote || notes.depositNote.index == null) {
    if (!notes.depositNote) {
      const note = N.makeDepositNote({ depositor: wallet.address, amount: SUB_GROSS });
      notes.depositNote = N.serializeNote(note);
      saveNotes(); // BEFORE broadcast
      console.log("deposit note persisted 0600, commitment", note.commitment.toString());
    }
    if (record.txs.deposit) {
      const prev = await provider.getTransactionReceipt(record.txs.deposit);
      if (prev && prev.status === 0) {
        record.failedTxs = record.failedTxs || {};
        record.failedTxs.deposit = record.txs.deposit;
        delete record.txs.deposit; save();
        console.log("previous deposit reverted (out of gas), rebroadcasting same persisted note");
      }
    }
    if (!record.txs.deposit) {
      const note = N.deserializeNote(notes.depositNote);
      const tx = await shieldW.deposit(P.ownerId(note.ownerSecret), note.blinding,
        { value: SUB_GROSS, gasLimit: 1500000 }); // deposit ~1.03M gas (Poseidon insert)
      record.txs.deposit = tx.hash; save();
      console.log("deposit broadcast", tx.hash);
    }
    const rc = await waitTx(record.txs.deposit);
    record.gas.deposit = gasOf(rc); save();
    const ev = eventsOf(shield, rc).find((e) => e.name === "Deposit");
    notes.depositNote.index = Number(ev.args.index);
    if (BigInt(notes.depositNote.commitment) !== ev.args.commitment)
      throw new Error("deposit commitment mismatch");
    saveNotes();
    console.log("deposit landed index", notes.depositNote.index, "gas", rc.gasUsed.toString());
  }
  tree = await syncTree();
  assert(tree.leaves[notes.depositNote.index] === BigInt(notes.depositNote.commitment),
    "deposit leaf in tree");

  // --- generic privacy trade with pre-persisted notes ---
  async function doTrade(label, noteObj, token, isBuy, amountX, minOut) {
    if (notes[label] && notes[label].outNote && notes[label].outNote.index != null) {
      console.log(label, "already done", record.txs[label]);
      return;
    }
    let built = null;
    if (notes[label] && notes[label].minAmountOut !== minOut.toString()) {
      if (record.txs[label]) {
        const prev = await provider.getTransactionReceipt(record.txs[label]);
        if (!prev) throw new Error(label + " previous tx pending; not rebuilding");
        if (prev.status === 1) throw new Error(label + " previous tx succeeded; not rebuilding");
        record.failedTxs = record.failedTxs || {};
        record.failedTxs[label] = record.txs[label];
        delete record.txs[label];
      }
      notes[label + "Abandoned"] = notes[label];
      delete notes[label];
      saveNotes(); save();
      console.log(label, "persisted minOut differed; old notes archived, rebuilding");
    }
    if (!notes[label]) {
      built = N.buildTradeInput({
        note: noteObj, tree, amountX, assetOutId: isBuy ? P.assetIdOf(token) : 0n,
        tokenOut: isBuy ? token : null, channelId: CHANNEL, extraData: "0x", minAmountOut: minOut,
      });
      notes[label] = {
        changeNote: N.serializeNote(built.changeNote),
        outNote: N.serializeNote(built.outNote), // amount null until fill
        amountX: amountX.toString(), minAmountOut: minOut.toString(),
        input: built.input, outOwnerId: built.outOwnerId.toString(),
        outBlinding: built.outBlinding.toString(),
      };
      saveNotes(); // BEFORE prove/broadcast
      console.log(label, "change/out note secrets persisted 0600");
    } else if (notes[label].input) {
      // resume from persisted input (same commitments/secrets)
      built = { input: notes[label].input,
        outOwnerId: BigInt(notes[label].outOwnerId),
        outBlinding: BigInt(notes[label].outBlinding) };
      if (record.txs[label]) {
        const prev = await provider.getTransactionReceipt(record.txs[label]);
        if (prev && prev.status === 0) {
          record.failedTxs = record.failedTxs || {};
          record.failedTxs[label] = record.txs[label];
          delete record.txs[label]; save();
          console.log(label, "previous tx reverted, rebroadcasting same persisted input");
        }
      }
    } else if (!record.txs[label]) {
      throw new Error(label + " notes persisted but no input/tx; manual resume required");
    }
    if (!record.txs[label]) {
      const t0 = Date.now();
      const { proof, publicSignals } = await N.proveTrade(built.input);
      const { proof16 } = await N.proofToCalldata(proof, publicSignals);
      console.log(label, "proved in", Date.now() - t0, "ms");
      const tx = await shieldW.trade(proof16, publicSignals, token, minOut,
        built.outOwnerId, built.outBlinding, "0x", { gasLimit: 3500000 });
      record.txs[label] = tx.hash; save(); // hash saved before wait
      console.log(label, "broadcast", tx.hash);
    }
    const rc = await waitTx(record.txs[label]);
    record.gas[label] = gasOf(rc); save();
    const evs = eventsOf(shield, rc);
    const tradeEv = evs.find((e) => e.name === "Trade");
    const minted = evs.filter((e) => e.name === "NoteMinted");
    if (!tradeEv || minted.length !== 2) throw new Error(label + " events missing");
    const changeNote = N.deserializeNote(notes[label].changeNote);
    const outNote = N.deserializeNote(notes[label].outNote);
    changeNote.index = Number(minted[0].args.index);
    N.finalizeOutNote(outNote, tradeEv.args.amountY, Number(minted[1].args.index));
    if (changeNote.commitment !== minted[0].args.commitment ||
        outNote.commitment !== minted[1].args.commitment)
      throw new Error(label + " minted commitment mismatch");
    notes[label].changeNote = N.serializeNote(changeNote);
    notes[label].outNote = N.serializeNote(outNote);
    saveNotes();
    record[label] = {
      amountX: fmt(BigInt(notes[label].amountX)),
      amountY: fmt(tradeEv.args.amountY), fee: fmt(tradeEv.args.fee),
      gasUsed: rc.gasUsed.toString(), block: rc.blockNumber,
    };
    save();
    console.log(label, "landed amountY", record[label].amountY, "fee", record[label].fee,
      "gas", rc.gasUsed.toString());
    tree = await syncTree();
  }

  // --- 3) privacy subscribe gross 0.01 ---
  const depNote = N.deserializeNote(notes.depositNote);
  await doTrade("subscribe", depNote, shareTokenAddr, true, SUB_GROSS, EXP.poolIn);
  {
    const rc = await waitTx(record.txs.subscribe);
    const pev = eventsOf(presale, rc);
    const sub = pev.find((e) => e.name === "Subscribed");
    const small = pev.find((e) => e.name === "SmallSubscribed");
    assert(sub && sub.args.netIn === EXP.netIn && sub.args.poolIn === EXP.poolIn &&
      sub.args.creatorFee === EXP.creatorFee && sub.args.poolRaised === EXP.poolIn,
      "Subscribed netIn 0.0099 poolIn 0.00988 creatorFee 0.00002");
    assert(!!small, "SmallSubscribed emitted (gross < 0.05)");
    assert(record.subscribe.fee === fmt(EXP.routerFeeSub), "router fee exactly 1% = 0.0001");
    assert(record.subscribe.amountY === fmt(EXP.poolIn), "share note = 0.00988");
    const p1 = await presale.getProject(pid);
    const shareTok = new ethers.Contract(shareTokenAddr,
      loadArtifact("FlapPresale.sol/PresaleShareToken.json").abi, provider);
    record.afterSubscribe = {
      poolRaised: fmt(p1.poolRaised), creatorPending: fmt(p1.creatorPending),
      presaleBal: fmt(await provider.getBalance(PRESALE)),
      shareSupply: fmt(await shareTok.totalSupply()),
      shareShieldBal: fmt(await shareTok.balanceOf(SHIELD)),
      remaining: fmt(await presale.remaining(pid)),
      state: (await presale.stateOf(pid)).toString(),
    };
    save();
    console.log("afterSubscribe", record.afterSubscribe);
    assert(p1.poolRaised === EXP.poolIn && p1.creatorPending === EXP.creatorFee,
      "poolRaised/creatorPending on chain");
    assert(record.afterSubscribe.presaleBal === fmt(EXP.netIn), "presale holds netIn 0.0099");
    assert(record.afterSubscribe.shareSupply === fmt(EXP.poolIn) &&
      record.afterSubscribe.shareShieldBal === fmt(EXP.poolIn), "shares supply = shield balance");
  }

  // --- 4) exit all shares ---
  const shareNote = N.deserializeNote(notes.subscribe.outNote);
  assert(shareNote.amount === EXP.poolIn, "share note amount 0.00988");
  await doTrade("exit", shareNote, shareTokenAddr, false, EXP.poolIn, EXP.exitNet - 1n); // -1 wei: router minGross gross-up +1 would exceed gross
  {
    const rc = await waitTx(record.txs.exit);
    const ex = eventsOf(presale, rc).find((e) => e.name === "Exited");
    assert(ex && ex.args.shares === EXP.poolIn && ex.args.grossOut === EXP.exitGross &&
      ex.args.refundMode === false, "Exited shares/grossOut 0.00988, not refund mode");
    assert(record.exit.fee === fmt(EXP.routerFeeExit), "exit router fee exactly 1% = 0.0000988");
    assert(record.exit.amountY === fmt(EXP.exitNet), "exit BNB note = 0.0097812");
    const p2 = await presale.getProject(pid);
    const shareTok = new ethers.Contract(shareTokenAddr,
      loadArtifact("FlapPresale.sol/PresaleShareToken.json").abi, provider);
    record.afterExit = {
      poolRaised: fmt(p2.poolRaised), creatorPending: fmt(p2.creatorPending),
      presaleBal: fmt(await provider.getBalance(PRESALE)),
      shareSupply: fmt(await shareTok.totalSupply()),
      remaining: fmt(await presale.remaining(pid)),
      state: (await presale.stateOf(pid)).toString(),
    };
    save();
    console.log("afterExit", record.afterExit);
    assert(p2.poolRaised === 0n && p2.creatorPending === EXP.creatorFee,
      "pool back to 0, creatorPending 0.00002 remains (flush only after launch)");
    assert(record.afterExit.presaleBal === fmt(EXP.creatorFee), "presale bal = creatorPending");
    assert(record.afterExit.shareSupply === "0.0", "shares burned to 0");
  }

  // --- 5) withdraw exit BNB note to deployer (intent persisted first) ---
  if (!record.txs.withdraw) {
    const outNote = N.deserializeNote(notes.exit.outNote);
    notes.withdraw = {
      recipient: wallet.address, amountW: outNote.amount.toString(),
      noteCommitment: outNote.commitment.toString(),
    };
    saveNotes(); // BEFORE prove/broadcast (full withdraw: no change note)
    const built = N.buildWithdrawInput({
      note: outNote, tree, recipient: wallet.address, amountW: outNote.amount,
    });
    if (built.changeNote) throw new Error("unexpected change note on full withdraw");
    const { proof, publicSignals } = await N.proveWithdraw(built.input);
    const { proof16 } = await N.proofToCalldata(proof, publicSignals);
    record.deployerBalBeforeWithdraw = fmt(await provider.getBalance(wallet.address));
    save();
    const tx = await shieldW.withdraw(proof16, publicSignals, ethers.ZeroAddress,
      wallet.address, outNote.amount, { gasLimit: 2500000 });
    record.txs.withdraw = tx.hash; save();
    console.log("withdraw broadcast", tx.hash);
  }
  {
    const rc = await waitTx(record.txs.withdraw);
    record.gas.withdraw = gasOf(rc);
    const balAfter = await provider.getBalance(wallet.address);
    record.withdraw = {
      amount: fmt(EXP.exitNet), gasUsed: rc.gasUsed.toString(), block: rc.blockNumber,
      deployerBalAfter: fmt(balAfter),
    };
    if (record.deployerBalBeforeWithdraw) {
      const delta = balAfter - ethers.parseEther(record.deployerBalBeforeWithdraw);
      record.withdraw.deployerDelta = fmt(delta);
      assert(delta === EXP.exitNet - rc.gasUsed * rc.gasPrice,
        "withdraw landed: delta = amount - gas (deployer is relayer)");
    }
    save();
    console.log("withdraw landed", record.withdraw);
  }

  // --- final reconciliation ---
  const buckets1 = await shield.protocolBuckets();
  record.bucketsAfter = buckets1.map(fmt);
  record.bucketsDelta = buckets1.map((b, i) => fmt(b - ethers.parseEther(record.bucketsBefore[i])));
  record.deployerBalAfter = fmt(await provider.getBalance(wallet.address));
  record.totalGasWei = Object.values(record.gas)
    .reduce((a, x) => a + BigInt(x), 0n).toString();
  record.totalGasBnb = fmt(BigInt(record.totalGasWei));
  record.netCostBnb = fmt(ethers.parseEther(record.deployerBalBefore) -
    ethers.parseEther(record.deployerBalAfter));
  record.finalProject = {
    poolRaised: fmt((await presale.getProject(pid)).poolRaised),
    creatorPending: fmt((await presale.getProject(pid)).creatorPending),
    presaleBal: fmt(await provider.getBalance(PRESALE)),
    state: (await presale.stateOf(pid)).toString(),
  };
  save();
  console.log("DONE", ser(record));
}
main().catch((e) => { console.error("SELFTEST FAIL", e.message); process.exit(1); });
