// Shared client flow: deposit -> trade -> sell -> withdraw/unwrap with
// real Groth16 proofs, local Merkle tree synced from NoteMinted events.
// Deposit is sent by the user (origin = deposit address); trades and
// withdrawals are broadcast by the relayer signer (anyone can relay).
const { ethers } = require("ethers");
const N = require("./note-multi");
const P = require("./poseidon2");

function parseEvents(contract, receipt) {
  return receipt.logs
    .map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } })
    .filter(Boolean);
}

class Client {
  constructor(shield, userSigner, relayerSigner) {
    this.shield = shield;
    this.user = userSigner;
    this.relayer = relayerSigner;
    this.tree = new N.MerkleTree();
  }

  sync(receipt) {
    const leaves = [];
    for (const ev of parseEvents(this.shield, receipt)) {
      if (ev.name === "NoteMinted" || ev.name === "Deposit") {
        const idx = this.tree.insert(ev.args.commitment);
        if (BigInt(idx) !== ev.args.index) throw new Error(`tree index mismatch ${idx} vs ${ev.args.index}`);
        leaves.push({ index: idx, commitment: ev.args.commitment });
      }
    }
    return leaves;
  }

  async deposit(valueWei, overrides = {}) {
    const userAddr = await this.user.getAddress();
    const fee = 0n; // deposits are free
    const note = N.makeDepositNote({ depositor: userAddr, amount: valueWei });
    const tx = await this.shield.connect(this.user).deposit(
      P.ownerId(note.ownerSecret), note.blinding, { value: valueWei, ...overrides }
    );
    const receipt = await tx.wait();
    const leaves = this.sync(receipt);
    note.index = leaves[0].index;
    if (leaves[0].commitment !== note.commitment) throw new Error("deposit commitment mismatch");
    return { note, receipt, fee };
  }

  /** token: address; isBuy: BNB note -> token note; else token -> BNB. */
  async trade({ note, token, isBuy, channelId, extraData = "0x", amountX, minAmountOut, overrides = {} }) {
    const assetOutId = isBuy ? P.assetIdOf(token) : 0n;
    const built = N.buildTradeInput({
      note, tree: this.tree, amountX, assetOutId,
      tokenOut: isBuy ? token : null, channelId, extraData, minAmountOut,
    });
    const t0 = Date.now();
    const { proof, publicSignals } = await N.proveTrade(built.input);
    const proveMs = Date.now() - t0;
    const { proof16 } = await N.proofToCalldata(proof, publicSignals);
    const tx = await this.shield.connect(this.relayer).trade(
      proof16, publicSignals, token, minAmountOut, built.outOwnerId, built.outBlinding, extraData, overrides
    );
    const receipt = await tx.wait();
    const events = parseEvents(this.shield, receipt);
    const tradeEv = events.find((e) => e.name === "Trade");
    if (!tradeEv) throw new Error("no Trade event");
    const amountY = tradeEv.args.amountY;
    const fee = tradeEv.args.fee;
    const leaves = this.sync(receipt);
    // leaf order: change, out (no airdrop note)
    built.changeNote.index = leaves[0].index;
    N.finalizeOutNote(built.outNote, amountY, leaves[1].index);
    return {
      changeNote: built.changeNote, outNote: built.outNote,
      amountY, fee, receipt, proveMs, proof16, publicSignals, built,
    };
  }

  /** token null = BNB withdraw; otherwise unwrap token note. */
  async withdraw({ note, token, amountW, recipient, overrides = {} }) {
    recipient = recipient || (await this.user.getAddress()); // any address
    const built = N.buildWithdrawInput({ note, tree: this.tree, recipient, amountW });
    const t0 = Date.now();
    const { proof, publicSignals } = await N.proveWithdraw(built.input);
    const proveMs = Date.now() - t0;
    const { proof16 } = await N.proofToCalldata(proof, publicSignals);
    const tx = await this.shield.connect(this.relayer).withdraw(
      proof16, publicSignals, token || ethers.ZeroAddress, recipient, amountW, overrides
    );
    const receipt = await tx.wait();
    const leaves = this.sync(receipt);
    if (built.changeNote) built.changeNote.index = leaves[0].index;
    const events = parseEvents(this.shield, receipt);
    return { changeNote: built.changeNote, receipt, proveMs, events, proof16, publicSignals };
  }
}

async function assertInvariant(shield, token, assertFn, label) {
  const provider = shield.runner.provider;
  const [bal, outstanding, buckets] = await Promise.all([
    provider.send("eth_getBalance", [await shield.getAddress(), "latest"]).then(BigInt),
    shield.bnbNoteOutstanding(),
    shield.protocolBuckets(),
  ]);
  const bucketSum = buckets[0] + buckets[1] + buckets[2]; // buyback+relayer+ops
  assertFn(bal === outstanding + bucketSum, `BNB invariant ${label}: bal=${bal} outstanding=${outstanding} buckets=${bucketSum}`);
  if (token) {
    const [tokenBal, tokenOutstanding] = await Promise.all([
      token.balanceOf(await shield.getAddress()),
      shield.tokenNoteOutstanding(await token.getAddress()),
    ]);
    assertFn(tokenBal === tokenOutstanding, `token invariant ${label}: bal=${tokenBal} outstanding=${tokenOutstanding}`);
  }
}

module.exports = { Client, parseEvents, assertInvariant };
