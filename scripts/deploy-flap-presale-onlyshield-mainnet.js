// Deploy only-shield FlapPrivacyPresale fix to BSC mainnet, register
// it on the live ShieldRouter at the next free channel (kind 4),
// verify direct swap() reverts OnlyShield, then disable old
// channel 11. DRY-RUN BY DEFAULT. Real run: --confirm-mainnet.
// Aborts before disabling 11 if the old presale holds any project
// with poolRaised > 0, live share supply, or a launched flap token
// with remaining balance (only the expired UPST selftest expected).
// Owner key from ../../mainnet-prep/.env.mainnet-deployer, never printed.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { deployContract, loadArtifact } = require("./deploy");

const ROOT = path.join(__dirname, "..");
const RECORD = path.join(ROOT, "deployments.flap-presale-mainnet-v2.json");
const SHIELD = "0x26C032BDa064b5a96b21bd3dB29266119adFB253";
const PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";
const FEE_RECIPIENT = "0x55340a4187456BAE03Eb1BF5e851845e04BBFDa6";
const PANCAKE = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const OLD_PRESALE = "0x9B4836747C6ce8d094517561675BAbB2690a452f";
const OLD_CHANNEL = 11;
const KIND_OTHER = 4;

async function oldState(provider) {
  const abi = loadArtifact("FlapPresale.sol/FlapPrivacyPresale.json").abi;
  const old = new ethers.Contract(OLD_PRESALE, abi, provider);
  const n = Number(await old.projectCount());
  const projects = [];
  let realFunds = false;
  for (let i = 1; i <= n; i++) {
    const p = await old.getProject(i);
    const share = new ethers.Contract(p.shareToken,
      ["function totalSupply() view returns (uint256)"], provider);
    const supply = await share.totalSupply();
    let flapBal = 0n;
    if (p.flapToken !== ethers.ZeroAddress) {
      const f = new ethers.Contract(p.flapToken,
        ["function balanceOf(address) view returns (uint256)"], provider);
      flapBal = await f.balanceOf(OLD_PRESALE);
    }
    if (p.poolRaised > 0n || supply > 0n || flapBal > 0n || p.flapRemaining > 0n) realFunds = true;
    projects.push({
      projectId: i, name: p.name, symbol: p.symbol, quoteToken: p.quoteToken,
      target: ethers.formatEther(p.target), poolRaised: ethers.formatEther(p.poolRaised),
      creatorPending: ethers.formatEther(p.creatorPending),
      shareToken: p.shareToken, shareSupply: ethers.formatEther(supply),
      flapToken: p.flapToken, flapRemaining: ethers.formatEther(p.flapRemaining),
      launched: p.launched, state: Number(await old.stateOf(i)),
      deadline: new Date(Number(p.deadline) * 1000).toISOString(),
    });
  }
  return {
    projectCount: n, projects, realFunds,
    balanceBnb: ethers.formatEther(await provider.getBalance(OLD_PRESALE)),
  };
}

