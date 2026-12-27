// Deploy only-shield FlapPrivacyPresale fix to BSC testnet (97) and
// verify: direct swap() reverts OnlyShield on subscribe/exit/redeem
// legs; shield-caller eth_call (from = ShieldRouter) subscribe works.
// Testnet only; aborts on 56.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { deployContract, loadArtifact } = require("./deploy");

const ROOT = path.join(__dirname, "..");
const RECORD = path.join(ROOT, "deployments.flap-presale-onlyshield-testnet.json");
const GAS = { gasPrice: 100_000_000n }; // 0.1 gwei
const SHIELD = "0xd7931429Ad66c04B792a3242Def78f410558FB44";
const PORTAL = "0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9";
const PANCAKE = "0xD99D1c33F9fC3444f8101754aBC46c52416550D1";
const WBNB = "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd";
const OWNER = "0xb089dDdcC8483FcFED0CC13Dea7a85ab84D86457";

function keyFrom(file, wantAddr) {
  const s = fs.readFileSync(file, "utf8");
  for (const k of s.match(/0x[0-9a-fA-F]{64}/g) || []) {
    if (new ethers.Wallet(k).address.toLowerCase() === wantAddr.toLowerCase()) return k;
  }
  throw new Error("key not found for " + wantAddr);
}

async function main() {
  if (fs.existsSync(RECORD)) throw new Error("record exists; refusing double deploy");
  const provider = new ethers.JsonRpcProvider(
    "https://bsc-testnet-rpc.publicnode.com", 97, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== 97n) throw new Error("not testnet");
  const owner = new ethers.Wallet(keyFrom(
    path.join(ROOT, "..", "phase1", ".env.testnet"), OWNER), provider);
  const bal = await provider.getBalance(owner.address);
  console.log("owner", owner.address, ethers.formatEther(bal), "tBNB");
  if (bal < ethers.parseEther("0.002")) throw new Error("insufficient tBNB");

  const dep = await deployContract(owner,
    loadArtifact("FlapPresale.sol/FlapPrivacyPresale.json"), {},
    [SHIELD, PORTAL, owner.address, PANCAKE, WBNB], GAS);
  console.log("presale", dep.address, dep.txHash, "gas", dep.gasUsed.toString());
  const presale = dep.contract;
  const record = {
    chainId: 97, presale: dep.address, deployTx: dep.txHash,
    deployBlock: dep.blockNumber, deployGas: dep.gasUsed.toString(),
    shield: SHIELD, portal: PORTAL, feeRecipient: owner.address,
    pancakeRouter: PANCAKE, wbnb: WBNB,
    codesize: ((await provider.getCode(dep.address)).length - 2) / 2,
    readback: {
      shield: await presale.shield(), portal: await presale.portal(),
      feeRecipient: await presale.feeRecipient(),
      pancakeRouter: await presale.pancakeRouter(), wbnb: await presale.wbnb(),
      projectCount: (await presale.projectCount()).toString(),
    },
    checks: {},
  };
  const save = () => fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  save();

  // register on first free channel >= 10, kind 4
  const shield = new ethers.Contract(SHIELD, [
    "function channels(uint256) view returns (address,uint8,bool)",
    "function registerChannel(uint256,address,uint8)",
  ], owner);
  let channel = 10;
  while ((await shield.channels(channel))[0] !== ethers.ZeroAddress) channel++;
  const regTx = await shield.registerChannel(channel, dep.address, 4, GAS);
  const regRc = await regTx.wait();
  record.channel = channel; record.kind = 4; record.registerTx = regTx.hash;
  record.registerGas = regRc.gasUsed.toString();
  const [adapter, kind, enabled] = await shield.channels(channel);
  record.channelReadback = { adapter, kind: Number(kind), enabled };
  console.log("channel", channel, regTx.hash, record.channelReadback);
  save();

  // create a small BNB project so subscribe/exit legs are live
  const cp = {
    name: "OnlyShield Selftest", symbol: "OSST", meta: "ipfs://meta-cid",
    salt: ethers.keccak256(ethers.toUtf8Bytes("onlyshield-" + Date.now())),
    dexId: 0, quoteToken: ethers.ZeroAddress,
    targetQuote: ethers.parseEther("0.02"), minSubscribeQuote: 0n,
    duration: 0n, creatorOwnerId: 111n, creatorBlinding: 222n,
  };
  const createTx = await presale.createProject(cp, GAS);
  const createRc = await createTx.wait();
  const pid = await presale.projectCount();
  const proj = await presale.getProject(pid);
  const share = proj.shareToken;
  record.checks.createProject = { tx: createTx.hash, projectId: pid.toString(), shareToken: share };
  console.log("project", pid.toString(), "share", share, createTx.hash);
  save();

  const iface = presale.interface;
  const onlyShieldSel = iface.getError("OnlyShield").selector;
  async function expectOnlyShield(label, callPromise) {
    try {
      await callPromise;
      throw new Error(label + " did NOT revert");
    } catch (e) {
      const data = e.data || e.info?.error?.data || "";
      const ok = typeof data === "string" && data.startsWith(onlyShieldSel);
      console.log(label, "reverted, OnlyShield selector match:", ok, data.slice(0, 10));
      if (!ok) throw new Error(label + " reverted with unexpected data: " + data);
      record.checks[label] = { reverted: true, selector: onlyShieldSel };
    }
    save();
  }

  // 1) direct subscribe (non-shield) must revert OnlyShield
  await expectOnlyShield("directSubscribe",
    presale.swap.staticCall(ethers.ZeroAddress, share, ethers.parseEther("0.01"), 0, owner.address, "0x",
      { value: ethers.parseEther("0.01") }));
  // 2) direct exit leg
  await expectOnlyShield("directExit",
    presale.swap.staticCall(share, ethers.ZeroAddress, ethers.parseEther("0.01"), 0, owner.address, "0x"));
  // 3) direct redeem leg (flap token unknown yet; guard fires first)
  await expectOnlyShield("directRedeem",
    presale.swap.staticCall(ethers.ZeroAddress, share, 100000000000000n, 0, owner.address,
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "address", "uint256", "uint256", "uint8", "bytes32", "bytes32"],
        [pid, owner.address, ethers.parseEther("0.01"), 0, 27, ethers.ZeroHash, ethers.ZeroHash]),
      { value: 100000000000000n }));

  // 4) shield-caller subscribe via eth_call from = ShieldRouter
  const netIn = ethers.parseEther("0.0099"); // gross 0.01 net of router 1%
  const data = iface.encodeFunctionData("swap",
    [ethers.ZeroAddress, share, netIn, 0, SHIELD, "0x"]);
  const out = await provider.call({ from: SHIELD, to: dep.address, data, value: netIn });
  const shares = iface.decodeFunctionResult("swap", out)[0];
  console.log("shield eth_call subscribe shares", ethers.formatEther(shares));
  if (shares !== ethers.parseEther("0.00988")) throw new Error("unexpected shares " + shares);
  record.checks.shieldSubscribeEthCall = { netIn: ethers.formatEther(netIn), shares: ethers.formatEther(shares) };
  save();
  console.log("record", RECORD);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
