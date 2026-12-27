/** Verify FlapPrivacyPresale on Sourcify (+ BscScan if BSCSCAN_API_KEY
 * env is set; key is never printed or written to the record).
 * stdJson from the forge artifact metadata: solc 0.8.24, optimizer
 * 200, evm cancun (artifact metadata value; foundry.toml says prague
 * but solc 0.8.24 caps at cancun). */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RECORD = join(root, process.env.RECORD || 'deployments.flap-presale-mainnet.json');
const record = JSON.parse(readFileSync(RECORD, 'utf8'));
const address = record.presale;
const chainId = 56;
const compilerVersion = 'v0.8.24+commit.e11b9ed9';
const identifier = 'contracts/FlapPresale.sol:FlapPrivacyPresale';

const artifact = JSON.parse(readFileSync(
  join(root, 'build/forge-out/FlapPresale.sol/FlapPrivacyPresale.json'), 'utf8'));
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
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata'] } },
  },
};
const encAddr = (a) => a.toLowerCase().replace('0x', '').padStart(64, '0');
const ctorArgs = [record.shield, record.portal, record.feeRecipient, record.pancakeRouter, record.wbnb]
  .map(encAddr).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Sourcify ---
const check = await fetch(`https://sourcify.dev/server/v2/contract/${chainId}/${address}`);
if (check.ok) {
  const body = await check.json();
  console.log('sourcify already:', body.match, body.creationMatch, body.runtimeMatch);
  record.sourcify = { match: body.match, creationMatch: body.creationMatch, runtimeMatch: body.runtimeMatch, alreadyVerified: true };
} else {
  const res = await fetch(`https://sourcify.dev/server/v2/verify/${chainId}/${address}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stdJsonInput, compilerVersion, contractIdentifier: identifier }),
  });
  const body = await res.json().catch(() => ({}));
  console.log('sourcify submit', res.status, JSON.stringify(body).slice(0, 300));
  record.sourcify = { submitStatus: res.status, verificationId: body.verificationId || null };
  if (body.verificationId) {
    for (let i = 0; i < 40; i++) {
      await sleep(4000);
      const job = await fetch(`https://sourcify.dev/server/v2/verify/${body.verificationId}`);
      const jb = await job.json().catch(() => ({}));
      console.log('  job', jb.isJobCompleted, jb.contract?.match || jb.error?.message || jb.error?.customCode || '');
      if (jb.isJobCompleted) {
        record.sourcify.job = {
          isJobCompleted: jb.isJobCompleted,
          contract: jb.contract || null,
          externalVerifications: jb.externalVerifications || null,
          error: jb.error || null,
        };
        break;
      }
    }
  }
}
writeFileSync(RECORD, JSON.stringify(record, null, 2) + '\n');

// --- BscScan (Etherscan v2) ---
const API = `https://api.etherscan.io/v2/api?chainid=${chainId}`;
const key = process.env.BSCSCAN_API_KEY;
async function apiGet(params) {
  const qs = new URLSearchParams({ ...(key ? { apikey: key } : {}), ...params });
  const res = await fetch(`${API}&${qs}`);
  return res.json().catch(() => ({}));
}
async function bscscanState() {
  const src = await apiGet({ module: 'contract', action: 'getsourcecode', address });
  const info = Array.isArray(src.result) ? src.result[0] : null;
  return { verified: !!(info && info.SourceCode), contractName: info?.ContractName || null, apiStatus: src.status, apiMessage: src.message };
}

let state = await bscscanState();
console.log('bscscan state:', JSON.stringify(state));
record.bscscan = { ...state };
if (!state.verified && key) {
  const body = new URLSearchParams({
    apikey: key,
    module: 'contract',
    action: 'verifysourcecode',
    contractaddress: address,
    sourceCode: JSON.stringify(stdJsonInput),
    codeformat: 'solidity-standard-json-input',
    contractname: identifier,
    compilerversion: compilerVersion,
    optimizationUsed: '1',
    runs: '200',
    constructorArguements: ctorArgs,
    evmversion: 'cancun',
    licenseType: '3',
  });
  const res = await fetch(API, { method: 'POST', body });
  const jb = await res.json().catch(() => ({}));
  console.log('bscscan submit', jb.status, jb.message, String(jb.result).slice(0, 120));
  record.bscscan.submit = { status: jb.status, message: jb.message, result: jb.result };
  if (jb.status === '1' && jb.result) {
    for (let i = 0; i < 30; i++) {
      await sleep(5000);
      const st = await apiGet({ module: 'contract', action: 'checkverifystatus', guid: jb.result });
      console.log('  check', st.status, String(st.result).slice(0, 120));
      record.bscscan.check = { status: st.status, result: st.result };
      if (st.result && !/pending/i.test(String(st.result))) break;
    }
  }
  state = await bscscanState();
  console.log('bscscan final:', JSON.stringify(state));
  record.bscscan = { ...record.bscscan, ...state, finalVerified: state.verified };
} else if (!state.verified && !key) {
  record.bscscan.note = 'BSCSCAN_API_KEY env not set; direct BscScan submission skipped';
  console.log('bscscan: no API key in env, direct submission skipped');
}
writeFileSync(RECORD, JSON.stringify(record, null, 2) + '\n');
console.log('record updated', RECORD);
