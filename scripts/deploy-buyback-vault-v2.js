// Deploy UNNAMED privacy BuybackVault v2 (owner-withdrawable) to BSC mainnet.
// User request 2026-12-21: owner can withdraw not-yet-pooled BNB.
// Params unchanged: maxBatch 0.01, minBatch 0.005, interval 1800s.
// Note secret REUSED from v1 (same noteOwnerId), never printed.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const P = require("./poseidon2.js");

const ROOT = path.join(__dirname, "..");
const ROUTER = "0x26C032BDa064b5a96b21bd3dB29266119adFB253";
const UNN = "0x3bd96570693f73d3e19a14a42f1a0763d6787777";
const KEEPER = "0xb089dDdcC8483FcFED0CC13Dea7a85ab84D86457";
const V1 = "0x5317307D54e4452825765Ed20926E1b9Ecd5CC56";
const MAX_BATCH = ethers.parseEther("0.01");
const MIN_BATCH = ethers.parseEther("0.005");
const INTERVAL = 1800n;
const SECRET_PATH = (process.env.VAULT_NOTE_SECRET_FILE || path.join(ROOT, "buyback-vault-note-secret.json"));
const RECORD_PATH = path.join(ROOT, "deployments.buyback-vault.json");

async function main() {
  const prev = JSON.parse(fs.readFileSync(RECORD_PATH, "utf8"));
  if (prev.version === 2) throw new Error("v2 already deployed per record");
  if (prev.vault.toLowerCase() !== V1.toLowerCase()) throw new Error("unexpected v1 in record");

  const key = fs.readFileSync((process.env.DEPLOYER_ENV_FILE || path.join(ROOT, ".env.mainnet-deployer")), "utf8")
    .match(/^DEPLOYER_PRIVATE_KEY=(.+)$/m)[1].trim();
  const provider = new ethers.JsonRpcProvider("https://bsc-dataseed.bnbchain.org", 56, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 56n) throw new Error("expected chainId 56");
  const wallet = new ethers.Wallet(key, provider);
  console.log("deployer/owner", wallet.address);
  if (wallet.address.toLowerCase() !== "0x55340a4187456bae03eb1bf5e851845e04bbfda6") throw new Error("unexpected deployer");
  const bal = await provider.getBalance(wallet.address);
  console.log("deployer balance BNB", ethers.formatEther(bal));
  console.log("keeper balance BNB", ethers.formatEther(await provider.getBalance(KEEPER)));
  console.log("v1 balance BNB", ethers.formatEther(await provider.getBalance(V1)));

  if (!fs.existsSync(SECRET_PATH)) throw new Error("note secret file missing, refusing to generate a new one");
  const secret = BigInt(JSON.parse(fs.readFileSync(SECRET_PATH, "utf8")).ownerSecret);
  const ownerId = P.ownerId(secret);
  console.log("noteOwnerId", ownerId.toString());
  if (ownerId.toString() !== prev.noteOwnerId) throw new Error("ownerId mismatch vs v1 record, abort");

  const art = JSON.parse(fs.readFileSync(path.join(ROOT, "build/forge-out/BuybackVault.sol/BuybackVault.json"), "utf8"));
  if (!art.abi.some(x => x.type === "function" && x.name === "ownerWithdraw")) throw new Error("artifact lacks ownerWithdraw, rebuild first");
  const factory = new ethers.ContractFactory(art.abi, art.bytecode.object, wallet);
  const deployTx = await factory.getDeployTransaction(ROUTER, ownerId, KEEPER, MAX_BATCH, MIN_BATCH, INTERVAL);
  const gas = await provider.estimateGas({ ...deployTx, from: wallet.address });
  const fee = await provider.getFeeData();
  console.log("deploy gas estimate", gas.toString(), "gasPrice gwei", fee.gasPrice ? ethers.formatUnits(fee.gasPrice, "gwei") : "?",
    "cost BNB", fee.gasPrice ? ethers.formatEther(gas * fee.gasPrice) : "?");
  if (fee.gasPrice && bal < gas * fee.gasPrice * 2n) throw new Error("deployer balance too low");

  const vault = await factory.deploy(ROUTER, ownerId, KEEPER, MAX_BATCH, MIN_BATCH, INTERVAL);
  const rc = await vault.deploymentTransaction().wait();
  const addr = await vault.getAddress();
  console.log("vault v2", addr, "tx", rc.hash, "block", rc.blockNumber, "gasUsed", rc.gasUsed.toString(), "status", rc.status);
  if (rc.status !== 1) throw new Error("deploy tx failed");

  const v = new ethers.Contract(addr, art.abi, provider);
  const read = {
    router: await v.router(), noteOwnerId: (await v.noteOwnerId()).toString(),
    owner: await v.owner(), keeper: await v.keeper(), paused: await v.paused(),
    maxBatch: ethers.formatEther(await v.maxBatch()), minBatch: ethers.formatEther(await v.minBatch()),
    minInterval: (await v.minInterval()).toString(), available: ethers.formatEther(await v.available()),
    totalReceived: ethers.formatEther(await v.totalReceived()),
    totalWithdrawnByOwner: ethers.formatEther(await v.totalWithdrawnByOwner()),
  };
  console.log("readback", JSON.stringify(read, null, 2));
  // ownerWithdraw presence: simulate from owner on empty vault -> ZeroAmount revert proves function exists;
  // from non-owner -> NotOwner. Use staticCall and inspect revert data selectors.
  const iface = new ethers.Interface(art.abi);
  for (const [label, from] of [["owner", wallet.address], ["non-owner", KEEPER]]) {
    try {
      await provider.call({ from, to: addr, data: iface.encodeFunctionData("ownerWithdraw", [wallet.address, 0n]) });
      console.log("ownerWithdraw sim", label, "no revert (unexpected on empty vault)");
    } catch (e) {
      const data = e.data || "";
      let name = "unknown";
      try { name = iface.parseError(data)?.name || name; } catch {}
      console.log("ownerWithdraw sim", label, "reverts:", name);
    }
  }
  const unn = new ethers.Contract(UNN, ["function symbol() view returns(string)"], provider);
  console.log("UNN symbol", await unn.symbol());

  const record = {
    version: 2,
    chainId: 56, vault: addr, deployTx: rc.hash, block: rc.blockNumber, gasUsed: rc.gasUsed.toString(),
    router: ROUTER, unn: UNN, keeper: KEEPER, owner: wallet.address,
    params: { maxBatchBnb: "0.01", minBatchBnb: "0.005", minIntervalSec: 1800 },
    noteOwnerId: ownerId.toString(), deployedAt: new Date().toISOString(),
    ownerWithdraw: "ownerWithdraw(address to, uint256 amount) onlyOwner; amount 0 = all available; pooled notes unaffected",
    secretStorage: "local 0600 file + server 0600 (value not recorded here); reused from v1",
    v1Deprecated: { vault: V1, deployTx: prev.deployTx, note: "v1 non-withdrawable, balance 0, never funded, do not use / do not trigger" },
  };
  fs.writeFileSync(RECORD_PATH, JSON.stringify(record, null, 2));
  console.log("record written", RECORD_PATH);
}
main().catch(e => { console.error("FAILED:", e.shortMessage || e.message); process.exit(1); });
