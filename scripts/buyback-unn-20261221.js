// Set UNN as ShieldRouter buyback token and execute buyback-burn of the
// accumulated buyback bucket (50% of 1% trade fee) on BSC mainnet.
// Owner key read from .env.mainnet-deployer (or $DEPLOYER_ENV_FILE), never printed.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const UNN = "0x3bd96570693f73d3e19a14a42f1a0763d6787777";
const DEAD = "0x000000000000000000000000000000000000dEaD";

async function quote(bucket) {
  const url = `https://relay.unnamed.meme/v1/quote?token=${UNN}&side=buy&amountInWei=${bucket}&slippageBps=500`;
  const r = await fetch(url);
  if (!r.ok) throw new Error("quote http " + r.status);
  return r.json();
}

async function main() {
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments.mainnet.json"), "utf8"));
  const shieldAddr = record.addresses.ShieldRouter;
  const key = fs.readFileSync((process.env.DEPLOYER_ENV_FILE || path.join(ROOT, ".env.mainnet-deployer")), "utf8")
    .match(/^DEPLOYER_PRIVATE_KEY=(.+)$/m)[1].trim();
  const rpc = process.env.BSC_MAINNET_RPC || "https://bsc-dataseed.bnbchain.org";
  const provider = new ethers.JsonRpcProvider(rpc, 56, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 56n) throw new Error("expected chainId 56");
  const wallet = new ethers.Wallet(key, provider);
  const bal = await provider.getBalance(wallet.address);
  console.log("owner wallet", wallet.address, "bal", ethers.formatEther(bal), "BNB");

  const shield = new ethers.Contract(shieldAddr, [
    "function owner() view returns (address)",
    "function buybackToken() view returns (address)",
    "function protocolBuckets() view returns (uint256,uint256,uint256)",
    "function totalBuybackBnbSpent() view returns (uint256)",
    "function totalBuybackTokensToDead() view returns (uint256)",
    "function setBuybackToken(address)",
    "function executeBuybackBurn(uint256,uint256,bytes) returns (uint256)",
    "event BuybackTokenUpdated(address indexed token)",
    "event BuybackBurn(address indexed token, uint256 bnbSpent, uint256 amountToDead)",
  ], wallet);
  const unn = new ethers.Contract(UNN, [
    "function balanceOf(address) view returns (uint256)",
    "function symbol() view returns (string)",
  ], provider);

  if ((await shield.owner()).toLowerCase() !== wallet.address.toLowerCase())
    throw new Error("wallet is not ShieldRouter owner");
  console.log("UNN symbol", await unn.symbol());
  const [bb, rel, ops] = await shield.protocolBuckets();
  console.log("buckets buyback/relayer/ops BNB:",
    ethers.formatEther(bb), ethers.formatEther(rel), ethers.formatEther(ops));
  console.log("buybackToken before", await shield.buybackToken());
  const deadBefore = await unn.balanceOf(DEAD);
  console.log("DEAD UNN before", ethers.formatEther(deadBefore));
  if (bb < ethers.parseEther("0.0005")) throw new Error("buyback bucket below BUYBACK_MIN 0.0005");

  // 1) set buyback token = UNN
  if ((await shield.buybackToken()).toLowerCase() !== UNN.toLowerCase()) {
    const tx = await shield.setBuybackToken(UNN);
    const rc = await tx.wait();
    console.log("setBuybackToken tx", tx.hash, "block", rc.blockNumber, "gas", rc.gasUsed.toString());
  } else console.log("buybackToken already UNN");
  console.log("buybackToken after", await shield.buybackToken());

  // 2) fresh quote, simulate, then execute
  const q = await quote(bb.toString());
  console.log("quote channel", q.channelId, q.route, "estOut UNN", ethers.formatEther(BigInt(q.estimatedOutWei)),
    "minOut UNN", ethers.formatEther(BigInt(q.minAmountOutWei)));
  const candidates = [
    { channelId: q.channelId, minOut: BigInt(q.minAmountOutWei), extraData: q.extraData || "0x" },
    ...(q.alternatives || []).map(a => ({ channelId: a.channelId, minOut: BigInt(a.minAmountOutWei), extraData: a.extraData || "0x" })),
  ];
  let chosen = null;
  for (const c of candidates) {
    try {
      const sim = await shield.executeBuybackBurn.staticCall(c.channelId, c.minOut, c.extraData);
      console.log("simulate ch", c.channelId, "ok, amountToDead UNN", ethers.formatEther(sim));
      chosen = c; break;
    } catch (e) {
      console.log("simulate ch", c.channelId, "revert:", e.shortMessage || e.message);
    }
  }
  if (!chosen) throw new Error("all channels simulate-revert; buyback token set, burn NOT executed");

  const tx = await shield.executeBuybackBurn(chosen.channelId, chosen.minOut, chosen.extraData);
  const rc = await tx.wait();
  console.log("executeBuybackBurn tx", tx.hash, "block", rc.blockNumber, "gas", rc.gasUsed.toString(), "status", rc.status);
  for (const log of rc.logs) {
    try {
      const p = shield.interface.parseLog(log);
      if (p && p.name === "BuybackBurn")
        console.log("BuybackBurn token", p.args[0], "bnbSpent", ethers.formatEther(p.args[1]),
          "amountToDead UNN", ethers.formatEther(p.args[2]));
    } catch {}
  }
  const [bb2, rel2, ops2] = await shield.protocolBuckets();
  console.log("buckets after buyback/relayer/ops BNB:",
    ethers.formatEther(bb2), ethers.formatEther(rel2), ethers.formatEther(ops2));
  console.log("DEAD UNN after", ethers.formatEther(await unn.balanceOf(DEAD)),
    "delta", ethers.formatEther((await unn.balanceOf(DEAD)) - deadBefore));
  console.log("totalBuybackBnbSpent", ethers.formatEther(await shield.totalBuybackBnbSpent()),
    "totalBuybackTokensToDead", ethers.formatEther(await shield.totalBuybackTokensToDead()));
  console.log("owner bal after", ethers.formatEther(await provider.getBalance(wallet.address)), "BNB");
}
main().catch(e => { console.error("FAILED:", e.shortMessage || e.message); process.exit(1); });
