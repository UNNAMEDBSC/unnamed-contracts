// Deploy FlapPrivacyPresale (flap privacy presale v1) to BSC mainnet
// and register it on the live ShieldRouter at the next free channel.
// DRY-RUN BY DEFAULT. Real deployment requires --confirm-mainnet.
// Owner key is read from .env.mainnet-deployer (or $DEPLOYER_ENV_FILE)
// (DEPLOYER_PRIVATE_KEY) and never printed.
// Params (2026-12-23 user confirmation): ShieldRouter + Portal as
// below, feeRecipient = deploy wallet, Pancake V2 router + WBNB.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { deployContract, loadArtifact } = require("./deploy");

const ROOT = path.join(__dirname, "..");
const RECORD = path.join(ROOT, "deployments.flap-presale-mainnet.json");
const SHIELD = "0x26C032BDa064b5a96b21bd3dB29266119adFB253";
const PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";
const PANCAKE_V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const KIND_OTHER = 4;

async function main() {
  const confirm = process.argv.includes("--confirm-mainnet");
  const rpc = process.env.BSC_MAINNET_RPC || "https://bsc-dataseed.bnbchain.org";
  const provider = new ethers.JsonRpcProvider(rpc, 56, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 56n) throw new Error("expected chainId 56");

  const shield = new ethers.Contract(SHIELD, [
    "function owner() view returns (address)",
    "function channels(uint256) view returns (address,uint8,bool)",
    "function registerChannel(uint256,address,uint8)",
  ], provider);
  const owner = await shield.owner();
  console.log("ShieldRouter", SHIELD, "owner", owner);

  // read-only channel occupancy: first completely free channel >= 1
  // (1-10 occupied at 2026-12-23 check: 9 privacy curve, 10 dividend)
  let channel = 1;
  while (true) {
    const [adapter, kind, enabled] = await shield.channels(channel);
    console.log("channel", channel, adapter, "kind", kind.toString(), "enabled", enabled);
    if (adapter === ethers.ZeroAddress) break;
    channel++;
    if (channel > 64) throw new Error("no free channel <= 64");
  }
  console.log("selected free channel", channel);

  for (const [name, addr] of [["portal", PORTAL], ["pancakeV2", PANCAKE_V2_ROUTER], ["wbnb", WBNB]]) {
    const size = ((await provider.getCode(addr)).length - 2) / 2;
    console.log(name, addr, "codesize", size);
    if (size === 0) throw new Error(name + " has no code");
  }
  console.log("plan: deploy FlapPrivacyPresale(shield, portal, feeRecipient=deployer, pancakeV2, wbnb)");
  console.log("      registerChannel(" + channel + ", presale, " + KIND_OTHER + ")");
  if (!confirm) { console.log("DRY-RUN only. Add --confirm-mainnet to deploy."); return; }
  if (fs.existsSync(RECORD)) {
    const prev = JSON.parse(fs.readFileSync(RECORD, "utf8"));
    if (prev.presale) throw new Error("record already has presale " + prev.presale + "; refusing double deploy");
  }

  const key = fs.readFileSync((process.env.DEPLOYER_ENV_FILE || path.join(ROOT, ".env.mainnet-deployer")), "utf8")
    .match(/^DEPLOYER_PRIVATE_KEY=(.+)$/m)[1].trim();
  const wallet = new ethers.Wallet(key, provider);
  if (wallet.address.toLowerCase() !== owner.toLowerCase())
    throw new Error("deployer " + wallet.address + " is not ShieldRouter owner");
  const bal = await provider.getBalance(wallet.address);
  console.log("deployer/feeRecipient", wallet.address, "bal", ethers.formatEther(bal), "BNB");
  if (bal < ethers.parseEther("0.002")) throw new Error("deployer balance < 0.002 BNB; fund first");

  const args = [SHIELD, PORTAL, wallet.address, PANCAKE_V2_ROUTER, WBNB];
  const r = await deployContract(wallet,
    loadArtifact("FlapPresale.sol/FlapPrivacyPresale.json"), {}, args, {});
  console.log("FlapPrivacyPresale", r.address, "tx", r.txHash, "gas", r.gasUsed.toString(), "block", r.blockNumber);

  const record = {
    chainId: 56,
    presale: r.address,
    channel,
    kind: KIND_OTHER,
    shield: SHIELD,
    portal: PORTAL,
    feeRecipient: wallet.address,
    pancakeRouter: PANCAKE_V2_ROUTER,
    wbnb: WBNB,
    deployTx: r.txHash,
    deployBlock: r.blockNumber,
    deployGas: r.gasUsed.toString(),
  };
  const save = () => fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  save();

  // readbacks before registering
  const presale = r.contract;
  const codeSize = ((await provider.getCode(r.address)).length - 2) / 2;
  const readback = {
    codesize: codeSize,
    shield: await presale.shield(),
    portal: await presale.portal(),
    feeRecipient: await presale.feeRecipient(),
    pancakeRouter: await presale.pancakeRouter(),
    wbnb: await presale.wbnb(),
    minSubscribeGrossBnb: ethers.formatEther(await presale.MIN_SUBSCRIBE_GROSS_BNB()),
    projectCount: (await presale.projectCount()).toString(),
  };
  console.log("readback", readback);
  const expect = { shield: SHIELD, portal: PORTAL, feeRecipient: wallet.address, pancakeRouter: PANCAKE_V2_ROUTER, wbnb: WBNB };
  for (const [k, v] of Object.entries(expect))
    if (readback[k].toLowerCase() !== v.toLowerCase()) throw new Error("readback mismatch " + k);
  if (readback.minSubscribeGrossBnb !== "0.01") throw new Error("MIN mismatch");
  record.readback = readback;
  save();

  // re-check channel still free right before registering
  const shieldW = shield.connect(wallet);
  const [existing] = await shield.channels(channel);
  if (existing !== ethers.ZeroAddress) throw new Error("channel " + channel + " taken meanwhile: " + existing);
  const regTx = await shieldW.registerChannel(channel, r.address, KIND_OTHER);
  const regRc = await regTx.wait();
  if (regRc.status !== 1) throw new Error("registerChannel reverted");
  console.log("registerChannel tx", regTx.hash, "gas", regRc.gasUsed.toString(), "block", regRc.blockNumber);
  record.registerTx = regTx.hash;
  record.registerBlock = regRc.blockNumber;
  record.registerGas = regRc.gasUsed.toString();

  const [adapter, kind, enabled] = await shield.channels(channel);
  console.log("channel readback:", channel, adapter, "kind", kind.toString(), "enabled", enabled);
  if (adapter.toLowerCase() !== r.address.toLowerCase() || Number(kind) !== KIND_OTHER || !enabled)
    throw new Error("channel readback mismatch");
  record.channelReadback = { adapter, kind: Number(kind), enabled };
  record.deployerBalAfter = ethers.formatEther(await provider.getBalance(wallet.address));
  save();
  console.log("record updated", RECORD);
  console.log("deployer bal after", record.deployerBalAfter, "BNB");
}

main().catch((e) => { console.error(e.message); process.exit(1); });
