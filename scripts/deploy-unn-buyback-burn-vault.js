"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const ROOT = path.join(__dirname, "..");
const UNN = "0x3bd96570693f73d3e19a14a42f1a0763d6787777";
const PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";
const RECORD = path.join(ROOT, "deployments.unn-buyback-burn-vault.json");
async function main() {
  if (fs.existsSync(RECORD)) throw new Error("record exists, already deployed");
  const key = fs.readFileSync(path.join(ROOT, "..", "mainnet-prep", ".env.mainnet-deployer"), "utf8")
    .match(/^DEPLOYER_PRIVATE_KEY=(.+)$/m)[1].trim();
  const provider = new ethers.JsonRpcProvider("https://bsc-dataseed.bnbchain.org", 56, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 56n) throw new Error("expected 56");
  const wallet = new ethers.Wallet(key, provider);
  if (wallet.address.toLowerCase() !== "0x55340a4187456bae03eb1bf5e851845e04bbfda6") throw new Error("unexpected deployer");
  const bal = await provider.getBalance(wallet.address);
  console.log("deployer", wallet.address, "bal BNB", ethers.formatEther(bal));
  const art = JSON.parse(fs.readFileSync(path.join(ROOT, "build/forge-out/UnnBuybackBurnVault.sol/UnnBuybackBurnVault.json"), "utf8"));
  const factory = new ethers.ContractFactory(art.abi, art.bytecode.object, wallet);
  const deployTx = await factory.getDeployTransaction(UNN, PORTAL);
  const gas = await provider.estimateGas({ ...deployTx, from: wallet.address });
  const fee = await provider.getFeeData();
  console.log("gas est", gas.toString(), "cost BNB", fee.gasPrice ? ethers.formatEther(gas * fee.gasPrice) : "?");
  if (fee.gasPrice && bal < gas * fee.gasPrice * 2n) throw new Error("balance too low");
  const vault = await factory.deploy(UNN, PORTAL);
  const rc = await vault.deploymentTransaction().wait();
  const addr = await vault.getAddress();
  console.log("vault", addr, "tx", rc.hash, "block", rc.blockNumber, "gasUsed", rc.gasUsed.toString(), "status", rc.status);
  if (rc.status !== 1) throw new Error("deploy failed");
  console.log("owner", await vault.owner(), "unn", await vault.unn(), "portal", await vault.portal());
  fs.writeFileSync(RECORD, JSON.stringify({
    chainId: 56, vault: addr, deployTx: rc.hash, block: rc.blockNumber,
    gasUsed: rc.gasUsed.toString(), unn: UNN, portal: PORTAL,
    owner: wallet.address, deployedAt: new Date().toISOString(),
    usage: "fund BNB; owner execute(amountWei,minOutWei) buys UNN via flap Portal -> DEAD; withdraw(to,amount) owner only, 0=all"
  }, null, 2));
  console.log("record written");
}
main().catch(e => { console.error(e.message); process.exit(1); });
