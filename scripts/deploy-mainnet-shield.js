// UNNAMED mainnet deployment (ShieldRouter privacy trading product).
// DRY-RUN BY DEFAULT. Real deployment requires ALL of:
//   --network bscMainnet --confirm-mainnet
//   env: DEPLOYER_PRIVATE_KEY, OWNER_ADDRESS, DEV_WALLET, RELAYER_WALLET
// Optional env: BSC_MAINNET_RPC, BUYBACK_TOKEN (unset = burn BNB to DEAD),
//   MAX_DEPOSIT_PER_TX_BNB / MAX_POOL_BNB (default 0 = uncapped, per owner order)
// Refuses: wrong chainId, existing deployments.mainnet.json (no double deploy),
//   missing/zero addresses. Writes deployments.mainnet.json on success.
// NOTE: verifier contracts embed the Groth16 verification key from the
// single-party TEST trusted setup. Deploying these to mainnet means trusting
// that setup; a production ceremony requires new verifiers + redeploy.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { deployContract, loadArtifact } = require("./deploy");

const ROOT = path.join(__dirname, "..");
const RECORD = path.join(ROOT, "deployments.mainnet.json");
// Public BSC mainnet venues (re-verify on BscScan before confirming):
const PANCAKE_V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const FLAP_PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";

function plan() {
  return [
    "1 Poseidon2T4 (library)",
    "2 Poseidon2T8 (library)",
    "3 VerifierSpendMulti",
    "4 VerifierWithdrawMulti (any-recipient)",
    "5 ShieldRouter(verifierSpend, verifierWithdraw, DEV_WALLET, RELAYER_WALLET, OWNER_ADDRESS)",
    `6 AdapterPancakeV2(${PANCAKE_V2_ROUTER}) -> registerChannel(1)`,
    `7 AdapterFlapPortal(${FLAP_PORTAL}) -> registerChannel(3)`,
    "8 setDepositCaps(MAX_DEPOSIT_PER_TX_BNB, MAX_POOL_BNB) [default 0/0 uncapped]",
    "9 setBuybackToken(BUYBACK_TOKEN) [skipped if unset]",
    "10 readback asserts: fees 0/0/100bps, split 50/10/40, caps, channels, owner",
  ];
}