async function main() {
  const confirm = process.argv.includes("--confirm-mainnet");
  const rpc = process.env.BSC_MAINNET_RPC || "https://bsc-dataseed.bnbchain.org";
  const provider = new ethers.JsonRpcProvider(rpc, 56, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 56n) throw new Error("expected chainId 56");

  const shield = new ethers.Contract(SHIELD, [
    "function owner() view returns (address)",
    "function channels(uint256) view returns (address,uint8,bool)",
    "function registerChannel(uint256,address,uint8)",
    "function setChannelEnabled(uint256,bool)",
  ], provider);
  const owner = await shield.owner();
  console.log("ShieldRouter", SHIELD, "owner", owner);
  if (owner.toLowerCase() !== FEE_RECIPIENT.toLowerCase()) throw new Error("owner != feeRecipient");

  let channel = 1;
  while (true) {
    const [adapter, kind, enabled] = await shield.channels(channel);
    console.log("channel", channel, adapter, "kind", kind.toString(), "enabled", enabled);
    if (adapter === ethers.ZeroAddress) break;
    channel++;
    if (channel > 64) throw new Error("no free channel <= 64");
  }
  console.log("selected free channel", channel);
  const [oldAdapter, oldKind, oldEnabled] = await shield.channels(OLD_CHANNEL);
  if (oldAdapter.toLowerCase() !== OLD_PRESALE.toLowerCase())
    throw new Error("channel 11 adapter mismatch: " + oldAdapter);
  console.log("old channel", OLD_CHANNEL, oldAdapter, "kind", oldKind.toString(), "enabled", oldEnabled);

  const old = await oldState(provider);
  console.log("old presale state", JSON.stringify(old, null, 2));
  if (old.realFunds) throw new Error("old presale has real funds; STOP, do not disable channel 11");

  console.log("plan: deploy FlapPrivacyPresale(shield, portal, feeRecipient, pancake, wbnb)");
  console.log("      registerChannel(" + channel + ", presale, " + KIND_OTHER + "), verify, then setChannelEnabled(11, false)");
  if (!confirm) { console.log("DRY-RUN only. Add --confirm-mainnet to deploy."); return; }
  if (fs.existsSync(RECORD)) throw new Error("record exists; refusing double deploy");

  const key = fs.readFileSync(path.join(ROOT, "..", "mainnet-prep", ".env.mainnet-deployer"), "utf8")
    .match(/^DEPLOYER_PRIVATE_KEY=(.+)$/m)[1].trim();
  const wallet = new ethers.Wallet(key, provider);
  if (wallet.address.toLowerCase() !== owner.toLowerCase())
    throw new Error("deployer is not ShieldRouter owner");
  const bal = await provider.getBalance(wallet.address);
  console.log("deployer", wallet.address, "bal", ethers.formatEther(bal), "BNB");
  if (bal < ethers.parseEther("0.02")) throw new Error("deployer balance < 0.02 BNB");

  const args = [SHIELD, PORTAL, FEE_RECIPIENT, PANCAKE, WBNB];
  const r = await deployContract(wallet,
    loadArtifact("FlapPresale.sol/FlapPrivacyPresale.json"), {}, args, {});
  console.log("FlapPrivacyPresale v2", r.address, "tx", r.txHash, "gas", r.gasUsed.toString(), "block", r.blockNumber);

  const record = {
    chainId: 56, presale: r.address, channel, kind: KIND_OTHER,
    shield: SHIELD, portal: PORTAL, feeRecipient: FEE_RECIPIENT,
    pancakeRouter: PANCAKE, wbnb: WBNB,
    deployTx: r.txHash, deployBlock: r.blockNumber, deployGas: r.gasUsed.toString(),
    fix: "swap() only immutable shield (OnlyShield); permit front-run closed",
    oldPresale: OLD_PRESALE, oldChannel: OLD_CHANNEL, oldStateBefore: old,
  };
  const save = () => fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  save();

  const presale = r.contract;
  const readback = {
    codesize: ((await provider.getCode(r.address)).length - 2) / 2,
    shield: await presale.shield(), portal: await presale.portal(),
    feeRecipient: await presale.feeRecipient(),
    pancakeRouter: await presale.pancakeRouter(), wbnb: await presale.wbnb(),
    minSubscribeGrossBnb: ethers.formatEther(await presale.MIN_SUBSCRIBE_GROSS_BNB()),
    projectCount: (await presale.projectCount()).toString(),
  };
  console.log("readback", readback);
  const expect = { shield: SHIELD, portal: PORTAL, feeRecipient: FEE_RECIPIENT, pancakeRouter: PANCAKE, wbnb: WBNB };
  for (const [k, v] of Object.entries(expect))
    if (readback[k].toLowerCase() !== v.toLowerCase()) throw new Error("readback mismatch " + k);
  record.readback = readback; save();

  // direct swap must revert OnlyShield before we touch channels
  const sel = presale.interface.getError("OnlyShield").selector;
  try {
    await presale.swap.staticCall(ethers.ZeroAddress, WBNB, 100000000000000n, 0, wallet.address, "0x",
      { value: 100000000000000n });
    throw new Error("direct swap did NOT revert");
  } catch (e) {
    const data = e.data || e.info?.error?.data || "";
    if (!(typeof data === "string" && data.startsWith(sel)))
      throw new Error("direct swap reverted with unexpected data: " + data);
    record.directSwapCheck = { reverted: true, selector: sel };
    console.log("direct swap reverts OnlyShield", sel);
  }
  save();

  // register + enable new first (no empty window), then disable old
  const shieldW = shield.connect(wallet);
  const [existing] = await shield.channels(channel);
  if (existing !== ethers.ZeroAddress) throw new Error("channel taken meanwhile: " + existing);
  const regTx = await shieldW.registerChannel(channel, r.address, KIND_OTHER);
  const regRc = await regTx.wait();
  if (regRc.status !== 1) throw new Error("registerChannel reverted");
  record.registerTx = regTx.hash; record.registerBlock = regRc.blockNumber;
  record.registerGas = regRc.gasUsed.toString();
  const [adapter, kind, enabled] = await shield.channels(channel);
  console.log("new channel readback", channel, adapter, kind.toString(), enabled);
  if (adapter.toLowerCase() !== r.address.toLowerCase() || Number(kind) !== KIND_OTHER || !enabled)
    throw new Error("new channel readback mismatch");
  record.channelReadback = { adapter, kind: Number(kind), enabled };
  save();

  // re-check old funds right before disabling
  const old2 = await oldState(provider);
  if (old2.realFunds) throw new Error("old presale gained real funds; new channel live, old NOT disabled");
  const disTx = await shieldW.setChannelEnabled(OLD_CHANNEL, false);
  const disRc = await disTx.wait();
  if (disRc.status !== 1) throw new Error("setChannelEnabled reverted");
  record.disableOldTx = disTx.hash; record.disableOldBlock = disRc.blockNumber;
  record.disableOldGas = disRc.gasUsed.toString();
  const [oa, ok2, oe] = await shield.channels(OLD_CHANNEL);
  record.oldChannelReadback = { adapter: oa, kind: Number(ok2), enabled: oe };
  console.log("old channel readback", OLD_CHANNEL, oa, ok2.toString(), oe);
  if (oe) throw new Error("old channel still enabled");
  const [na, nk, ne] = await shield.channels(channel);
  record.newChannelFinal = { adapter: na, kind: Number(nk), enabled: ne };
  record.deployerBalAfter = ethers.formatEther(await provider.getBalance(wallet.address));
  save();
  console.log("record", RECORD, "deployer bal after", record.deployerBalAfter);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
