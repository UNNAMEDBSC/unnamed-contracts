// Deployment helpers for the generic BSC privacy trading app.
// BSC testnet (97) or local anvil only; mainnet is forbidden here.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");

function loadArtifact(rel) {
  const p = path.join(ROOT, "build", "forge-out", rel);
  if (!fs.existsSync(p)) throw new Error("missing artifact " + rel + " — run ./bin/forge build first");
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function linkBytecode(artifact, libraries) {
  let bytecode = artifact.bytecode.object;
  const refs = artifact.bytecode.linkReferences || {};
  for (const file of Object.values(refs)) {
    for (const [name, places] of Object.entries(file)) {
      const addr = libraries[name];
      if (!addr) throw new Error("missing library address for " + name);
      const addrHex = addr.toLowerCase().replace(/^0x/, "");
      for (const { start, length } of places) {
        const byteStart = start * 2 + 2;
        bytecode = bytecode.slice(0, byteStart) + addrHex.padStart(length * 2, "0") + bytecode.slice(byteStart + length * 2);
      }
    }
  }
  if (bytecode.includes("__$")) throw new Error("unlinked library placeholder remains");
  return bytecode;
}

async function deployContract(signer, artifact, libraries, args = [], overrides = {}) {
  const bytecode = linkBytecode(artifact, libraries);
  const factory = new ethers.ContractFactory(artifact.abi, bytecode, signer);
  const contract = await factory.deploy(...args, overrides);
  const receipt = await contract.deploymentTransaction().wait();
  if (receipt.status !== 1) throw new Error("deployment reverted");
  return {
    contract,
    address: await contract.getAddress(),
    gasUsed: receipt.gasUsed,
    txHash: receipt.hash,
    blockNumber: receipt.blockNumber,
  };
}

function contractAt(name, rel, address, signerOrProvider) {
  return new ethers.Contract(address, loadArtifact(rel).abi, signerOrProvider);
}

module.exports = { loadArtifact, linkBytecode, deployContract, contractAt };