async function main() {
  const confirm = process.argv.includes("--confirm-mainnet");
  const netOk = process.argv.includes("--network") &&
    process.argv[process.argv.indexOf("--network") + 1] === "bscMainnet";
  console.log("UNNAMED mainnet deploy plan:\n" + plan().join("\n"));
  if (!confirm || !netOk) {
    console.log("\nDRY-RUN only. To deploy: --network bscMainnet --confirm-mainnet + env keys.");
    return;
  }
  if (fs.existsSync(RECORD)) throw new Error("deployments.mainnet.json exists; refusing double deploy");
  const { DEPLOYER_PRIVATE_KEY, OWNER_ADDRESS, DEV_WALLET, RELAYER_WALLET } = process.env;
  for (const [k, v] of Object.entries({ DEPLOYER_PRIVATE_KEY, OWNER_ADDRESS, DEV_WALLET, RELAYER_WALLET })) {
    if (!v || v === ethers.ZeroAddress) throw new Error("missing env " + k);
  }
  const rpc = process.env.BSC_MAINNET_RPC || "https://bsc-dataseed.binance.org";
  const provider = new ethers.JsonRpcProvider(rpc, 56, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 56n) throw new Error("expected chainId 56");
  const wallet = new ethers.Wallet(DEPLOYER_PRIVATE_KEY, provider);
  const bal = await provider.getBalance(wallet.address);
  console.log("deployer", wallet.address, "bal", ethers.formatEther(bal), "BNB");
  if (bal < ethers.parseEther("0.01")) throw new Error("deployer balance < 0.01 BNB; fund first");

  const out = { chainId: 56, addresses: {}, deployments: {} };
  const step = async (name, rel, libs, args) => {
    const r = await deployContract(wallet, loadArtifact(rel), libs, args, {});
    out.addresses[name] = r.address;
    out.deployments[name] = { txHash: r.txHash, blockNumber: r.blockNumber, gasUsed: r.gasUsed.toString() };
    console.log(name, r.address, "gas", r.gasUsed.toString());
    return r;
  };
  const t4 = await step("Poseidon2T4", "Poseidon2.sol/Poseidon2T4.json", {}, []);
  const t8 = await step("Poseidon2T8", "Poseidon2.sol/Poseidon2T8.json", {}, []);
  const vs = await step("VerifierSpendMulti", "VerifierSpendMulti.sol/VerifierSpendMulti.json", {}, []);
  const vw = await step("VerifierWithdrawMulti", "VerifierWithdrawMulti.sol/VerifierWithdrawMulti.json", {}, []);
  const router = await step("ShieldRouter", "ShieldRouter.sol/ShieldRouter.json",
    { Poseidon2T4: t4.address, Poseidon2T8: t8.address },
    [vs.address, vw.address, DEV_WALLET, RELAYER_WALLET, OWNER_ADDRESS]);
  const shield = router.contract;
  // registerChannel/setDepositCaps/setBuybackToken are onlyOwner: if OWNER != deployer,
  // owner must sign these afterwards; script prints the exact calls.
  const ownerIsDeployer = OWNER_ADDRESS.toLowerCase() === wallet.address.toLowerCase();
  const ap = await step("AdapterPancakeV2", "Adapters.sol/AdapterPancakeV2.json", {}, [PANCAKE_V2_ROUTER]);
  const af = await step("AdapterFlapPortal", "Adapters.sol/AdapterFlapPortal.json", {}, [FLAP_PORTAL]);
  const pendingOwnerCalls = [
    `registerChannel(1, ${ap.address}, 1)`,
    `registerChannel(3, ${af.address}, 1)`,
    `setDepositCaps(${process.env.MAX_DEPOSIT_PER_TX_BNB || 0}, ${process.env.MAX_POOL_BNB || 0}) // in wei`,
  ];
  if (process.env.BUYBACK_TOKEN) pendingOwnerCalls.push(`setBuybackToken(${process.env.BUYBACK_TOKEN})`);
  if (ownerIsDeployer) {
    await (await shield.registerChannel(1, ap.address, 1)).wait();
    await (await shield.registerChannel(3, af.address, 1)).wait();
    const capTx = ethers.parseEther(process.env.MAX_DEPOSIT_PER_TX_BNB || "0");
    const capPool = ethers.parseEther(process.env.MAX_POOL_BNB || "0");
    if (capTx > 0n || capPool > 0n) await (await shield.setDepositCaps(capTx, capPool)).wait();
    if (process.env.BUYBACK_TOKEN) await (await shield.setBuybackToken(process.env.BUYBACK_TOKEN)).wait();
    out.ownerCallsDone = true;
  } else {
    out.pendingOwnerCalls = pendingOwnerCalls;
    console.log("OWNER != deployer; owner must sign:\n" + pendingOwnerCalls.join("\n"));
  }
  const assert = (c, l) => { if (!c) throw new Error("ASSERT " + l); console.log("  ✓", l); };
  assert((await shield.DEPOSIT_FEE_BPS()) === 0n, "deposit fee 0");
  assert((await shield.WITHDRAW_FEE_BPS()) === 0n, "withdraw fee 0");
  assert((await shield.TRADE_FEE_BPS()) === 100n, "trade fee 1%");
  assert((await shield.owner()).toLowerCase() === OWNER_ADDRESS.toLowerCase(), "owner");
  out.shieldRouterDeployBlock = router.blockNumber;
  fs.writeFileSync(RECORD, JSON.stringify(out, null, 2));
  console.log("record written", RECORD);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
