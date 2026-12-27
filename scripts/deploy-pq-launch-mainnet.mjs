// PQLaunchAuthorizer -> BSC mainnet (56). Curve = dividendV2 curve.
// Fail-closed until Hooke activates; plain createToken untouched.
// Keys never printed.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire('/home/hatch/workspace/privacy-meme-launchpad/flap-app/scripts/x.js');
const { ethers } = require('ethers');
const HERE = '/home/hatch/workspace/unnamed-own-launchpad/pq-launch-20261227';
const CURVE = '0x790AC79eEAC20Ba796f5D660261F895E47565a82';
const DEPLOY = '0x55340a4187456BAE03Eb1BF5e851845e04BBFDa6';
const RPC = process.env.BSC_MAINNET_RPC || 'https://bsc-dataseed.binance.org';
const provider = new ethers.JsonRpcProvider(RPC, 56, { staticNetwork: true });
if (BigInt(await provider.send('eth_chainId', [])) !== 56n) throw new Error('chain');
if (await provider.getCode(CURVE) === '0x') throw new Error('curve no code');
const bal = await provider.getBalance(DEPLOY);
console.log('deploy wallet', DEPLOY, 'balance', ethers.formatEther(bal), 'BNB');
console.log('curve code bytes', (await provider.getCode(CURVE)).length / 2 - 1);
console.log('precompile 0x71 code', await provider.getCode('0x0000000000000000000000000000000000000071'));

const txt = readFileSync(process.env.DEPLOYER_ENV_FILE || '.env.mainnet-deployer', 'utf8');
let key;
for (const k of txt.match(/0x[0-9a-fA-F]{64}/g) || [])
  if (new ethers.Wallet(k).address.toLowerCase() === DEPLOY.toLowerCase()) { key = k; break; }
if (!key) throw new Error('deploy key not found');
const wallet = new ethers.Wallet(key, provider);

const OUT = `${HERE}/mainnet-result.json`;
if (existsSync(OUT)) { console.log('already deployed', readFileSync(OUT, 'utf8')); process.exit(0); }

const art = JSON.parse(readFileSync(`${HERE}/build/forge-out/PQLaunchAuthorizer.sol/PQLaunchAuthorizer.json`, 'utf8'));
const factory = new ethers.ContractFactory(art.abi, art.bytecode.object, wallet);
const est = await provider.estimateGas(await factory.getDeployTransaction(CURVE, DEPLOY));
const fee = await provider.getFeeData();
console.log('deploy gas est', est.toString(), 'gasPrice', fee.gasPrice?.toString(),
  'cost BNB', ethers.formatEther(est * (fee.gasPrice ?? 0n)));
if (bal < est * (fee.gasPrice ?? 0n) * 2n) throw new Error('balance too low');

const auth = await factory.deploy(CURVE, DEPLOY);
const addr = await auth.getAddress();
const deployTx = auth.deploymentTransaction().hash;
console.log('authorizer', addr, 'deployTx', deployTx);
const rc = await auth.deploymentTransaction().wait();
if (rc.status !== 1) throw new Error('deploy reverted');
console.log('gasUsed', rc.gasUsed.toString(), 'block', rc.blockNumber);

// register official PQ key (existing local key, 0600)
const kp = JSON.parse(readFileSync(`${HERE}/pq-launch-key.json`, 'utf8'));
const keyHash = ethers.keccak256(ethers.getBytes(kp.publicKey.startsWith('0x') ? kp.publicKey : '0x' + kp.publicKey));
let officialTx = null;
if (!(await auth.officialKey(keyHash))) {
  const tx = await auth.setOfficialKey(keyHash, true);
  officialTx = tx.hash;
  const r2 = await tx.wait();
  if (r2.status !== 1) throw new Error('setOfficialKey reverted');
  console.log('officialKey set', keyHash, officialTx, 'gas', r2.gasUsed.toString());
}

// readbacks
console.log('curve()', await auth.curve(), 'owner()', await auth.owner(), 'paused()', await auth.paused());
console.log('officialKey', await auth.officialKey(keyHash));
console.log('verifyToken(UNN)', await auth.verifyToken('0x3bd96570693f73d3e19a14a42f1a0763d6787777'));
// fail-closed check: createTokenPQ must revert PQUnavailable pre-Hooke (staticCall)
let failClosed = false;
try {
  const extra = ethers.AbiCoder.defaultAbiCoder().encode(
    ['string','string','bytes32','uint256','uint256','address','uint256','string','string',
     'uint16','uint16','uint16','uint16','uint16','uint16','address','uint256','address','address'],
    ['X','X', ethers.ZeroHash, 1n, 1n, ethers.ZeroAddress, ethers.parseEther('4'), '', '',
     0,0,0,0,0,0, ethers.ZeroAddress, 0n, ethers.ZeroAddress, DEPLOY]);
  await auth.createTokenPQ.staticCall(extra, new Uint8Array(1952), new Uint8Array(3309),
    0n, Math.floor(Date.now()/1000) + 3600);
} catch (e) {
  failClosed = true;
  console.log('createTokenPQ pre-Hooke reverts:', (e.shortMessage || e.message).slice(0, 160), 'data', e.data);
}
const out = { chainId: 56, curve: CURVE, authorizer: addr, owner: DEPLOY,
  deployTx, deployBlock: rc.blockNumber, deployGas: rc.gasUsed.toString(),
  officialKeyHash: keyHash, officialTx, failClosedPreHooke: failClosed,
  balanceAfter: ethers.formatEther(await provider.getBalance(DEPLOY)),
  at: new Date().toISOString() };
writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
