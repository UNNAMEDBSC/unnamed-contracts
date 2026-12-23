/** Submit UNNAMED BSC mainnet contracts to Sourcify (exact-match).
 * Per-contract stdJson uses only the sources recorded in the forge
 * artifact metadata, optimizer 200, evm cancun, solc 0.8.24 — matching
 * the deployed bytecode. BscScan display verification needs an
 * Etherscan/BscScan API key (none configured); Sourcify is separate. */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const record = JSON.parse(readFileSync(join(root, 'deployments.mainnet.json'), 'utf8'));
const A = record.addresses;
const chainId = 56;
const compilerVersion = 'v0.8.24+commit.e11b9ed9';

// name in record -> [artifact rel path, contract identifier]
const targets = [
  ['Poseidon2T4', 'Poseidon2.sol/Poseidon2T4.json', 'contracts/Poseidon2.sol:Poseidon2T4'],
  ['Poseidon2T8', 'Poseidon2.sol/Poseidon2T8.json', 'contracts/Poseidon2.sol:Poseidon2T8'],
  ['VerifierSpendMulti', 'VerifierSpendMulti.sol/VerifierSpendMulti.json', 'contracts/VerifierSpendMulti.sol:VerifierSpendMulti'],
  ['VerifierWithdrawMulti', 'VerifierWithdrawMulti.sol/VerifierWithdrawMulti.json', 'contracts/VerifierWithdrawMulti.sol:VerifierWithdrawMulti'],
  ['ShieldRouter', 'ShieldRouter.sol/ShieldRouter.json', 'contracts/ShieldRouter.sol:ShieldRouter'],
  ['AdapterPancakeV2', 'Adapters.sol/PancakeV2Adapter.json', 'contracts/Adapters.sol:PancakeV2Adapter'],
  ['AdapterFlapPortal', 'Adapters.sol/FlapPortalAdapter.json', 'contracts/Adapters.sol:FlapPortalAdapter'],
  ['AdapterMultiHop', 'Adapters.sol/MultiHopAdapter.json', 'contracts/Adapters.sol:MultiHopAdapter'],
];

const results = {};
for (const [name, artifactRel, identifier] of targets) {
  const address = A[name];
  const check = await fetch(`https://sourcify.dev/server/v2/contract/${chainId}/${address}`);
  if (check.ok) {
    const body = await check.json();
    console.log(name, address, 'already:', body.match, body.creationMatch, body.runtimeMatch);
    results[name] = { address, match: body.match, creationMatch: body.creationMatch, runtimeMatch: body.runtimeMatch, alreadyVerified: true };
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
  const res = await fetch(`https://sourcify.dev/server/v2/verify/${chainId}/${address}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stdJsonInput, compilerVersion, contractIdentifier: identifier }),
  });
  const body = await res.json().catch(() => ({}));
  console.log(name, address, 'submit', res.status, JSON.stringify(body).slice(0, 300));
  results[name] = { address, submitStatus: res.status, response: body };
  if (body.verificationId) {
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 4000));
      const job = await fetch(`https://sourcify.dev/server/v2/verify/${body.verificationId}`);
      const jb = await job.json().catch(() => ({}));
      console.log('  job', jb.isJobCompleted, jb.contract?.match || jb.error?.message || jb.error?.customCode || '');
      if (jb.isJobCompleted) { results[name].job = jb; break; }
    }
  }
}
record.sourcify = results;
writeFileSync(join(root, 'deployments.mainnet.json'), JSON.stringify(record, null, 2) + '\n');
console.log('record updated');
