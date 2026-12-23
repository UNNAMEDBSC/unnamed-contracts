// Deploy MultiHopAdapter (channel 4: non-BNB-paired / coin-stock memes)
// to BSC mainnet and register it on the live ShieldRouter.
// DRY-RUN BY DEFAULT. Real deployment requires --confirm-mainnet.
// Owner key is read from .env.mainnet-deployer (or $DEPLOYER_ENV_FILE)
// (DEPLOYER_PRIVATE_KEY) and never printed.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { deployContract, loadArtifact } = require("./deploy");

const ROOT = path.join(__dirname, "..");
const RECORD = path.join(ROOT, "deployments.mainnet.json");
const PANCAKE_V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const PANCAKE_V3_ROUTER = "0x1b81D678ffb9C0263b24A97847620C99d213eB14";
const FLAP_PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";
const CHANNEL_ID = 4n;

async function main() {
  const confirm = process.argv.includes("--confirm-mainnet");
  const record = JSON.parse(fs.readFileSync(RECORD, "utf8"));
  const shieldAddr = record.addresses.ShieldRouter;
  console.log("ShieldRouter", shieldAddr);
  console.log(`plan: deploy MultiHopAdapter(${PANCAKE_V2_ROUTER}, ${PANCAKE_V3_ROUTER}, ${FLAP_PORTAL})`);
  console.log(`      registerChannel(${CHANNEL_ID}, adapter, 4)`);
  if (!confirm) { console.log("DRY-RUN only. Add --confirm-mainnet to deploy."); return; }
  if (record.addresses.AdapterMultiHop) throw new Error("AdapterMultiHop already in record; refusing double deploy");

  const key = fs.readFileSync((process.env.DEPLOYER_ENV_FILE || path.join(ROOT, ".env.mainnet-deployer")), "utf8")
    .match(/^DEPLOYER_PRIVATE_KEY=(.+)$/m)[1].trim();
  const rpc = process.env.BSC_MAINNET_RPC || "https://bsc-dataseed.bnbchain.org";
  const provider = new ethers.JsonRpcProvider(rpc, 56, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 56n) throw new Error("expected chainId 56");
  const wallet = new ethers.Wallet(key, provider);
  const bal = await provider.getBalance(wallet.address);
  console.log("deployer/owner", wallet.address, "bal", ethers.formatEther(bal), "BNB");
  if (bal < ethers.parseEther("0.002")) throw new Error("deployer balance < 0.002 BNB; fund first");

  const shield = new ethers.Contract(shieldAddr, [
    "function owner() view returns (address)",
    "function channels(uint256) view returns (address,uint8,bool)",
    "function registerChannel(uint256,address,uint8)",
  ], wallet);
  if ((await shield.owner()).toLowerCase() !== wallet.address.toLowerCase())
    throw new Error("deployer is not ShieldRouter owner");
  const existing = await shield.channels(CHANNEL_ID);
  if (existing[0] !== ethers.ZeroAddress) throw new Error("channel 4 already registered: " + existing[0]);

  const r = await deployContract(wallet, loadArtifact("Adapters.sol/MultiHopAdapter.json"), {},
    [PANCAKE_V2_ROUTER, PANCAKE_V3_ROUTER, FLAP_PORTAL], {});
  console.log("AdapterMultiHop", r.address, "tx", r.txHash, "gas", r.gasUsed.toString());
  const regTx = await shield.registerChannel(CHANNEL_ID, r.address, 4);
  const regRc = await regTx.wait();
  console.log("registerChannel tx", regTx.hash, "block", regRc.blockNumber);
  const [adapter, kind, enabled] = await shield.channels(CHANNEL_ID);
  if (adapter.toLowerCase() !== r.address.toLowerCase() || !enabled)
    throw new Error("channel readback mismatch");
  console.log("channel 4 readback: adapter", adapter, "kind", kind, "enabled", enabled);

  record.addresses.AdapterMultiHop = r.address;
  record.deployments.AdapterMultiHop = { txHash: r.txHash, blockNumber: r.blockNumber, gasUsed: r.gasUsed.toString() };
  record.deployments.RegisterChannel4 = { txHash: regTx.hash, blockNumber: regRc.blockNumber };
  fs.writeFileSync(RECORD, JSON.stringify(record, null, 2));
  console.log("record updated", RECORD);
  console.log("owner bal after", ethers.formatEther(await provider.getBalance(wallet.address)), "BNB");
}

main().catch((e) => { console.error(e.message); process.exit(1); });
