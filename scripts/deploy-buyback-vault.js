// Deploy UNNAMED privacy BuybackVault to BSC mainnet.
// Params (user-confirmed 2026-12-21): maxBatch 0.01 BNB, minBatch 0.005, interval 1800s.
// Keeper = server relayer account (verified via relay /health sender).
// Note secret generated here, saved 0600, never printed.
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ethers } = require("ethers");
const P = require("./poseidon2.js");

const ROOT = path.join(__dirname, "..");
const ROUTER = "0x26C032BDa064b5a96b21bd3dB29266119adFB253";
const UNN = "0x3bd96570693f73d3e19a14a42f1a0763d6787777";
const KEEPER = "0xb089dDdcC8483FcFED0CC13Dea7a85ab84D86457"; // relay /health sender, verified live
const MAX_BATCH = ethers.parseEther("0.01");
const MIN_BATCH = ethers.parseEther("0.005");
const INTERVAL = 1800n;
const SECRET_PATH = (process.env.VAULT_NOTE_SECRET_FILE || path.join(ROOT, "buyback-vault-note-secret.json"));
const RECORD_PATH = path.join(ROOT, "deployments.buyback-vault.json");

async function main() {
  if (fs.existsSync(RECORD_PATH)) throw new Error("record exists, already deployed?");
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

  // note secret: reuse if a previous run generated one, else create + save 0600
  let secret;
  if (fs.existsSync(SECRET_PATH)) {
    secret = BigInt(JSON.parse(fs.readFileSync(SECRET_PATH, "utf8")).ownerSecret);
    console.log("reusing existing note secret file");
  } else {
    secret = BigInt("0x" + crypto.randomBytes(31).toString("hex")) % P.R;
    if (secret === 0n) secret = 1n;
    fs.writeFileSync(SECRET_PATH, JSON.stringify({ ownerSecret: secret.toString(), createdAt: new Date().toISOString(), note: "BuybackVault privacy note secret. Loss = pool notes locked. Never share." }, null, 2), { mode: 0o600 });
    fs.chmodSync(SECRET_PATH, 0o600);
    console.log("note secret generated and saved (0600)");
  }
  const ownerId = P.ownerId(secret);
  console.log("noteOwnerId", ownerId.toString());

  const art = JSON.parse(fs.readFileSync(path.join(ROOT, "build/forge-out/BuybackVault.sol/BuybackVault.json"), "utf8"));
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
  console.log("vault", addr, "tx", rc.hash, "block", rc.blockNumber, "gasUsed", rc.gasUsed.toString(), "status", rc.status);

  const v = new ethers.Contract(addr, art.abi, provider);
  const read = {
    router: await v.router(), noteOwnerId: (await v.noteOwnerId()).toString(),
    owner: await v.owner(), keeper: await v.keeper(), paused: await v.paused(),
    maxBatch: ethers.formatEther(await v.maxBatch()), minBatch: ethers.formatEther(await v.minBatch()),
    minInterval: (await v.minInterval()).toString(), available: ethers.formatEther(await v.available()),
    totalReceived: ethers.formatEther(await v.totalReceived()),
  };
  console.log("readback", JSON.stringify(read, null, 2));
  const unn = new ethers.Contract(UNN, ["function symbol() view returns(string)"], provider);
  console.log("UNN symbol", await unn.symbol());

  const record = {
    chainId: 56, vault: addr, deployTx: rc.hash, block: rc.blockNumber, gasUsed: rc.gasUsed.toString(),
    router: ROUTER, unn: UNN, keeper: KEEPER, owner: wallet.address,
    params: { maxBatchBnb: "0.01", minBatchBnb: "0.005", minIntervalSec: 1800 },
    noteOwnerId: ownerId.toString(), deployedAt: new Date().toISOString(),
    secretStorage: "local 0600 file (value not recorded here)",
  };
  fs.writeFileSync(RECORD_PATH, JSON.stringify(record, null, 2));
  console.log("record written", RECORD_PATH);
}
main().catch(e => { console.error("FAILED:", e.shortMessage || e.message); process.exit(1); });
