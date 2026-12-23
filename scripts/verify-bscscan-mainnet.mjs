/** Submit UNNAMED BSC mainnet contracts to BscScan (Etherscan v2 API)
 * for display verification. API key via BSCSCAN_API_KEY env only.
 * Same stdJson inputs as verify-sourcify-mainnet.mjs. */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const record = JSON.parse(readFileSync(join(root, 'deployments.mainnet.json'), 'utf8'));
const A = record.addresses;
const chainId = 56;
const compilerVersion = 'v0.8.24+commit.e11b9ed9';
const API = `https://api.etherscan.io/v2/api?chainid=${chainId}`;
const key = process.env.BSCSCAN_API_KEY;
if (!key) { console.error('BSCSCAN_API_KEY env missing'); process.exit(1); }

const PANCAKE_V2_ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E';
const PANCAKE_V3_ROUTER = '0x1b81D678ffb9C0263b24A97847620C99d213eB14';
const FLAP_PORTAL = '0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0';
const OWNER = record.owner;

const encAddrs = (addrs) => addrs.map((a) => a.toLowerCase().replace('0x', '').padStart(64, '0')).join('');

// name -> [artifact rel, contractname, constructor args hex]
const targets = [
  ['Poseidon2T4', 'Poseidon2.sol/Poseidon2T4.json', 'contracts/Poseidon2.sol:Poseidon2T4', ''],
  ['Poseidon2T8', 'Poseidon2.sol/Poseidon2T8.json', 'contracts/Poseidon2.sol:Poseidon2T8', ''],
  ['VerifierSpendMulti', 'VerifierSpendMulti.sol/VerifierSpendMulti.json', 'contracts/VerifierSpendMulti.sol:VerifierSpendMulti', ''],
  ['VerifierWithdrawMulti', 'VerifierWithdrawMulti.sol/VerifierWithdrawMulti.json', 'contracts/VerifierWithdrawMulti.sol:VerifierWithdrawMulti', ''],
  ['ShieldRouter', 'ShieldRouter.sol/ShieldRouter.json', 'contracts/ShieldRouter.sol:ShieldRouter',
    encAddrs([A.VerifierSpendMulti, A.VerifierWithdrawMulti, OWNER, OWNER, OWNER])],
  ['AdapterPancakeV2', 'Adapters.sol/PancakeV2Adapter.json', 'contracts/Adapters.sol:PancakeV2Adapter', encAddrs([PANCAKE_V2_ROUTER])],
  ['AdapterFlapPortal', 'Adapters.sol/FlapPortalAdapter.json', 'contracts/Adapters.sol:FlapPortalAdapter', encAddrs([FLAP_PORTAL])],
  ['AdapterMultiHop', 'Adapters.sol/MultiHopAdapter.json', 'contracts/Adapters.sol:MultiHopAdapter',
    encAddrs([PANCAKE_V2_ROUTER, PANCAKE_V3_ROUTER, FLAP_PORTAL])],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiGet(params) {
  const qs = new URLSearchParams({ apikey: key, ...params });
  const res = await fetch(`${API}&${qs}`);
  return res.json().catch(() => ({}));
}

const results = {};
for (const [name, artifactRel, contractname, ctorArgs] of targets) {
  const address = A[name];
  // already verified?
  const src = await apiGet({ module: 'contract', action: 'getsourcecode', address });
  const info = Array.isArray(src.result) ? src.result[0] : null;
  if (info && info.SourceCode) {
    console.log(name, address, 'already verified on BscScan:', info.ContractName);
    results[name] = { address, status: 'already verified', contractName: info.ContractName };
    await sleep(400);
    continue;
  }
  const artifact = JSON.parse(readFileSync(join(root, 'build/forge-out', artifactRel), 'utf8'));
  const meta = typeof artifact.metadata === 'string' ? JSON.parse(artifact.metadata) : artifact.metadata;
  const sourcePaths = Object.keys(meta.sources);
  const stdJsonInput = {
    language: 'Solidity',
    sources: Object.fromEntries(sourcePaths.map((p) => [p,
      { content: readFileSync(join(root, p), 'utf8') }])),
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'cancun',
      metadata: { bytecodeHash: 'ipfs' },
      libraries: name === 'ShieldRouter'
        ? { 'contracts/Poseidon2.sol': { Poseidon2T4: A.Poseidon2T4, Poseidon2T8: A.Poseidon2T8 } }
        : {},
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata'] } },
    },
  };
  const body = new URLSearchParams({
    apikey: key,
    module: 'contract',
    action: 'verifysourcecode',
    contractaddress: address,
    sourceCode: JSON.stringify(stdJsonInput),
    codeformat: 'solidity-standard-json-input',
    contractname,
    compilerversion: compilerVersion,
    optimizationUsed: '1',
    runs: '200',
    constructorArguements: ctorArgs,
    evmversion: 'cancun',
    licenseType: '3',
  });
  const res = await fetch(API, { method: 'POST', body });
  const jb = await res.json().catch(() => ({}));
  console.log(name, address, 'submit', jb.status, jb.message, String(jb.result).slice(0, 120));
  results[name] = { address, submit: { status: jb.status, message: jb.message, result: jb.result } };
  if (jb.status === '1' && jb.result) {
    const guid = jb.result;
    for (let i = 0; i < 30; i++) {
      await sleep(5000);
      const st = await apiGet({ module: 'contract', action: 'checkverifystatus', guid });
      console.log('  ', name, 'check', st.status, String(st.result).slice(0, 120));
      results[name].check = { status: st.status, result: st.result };
      if (st.result && !/pending/i.test(String(st.result))) break;
    }
  }
  await sleep(600);
}

// final readback
for (const [name] of targets) {
  const address = A[name];
  const src = await apiGet({ module: 'contract', action: 'getsourcecode', address });
  const info = Array.isArray(src.result) ? src.result[0] : null;
  const verified = !!(info && info.SourceCode);
  console.log('FINAL', name, address, verified ? `verified (${info.ContractName}, ${info.CompilerVersion})` : 'NOT verified');
  results[name].finalVerified = verified;
  if (verified) results[name].contractName = info.ContractName;
  await sleep(400);
}
record.bscscan = results;
writeFileSync(join(root, 'deployments.mainnet.json'), JSON.stringify(record, null, 2) + '\n');
console.log('record updated');
