// UNNAMED custodial TG mode: per-user deposit address ->
// auto-sweep into ShieldRouter privacy pool -> note secrets encrypted
// at rest on the server (AES-256-GCM) -> buy/sell/withdraw inside bot.
// CUSTODY WARNING: server holds note secrets + deposit keys. If the
// server/master key is compromised, all custodied funds can be taken.
// This is the GMGN-style convenience tradeoff, disclosed to users.
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const N = require("../note-multi");
const P = require("../poseidon2");
const { RiskScreen } = require("./risk");

const ABI = [
  "function deposit(uint256 ownerId, uint256 blinding) payable returns (uint256)",
  "function trade(uint256[16] proof, uint256[10] publicSignals, address token, uint256 minAmountOut, uint256 outOwnerId, uint256 outBlinding, bytes extraData) returns (uint256)",
  "function withdraw(uint256[16] proof, uint256[6] publicSignals, address token, address recipient, uint256 amountW)",
  "function nextIndex() view returns (uint256)",
  "function currentRoot() view returns (uint256)",
  "function channels(uint256) view returns (address,uint8,bool)",
  "event Deposit(uint256 indexed index, uint256 commitment, uint256 amount, address indexed depositor)",
  "event NoteMinted(uint256 indexed index, uint256 commitment)",
  "event Trade(uint256 indexed channelId, address indexed token, bool isBuy, uint256 amountX, uint256 amountY, uint256 fee)",
  "event Withdraw(address indexed recipient, uint256 amountW, uint256 fee)",
];
const ERC20 = ["function symbol() view returns (string)", "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)"];
const PANCAKE_V2_ROUTER_ABI = [
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)"];
const PANCAKE_V3_ROUTER_ABI = [
  "function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160)) payable returns (uint256)",
  "function unwrapWETH9(uint256,address) payable",
  "function multicall(bytes[]) payable returns (bytes[])"];
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const MULTICALL3_ABI = [
  "function aggregate3((address,bool,bytes)[]) view returns ((bool,bytes)[])",
  "function getEthBalance(address) view returns (uint256)"];
// Custodial token deposits (2026-12-24, user order): tokens sent to the
// deposit address are scanned, ledger-credited, and can be sold
// publicly on Pancake (proceeds sweep into the privacy pool) or
// withdrawn to any address. This leg is custodial and public on-chain
// -- NOT privacy -- and the bot copy says so. Whitelist = UNN + the
// verified majors; any other token must be registered first
// (/tokendeposit) so scanning stays bounded and fake same-name
// contracts are never auto-credited under a trusted symbol.
const TOKEN_DEPOSIT_WHITELIST = [
  { symbol: "UNN", address: "0x3bd96570693f73d3e19a14a42f1a0763d6787777" },
  { symbol: "ETH", address: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8" },
  { symbol: "BTCB", address: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c" },
  { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955" },
  { symbol: "USDC", address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d" },
  { symbol: "XRP", address: "0x1D2F0da169ceB9fC7B3144628dB156f3F6c60dBE" },
  { symbol: "DOGE", address: "0xbA2aE424d960c26247Dd6c32edC70B295c744C43" },
  { symbol: "ADA", address: "0x3EE2200Efb3400fAbB9AacF31297cBdD1d435D47" },
  { symbol: "LINK", address: "0xF8A0BF9cF54Bb92F17374d9e9A321E6a111a51bD" },
  { symbol: "LTC", address: "0x4338665CBB7B2485A8855A139b75D5e34AB0DB94" },
  { symbol: "DOT", address: "0x7083609FCE4D1D8DC0C979AAB8C869EA2C873402" },
  { symbol: "TRX", address: "0xce7de646e7208a4ef112cb6ed5038fa6cc6b12e3" },
  { symbol: "TON", address: "0x76a797a59ba2c17726896976b7b3747bfd1d220f" },
  { symbol: "SHIB", address: "0x2859e4544c4bb03966803b044a93563bd2d0dd4d" },
  { symbol: "DAI", address: "0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3" },
  { symbol: "SOL", address: "0x570a5d26f7765ecb712c0924e4de545b89fd43df" },
  { symbol: "AVAX", address: "0x1CE0c2827e2eF14D5C4f29a091d735A204794041" },
];
const ROUTER_ABI = ["function getAmountsOut(uint256,address[]) view returns (uint256[])"];
const FLAP_ABI = ["function quoteExactInput((address,address,uint256)) view returns (uint256)",
  "function swapExactInput((address,address,uint256,uint256,bytes)) payable returns (uint256)"];
const QUOTER_ABI = ["function quoteExactInputSingle((address,address,uint256,uint24,uint160)) returns (uint256,uint160,uint32,uint256)"];
const V3_FEE_TIERS = [100, 500, 2500, 10000];
// flap quote assets (59 enabled mainnet, verified 2026-12-22; oOPENAI
// disabled, excluded). Stock/stable-paired coins that are not flap
// coins (e.g. four.meme 蚁巢/ANTB) reveal no quote token via flapState,
// so multi-hop discovery probes V2 pairs / V3 pools against this list.
const STOCK_QUOTES = [
  ["USDC", "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d"],
  ["U", "0xcE24439F2D9C6a2289F741120FE202248B666666"],
  ["ZEC", "0x1Ba42e5193dfA8B03D15dd1B86a3113bbBEF8Eeb"],
  ["NEAR", "0x1Fa4a73a3F0133f0025378af00236f3aBDEE5D63"],
  ["USD1", "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d"],
  ["UUSD", "0x61a10E8556BEd032eA176330e7F17D6a12a10000"],
  ["MYX", "0xD82544bf0dfe8385eF8FA34D67e6e4940CC63e16"],
  ["BTCB", "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c"],
  ["SOL", "0x570A5D26f7765Ecb712C0924E4De545B89fD43dF"],
  ["ETH", "0x2170Ed0880ac9A755fd29B2688956BD959F933F8"],
  ["FQI", "0xf9973eb58045DA17066Bc8fC4807602852547777"],
  ["FMUSK", "0xFE1049935C793a8ba171EA5f2E2c5562Bed07777"],
  ["pPOLY", "0x1D80392D12CAAaF9E333Bb0bb7f021eaCf297Fe6"],
  ["xKLSH", "0xE0cbb7FFc0883810569d84d78f02bbcB747cFe43"],
  ["SPCXB", "0xbe9D156892E55e7154BcD3cB0FEA677F9D3103E1"],
  ["SKHYB", "0xCA750eF65f295BBECd685Abf54e82CAf297BDB61"],
  ["SPYB", "0x7138b48df7D98D7e3cc221BfE7192D0a178182D8"],
  ["XAUT", "0x21cAef8A43163Eea865baeE23b9C2E327696A3bf"],
  ["QQQB", "0x205812CdBed920aFf76C6580abD681a46D11efc7"],
  ["NVDAB", "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436"],
  ["AAPLB", "0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A"],
  ["TSLAB", "0x5b1910eAaD6450E50f816082Aa078C41F10C292f"],
  ["EWYB", "0xBE82F76637DBA2C114C41Df856c2C51e522E2Cb8"],
  ["TENCENTB", "0x05296f8EdE17A56fF900213B5A973f280f94a599"],
  ["MINIMAXB", "0xE5f1aC04227347Fb57542E627C117c1E61b787Ea"],
  ["ZHIPUB", "0xf4cB91B103F688Bac64A97C9EB78253Ac20B93A9"],
  ["ANTB", "0x38Dd26788Cf2d901E3aBf04efE3007d459d0Fc53"],
  ["BRKBB", "0xD42890342929F9Ee362a8dE900B638BC10095346"],
  ["wBANKCx", "0xdd5126d49B4C1e075C5b4249e289F1A00Cc0A285"],
  ["wXIAOx", "0x076CF393E701839FC7a5832D2c68AaFA235682AE"],
  ["wTCENTx", "0x41333Df9E7639188BBfca5522dC4844398Af9f9E"],
  ["wPOPMTx", "0x4Ebf5Fd25B02022AfaD96E2fA25dA54A246FDEd0"],
  ["AGPUB", "0xa455ae0f04a2b86eee47adCA98985E61D14CbEfb"],
  ["CYPHB", "0x0393c28065C54E48b45BDB05eFf5C401cF891DA1"],
  ["AMCB", "0x96e7d606e229448eF817A7f35fd7394C3E15d00C"],
  ["aWDH", "0x6458D4844ccaaD06dbf566D1df93D8815f89D9b0"],
  ["MSFTB", "0x80106cb3EAD06659A5ad19DF39D9b4733863B9b0"],
  ["GOOGLB", "0x3F53De71c126BdaBAe20f9cD64848d317f6C3238"],
  ["HOODB", "0xA394dCEa3fd3847fD793afBFd163E2e3858B7c65"],
  ["BABAB", "0x4eF9d3062c7F6ebA4AAE4990c5036598C6eff4ec"],
  ["GMEB", "0x46cEeFDa28Dd7207059ed19B0acdc026955bb15C"],
  ["NFLXB", "0xD6829Ea836b6FA224d099D40E54B31262f874631"],
  ["MSTRB", "0xE87afb3076AeB0f9B14E368DE8145ae6a2826A14"],
  ["DJTB", "0xF2ec508422174Ee564de98187db9359D318AFB6b"],
  ["SOXSB", "0xE28Cd11C99AF2df76bb8aDA4Cd0ef3904378280F"],
  ["SOXLB", "0xd97d097a89113fa59b76c572E5b2Eb647E8eefaf"],
  ["MRNAB", "0x5fd86da9B05abE396fe9d02a4A213A7c00556503"],
  ["FLNCB", "0x4af1D41cd9dD950dcA43984b43aaA2A8702714Ac"],
  ["SQQQB", "0x25e572B466D152604D9E6C3e53B432B978825342"],
  ["BNCB", "0x4902C5ebc598265Ed2212b559B042De8a5Eeec3f"],
  ["FXIon", "0x9b8E987e6fEc8Cf1380C4dcA7071e2C7853AEEA1"],
  ["BMNRB", "0x3548Da95a9eFFE481e8604664d75e95821e557F5"],
  ["BILIon", "0x91fc7371d6dE682A1e8CFcB4EB7dA693312A03a4"],
  ["SGOVon", "0xc008c5F579ec1450F20099c39F587547e27c7523"],
  ["TLTon", "0xf69e40069aC227C11459E3f4e8a446b3401616b6"],
  ["EWJB", "0x26E32dAb9F844d7256Db4195b3a43750272A51E9"],
  ["EWTB", "0x24824404bB9577697D11A07a5d88341191dE6578"],
];
const V2_FACTORY = "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73";
const V3_FACTORY = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865";
const FACTORY_ABI = [
  "function getPair(address,address) view returns (address)",
  "function getPool(address,address,uint24) view returns (address)"];

// UNNAMED privacy curve (launchpad channel 10): quoteBuy input is net
// BNB after the ShieldRouter 1% (enters curve in full), output net of
// buy tax; quoteSell output is gross BNB before the router 1%.
const CURVE_ABI = [
  "function getCurve(address) view returns (tuple(bool,address,uint256,bool,uint256,uint256,uint256,uint256,address,uint256,uint256,address,uint256,uint256,address,uint16,uint16,uint16,uint16,uint16,uint16,address,uint256,address))",
  "function quoteBuy(address,uint256) view returns (uint256)",
  "function quoteSell(address,uint256) view returns (uint256)",
];

// Network selected by env NETWORK=mainnet|testnet (default testnet).
// Mainnet: ShieldRouter deployed 2026-12-20, no mock pool.
const NET = (process.env.NETWORK || "testnet").toLowerCase() === "mainnet"
  ? {
      rpc: "https://bsc-dataseed.bnbchain.org",
      chainId: 56,
      router: "0x26C032BDa064b5a96b21bd3dB29266119adFB253",
      deployBlock: 140385000,
      wbnb: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
      mockToken: "",
      mockRouter: "",
      pancakeRouter: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
      flapPortal: "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0",
      // Multi-hop channel 4 (non-BNB-paired / coin-stock memes):
      usdt: "0x55d398326f99059fF775485246999027B3197955",
      v3Quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
      launchCurve: "0x790AC79eEAC20Ba796f5D660261F895E47565a82", // channel 10
    }
  : {
      rpc: "https://bsc-prebsc-dataseed.bnbchain.org",
      chainId: 97,
      router: require("../../deployments.testnet.json").addresses.ShieldRouter,
      deployBlock: 149430000,
      wbnb: "0xae13d989dac2f0debff460ac112a837c89baa7cd",
      mockToken: "0x0Bd65B560c5616f302635a4868FfceF3657f4848",
      mockRouter: "0xf5E8d5b01c747a4029e9937E7aE4Bb79aC7d1fe2",
      pancakeRouter: "0xD99D1c33F9fC3444f8101754aBC46c52416550D1",
      flapPortal: "0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9",
    };
const DEFAULTS = {
  ...NET,
  rpc: process.env.CUSTODY_RPC_URL || NET.rpc,
  flapPortal: process.env.FLAP_PORTAL || NET.flapPortal,
  minDepositWei: ethers.parseEther("0.0001"), // user: no deposit limit
  // Sweep gas is paid by the relayer, never deducted from the deposit:
  // the relayer tops up the deposit address, the full deposit amount is
  // credited, and leftover top-up stays as that user's gas float.
  sweepGasLimit: 1200000n, // deposit() measured ~1.03M gas on testnet (Poseidon insert)
  // Trade/withdraw limits come from RiskScreen env config (defaults
  // 0.5 BNB single buy / 0.5 BNB daily withdraw); deposits uncapped.
  confirmTtlMs: 5 * 60 * 1000,
  // Referral rebate: 20% of protocol income (the 1% trade fee) goes to
  // the trader's inviter = 0.2% of trade volume, funded from the 40%
  // operations share (effective split 50 buyback / 10 relayer /
  // 20 operations / 20 referral; on-chain buckets stay 50/10/40 and
  // the rebate is an off-chain custody ledger paid out of operations).
  referralRateBps: Number(process.env.REFERRAL_RATE_BPS || 2000),
  // No minimum claim (user 2026-12-21): any positive rebate balance is
  // claimable; only a zero balance is rejected. Kept as a config field
  // (default/env 0) so referralInfo can report minClaimWei=0.
  // Claim gas is paid by the relayer wallet, never deducted from rebate.
  referralMinClaimWei: BigInt(process.env.REFERRAL_MIN_CLAIM_WEI || "0"),
  // Anti-spam: at least 60s between claims by the same user. The last
  // claim time is persisted on the user record (refLastClaimAt in
  // custody-db.json via save()) so the cooldown survives restarts.
  // This matters more with no minimum: every claim costs the relayer
  // a deposit transaction.
  referralClaimCooldownMs: Number(process.env.REFERRAL_CLAIM_COOLDOWN_MS || 60000),
  // Early-bird tiers (user 2026-12-21): first 100 inviters claim with
  // no holding requirement, forever. From #101, claiming requires
  // holding UNN inside the privacy pool (shielded notes, checked
  // server-side; no external wallet linking). Accrual is never gated
  // -- rebate keeps accruing, only the claim waits for the holding.
  // Hold amount is a placeholder default pending user's number.
  referralEarlySlots: Number(process.env.REFERRAL_EARLY_SLOTS || 100),
  referralHoldToken: (process.env.REFERRAL_HOLD_TOKEN ||
    "0x3bd96570693f73d3e19a14a42f1a0763d6787777").toLowerCase(),
  referralHoldMinWei: BigInt(process.env.REFERRAL_HOLD_MIN_WEI ||
    ethers.parseEther("100000").toString()), // 100,000 UNN
  // Official promo link (?start=official50, user 2026-12-23): first
  // 100 binders, 50% of the 1% trade fee self-rebated for 30 days
  // from binding (effective 0.5%). One bind per account, only before
  // the first trade (old/traded accounts cannot farm it). During the
  // promo window the self-rebate replaces inviter accrual (no stack).
  promoSlots: Number(process.env.PROMO_SLOTS || 100),
  promoRateBps: Number(process.env.PROMO_RATE_BPS || 5000),
  promoDays: Number(process.env.PROMO_DAYS || 30),
  // Custodial token-deposit sell fee: same 1% as pool trades, taken
  // from BNB proceeds to the deploy/ops wallet. Withdrawals free.
  tokenFeeRecipient: process.env.TOKEN_FEE_RECIPIENT ||
    "0x55340a4187456BAE03Eb1BF5e851845e04BBFDa6",
  pancakeV3Router: "0x1b81D678ffb9C685a9dE4B768f02229B947FAf24",
};

function loadMasterKey(env, dir) {
  if (env.CUSTODY_MASTER_KEY) {
    const k = Buffer.from(env.CUSTODY_MASTER_KEY, "hex");
    if (k.length !== 32) throw new Error("CUSTODY_MASTER_KEY must be 32 bytes hex");
    return k;
  }
  const f = path.join(dir, "custody-master.key");
  if (fs.existsSync(f)) return Buffer.from(fs.readFileSync(f, "utf8").trim(), "hex");
  const k = crypto.randomBytes(32);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f, k.toString("hex"), { mode: 0o600 });
  console.warn("[custody] generated local master key file (testnet only):", f);
  return k;
}

class Vault {
  constructor(key) { this.key = key; }
  enc(obj) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
    return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
  }
  dec(rec) {
    const d = crypto.createDecipheriv("aes-256-gcm", this.key, Buffer.from(rec.iv, "base64"));
    d.setAuthTag(Buffer.from(rec.tag, "base64"));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(rec.ct, "base64")), d.final()]).toString("utf8"));
  }
}

// Map raw chain/RPC errors to plain language for users. Original error
// is logged server-side; users never see revert data / calldata dumps.
function humanError(e, what = "交易") {
  const m = String((e && (e.shortMessage || e.message)) || e || "");
  if (/[\u4e00-\u9fff]/.test(m) && m.length < 200) return e; // already plain Chinese
  console.error(`[custody] ${what} raw error:`, m.slice(0, 500));
  let msg;
  if (/SlippageExceeded|INSUFFICIENT_OUTPUT|insufficient output/i.test(m))
    msg = `${what}没成功：价格变动太大，到手会比预估少很多，已自动取消。你的钱没扣，稍后再试或减小金额。`;
  else if (/Cannot convert|proof calldata|rapidsnark|witness/i.test(m))
    msg = `${what}没成功：隐私证明生成出错，已自动取消。你的钱没扣，稍后再试一次；一直失败把币的合约地址发给运营。`;
  else if (/insufficient funds/i.test(m))
    msg = `${what}没成功：中继钱包 gas 不足，已通知运营补充。你的钱没扣，稍后再试。`;
  else if (/confirmation unknown|TX_UNKNOWN/i.test(m))
    msg = `${what}结果未知：交易可能已上链。先发 /positions 核对余额和持仓，确认没成交再重新下单，千万别重复点。`;
  else if (/timeout|timed out|ETIMEDOUT|ECONNRESET|fetch failed|network|502|503|504/i.test(m))
    msg = `${what}没确认成功：网络繁忙。先发 /positions 看余额，确认没成交再重新下单，别重复点。`;
  else if (/nonce|replacement transaction|already known/i.test(m))
    msg = `${what}没成功：上一笔还在排队。等半分钟发 /positions 看结果，再决定要不要重新下单。`;
  else if (/revert|CALL_EXCEPTION|require\(false\)|execution reverted/i.test(m))
    msg = `${what}没成功：链上拒绝了这笔（可能是币的税费/限购规则，或池子流动性不够）。你的钱没扣，换小一点金额或稍后再试。`;
  else
    msg = `${what}没确认成功，结果未知。先发 /positions 核对余额，确认没成交再重新下单，别重复点。`;
  return new Error(msg);
}

class Custody {
  constructor(opts = {}) {
    this.cfg = { ...DEFAULTS, ...opts };
    this.dir = opts.dir || path.join(__dirname, "data");
    fs.mkdirSync(this.dir, { recursive: true });
    this.risk = new RiskScreen({ dir: this.dir, onAlert: opts.onRiskAlert });
    this.cfg.maxTradeWei = this.risk.limits.maxTradeWei;
    this.cfg.dailyWithdrawCapWei = this.risk.limits.dailyWithdrawCapWei;
    this.vault = new Vault(loadMasterKey(process.env, this.dir));
    this.dbFile = path.join(this.dir, "custody-db.json");
    this.db = fs.existsSync(this.dbFile)
      ? JSON.parse(fs.readFileSync(this.dbFile, "utf8"))
      : { users: {}, pending: {} };
    // RPC requests MUST time out: a hung fetch (seen 2026-12-20, a trade
    // chunk stuck in tx.wait() for 3h) otherwise blocks that user's
    // whole queue forever — including deposit sweeps, so a 0.15 BNB
    // deposit sat on the deposit address with no notification.
    const rpcReq = new ethers.FetchRequest(this.cfg.rpc);
    rpcReq.timeout = 12000;
    this.provider = new ethers.JsonRpcProvider(rpcReq, this.cfg.chainId, { staticNetwork: true });
    // ethers defaults to 4s block polling, which alone made every
    // broadcast+confirm take ~4.4s on a 0.75s-block chain.
    this.provider.pollingInterval = 800;
    // Read-only fallback for receipt/log checks when the primary public
    // RPC rate-limits or drops a tx from its mempool view (2026-12-21:
    // multi-chunk sells lost 3/4 then 2/4 chunks to dropped txs and a
    // 90s+30s waitReceipt timeout before the user heard anything).
    const fbUrl = process.env.CUSTODY_RPC_FALLBACK ||
      (this.cfg.chainId === 56 ? "https://bsc.drpc.org" : "");
    this.fallbackProvider = null;
    if (fbUrl && fbUrl !== this.cfg.rpc) {
      const fbReq = new ethers.FetchRequest(fbUrl);
      fbReq.timeout = 8000;
      this.fallbackProvider = new ethers.JsonRpcProvider(fbReq, this.cfg.chainId, { staticNetwork: true });
      this.fallbackProvider.pollingInterval = 800;
    }
    // Archive log providers (historical eth_getLogs, <=100-block
    // chunks): primary 48.club only serves latest ~250 blocks and
    // publicnode wants a paid token for archive, so after an outage
    // longer than the primary window leaf sync could never catch up.
    this.archiveProviders = (process.env.CUSTODY_RPC_ARCHIVE ||
      (this.cfg.chainId === 56
        ? "https://bsc.drpc.org,https://bsc-mainnet.gateway.tatum.io" : ""))
      .split(",").map((x) => x.trim()).filter(Boolean)
      .map((u) => { const r = new ethers.FetchRequest(u); r.timeout = 10000;
        return new ethers.JsonRpcProvider(r, this.cfg.chainId, { staticNetwork: true }); });
    this._metaCache = new Map(); // token -> {symbol, decimals}
    this._lastSyncAt = 0;
    if (!opts.relayerKey) throw new Error("relayerKey required (env RELAYER_PRIVATE_KEY)");
    this.relayer = new ethers.Wallet(opts.relayerKey, this.provider);
    this.shield = new ethers.Contract(this.cfg.router, ABI, this.relayer);
    this.tree = null;
    // Parallel queues: writes serialize per user only (note planning /
    // settlement for one user), different users run in parallel. The
    // single relayer wallet is protected by a broadcast lock held only
    // while a tx is being sent (nonce fetch + send), never during
    // tx.wait() or proving — one user's withdraw proof or a slow
    // confirmation no longer blocks everyone else's buy. Proofs stay
    // valid across intervening trades (64-deep root history on-chain),
    // and note reservations prevent double-spending the same note.
    this.userQueues = new Map();
    this._broadcastLock = Promise.resolve();
    this._nextNonce = null; // local nonce counter (see broadcast)
    // Realtime deposit UX: fired as soon as a deposit is seen on the
    // deposit address (before sweep txs confirm), deduped per amount.
    this.onDepositDetected = opts.onDepositDetected || null;
    this.onReferralEarned = opts.onReferralEarned || null;
    this.onTokenDeposit = opts.onTokenDeposit || null;
    this._detectedSeen = new Map();
    this._sweepInFlight = new Set(); // dedupe queued sweeps per user
    // Route cache: token+side -> best route found by the last full
    // scan. Within the TTL a trade re-quotes only that route (1 call
    // instead of the multi-hop candidate scan), so the confirm card
    // shows sooner and pre-proving starts earlier. Expired/failed
    // cache falls back to the full scan.
    this.routeCache = new Map();
    this.routeCacheTtlMs = 180 * 1000; // route path is stable; price is re-quoted fresh
    // Warm circuit artifacts into the OS page cache + load snarkjs now,
    // so the first pre-prove does not pay cold disk/module load.
    try {
      require("snarkjs");
      for (const c of Object.values(N.CIRCUITS))
        for (const f of [c.wasm, c.zkey]) fs.readFile(f, () => {});
    } catch {}
    // Incremental tree sync: leaves + last scanned block persisted, so a
    // trade only scans blocks since the previous sync (was: full rescan
    // from deployBlock twice per trade, growing with chain height).
    this.treeCacheFile = path.join(this.dir, "tree-cache.json");
    this.leaves = [];
    this.lastScannedBlock = null;
    this._syncPromise = null;
    try {
      const c = JSON.parse(fs.readFileSync(this.treeCacheFile, "utf8"));
      if (c.router === this.cfg.router && Array.isArray(c.leaves)) {
        this.leaves = c.leaves.map(BigInt);
        this.lastScannedBlock = c.lastScannedBlock;
        this.tree = new N.MerkleTree(this.leaves);
      }
    } catch {}
    // Pre-generated proofs live in memory only; reservations from a
    // previous process are stale (confirm falls back to re-proving).
    this.prepared = new Map();
    let cleared = false;
    for (const u of Object.values(this.db.users))
      for (const n of u.notes) if (n.reservedBy) { delete n.reservedBy; cleared = true; }
    if (cleared) this.save();
    this.backfillReferralSlots();
  }
  save() {
    const tmp = this.dbFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.db), { mode: 0o600 });
    fs.renameSync(tmp, this.dbFile);
  }
  // Serialize per user; other users proceed in parallel.
  enqueueUser(chatId, fn) {
    const key = String(chatId);
    const prev = this.userQueues.get(key) || Promise.resolve();
    const run = prev.then(() => fn(), () => fn());
    this.userQueues.set(key, run.catch(() => {}));
    return run;
  }
  // Broadcast one relayer tx: lock only around send (ethers fetches the
  // pending nonce at send time, so the next sender sees this tx), then
  // release while the caller waits for confirmation in parallel. The
  // custody and relayer processes share one relayer wallet, so a
  // cross-process nonce race can still occur in a narrow window;
  // retry those with a fresh nonce fetch instead of failing the trade.
  broadcast(sendFn) {
    const attempt = async () => {
      for (let i = 0; ; i++) {
        const t0 = Date.now();
        try {
          // Local nonce counter: the RPC's pending count lags behind
          // just-broadcast txs (2026-12-23: 3 chunks all got nonce 130,
          // 2 dropped, 40s lost). Assign nonces ourselves under the
          // broadcast lock; resync from chain only on nonce errors.
          if (this._nextNonce == null)
            this._nextNonce = await this.provider.getTransactionCount(this.relayer.address, "pending");
          const nonce = this._nextNonce;
          const tx = await sendFn(nonce);
          this._nextNonce = nonce + 1;
          console.log(`[custody] broadcast nonce=${tx.nonce} ${Date.now() - t0}ms tx=${tx.hash}`);
          return tx;
        } catch (e) {
          const m = String((e && (e.shortMessage || e.message)) || e) +
            " " + String((e && e.info && e.info.error && e.info.error.message) || "");
          const nonceRace = /nonce|already known|already imported|known transaction|replacement transaction|transaction underpriced|txpool/i.test(m) &&
            !/revert|slippage|insufficient output/i.test(m);
          if (i >= 4 || !nonceRace) throw e;
          this._nextNonce = null; // resync (cross-process sender)
          console.warn("[custody] broadcast nonce race, retry", i + 1, m.slice(0, 160));
          await new Promise((r) => setTimeout(r, 800 * (i + 1)));
        }
      }
    };
    const run = this._broadcastLock.then(attempt, attempt);
    this._broadcastLock = run.catch(() => {});
    return run;
  }
  // Wait for a receipt with a hard bound. On timeout, reconcile by hash:
  // receipt found -> return it; tx unknown to the chain -> dropped,
  // safe to roll back; tx known but unmined -> TX_UNKNOWN, caller must
  // keep the pending notes (they may still land) instead of deleting
  // them, but must not block the user queue any longer.
  async waitReceipt(tx, timeoutMs = 35000) {
    // Poll the receipt directly every 700ms (BSC blocks ~0.75s) instead
    // of tx.wait(), whose 4s default polling dominated confirm time.
    // Hard bound: a dropped tx must surface in ~35s, not 90s+30s, so
    // the caller can retry the chunk / answer the user. On timeout,
    // reconcile on primary + fallback: receipt -> return it; tx known
    // but unmined -> TX_UNKNOWN (keep pending notes); tx unknown on
    // both -> dropped, safe to retry the same proof (nullifier unused).
    const deadline = Date.now() + timeoutMs;
    let tick = 0;
    while (Date.now() < deadline) {
      const r = await this.provider.getTransactionReceipt(tx.hash).catch(() => null);
      if (r) return r;
      if (this.fallbackProvider && (++tick % 4 === 0)) {
        const rf = await this.fallbackProvider.getTransactionReceipt(tx.hash).catch(() => null);
        if (rf) return rf;
      }
      await new Promise((res) => setTimeout(res, 700));
    }
    for (const prov of [this.provider, this.fallbackProvider].filter(Boolean)) {
      const r = await prov.getTransactionReceipt(tx.hash).catch(() => null);
      if (r) return r;
    }
    let known = null;
    for (const prov of [this.provider, this.fallbackProvider].filter(Boolean)) {
      known = await prov.getTransaction(tx.hash).catch(() => null);
      if (known) break;
    }
    if (!known) throw new Error("transaction dropped before mining: " + tx.hash);
    const err = new Error("transaction confirmation unknown, check positions: " + tx.hash);
    err.code = "TX_UNKNOWN"; err.txHash = tx.hash;
    throw err;
  }

  // ---- users / deposit addresses ----
  user(chatId) {
    let u = this.db.users[chatId];
    if (!u) {
      const w = ethers.Wallet.createRandom();
      u = { chatId, depositAddress: w.address, keyEnc: this.vault.enc({ pk: w.privateKey }),
            notes: [], createdAt: Date.now(), withdrawDay: "", withdrawnToday: "0" };
      this.db.users[chatId] = u; this.save();
    }
    return u;
  }
  makeRec(note, extra={}) {
    return { token: note.token || null, amount: note.amount.toString(),
             index: note.index ?? null, spent: false, pendingDeposit: true,
             secretEnc: this.vault.enc(N.serializeNote(note)), ...extra };
  }
  noteOf(rec) { const n = N.deserializeNote(this.vault.dec(rec.secretEnc)); n.index = rec.index; n.amount = BigInt(rec.amount); n.token = rec.token; return n; }
  depositWallet(u) {
    return new ethers.Wallet(this.vault.dec(u.keyEnc).pk, this.provider);
  }
  // Per-user daily risk counters (reset on UTC day change).
  riskCounters(u) {
    const today = new Date().toISOString().slice(0, 10);
    if (u.riskDay !== today) {
      u.riskDay = today;
      u.depositCountToday = 0; u.depositedTodayWei = "0";
      u.tradeCountToday = 0; u.withdrawCountToday = 0;
    }
    return u;
  }
  balances(u) {
    let bnb = 0n; const tokens = {};
    for (const n of u.notes) {
      // Pending (unsettled) notes are not spendable and may never land;
      // counting them inflates the displayed balance.
      if (n.spent || n.pendingDeposit) continue;
      if (!n.token) bnb += BigInt(n.amount);
      else tokens[n.token] = (tokens[n.token] || 0n) + BigInt(n.amount);
    }
    return { bnb, tokens };
  }
  // ---- PnL cost basis (2026-12-23, user: positions/sell receipt
  // must show profit/loss) ----
  // Weighted-average cost per token in the custody ledger:
  // u.costBasis[token] = { amount: raw token units bought via bot,
  // costWei: BNB spent incl. 1% fee }. Buys add, sells consume
  // pro-rata and realize PnL vs BNB actually received. Holdings from
  // before this ledger (or imported) have no/partial basis: reported
  // as cost-unknown, never invented.
  costBasisOf(u, token) {
    const b = (u.costBasis || {})[token.toLowerCase()];
    if (!b) return { amount: 0n, costWei: 0n };
    return { amount: BigInt(b.amount || "0"), costWei: BigInt(b.costWei || "0") };
  }
  recordTradePnl(u, token, isBuy, amountXDone, amountY) {
    u.costBasis = u.costBasis || {};
    const key = token.toLowerCase();
    const b = this.costBasisOf(u, token);
    if (isBuy) {
      const amount = b.amount + amountY, costWei = b.costWei + amountXDone;
      u.costBasis[key] = { amount: amount.toString(), costWei: costWei.toString() };
      return { pnlKnown: true, costWei: amountXDone.toString(),
               realizedPnlWei: null, costCoveragePct: 100 };
    }
    const sold = amountXDone;
    const known = b.amount < sold ? b.amount : sold;
    const costPortion = b.amount > 0n ? (b.costWei * known) / b.amount : 0n;
    const proceedsKnown = sold > 0n ? (amountY * known) / sold : 0n;
    const restAmount = b.amount - known, restCost = b.costWei - costPortion;
    if (restAmount > 0n)
      u.costBasis[key] = { amount: restAmount.toString(), costWei: restCost.toString() };
    else delete u.costBasis[key];
    return { pnlKnown: known > 0n, costWei: costPortion.toString(),
             realizedPnlWei: known > 0n ? (proceedsKnown - costPortion).toString() : null,
             proceedsWei: amountY.toString(),
             costCoveragePct: sold > 0n ? Number((known * 100n) / sold) : 0 };
  }
  // Current realizable value: sell-quote the whole holding, net of
  // the 1% sell fee. Null when no route quotes (shown as unknown).
  async positionValueWei(token, amount) {
    this._valueCache = this._valueCache || new Map();
    const key = token.toLowerCase() + ":" + amount.toString();
    const hit = this._valueCache.get(key);
    if (hit && Date.now() - hit.at < 20000) return hit.value;
    let value = null;
    try {
      const route = await Promise.race([
        this.routeQuote(token, false, amount),
        new Promise((r) => setTimeout(() => r(null), 2500))]);
      if (route && route.quoted > 0n) value = (route.quoted * 99n) / 100n;
    } catch {}
    this._valueCache.set(key, { at: Date.now(), value });
    return value;
  }
  async status(chatId) {
    const u = this.user(chatId);
    // Refresh custodial token ledger so a just-landed token deposit
    // shows immediately instead of waiting for the watcher scan.
    // Never let a slow RPC scan hold /start hostage: cap at 3s, the
    // scan keeps running in background and the watcher credits too.
    // Token scan and deposit-balance read in parallel (was serial:
    // up to 1s + up to 4s stacked before valuation even started).
    const [, addrBal] = await Promise.all([
      Promise.race([this.scanTokenDepositsUser(u),
        new Promise((r) => setTimeout(r, 1000))]).catch((e) =>
        console.error("[custody] status token scan", e.message)),
      Promise.race([
        this.provider.getBalance(u.depositAddress),
        new Promise((r) => setTimeout(() => r(BigInt(u.gasFloatWei || "0")), 4000)),
      ]).catch(() => BigInt(u.gasFloatWei || "0")),
    ]);
    const { bnb, tokens } = this.balances(u);
    const pendingWei = addrBal - BigInt(u.gasFloatWei || "0");
    // User-driven fast path (2026-12-23): if the watcher missed a
    // deposit, opening /positions kicks the sweep immediately instead
    // of showing "自动入池中" for minutes. Fire-and-forget; sweep()
    // dedupes per user.
    if (pendingWei >= this.cfg.minDepositWei)
      this.sweep(chatId).catch((e) => console.error("[custody] status-triggered sweep", e.message));
    // Parallel valuation: sequential per-token quotes (up to 2.5s each)
    // made /start take 20s+ for users with several holdings, and the
    // per-chat queue then stacked every later message behind it.
    const tokenListP = Promise.all(Object.entries(tokens).map(async ([token, amount]) => {
      let meta = this._metaCache.get(token.toLowerCase());
      if (!meta) {
        let symbol = "TOKEN", decimals = 18;
        try { const c = new ethers.Contract(token, ERC20, this.provider);
          [symbol, decimals] = await Promise.race([
            Promise.all([c.symbol(), c.decimals()]),
            new Promise((_, rej) => setTimeout(() => rej(new Error("meta timeout")), 2000))]); } catch {}
        meta = { symbol, decimals: Number(decimals) };
        if (symbol !== "TOKEN") this._metaCache.set(token.toLowerCase(), meta);
      }
      const basis = this.costBasisOf(u, token);
      const valueWei = await this.positionValueWei(token, amount);
      return { token, ...meta, amount: amount.toString(),
        costAmount: basis.amount.toString(), costWei: basis.costWei.toString(),
        valueWei: valueWei == null ? null : valueWei.toString() };
    }));
    // Custodial valuation in parallel with shielded valuation, not after it.
    const custodialTokensP = Promise.all(
      Object.entries(u.custodialTokens || {})
        .filter(([, e]) => BigInt(e.amount || "0") > 0n)
        .map(async ([token, e]) => {
          const amount = BigInt(e.amount || "0");
          const valueWei = await this.positionValueWei(token, amount);
          return { token, symbol: e.symbol || "TOKEN",
            decimals: e.decimals ?? 18, amount: amount.toString(),
            valueWei: valueWei == null ? null : valueWei.toString() };
        }));
    const [tokenList, custodialTokens] = await Promise.all([tokenListP, custodialTokensP]);
    this.riskCounters(u);
    return { depositAddress: u.depositAddress, custodialTokens, pendingWei: (pendingWei > 0n ? pendingWei : 0n).toString(),
             shieldedBnbWei: bnb.toString(), tokens: tokenList,
             referral: this.referralInfo(chatId, { activate: false }),
             promo: this.promoInfo(chatId),
             limits: { maxTradeWei: this.cfg.maxTradeWei.toString(),
                       dailyWithdrawCapWei: this.cfg.dailyWithdrawCapWei.toString(),
                       withdrawnTodayWei: u.withdrawnToday || "0",
                       frozen: this.risk.isFrozenChat(chatId) } };
  }

  // ---- tree sync (incremental, deduped, persisted) ----
  saveTreeCache() {
    const tmp = this.treeCacheFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ router: this.cfg.router,
      lastScannedBlock: this.lastScannedBlock,
      leaves: this.leaves.map(String) }), { mode: 0o600 });
    fs.renameSync(tmp, this.treeCacheFile);
  }
  syncTree() {
    if (!this._syncPromise) {
      this._syncPromise = this._syncTree().finally(() => { this._syncPromise = null; });
    }
    return this._syncPromise;
  }
  async _scanLeaves(fromBlock, head) {
    const iface = this.shield.interface;
    const found = new Map();
    for (let from = fromBlock; from <= head; from += 100) {
      const query = { address: this.cfg.router,
        topics: [[iface.getEvent("Deposit").topicHash, iface.getEvent("NoteMinted").topicHash]],
        fromBlock: from, toBlock: Math.min(head, from + 99) };
      let logs, lastErr;
      // Recent chunks: primary first (2 quick retries), then fallback.
      // Old chunks (outside primary's ~250-block log window): archive
      // providers first, they are the only ones that can serve them.
      const provs = query.toBlock < head - 200
        ? [...(this.archiveProviders || []), this.fallbackProvider, this.provider]
        : [this.provider, this.provider, this.fallbackProvider];
      for (const prov of provs.filter(Boolean)) {
        try { logs = await prov.getLogs(query); lastErr = null; break; }
        catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 700)); }
      }
      if (!logs) throw lastErr;
      for (const l of logs) { const p = iface.parseLog(l); found.set(Number(p.args.index), BigInt(p.args.commitment)); }
    }
    return found;
  }
  async _syncTree() {
    const t0 = Date.now();
    // The 5s interval keeps the tree warm; a prepare() landing right
    // after a sync should not pay another scan+root check. Root
    // history is 64 deep on-chain, a few seconds of staleness is fine.
    if (this.tree && Date.now() - this._lastSyncAt < 2500) return this.leaves.length;
    const head = await this.provider.getBlockNumber();
    const fromBlock = this.lastScannedBlock == null
      ? this.cfg.deployBlock : this.lastScannedBlock + 1;
    // Outage longer than the primary RPC log window: if the chain
    // shows no new leaves (nextIndex == cached leaves) and our tree
    // root matches the chain root, nothing was missed -- advance the
    // scan cursor instead of archive-scanning thousands of empty
    // blocks (2026-12-22: DNS outage, sync stuck on archive 403).
    if (fromBlock <= head && head - fromBlock > 200 && this.leaves.length) {
      const next = Number(await this.shield.nextIndex());
      if (next === this.leaves.length) {
        this.tree = new N.MerkleTree(this.leaves);
        if (this.tree.root() === await this.shield.currentRoot()) {
          console.log(`[custody] syncTree gap-skip leaves=${this.leaves.length} from=${fromBlock} head=${head} (nextIndex/root match, no missed leaves)`);
          this.lastScannedBlock = head;
          this.saveTreeCache();
          this._lastSyncAt = Date.now();
          return this.leaves.length;
        }
      }
    }
    if (fromBlock <= head) {
      const found = await this._scanLeaves(fromBlock, head);
      for (const [idx, leaf] of found) {
        if (idx < this.leaves.length) {
          if (this.leaves[idx] !== leaf) throw new Error("leaf conflict at " + idx);
        } else if (idx === this.leaves.length) this.leaves.push(leaf);
        else throw new Error("missing leaf " + this.leaves.length);
      }
      this.lastScannedBlock = head;
    }
    this.tree = new N.MerkleTree(this.leaves);
    const root = await this.shield.currentRoot();
    if (this.tree.root() !== root) {
      // New leaf landed after our head snapshot: just scan the tail again.
      const next = Number(await this.shield.nextIndex());
      if (next > this.leaves.length) return this._syncTree();
      // Cache stale/corrupt (or deep reorg): one full rescan, then give up.
      if (fromBlock === this.cfg.deployBlock) throw new Error("tree root mismatch vs chain");
      console.warn("[custody] tree root mismatch, full rescan");
      this.leaves = []; this.lastScannedBlock = null;
      return this._syncTree();
    }
    this.saveTreeCache();
    this._lastSyncAt = Date.now();
    const ms = Date.now() - t0;
    if (ms > 2000 || fromBlock === this.cfg.deployBlock)
      console.log(`[custody] syncTree ${ms}ms leaves=${this.leaves.length} from=${fromBlock} head=${head}`);
    return this.leaves.length;
  }
  events(receipt) {
    return receipt.logs.map((l) => { try { return this.shield.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
  }
  applyLeaves(receipt) {
    for (const ev of this.events(receipt)) {
      if (ev.name === "Deposit" || ev.name === "NoteMinted") {
        const idx = this.tree.insert(ev.args.commitment);
        if (BigInt(idx) !== ev.args.index) throw new Error("leaf index mismatch");
      }
    }
  }

  // Hold auto-sweep for a user (cross-chain out withdraws pool BNB to
  // the deposit address, then bridges it — the watcher must not sweep
  // it straight back into the pool). ms=0 releases.
  holdSweep(chatId, ms) {
    const u = this.user(chatId);
    u.sweepHoldUntil = ms > 0 ? Date.now() + ms : 0;
    this.save();
  }
  sweepHeld(u) { return (u.sweepHoldUntil || 0) > Date.now(); }

  // ---- auto sweep: deposit address -> privacy pool ----
  async sweep(chatId) {
    // One queued/running sweep per user: the watcher fires every few
    // seconds, and piling sweeps behind a slow trade only grows the
    // queue (2026-12-20: hours of queued sweeps behind a hung trade).
    const key = String(chatId);
    if (this._sweepInFlight.has(key)) return { swept: false, queued: true };
    this._sweepInFlight.add(key);
    try {
    return await this.enqueueUser(chatId, async () => {
      const u = this.user(chatId);
      if (this.sweepHeld(u)) return { swept: false, held: true };
      const bal = await this.provider.getBalance(u.depositAddress);
      // gasFloatWei = relayer top-up left on the address from earlier
      // sweeps; everything above it is the user's deposit, credited in full.
      const floatWei = BigInt(u.gasFloatWei || "0");
      const amount = bal - floatWei;
      if (amount < this.cfg.minDepositWei)
        return { swept: false, pendingWei: (amount > 0n ? amount : 0n).toString() };
      // Entry screening: frozen account / denylisted deposit address is
      // NOT swept into the pool; funds stay on the deposit address.
      if (this.risk.isFrozenChat(chatId) || this.risk.isDeniedAddress(u.depositAddress)
          || (await this.risk.apiBlocked(u.depositAddress))) {
        this.risk.alert("blocked_deposit_sweep", { chatId: String(chatId),
          address: u.depositAddress, amountWei: amount.toString() });
        return { swept: false, blocked: true, pendingWei: amount.toString() };
      }
      // Tell the user immediately; sweep confirmation takes 2 txs.
      const seenKey = String(chatId) + ":" + amount.toString();
      if (this.onDepositDetected && Date.now() - (this._detectedSeen.get(seenKey) || 0) > 120000) {
        this._detectedSeen.set(seenKey, Date.now());
        try { this.onDepositDetected(chatId, amount); } catch {}
      }
      // Top up sweep gas from the relayer so the deposit is not touched.
      const fee = await this.provider.getFeeData();
      const gasPrice = fee.gasPrice ?? fee.maxFeePerGas;
      if (!gasPrice) throw new Error("no gas price from RPC");
      const gasBudget = this.cfg.sweepGasLimit * gasPrice;
      if (floatWei < gasBudget) {
        const topUp = gasBudget - floatWei;
        const topTx = await this.broadcast((nonce) => this.relayer.sendTransaction({ to: u.depositAddress, value: topUp, nonce }));
        const topReceipt = await this.waitReceipt(topTx, 35000);
        if (topReceipt.status !== 1) throw new Error("sweep gas top-up reverted");
        u.gasFloatWei = gasBudget.toString(); this.save();
      }
      const note = N.makeDepositNote({ depositor: u.depositAddress, amount });
      // persist encrypted secrets BEFORE sending tx (crash recovery)
      const rec = this.makeRec(note, { createdAt: Date.now() });
      u.notes.push(rec); this.save();
      try {
        const w = this.depositWallet(u);
        const tx = await this.shield.connect(w).deposit(P.ownerId(note.ownerSecret), note.blinding,
          { value: amount, gasLimit: this.cfg.sweepGasLimit, gasPrice });
        rec.depositTx = tx.hash; this.save();
        const receipt = await this.waitReceipt(tx, 35000);
        if (receipt.status !== 1) throw new Error("deposit sweep reverted");
        const ev = this.events(receipt).find((e) => e.name === "Deposit");
        if (!ev) throw new Error("deposit sweep: no Deposit event");
        rec.index = Number(ev.args.index); rec.pendingDeposit = false;
        // Whatever top-up remains is the float for the next sweep.
        u.gasFloatWei = (await this.provider.getBalance(u.depositAddress)).toString();
        // Anomaly alerts (deposits remain uncapped): large single deposit,
        // many deposits in a day (possible structuring).
        this.riskCounters(u);
        u.depositCountToday++; u.depositedTodayWei =
          (BigInt(u.depositedTodayWei) + amount).toString();
        if (amount >= this.risk.limits.largeDepositAlertWei)
          this.risk.alert("large_deposit", { chatId: String(chatId),
            address: u.depositAddress, amountWei: amount.toString(), txHash: tx.hash });
        if (u.depositCountToday >= this.risk.limits.depositCountAlertPerDay)
          this.risk.alert("many_deposits_today", { chatId: String(chatId),
            address: u.depositAddress, count: u.depositCountToday,
            depositedTodayWei: u.depositedTodayWei });
        this.syncTree().catch(()=>{}); this.save(); // background: never block the user queue
        return { swept: true, amountWei: amount.toString(), txHash: tx.hash, index: rec.index,
          shieldedBnbWei: this.balances(u).bnb.toString() };
      } catch (e) {
        // If the deposit tx was broadcast it may still land; keep the
        // encrypted note secret for recovery instead of deleting it.
        if (!rec.depositTx) { u.notes = u.notes.filter((n) => n !== rec); }
        this.save();
        throw e;
      }
    });
    } finally { this._sweepInFlight.delete(key); }
  }
  // Balance scan over any provider (WS provider on the realtime path
  // so per-block checks do not burn HTTP RPC quota). Returns only
  // users whose deposit address holds a sweepable amount.
  // Batched Multicall3 aggregate3 over any provider exposing
  // call({to,data}) (ethers HTTP provider, or the WS wrapper in
  // server.js). Chunks keep one eth_call from getting too large.
  async _multicall(provider, calls, chunkSize = 200) {
    const mc = new ethers.Interface(MULTICALL3_ABI);
    const results = new Array(calls.length);
    for (let i = 0; i < calls.length; i += chunkSize) {
      const chunk = calls.slice(i, i + chunkSize);
      const data = mc.encodeFunctionData("aggregate3", [chunk]);
      const raw = await provider.call({ to: MULTICALL3, data });
      const decoded = mc.decodeFunctionResult("aggregate3", raw)[0];
      for (let j = 0; j < chunk.length; j++)
        results[i + j] = [decoded[j][0], decoded[j][1]];
    }
    return results;
  }
  async scanDeposits(provider = this.provider) {
    const ids = Object.keys(this.db.users);
    const out = [];
    out.errors = 0; // surfaced to watcher log; silent catch hid RPC rate limits
    const note = (chatId, bal) => {
      const u = this.db.users[chatId];
      if (this.sweepHeld(u)) return; // cross-chain out in flight: do not re-sweep
      const amount = bal - BigInt(u.gasFloatWei || "0");
      if (amount < this.cfg.minDepositWei) return;
      out.push({ chatId, amountWei: amount.toString() });
      // Prompt the user now, before the sweep queues behind any
      // in-flight trade for this user.
      const seenKey = String(chatId) + ":" + amount.toString();
      if (this.onDepositDetected && Date.now() - (this._detectedSeen.get(seenKey) || 0) > 120000) {
        this._detectedSeen.set(seenKey, Date.now());
        try { this.onDepositDetected(chatId, amount); } catch {}
      }
    };
    // One eth_call for every deposit address via Multicall3
    // getEthBalance (was: one getBalance per user every ~2.5s; at 73
    // users the public WS endpoint rate-limited ~26% of them).
    if (provider && typeof provider.call === "function" && ids.length) {
      try {
        const mc = new ethers.Interface(MULTICALL3_ABI);
        const calls = ids.map((chatId) => [MULTICALL3, true,
          mc.encodeFunctionData("getEthBalance",
            [this.db.users[chatId].depositAddress])]);
        const results = await this._multicall(provider, calls);
        for (let i = 0; i < ids.length; i++) {
          const [ok, data] = results[i] || [];
          if (!ok || !data || data === "0x") { out.errors++; continue; }
          try { note(ids[i], BigInt(mc.decodeFunctionResult("getEthBalance", data)[0])); }
          catch { out.errors++; }
        }
        return out;
      } catch { out.fallback = true; /* fall through to per-address */ }
    }
    let i = 0;
    const worker = async () => {
      while (i < ids.length) {
        const chatId = ids[i++];
        try { note(chatId, await provider.getBalance(this.db.users[chatId].depositAddress)); }
        catch { out.errors++; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, ids.length) }, worker));
    return out;
  }
  async sweepAll(onSweep) {
    // Parallel across users (per-user queue still prevents double
    // sweep of the same deposit address); cap concurrency for RPC.
    const ids = Object.keys(this.db.users);
    let i = 0;
    const worker = async () => {
      while (i < ids.length) {
        const chatId = ids[i++];
        try { const r = await this.sweep(chatId); if (r.swept && onSweep) onSweep(chatId, r); }
        catch (e) { console.error("[custody] sweep", chatId, e.message); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, ids.length) }, worker));
  }

  // ---- custodial token deposits (public leg, NOT privacy) ----
  // Ledger: u.custodialTokens[token] = { amount, seenBalance, symbol,
  // decimals, deposits:[{at,amount}] }. Crediting is balance-delta
  // based: amount only grows by (onChainBalance - seenBalance), so
  // rescans/restarts can never double-credit. A balance drop not made
  // by us (manual move) reconciles amount down, never below zero.
  tokenWatchList(u) {
    const seen = new Map();
    if (this.cfg.chainId === 56)
      for (const t of TOKEN_DEPOSIT_WHITELIST) seen.set(t.address.toLowerCase(), t);
    for (const t of u.tokenWatch || [])
      if (!seen.has(t.address.toLowerCase())) seen.set(t.address.toLowerCase(), t);
    return [...seen.values()];
  }
  async tokenMeta(token) {
    let meta = this._metaCache.get(token.toLowerCase());
    if (meta) return meta;
    const c = new ethers.Contract(token, ERC20, this.provider);
    const [symbol, decimals] = await Promise.all([c.symbol(), c.decimals()]);
    meta = { symbol: String(symbol).slice(0, 20), decimals: Number(decimals) };
    this._metaCache.set(token.toLowerCase(), meta);
    return meta;
  }
  async scanTokenDepositsUser(u) {
    // Dedupe concurrent scans per user (status + watcher overlap):
    // one in-flight scan shared, ledger delta can never double-credit.
    this._tokenScanInFlight = this._tokenScanInFlight || new Map();
    const key = String(u.chatId);
    if (this._tokenScanInFlight.has(key)) return this._tokenScanInFlight.get(key);
    const p = this._scanTokenDepositsUser(u)
      .finally(() => this._tokenScanInFlight.delete(key));
    this._tokenScanInFlight.set(key, p);
    return p;
  }
  async _scanTokenDepositsUser(u) {
    const list = this.tokenWatchList(u);
    if (!list.length) return [];
    const erc = new ethers.Interface(ERC20);
    const calls = list.map((t) => [t.address, true,
      erc.encodeFunctionData("balanceOf", [u.depositAddress])]);
    const results = await this._multicall(this.provider, calls);
    const { credited, changed } = await this._applyTokenBalances(u, list, results);
    if (changed) this.save();
    return credited;
  }
  // Apply balanceOf results to the custodial ledger (delta crediting;
  // see header). Returns credited entries; caller persists.
  async _applyTokenBalances(u, list, results) {
    const erc = new ethers.Interface(ERC20);
    u.custodialTokens = u.custodialTokens || {};
    const credited = [];
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      const [ok, data] = results[i];
      if (!ok || !data || data === "0x") continue;
      let bal; try { bal = BigInt(erc.decodeFunctionResult("balanceOf", data)[0]); }
      catch { continue; }
      const key = list[i].address.toLowerCase();
      let e = u.custodialTokens[key];
      if (!e) {
        if (bal <= 0n) continue;
        const meta = list[i].symbol
          ? { symbol: list[i].symbol, decimals: list[i].decimals ?? 18 }
          : await this.tokenMeta(key).catch(() => ({ symbol: "TOKEN", decimals: 18 }));
        e = u.custodialTokens[key] = { amount: "0", seenBalance: "0",
          symbol: meta.symbol, decimals: meta.decimals, deposits: [] };
      }
      const seen = BigInt(e.seenBalance || "0");
      if (bal > seen) {
        const delta = bal - seen;
        e.amount = (BigInt(e.amount) + delta).toString();
        e.seenBalance = bal.toString();
        e.deposits = [...(e.deposits || []).slice(-19),
          { at: Date.now(), amount: delta.toString() }];
        changed = true;
        credited.push({ chatId: u.chatId, token: key, symbol: e.symbol,
          decimals: e.decimals, amount: delta.toString(),
          balance: e.amount });
      } else if (bal < seen) {
        const drop = seen - bal;
        const amt = BigInt(e.amount);
        e.amount = (amt > drop ? amt - drop : 0n).toString();
        e.seenBalance = bal.toString();
        changed = true;
      }
    }
    for (const c of credited) {
      console.log("[custody] token deposit", c.chatId, c.symbol, c.amount);
      if (this.onTokenDeposit) { try { this.onTokenDeposit(c); } catch {} }
    }
    return { credited, changed };
  }
  async scanAllTokenDeposits() {
    // Batched: every user x watched token in a few Multicall3 calls
    // (was one multicall per user every 45s). Users with a single-user
    // scan already in flight are skipped -- that scan covers them and
    // the ledger delta must never be applied twice concurrently.
    this._tokenScanInFlight = this._tokenScanInFlight || new Map();
    const erc = new ethers.Interface(ERC20);
    const jobs = []; // {u, list, start, settle}
    const calls = [];
    for (const u of Object.values(this.db.users)) {
      const key = String(u.chatId);
      if (this._tokenScanInFlight.has(key)) continue;
      const list = this.tokenWatchList(u);
      if (!list.length) continue;
      let settle;
      const p = new Promise((r) => { settle = r; });
      this._tokenScanInFlight.set(key, p);
      jobs.push({ u, list, start: calls.length, settle, key });
      for (const t of list) calls.push([t.address, true,
        erc.encodeFunctionData("balanceOf", [u.depositAddress])]);
    }
    if (!jobs.length) return 0;
    let credited = 0, anyChanged = false;
    try {
      const results = await this._multicall(this.provider, calls, 250);
      for (const j of jobs) {
        try {
          const r = await this._applyTokenBalances(j.u, j.list,
            results.slice(j.start, j.start + j.list.length));
          credited += r.credited.length;
          anyChanged = anyChanged || r.changed;
          j.settle(r.credited);
        } catch (e) { j.settle([]); this._tokenScanErr(e); }
      }
      if (anyChanged) this.save();
    } catch (e) {
      for (const j of jobs) j.settle([]);
      this._tokenScanErr(e);
    } finally {
      for (const j of jobs) this._tokenScanInFlight.delete(j.key);
    }
    return credited;
  }
  // Token-scan errors repeat every 45s while an RPC is unhappy; log at
  // most once per 5 min with the suppressed count (log noise).
  _tokenScanErr(e) {
    const now = Date.now();
    this._tokenScanErrCount = (this._tokenScanErrCount || 0) + 1;
    if (now - (this._tokenScanErrLogAt || 0) < 300000) return;
    console.error("[custody] token scan errors x" + this._tokenScanErrCount +
      " (last: " + String(e && e.message || e).slice(0, 160) + ")");
    this._tokenScanErrCount = 0;
    this._tokenScanErrLogAt = now;
  }
  // Register a non-whitelist token for deposit scanning. Validates it
  // really answers ERC20 calls; symbol shown is read on-chain.
  async registerToken(chatId, token) {
    const u = this.user(chatId);
    if (!ethers.isAddress(token || "")) throw new Error("合约地址不对，检查一下再发。");
    const key = token.toLowerCase();
    if (key === (this.cfg.wbnb || "").toLowerCase() ||
        key === this.cfg.router.toLowerCase())
      throw new Error("这个地址不用登记：BNB 直接转充值地址自动进隐私池。");
    const meta = await this.tokenMeta(token).catch(() => null);
    if (!meta) throw new Error("这个合约读不到代币信息，可能不是 BSC 上的 ERC20 代币，没登记。");
    const erc = new ethers.Contract(token, ERC20, this.provider);
    await erc.balanceOf(u.depositAddress).catch(() => {
      throw new Error("这个合约读不到余额，可能不是标准代币，没登记。"); });
    u.tokenWatch = u.tokenWatch || [];
    const already = this.tokenWatchList(u).some((t) => t.address.toLowerCase() === key);
    if (!already) {
      if (u.tokenWatch.length >= 20)
        throw new Error("登记的代币太多了（上限 20 个），先把已登记的卖掉或提走再登记新的。");
      u.tokenWatch.push({ address: token, symbol: meta.symbol, decimals: meta.decimals });
      this.save();
    }
    await this.scanTokenDepositsUser(u).catch(() => {});
    const e = (u.custodialTokens || {})[key];
    return { token: key, symbol: meta.symbol, decimals: meta.decimals,
      already, balance: e ? e.amount : "0", depositAddress: u.depositAddress };
  }
  async tokenQuote(chatId, token, amountRaw) {
    const u = this.user(chatId);
    await this.scanTokenDepositsUser(u).catch(() => {});
    const e = (u.custodialTokens || {})[String(token).toLowerCase()];
    const amount = BigInt(amountRaw);
    if (!e || BigInt(e.amount) < amount)
      throw new Error("托管代币余额不够，发 /positions 看现有持仓。");
    const route = await this.routeQuote(token, false, amount);
    if (!route) throw new Error("这个币现在没有可卖的池子报价，卖不了，可以提币到自己钱包处理。");
    return { symbol: e.symbol, decimals: e.decimals, amount: amount.toString(),
      quotedWei: route.quoted.toString(), route: route.route,
      channelId: Number(route.channelId),
      feeWei: (route.quoted / 100n).toString(),
      netWei: (route.quoted - route.quoted / 100n).toString() };
  }
  // Top up deposit-address gas from relayer; returns {topUp, gasPrice}.
  // gasFloatWei tracks relayer money on the address so user deposits
  // are never eaten by gas (same accounting as BNB sweep).
  async topUpGas(u, gasLimit) {
    const fee = await this.provider.getFeeData();
    const gasPrice = fee.gasPrice ?? fee.maxFeePerGas;
    if (!gasPrice) throw new Error("no gas price from RPC");
    const budget = gasLimit * gasPrice;
    const floatWei = BigInt(u.gasFloatWei || "0");
    let topUp = 0n;
    if (floatWei < budget) {
      topUp = budget - floatWei;
      const tx = await this.broadcast((nonce) =>
        this.relayer.sendTransaction({ to: u.depositAddress, value: topUp, nonce }));
      await this.waitReceipt(tx, 35000);
      u.gasFloatWei = budget.toString(); this.save();
    }
    return { topUp, gasPrice };
  }
  receiptGasCost(receipt, gasPrice) {
    const p = receipt.gasPrice ?? receipt.effectiveGasPrice ?? gasPrice;
    return BigInt(receipt.gasUsed) * BigInt(p);
  }
  // Public Pancake sell from the deposit address; net BNB then sweeps
  // into the privacy pool. 1% fee from proceeds. NOT a privacy trade:
  // the sell is visible on-chain from the deposit address.
  async sellCustodialToken(chatId, token, amountRaw) {
    const amount = BigInt(amountRaw);
    const result = await this.enqueueUser(chatId, async () => {
      const u = this.user(chatId);
      await this.scanTokenDepositsUser(u).catch(() => {});
      const key = String(token).toLowerCase();
      const e = (u.custodialTokens || {})[key];
      if (!e || BigInt(e.amount) < amount || amount <= 0n)
        throw new Error("托管代币余额不够，发 /positions 看现有持仓。");
      if (this.risk.isFrozenChat(chatId))
        throw new Error("账户暂时冻结，不能卖出，联系运营。");
      const erc = new ethers.Contract(token, ERC20, this.provider);
      const tokenBalBefore = await erc.balanceOf(u.depositAddress);
      if (tokenBalBefore < amount)
        throw new Error("链上余额对不上台账，已重新同步，发 /positions 再看。");
      const route = await this.routeQuote(token, false, amount);
      if (!route) throw new Error("这个币现在没有可卖的池子报价，卖不了，可以提币到自己钱包处理。");
      const ch = Number(route.channelId);
      if (ch !== 1 && ch !== 2 && ch !== 3)
        throw new Error(`这个币在${route.route}，托管卖出暂支持 Pancake / flap 的币。可以先提币到自己钱包卖。`);
      const minOut = (route.quoted * 95n) / 100n;
      const balBefore = await this.provider.getBalance(u.depositAddress);
      const floatBefore = BigInt(u.gasFloatWei || "0");
      const pendingBefore = balBefore > floatBefore ? balBefore - floatBefore : 0n;
      const { topUp, gasPrice } = await this.topUpGas(u, 500000n);
      const w = this.depositWallet(u);
      const spender = ch === 1 ? this.cfg.pancakeRouter
        : ch === 2 ? this.cfg.pancakeV3Router : this.cfg.flapPortal;
      let gasSpent = 0n;
      try {
        const allowance = await erc.allowance(u.depositAddress, spender);
        if (allowance < amount) {
          if (allowance > 0n) { // USDT-style: reset first
            const r0 = await this.waitReceipt(
              await erc.connect(w).approve(spender, 0n, { gasPrice }), 35000);
            gasSpent += this.receiptGasCost(r0, gasPrice);
          }
          const r1 = await this.waitReceipt(
            await erc.connect(w).approve(spender, amount, { gasPrice }), 35000);
          gasSpent += this.receiptGasCost(r1, gasPrice);
        }
        const deadline = Math.floor(Date.now() / 1000) + 600;
        let swapTx;
        if (ch === 1) {
          const router = new ethers.Contract(this.cfg.pancakeRouter,
            PANCAKE_V2_ROUTER_ABI, w);
          swapTx = await router.swapExactTokensForETHSupportingFeeOnTransferTokens(
            amount, minOut, [token, this.cfg.wbnb], u.depositAddress, deadline,
            { gasLimit: 400000n, gasPrice });
        } else if (ch === 3) {
          // flap Portal public sell (UNN and other flap coins trade
          // here, not on a Pancake pair): BNB lands on msg.sender.
          const portal = new ethers.Contract(this.cfg.flapPortal, FLAP_ABI, w);
          swapTx = await portal.swapExactInput(
            [token, ethers.ZeroAddress, amount, minOut, "0x"],
            { gasLimit: 450000n, gasPrice });
        } else {
          const router = new ethers.Contract(this.cfg.pancakeV3Router,
            PANCAKE_V3_ROUTER_ABI, w);
          const iface = router.interface;
          const swapData = iface.encodeFunctionData("exactInputSingle",
            [[token, this.cfg.wbnb, route.fee, this.cfg.pancakeV3Router,
              amount, minOut, 0n]]);
          const unwrapData = iface.encodeFunctionData("unwrapWETH9",
            [minOut, u.depositAddress]);
          swapTx = await router.multicall([swapData, unwrapData],
            { gasLimit: 450000n, gasPrice });
        }
        const receipt = await this.waitReceipt(swapTx, 45000);
        gasSpent += this.receiptGasCost(receipt, gasPrice);
        if (receipt.status !== 1) throw new Error("swap reverted");
        const balAfter = await this.provider.getBalance(u.depositAddress);
        const gross = balAfter - balBefore - topUp + gasSpent;
        if (gross <= 0n) throw new Error("卖出到账异常，已记录，联系运营核对。");
        const feeWei = gross / 100n;
        let feeTxHash = null;
        if (feeWei > 0n) {
          const feeTx = await w.sendTransaction(
            { to: this.cfg.tokenFeeRecipient, value: feeWei, gasPrice });
          const fr = await this.waitReceipt(feeTx, 35000);
          gasSpent += this.receiptGasCost(fr, gasPrice);
          feeTxHash = feeTx.hash;
        }
        const net = gross - feeWei;
        const balFinal = await this.provider.getBalance(u.depositAddress);
        // Float = everything on the address except user money
        // (net proceeds + pre-existing pending BNB deposit).
        const floatNew = balFinal - net - pendingBefore;
        u.gasFloatWei = (floatNew > 0n ? floatNew : 0n).toString();
        const tokenBalAfter = await erc.balanceOf(u.depositAddress);
        const sold = tokenBalBefore - tokenBalAfter;
        e.amount = (BigInt(e.amount) > sold ? BigInt(e.amount) - sold : 0n).toString();
        e.seenBalance = tokenBalAfter.toString();
        this.save();
        return { symbol: e.symbol, decimals: e.decimals,
          soldAmount: sold.toString(), grossWei: gross.toString(),
          feeWei: feeWei.toString(), netWei: net.toString(),
          txHash: swapTx.hash, feeTxHash, route: route.route };
      } catch (err) {
        // Restore float accounting: gas spent comes out of the float,
        // user pending deposit stays untouched.
        const floatNew = floatBefore + topUp - gasSpent;
        u.gasFloatWei = (floatNew > 0n ? floatNew : 0n).toString();
        await this.scanTokenDepositsUser(u).catch(() => {});
        this.save();
        throw humanError(err, "卖出");
      }
    });
    // Net proceeds sweep into the privacy pool (outside user queue).
    let swept = null;
    try { swept = await this.sweep(chatId); }
    catch (e) { console.error("[custody] post-sell sweep", e.message); }
    return { ...result, swept: !!(swept && swept.swept),
      shieldedBnbWei: swept && swept.shieldedBnbWei
        ? swept.shieldedBnbWei
        : this.balances(this.user(chatId)).bnb.toString() };
  }
  async withdrawCustodialToken(chatId, token, amountRaw, recipient) {
    const amount = BigInt(amountRaw);
    return this.enqueueUser(chatId, async () => {
      const u = this.user(chatId);
      if (!ethers.isAddress(recipient || ""))
        throw new Error("收款地址不对，检查一下再发。");
      await this.scanTokenDepositsUser(u).catch(() => {});
      const key = String(token).toLowerCase();
      const e = (u.custodialTokens || {})[key];
      if (!e || BigInt(e.amount) < amount || amount <= 0n)
        throw new Error("托管代币余额不够，发 /positions 看现有持仓。");
      const erc = new ethers.Contract(token, ERC20, this.provider);
      const balBefore = await erc.balanceOf(u.depositAddress);
      if (balBefore < amount)
        throw new Error("链上余额对不上台账，已重新同步，发 /positions 再看。");
      const floatBefore = BigInt(u.gasFloatWei || "0");
      const { topUp, gasPrice } = await this.topUpGas(u, 150000n);
      const w = this.depositWallet(u);
      try {
        const tx = await erc.connect(w).transfer(recipient, amount, { gasPrice });
        const receipt = await this.waitReceipt(tx, 45000);
        if (receipt.status !== 1) throw new Error("transfer reverted");
        const gasSpent = this.receiptGasCost(receipt, gasPrice);
        const floatNew = floatBefore + topUp - gasSpent;
        u.gasFloatWei = (floatNew > 0n ? floatNew : 0n).toString();
        const balAfter = await erc.balanceOf(u.depositAddress);
        const sent = balBefore - balAfter;
        e.amount = (BigInt(e.amount) > sent ? BigInt(e.amount) - sent : 0n).toString();
        e.seenBalance = balAfter.toString();
        this.save();
        return { symbol: e.symbol, decimals: e.decimals,
          amount: sent.toString(), recipient, txHash: tx.hash };
      } catch (err) {
        await this.scanTokenDepositsUser(u).catch(() => {});
        this.save();
        throw humanError(err, "提币");
      }
    });
  }

  // ---- trading ----
  // Route across every venue the pool supports and take the best quote:
  // PancakeSwap V2 (channel 1, migrated/external coins), flap Portal
  // (channel 3, curve-stage flap coins — no Pancake pair yet), and the
  // testnet simulated pool (channel 101). A flap coin quoted only on
  // Pancake reverts getAmountsOut, which is how Marvin failed on mainnet.
  // flap Portal token state: status (1 = curve, 4 = migrated to DEX)
  // and quote token (word 9 of getTokenV8Safe). Null when not a flap coin.
  async flapState(token) {
    if (!this.cfg.flapPortal) return null;
    try {
      const data = "0x62fafcca" + token.replace(/^0x/, "").toLowerCase().padStart(64, "0");
      const r = await this.provider.call({ to: this.cfg.flapPortal, data });
      const hex = r.replace(/^0x/, "");
      if (hex.length < 15 * 64) return null;
      const word = (i) => hex.slice(i * 64, (i + 1) * 64);
      return { status: Number(BigInt("0x" + word(0))),
               quoteToken: "0x" + word(9).slice(24) };
    } catch { return null; }
  }
  // Quote one multi-hop leg. venue 0=V2, 1=V3, 2=flap; 0-address = BNB.
  async hopQuote(hop, amountIn) {
    const { venue, tokenIn, tokenOut } = hop;
    const a = tokenIn === ethers.ZeroAddress ? this.cfg.wbnb : tokenIn;
    const b = tokenOut === ethers.ZeroAddress ? this.cfg.wbnb : tokenOut;
    if (venue === 0) {
      const v2 = new ethers.Contract(this.cfg.pancakeRouter, ROUTER_ABI, this.provider);
      return (await v2.getAmountsOut(amountIn, [a, b]))[1];
    }
    if (venue === 1) {
      const q = new ethers.Contract(this.cfg.v3Quoter, QUOTER_ABI, this.provider);
      const [out] = await q.quoteExactInputSingle.staticCall([a, b, amountIn, hop.fee, 0]);
      return out;
    }
    const flap = new ethers.Contract(this.cfg.flapPortal, FLAP_ABI, this.provider);
    return flap.quoteExactInput([tokenIn, tokenOut, amountIn]);
  }
  async hopsQuote(hops, amountIn) {
    let amount = amountIn;
    for (const hop of hops) {
      amount = await this.hopQuote(hop, amount);
      if (!amount || amount === 0n) return null;
    }
    return amount;
  }
  // Multi-hop candidates (channel 4) for non-BNB-paired coins, e.g.
  // coin-stock memes paired with a stock token: BNB -> USDT -> quote
  // -> token (V2/V3/flap legs), and the reverse for sells. The hop
  // path is abi-encoded into extraData, bound by the proof routeHash.
  async multiHopRoutes(token, isBuy, amountIn, tryQuote) {
    if (!this.cfg.usdt || !this.cfg.v3Quoter) return [];
    const Z = ethers.ZeroAddress, U = this.cfg.usdt;
    const st = await this.flapState(token);
    // Bonding on flap with BNB quote: direct flap route covers it,
    // stock discovery would only slow prepare past the bot timeout.
    if (st && st.status === 1 && (st.quoteToken === Z || st.quoteToken.toLowerCase() === this.cfg.wbnb.toLowerCase())) return [];
    const quotes = [U];
    if (st && st.quoteToken !== Z &&
        st.quoteToken.toLowerCase() !== this.cfg.wbnb.toLowerCase() &&
        !quotes.some((q) => q.toLowerCase() === st.quoteToken.toLowerCase()))
      quotes.push(st.quoteToken);
    // Stock/stable-paired non-flap coins: probe which quote assets
    // actually have a V2 pair or V3 pool with this token (batched).
    const discCache = this._quoteDiscoveryCache || (this._quoteDiscoveryCache = new Map());
    const discHit = discCache.get(token.toLowerCase());
    if (discHit && Date.now() - discHit.at < 1800000) {
      for (const a of discHit.quotes) if (!quotes.some((q)=>q.toLowerCase()===a.toLowerCase())) quotes.push(a);
    } else if (this.cfg.chainId === 56) {
      const known = new Set(quotes.map((q) => q.toLowerCase()));
      const probes = STOCK_QUOTES.map(([, a]) => a).filter((a) =>
        !known.has(a.toLowerCase()) &&
        a.toLowerCase() !== token.toLowerCase());
      const v2f = new ethers.Contract(V2_FACTORY, FACTORY_ABI, this.provider);
      const v3f = new ethers.Contract(V3_FACTORY, FACTORY_ABI, this.provider);
      for (let i = 0; i < probes.length; i += 19) {
        const found = await Promise.all(probes.slice(i, i + 19).map(
          async (a) => {
            try {
              const pair = await v2f.getPair(token, a);
              if (pair !== Z) return a;
              for (const fee of [500, 2500, 10000]) {
                const pool = await v3f.getPool(token, a, fee);
                if (pool !== Z) return a;
              }
            } catch { /* RPC hiccup: skip, other routes still quote */ }
            return null;
          }));
        for (const a of found.filter(Boolean)) quotes.push(a);
      }
      discCache.set(token.toLowerCase(), { at: Date.now(), quotes: quotes.slice(1) });
    }
    const H = (venue, tokenIn, tokenOut, fee = 0) => ({ venue, tokenIn, tokenOut, fee });
    const candidates = [];
    for (const Q of quotes) {
      // Leg between quote token and the coin: V2 pair (migrated) and/or
      // flap curve (still bonding). Quote both, keep whichever fills.
      // Final leg: flap curve only while bonding (status 1); migrated
      // or non-flap coins trade on the V2 token/quote pair.
      const onCurve = st && st.status === 1 &&
        Q.toLowerCase() === st.quoteToken.toLowerCase();
      // Final leg: flap curve while bonding; else V2 pair and V3
      // token/quote pools (stock-paired coins may live in either).
      const finals = onCurve
        ? [isBuy ? H(2, Q, token) : H(2, token, Q)]
        : [isBuy ? H(0, Q, token) : H(0, token, Q),
           ...[500, 2500, 10000].map((fee) =>
             isBuy ? H(1, Q, token, fee) : H(1, token, Q, fee))];
      const prefixes = isBuy
        ? [[H(0, Z, Q)],
           ...(Q !== U ? [[H(0, Z, U), H(0, U, Q)],
                          [H(0, Z, U), H(1, U, Q, 500)],
                          [H(0, Z, U), H(1, U, Q, 2500)],
                          [H(1, Z, Q, 500)], [H(1, Z, Q, 2500)]] : [])]
        : [[H(0, Q, Z)],
           ...(Q !== U ? [[H(0, Q, U), H(0, U, Z)],
                          [H(1, Q, U, 500), H(0, U, Z)],
                          [H(1, Q, U, 2500), H(0, U, Z)],
                          [H(1, Q, Z, 500)], [H(1, Q, Z, 2500)]] : [])];
      for (const fin of finals)
        for (const pre of prefixes) {
          const hops = isBuy ? [...pre, fin] : [fin, ...pre];
          candidates.push(hops);
        }
    }
    const coder = ethers.AbiCoder.defaultAbiCoder();
    // Quote in small batches: dozens of parallel eth_calls get
    // throttled by public RPCs and every route looks dead.
    const quoted = [];
    for (let i = 0; i < candidates.length; i += 8) {
      const batch = await Promise.all(candidates.slice(i, i + 8).map(async (hops) => {
        const out = await tryQuote(() => this.hopsQuote(hops, amountIn));
        if (!out) return null;
        return { channelId: 4n, route: "多跳（币股/非BNB配对）", quoted: out, hops,
                 extraData: coder.encode(["tuple(uint8,address,address,uint24)[]"],
                   [hops.map((h) => [h.venue, h.tokenIn, h.tokenOut, h.fee])]) };
      }));
      quoted.push(...batch.filter(Boolean));
    }
    return quoted;
  }
  // Direct Pancake V3 routes (channel 2, registered 2026-12-23):
  // WBNB <-> token exactInputSingle across all fee tiers, quoted via
  // the V3 quoter. extraData = abi.encode(uint24 feeTier), matching
  // PancakeV3Adapter and bound into the proof via routeHash. This is
  // what unlocks V3-main-pool coins (SOL/AVAX/NIAO) at main-pool price
  // instead of the dust V2 pair.
  async v3Routes(token, isBuy, amountIn, tryQuote) {
    if (!this.cfg.v3Quoter || !this.cfg.wbnb) return [];
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const quoted = await Promise.all(V3_FEE_TIERS.map(async (fee) => {
      const out = await tryQuote(() => this.hopQuote(
        { venue: 1, tokenIn: isBuy ? ethers.ZeroAddress : token,
          tokenOut: isBuy ? token : ethers.ZeroAddress, fee }, amountIn));
      if (!out) return null;
      return { channelId: 2n, route: "PancakeSwap V3", quoted: out, fee,
               extraData: coder.encode(["uint24"], [fee]) };
    }));
    return quoted.filter(Boolean);
  }
  // Privacy-curve route (channel 10). Returns null when the token is
  // not a curve coin, is stock-based, or already graduated (then the
  // Pancake routes below take over). Pre-graduation this is the ONLY
  // venue: a dust Pancake pair someone created must not win the quote.
  async curveRoute(token, isBuy, amountIn, tryQuote) {
    if (!this.cfg.launchCurve) return null;
    const curve = new ethers.Contract(this.cfg.launchCurve, CURVE_ABI, this.provider);
    let c;
    try { c = await curve.getCurve(token); } catch { return null; }
    if (!c[0] || c[1] !== ethers.ZeroAddress || c[3]) return null;
    const out = await tryQuote(() => isBuy
      ? curve.quoteBuy(token, amountIn)
      : curve.quoteSell(token, amountIn));
    if (!out) return null;
    return { channelId: 10n, route: "隐私曲线（内盘）", quoted: out, extraData: "0x" };
  }
  // Re-quote only the cached best route (fresh price, same path).
  async requoteRoute(cached, token, isBuy, amountIn) {
    const ch = Number(cached.channelId);
    if (ch === 10) {
      const curve = new ethers.Contract(this.cfg.launchCurve, CURVE_ABI, this.provider);
      return isBuy ? curve.quoteBuy(token, amountIn)
                   : curve.quoteSell(token, amountIn);
    }
    if (ch === 2) return this.hopQuote(
      { venue: 1, tokenIn: isBuy ? ethers.ZeroAddress : token,
        tokenOut: isBuy ? token : ethers.ZeroAddress, fee: cached.fee }, amountIn);
    if (ch === 4) return this.hopsQuote(cached.hops, amountIn);
    if (ch === 3)
      return new ethers.Contract(this.cfg.flapPortal, FLAP_ABI, this.provider)
        .quoteExactInput([isBuy ? ethers.ZeroAddress : token,
                          isBuy ? token : ethers.ZeroAddress, amountIn]);
    const router = ch === 101 ? this.cfg.mockRouter : this.cfg.pancakeRouter;
    const path = isBuy ? [this.cfg.wbnb, token] : [token, this.cfg.wbnb];
    return (await new ethers.Contract(router, ROUTER_ABI, this.provider)
      .getAmountsOut(amountIn, path))[1];
  }
  async routeQuote(token, isBuy, amountIn) {
    const tryQuote = async (fn) => {
      try { const x = await fn(); return x > 0n ? x : null; } catch { return null; }
    };
    const cacheKey = token.toLowerCase() + ":" + (isBuy ? "buy" : "sell");
    const cached = this.routeCache.get(cacheKey);
    if (cached && Date.now() - cached.at < this.routeCacheTtlMs) {
      const out = await tryQuote(() => this.requoteRoute(cached, token, isBuy, amountIn));
      if (out) return { ...cached, quoted: out };
      this.routeCache.delete(cacheKey); // route died: full rescan below
    }
    const routes = [];
    if (this.cfg.mockToken && token.toLowerCase() === this.cfg.mockToken.toLowerCase()) {
      const mock = new ethers.Contract(this.cfg.mockRouter, ROUTER_ABI, this.provider);
      const path = isBuy ? [this.cfg.wbnb, token] : [token, this.cfg.wbnb];
      const o = await tryQuote(async () => (await mock.getAmountsOut(amountIn, path))[1]);
      if (o) routes.push({ channelId: 101n, route: "模拟池", quoted: o, extraData: "0x" });
    } else if (await this.curveRoute(token, isBuy, amountIn, tryQuote)
        .then((r) => { if (r) routes.push(r); return !!r; }).catch(() => false)) {
      // curve coin pre-graduation: channel 10 only, skip other venues
    } else {
      const v2 = new ethers.Contract(this.cfg.pancakeRouter, ROUTER_ABI, this.provider);
      const path = isBuy ? [this.cfg.wbnb, token] : [token, this.cfg.wbnb];
      const multiP = this.multiHopRoutes(token, isBuy, amountIn, tryQuote).catch(() => []);
      const [pancakeOut, flapOut, v3] = await Promise.all([
        tryQuote(async () => (await v2.getAmountsOut(amountIn, path))[1]),
        this.cfg.flapPortal
          ? tryQuote(() => new ethers.Contract(this.cfg.flapPortal, FLAP_ABI, this.provider)
              .quoteExactInput([isBuy ? ethers.ZeroAddress : token,
                                isBuy ? token : ethers.ZeroAddress, amountIn]))
          : Promise.resolve(null),
        this.v3Routes(token, isBuy, amountIn, tryQuote).catch(() => []),
      ]);
      // Direct route exists: only give multi-hop discovery a short
      // window to beat it (cold stock probing can take >15s and used
      // to blow the bot prepare timeout). No direct route: wait full.
      const hasDirect = !!(pancakeOut || flapOut || v3.length);
      const multi = await Promise.race([multiP,
        new Promise((r) => setTimeout(() => r([]), hasDirect ? 3000 : 60000))]);
      if (pancakeOut) routes.push({ channelId: 1n, route: "PancakeSwap", quoted: pancakeOut, extraData: "0x" });
      if (flapOut) routes.push({ channelId: 3n, route: "flap Portal", quoted: flapOut, extraData: "0x" });
      routes.push(...multi);
      routes.push(...v3);
    }
    if (!routes.length) return null;
    routes.sort((a, b) => (b.quoted > a.quoted ? 1 : -1));
    const best = routes[0];
    this.routeCache.set(cacheKey, { at: Date.now(), channelId: best.channelId,
      route: best.route, extraData: best.extraData, hops: best.hops, fee: best.fee });
    return best;
  }
  pickNote(u, token, amount) {
    const cands = u.notes.filter((n) => !n.spent && !n.pendingDeposit && !n.reservedBy &&
      (token ? (n.token || "").toLowerCase() === token.toLowerCase() : !n.token) &&
      BigInt(n.amount) >= amount);
    cands.sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : 1));
    return cands[0] || null;
  }
  // Note-merge plan: one proof spends one note, so a buy bigger than
  // every single note (balance split across small notes, e.g. 0.0143
  // across several) is split into chunk trades that together spend
  // exactly `amount`. Prefer one covering note; otherwise largest
  // notes first (fewest chunks/proofs). Returns [{rec, amount}] or
  // null when total balance is insufficient.
  planNotes(u, token, amount) {
    const avail = u.notes.filter((n) => !n.spent && !n.pendingDeposit && !n.reservedBy && !n.unknownTx &&
      (token ? (n.token || "").toLowerCase() === token.toLowerCase() : !n.token) &&
      BigInt(n.amount) > 0n);
    const total = avail.reduce((a, n) => a + BigInt(n.amount), 0n);
    if (total < amount) return null;
    const covering = avail.filter((n) => BigInt(n.amount) >= amount)
      .sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : 1))[0];
    if (covering) return [{ rec: covering, amount }];
    const plan = [];
    let remaining = amount;
    for (const rec of [...avail].sort((a, b) => (BigInt(a.amount) > BigInt(b.amount) ? -1 : 1))) {
      if (remaining <= 0n || plan.length >= 8) break;
      const chunk = BigInt(rec.amount) < remaining ? BigInt(rec.amount) : remaining;
      plan.push({ rec, amount: chunk });
      remaining -= chunk;
    }
    return remaining === 0n ? plan : null; // >8 dust notes: too fragmented
  }
  releaseReservation(pendingId) {
    let changed = false;
    for (const u of Object.values(this.db.users))
      for (const n of u.notes)
        if (n.reservedBy === pendingId) { delete n.reservedBy; changed = true; }
    if (changed) this.save();
  }
  // Two-step confirm: prepare() -> pendingId, confirm() executes.
  // For buy/sell, prepare reserves the note and starts proving in the
  // background while the user reads the confirm card, so confirm only
  // broadcasts. Root history is 64 deep on-chain, so the pre-generated
  // proof stays valid across intervening trades.
  // Prove all chunks with bounded concurrency: one worker per core
  // (rapidsnark subprocesses; on 1 core this stays sequential, on
  // 2/4 cores chunks and users stop queueing behind each other).
  async proveChunks(chunks) {
    const conc = Math.max(1, Math.min(chunks.length,
      Number(process.env.PROVE_CONCURRENCY || require("os").cpus().length)));
    const proofs = new Array(chunks.length);
    let next = 0;
    await Promise.all(Array.from({ length: conc }, async () => {
      while (next < chunks.length) {
        const i = next++;
        const { proof, publicSignals } = await N.proveTrade(chunks[i].built.input);
        const { proof16 } = await N.proofToCalldata(proof, publicSignals);
        proofs[i] = { proof16, publicSignals };
      }
    }));
    return proofs;
  }
  async prepare(chatId, action) {
    // Risk screening before any confirm card is issued.
    this.risk.assertNotFrozen(chatId, action.kind);
    const u = this.riskCounters(this.user(chatId));
    if (action.kind === "buy" || action.kind === "sell") {
      await this.risk.assertAddressAllowed(action.token, "token", chatId);
      if (action.kind === "buy" && BigInt(action.amountWei) > this.cfg.maxTradeWei)
        throw new Error("超过单笔限额");
      if (u.tradeCountToday >= this.risk.limits.dailyTradeCount)
        throw new Error("超过每日交易次数限额");
    } else if (action.kind === "withdraw") {
      if (!ethers.isAddress(action.recipient)) throw new Error("收款地址不对");
      await this.risk.assertAddressAllowed(action.recipient, "recipient", chatId);
      const today = new Date().toISOString().slice(0, 10);
      const withdrawn = u.withdrawDay === today ? BigInt(u.withdrawnToday || "0") : 0n;
      if (withdrawn + BigInt(action.amountWei) > this.cfg.dailyWithdrawCapWei)
        throw new Error("超过每日提现限额");
      if (u.withdrawCountToday >= this.risk.limits.dailyWithdrawCount)
        throw new Error("超过每日提现次数限额");
    }
    const id = crypto.randomBytes(8).toString("hex");
    this.db.pending[id] = { chatId, action, at: Date.now() };
    this._prepareChunks = 1;
    this.save();
    if (action.kind === "buy" || action.kind === "sell") {
      try {
        const built = await this.buildTrade(chatId, action.token,
          action.kind === "buy", BigInt(action.amountWei), id,
          action.minOutWei ? BigInt(action.minOutWei) : null);
        const t0 = Date.now();
        // Pre-prove every chunk while the user reads the confirm card.
        // Sequential on purpose: the server is 1 core, parallel snarkjs
        // would only contend for CPU/memory. Confirm then just
        // broadcasts (all chunks in parallel, see executeTrade).
        const proofPromise = (async () => {
          const proofs = await this.proveChunks(built.chunks);
          console.log(`[custody] pre-prove ${id} chunks=${built.chunks.length} ${Date.now() - t0}ms`);
          return proofs;
        })();
        proofPromise.catch(() => {}); // surfaced at confirm
        this.prepared.set(id, { ...built, proofPromise, preparedAt: Date.now() });
        this._prepareChunks = built.chunks.length;
        if (this.db.pending[id]) { this.db.pending[id].chunks = built.chunks.length; this.save(); }
      } catch (e) {
        delete this.db.pending[id]; this.releaseReservation(id); this.save();
        throw e;
      }
    }
    return id;
  }
  // Abandoned confirm cards must not reserve notes forever (the user
  // then can never trade: every prepare says "上一笔还在确认中").
  // Called on an interval from server.js.
  expirePrepared(now = Date.now()) {
    let n = 0;
    for (const [id, rec] of Object.entries(this.db.pending)) {
      if (now - rec.at > this.cfg.confirmTtlMs) {
        delete this.db.pending[id];
        this.prepared.delete(id);
        this.releaseReservation(id);
        n++;
      }
    }
    if (n) { this.save(); console.log(`[custody] expired ${n} stale confirm card(s), reservations released`); }
    return n;
  }
  prepareInfo(pendingId) {
    const rec = this.db.pending[pendingId];
    const chunks = (rec && rec.chunks) || 1;
    // Proving estimate: rapidsnark ~2s/chunk, snarkjs ~12s/chunk,
    // divided by prove concurrency; + broadcast/confirm.
    const per = process.env.RAPIDSNARK_BIN ? 2 : 12;
    const conc = Math.max(1, Math.min(chunks,
      Number(process.env.PROVE_CONCURRENCY || require("os").cpus().length)));
    return { pendingId, chunks, estSec: Math.ceil(chunks / conc) * per + 3 };
  }
  async confirm(chatId, pendingId) {
    const p = this.db.pending[pendingId];
    if (!p || p.chatId !== chatId) throw new Error("确认已失效，请重新下单");
    delete this.db.pending[pendingId]; this.save();
    const prep = this.prepared.get(pendingId);
    this.prepared.delete(pendingId);
    if (Date.now() - p.at > this.cfg.confirmTtlMs) {
      this.releaseReservation(pendingId);
      throw new Error("确认超时（5分钟），请重新下单");
    }
    const a = p.action;
    if (a.kind === "buy" || a.kind === "sell") {
      if (prep) {
        const t0 = Date.now();
        let proofData;
        try { proofData = await prep.proofPromise; }
        catch (e) { this.releaseReservation(pendingId); throw e; }
        console.log(`[custody] confirm ${pendingId} proof wait ${Date.now() - t0}ms`);
        return this.executeTrade(chatId, prep, proofData);
      }
      // Proof lost (restart): release and re-prove via the direct path.
      this.releaseReservation(pendingId);
      return this.trade(chatId, a.token, a.kind === "buy", BigInt(a.amountWei),
        a.minOutWei ? BigInt(a.minOutWei) : null);
    }
    if (a.kind === "withdraw") return this.withdraw(chatId, BigInt(a.amountWei), a.recipient);
    throw new Error("unknown action");
  }
  cancel(chatId, pendingId) {
    const p = this.db.pending[pendingId];
    if (p && p.chatId === chatId) {
      delete this.db.pending[pendingId];
      this.prepared.delete(pendingId);
      this.releaseReservation(pendingId);
      this.save();
    }
    return { cancelled: true };
  }

  // Validate + reserve note(s) + build circuit input(s) (no proving).
  // A buy/sell larger than any single note is split across notes
  // (planNotes); each chunk is its own proof/tx, together spending
  // exactly amountX. Fee is 1% per chunk = 1% total.
  async buildTrade(chatId, token, isBuy, amountX, reserveId = null, limitMinOut = null) {
    this.risk.assertNotFrozen(chatId, isBuy ? "buy" : "sell");
    await this.risk.assertAddressAllowed(token, "token", chatId);
    const u = this.riskCounters(this.user(chatId));
    if (isBuy && amountX > this.cfg.maxTradeWei) throw new Error("超过单笔限额");
    if (u.tradeCountToday >= this.risk.limits.dailyTradeCount)
      throw new Error("超过每日交易次数限额");
    const plan = this.planNotes(u, isBuy ? null : token, amountX);
    if (!plan) {
      const reserved = u.notes.some((n) => !n.spent && n.reservedBy &&
        (isBuy ? !n.token : (n.token || "").toLowerCase() === token.toLowerCase()));
      const total = u.notes.filter((n) => !n.spent && !n.pendingDeposit &&
        (isBuy ? !n.token : (n.token || "").toLowerCase() === token.toLowerCase()))
        .reduce((a, n) => a + BigInt(n.amount), 0n);
      throw new Error(reserved && total >= amountX ? "上一笔还在确认中，先确认或取消"
        : total >= amountX ? "票据太碎了（拆在太多小票据里），先提现再重新充值合并，或减小金额"
        : isBuy ? "隐私 BNB 不足，先充值" : "该代币持仓不足");
    }
    if (reserveId) { for (const c of plan) c.rec.reservedBy = reserveId; this.save(); }
    try {
      const fee = isBuy ? amountX / 100n : 0n;
      const swapIn = isBuy ? amountX - fee : amountX;
      // Tree sync and route quote are independent: run in parallel so
      // pre-proving (started by prepare) begins sooner.
      const [, route] = await Promise.all([
        this.syncTree(),
        this.routeQuote(token, isBuy, swapIn),
      ]);
      if (!route) throw new Error(isBuy
        ? "这个币暂时买不了：Pancake、flap 和多跳路由都没查到交易池。确认合约地址没发错、是 BSC 上的币，再试一次。你的钱没扣。"
        : "这个币暂时卖不了：Pancake、flap 和多跳路由都没查到交易池。你的持仓没动。");
      const { channelId, quoted } = route;
      const extraData = route.extraData || "0x";
      const chunks = plan.map(({ rec, amount }) => {
        // Per-chunk minOut from the total quote, pro-rata by chunk
        // swap input, same 90% floor as single-note trades.
        const chunkSwapIn = isBuy ? amount - amount / 100n : amount;
        let minOut = swapIn > 0n ? (quoted * chunkSwapIn * 90n) / (swapIn * 100n) : 0n;
        // Limit-order price protection: never fill worse than the
        // target-implied floor (pro-rata per chunk), even if the
        // 90%-of-quote floor would allow it. Revert = no fill.
        if (limitMinOut && amountX > 0n) {
          const limChunk = (limitMinOut * amount) / amountX;
          if (limChunk > minOut) minOut = limChunk;
        }
        const built = N.buildTradeInput({
          note: this.noteOf(rec), tree: this.tree, amountX: amount,
          assetOutId: isBuy ? P.assetIdOf(token) : 0n,
          tokenOut: isBuy ? token : null, channelId, extraData, minAmountOut: minOut,
        });
        return { rec, built, minOut, amountX: amount };
      });
      return { chunks, rec: chunks[0].rec, built: chunks[0].built,
               token, isBuy, amountX, limitMinOut,
               minOut: limitMinOut && limitMinOut > (quoted * 90n) / 100n
                 ? limitMinOut : (quoted * 90n) / 100n,
               channelId, extraData, route: route.route, quoted };
    } catch (e) {
      if (reserveId) {
        for (const c of plan) if (c.rec.reservedBy === reserveId) delete c.rec.reservedBy;
        this.save();
      }
      throw e;
    }
  }
  // Broadcast built+proven chunk(s). Per-user queue only: other users
  // trade in parallel. Chunks of one order broadcast back-to-back
  // (broadcast lock serializes sends/nonces) and confirm in parallel,
  // so a multi-note buy lands in about one block time, not N.
  async executeTrade(chatId, prep, proofs) {
    if (!Array.isArray(proofs)) proofs = [proofs];
    const tEnqueue = Date.now();
    return this.enqueueUser(chatId, async () => {
      const t0 = Date.now();
      if (t0 - tEnqueue > 3000)
        console.log(`[custody] trade queue wait ${t0 - tEnqueue}ms chunks=${prep.chunks.length}`);
      const u = this.user(chatId);
      const { token, isBuy } = prep;
      // Persist every chunk's output secrets before any broadcast.
      const jobs = prep.chunks.map((chunk, i) => {
        const changeRec = this.makeRec(chunk.built.changeNote);
        const outRec = this.makeRec({ ...chunk.built.outNote, amount: 0n });
        u.notes.push(changeRec, outRec);
        return { chunk, proof: proofs[i], changeRec, outRec };
      });
      this.save();
      const settleOnce = async (job) => {
        const { chunk, proof, changeRec, outRec } = job;
        const tx = await this.broadcast((nonce) => this.shield.trade(
          proof.proof16, proof.publicSignals, token, chunk.minOut,
          chunk.built.outOwnerId, chunk.built.outBlinding, job.extraData || prep.extraData || "0x", { nonce }));
        changeRec.txHash = tx.hash; outRec.txHash = tx.hash; this.save();
        const receipt = await this.waitReceipt(tx, 30000);
        if (receipt.status !== 1) throw new Error("execution reverted");
        const evs = this.events(receipt);
        const tradeEv = evs.find((e) => e.name === "Trade");
        const minted = evs.filter((e) => e.name === "NoteMinted");
        chunk.rec.spent = true; delete chunk.rec.reservedBy;
        changeRec.index = Number(minted[0].args.index); changeRec.pendingDeposit = false;
        N.finalizeOutNote(chunk.built.outNote, tradeEv.args.amountY, Number(minted[1].args.index));
        Object.assign(outRec, this.makeRec(chunk.built.outNote), { spent: false, pendingDeposit: false });
        this.save();
        return { ok: true, txHash: tx.hash,
                 amountY: tradeEv.args.amountY, fee: tradeEv.args.fee,
                 amountX: tradeEv.args.amountX };
      };
      const settle = async (job, idx) => {
        const { chunk, changeRec, outRec } = job;
        for (let attempt = 0; ; attempt++) {
          try { return await settleOnce(job); }
          catch (e) {
            const m = String((e && (e.shortMessage || e.message)) || e);
            console.error(`[custody] chunk ${idx + 1}/${jobs.length} attempt ${attempt + 1} failed:`, m.slice(0, 300));
            if (e && e.code === "TX_UNKNOWN") {
              // May still land: keep pending notes + reservation for
              // reconciliation, but unblock the user queue (sweeps!).
              this.save();
              return { ok: false, unknown: true, error: e };
            }
            // Dropped / nonce-race tx never mined, so the note is
            // unspent and the same proof is still valid (64-deep root
            // history): rebroadcast instead of reporting a partial
            // fill after a 2-minute wait (2026-12-21: 1/4 and 2/4).
            const retryable = /dropped before mining|nonce|already known|already imported|replacement transaction|transaction underpriced|txpool|timeout|timed out|fetch failed|network/i.test(m) &&
              !/revert|slippage|insufficient/i.test(m);
            // Reverted chunk (stale root/minOut after sibling chunks
            // landed): rebuild once with fresh tree+quote+proof.
            if (/execution reverted/i.test(m) && attempt < 1) {
              try {
                await this.syncTree();
                const swapIn = isBuy ? chunk.amountX - chunk.amountX / 100n : chunk.amountX;
                const route = await this.routeQuote(token, isBuy, swapIn);
                if (route) {
                  let minOut = (route.quoted * 90n) / 100n;
                  if (prep.limitMinOut && prep.amountX > 0n) {
                    const limChunk = (prep.limitMinOut * chunk.amountX) / prep.amountX;
                    if (limChunk > minOut) minOut = limChunk;
                  }
                  const built = N.buildTradeInput({
                    note: this.noteOf(chunk.rec), tree: this.tree, amountX: chunk.amountX,
                    assetOutId: isBuy ? P.assetIdOf(token) : 0n,
                    tokenOut: isBuy ? token : null, channelId: route.channelId,
                    extraData: route.extraData || "0x", minAmountOut: minOut,
                  });
                  job.chunk = { ...chunk, built, minOut };
                  job.extraData = route.extraData || "0x";
                  Object.assign(changeRec, this.makeRec(built.changeNote));
                  Object.assign(outRec, this.makeRec({ ...built.outNote, amount: 0n }));
                  this.save();
                  job.proof = (await this.proveChunks([job.chunk]))[0];
                  console.log(`[custody] chunk ${idx + 1}/${jobs.length} rebuilt fresh, retrying`);
                  continue;
                }
              } catch (e2) { console.error("[custody] chunk rebuild failed:", String(e2.message || e2).slice(0, 200)); }
            }
            if (!retryable || attempt >= 2) {
              u.notes = u.notes.filter((n) => n !== changeRec && n !== outRec);
              delete chunk.rec.reservedBy; this.save();
              return { ok: false, error: e };
            }
            await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          }
        }
      };
      // Chunks settle in parallel: broadcast() lock serializes the
      // actual sends (nonce fetched under lock, sequential nonces),
      // only the confirmation waits overlap. Sequential settle paid
      // ~1-1.7s confirm per chunk (8 chunks ~10s); parallel pays one
      // confirm window for all. Dropped-tx retry in settle() unchanged.
      const results = await Promise.all(jobs.map((job, i) => settle(job, i)));
      const done = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);
      if (!done.length) throw humanError(failed[0].error, isBuy ? "买入" : "卖出");
      this.riskCounters(u); u.tradeCountToday++;
      const amountY = done.reduce((a, r) => a + r.amountY, 0n);
      const feeWei = done.reduce((a, r) => a + r.fee, 0n);
      const amountXDone = done.reduce((a, r) => a + r.amountX, 0n);
      if (isBuy && amountXDone >= (this.cfg.maxTradeWei * 4n) / 5n)
        this.risk.alert("large_trade", { chatId: String(chatId), token,
          amountWei: amountXDone.toString(), txHash: done[0].txHash });
      const referral = this.accrueReferral(chatId, feeWei,
        { txHash: done[done.length - 1].txHash, isBuy, token });
      const promo = this.accruePromo(chatId, feeWei,
        { txHash: done[done.length - 1].txHash, isBuy, token });
      const pnl = this.recordTradePnl(u, token, isBuy, amountXDone, amountY);
      this.save();
      this.syncTree().catch(()=>{}); // background; don't block the reply
      console.log(`[custody] trade broadcast+confirm ${Date.now() - t0}ms chunks=${done.length}/${results.length} tx=${done[0].txHash}`);
      return { txHash: done[done.length - 1].txHash,
               txHashes: done.map((r) => r.txHash),
               chunks: done.length, failedChunks: failed.length,
               unknownChunks: failed.filter((r) => r.unknown).length,
               partial: failed.length > 0,
               amountY: amountY.toString(), feeWei: feeWei.toString(), isBuy, token,
               referralRebateWei: referral ? referral.rebateWei : "0",
               promoRebateWei: promo ? promo.rebateWei : "0",
               amountXDone: amountXDone.toString(), pnl };
    });
  }
  async trade(chatId, token, isBuy, amountX, limitMinOut = null) {
    const prep = await this.buildTrade(chatId, token, isBuy, amountX, null, limitMinOut);
    const proofs = await this.proveChunks(prep.chunks);
    return this.executeTrade(chatId, prep, proofs);
  }

  // ---- referral rebate (20% of protocol income) ----
  // Binding: one inviter per user, set from the TG deep link
  // (?start=ref_<chatId>) before the user's first trade. Self-referral
  // and rebinding are rejected; the inviter must already be a user.
  bindReferrer(chatId, referrerId) {
    const me = String(chatId), ref = String(referrerId || "");
    if (!ref || ref === me) return { bound: false, reason: "self" };
    const u = this.user(me);
    if (u.referrer) return { bound: false, reason: "already", referrer: u.referrer };
    if ((u.tradeCountTotal || 0) > 0) return { bound: false, reason: "already_traded" };
    if (!this.db.users[ref]) return { bound: false, reason: "unknown_referrer" };
    u.referrer = ref; u.referrerBoundAt = Date.now();
    this.ensureReferralSlot(this.db.users[ref]);
    this.save();
    return { bound: true, referrer: ref };
  }
  // Slot = order of first referral activation (opening /referral, or
  // first invitee binding / first rebate). Persisted, never reused.
  ensureReferralSlot(u) {
    if (!u || u.refSlot) return u && u.refSlot;
    const max = Object.values(this.db.users)
      .reduce((m, x) => Math.max(m, x.refSlot || 0), this.db.refSlotCounter || 0);
    u.refSlot = max + 1; u.refSlotAt = Date.now();
    this.db.refSlotCounter = u.refSlot;
    return u.refSlot;
  }
  // Pre-tier inviters (already invited someone / earned) get the
  // earliest slots in account-creation order, before new activations.
  backfillReferralSlots() {
    const inviters = new Set(Object.values(this.db.users)
      .map((x) => x.referrer).filter(Boolean));
    const legacy = Object.values(this.db.users)
      .filter((u) => !u.refSlot &&
        (inviters.has(String(u.chatId)) || BigInt(u.refEarnedWei || "0") > 0n))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (!legacy.length) return;
    for (const u of legacy) this.ensureReferralSlot(u);
    this.save();
  }
  // Shielded UNN holding (settled notes only), for the #101+ gate.
  referralHoldingWei(u) {
    const { tokens } = this.balances(u);
    let sum = 0n;
    for (const [t, amt] of Object.entries(tokens))
      if (t.toLowerCase() === this.cfg.referralHoldToken) sum += amt;
    return sum;
  }
  referralTier(u) {
    const slot = u.refSlot || null;
    const early = slot !== null && slot <= this.cfg.referralEarlySlots;
    const holdingWei = this.referralHoldingWei(u);
    return { slot, earlySlots: this.cfg.referralEarlySlots,
      tier: slot === null ? "unactivated" : early ? "early" : "holder",
      holdToken: this.cfg.referralHoldToken,
      holdMinWei: this.cfg.referralHoldMinWei.toString(),
      holdingWei: holdingWei.toString(),
      holdMet: early || holdingWei >= this.cfg.referralHoldMinWei,
      slotsLeft: Math.max(0, this.cfg.referralEarlySlots -
        Math.max(this.db.refSlotCounter || 0,
          ...Object.values(this.db.users).map((x) => x.refSlot || 0))) };
  }
  userStats() { return computeUserStats(this.db); }
  referralInfo(chatId, opts = {}) {
    const u = this.user(chatId);
    if (opts.activate !== false && !u.refSlot) {
      this.ensureReferralSlot(u); this.save();
    }
    const invited = Object.values(this.db.users)
      .filter((x) => x.referrer === String(chatId)).length;
    return { rateBps: this.cfg.referralRateBps,
      minClaimWei: this.cfg.referralMinClaimWei.toString(),
      claimCooldownMs: this.cfg.referralClaimCooldownMs,
      lastClaimAt: u.refLastClaimAt || null,
      nextClaimAt: u.refLastClaimAt
        ? u.refLastClaimAt + this.cfg.referralClaimCooldownMs : null,
      referrer: u.referrer || null, invitedCount: invited,
      earnedWei: u.refEarnedWei || "0",
      claimableWei: u.refClaimableWei || "0",
      claimedWei: u.refClaimedWei || "0",
      rebateTrades: u.refRebateTrades || 0,
      ...this.referralTier(u) };
  }
  // Called after a trade settles with the on-chain fee actually taken.
  // Credits the inviter's claimable balance; never touches user notes.
  accrueReferral(chatId, feeWei, meta = {}) {
    const u = this.user(chatId);
    u.tradeCountTotal = (u.tradeCountTotal || 0) + 1;
    if (!u.referrer || feeWei <= 0n) return null;
    if (this.promoActive(u)) return null; // official50 self-rebate replaces inviter accrual
    const rebate = (feeWei * BigInt(this.cfg.referralRateBps)) / 10000n;
    if (rebate <= 0n) return null;
    const inviter = this.db.users[u.referrer];
    if (!inviter || this.risk.isFrozenChat(u.referrer)) return null;
    this.ensureReferralSlot(inviter);
    inviter.refEarnedWei = (BigInt(inviter.refEarnedWei || "0") + rebate).toString();
    inviter.refClaimableWei = (BigInt(inviter.refClaimableWei || "0") + rebate).toString();
    inviter.refRebateTrades = (inviter.refRebateTrades || 0) + 1;
    (this.db.referralLedger ||= []).push({ at: Date.now(),
      trader: String(chatId), referrer: u.referrer,
      feeWei: feeWei.toString(), rebateWei: rebate.toString(), ...meta });
    this.save();
    if (this.onReferralEarned) {
      try { this.onReferralEarned(u.referrer, rebate,
        BigInt(inviter.refClaimableWei)); } catch {}
    }
    return { referrer: u.referrer, rebateWei: rebate.toString() };
  }
  // ---- official promo (official50): 50% fee self-rebate, 30 days ----
  promoActive(u, now = Date.now()) {
    return !!(u.promoBoundAt && now < u.promoBoundAt + this.cfg.promoDays * 86400000);
  }
  bindPromo(chatId) {
    const u = this.user(String(chatId));
    if (u.promoSlot) return { bound: false, reason: "already", ...this.promoInfo(chatId) };
    if ((u.tradeCountTotal || 0) > 0)
      return { bound: false, reason: "already_traded", ...this.promoInfo(chatId) };
    const taken = Math.max(this.db.promoSlotCounter || 0,
      ...Object.values(this.db.users).map((x) => x.promoSlot || 0));
    if (taken >= this.cfg.promoSlots)
      return { bound: false, reason: "full", ...this.promoInfo(chatId) };
    u.promoSlot = taken + 1; u.promoBoundAt = Date.now();
    this.db.promoSlotCounter = u.promoSlot;
    this.save();
    return { bound: true, ...this.promoInfo(chatId) };
  }
  promoInfo(chatId) {
    const u = this.user(String(chatId));
    const taken = Math.max(this.db.promoSlotCounter || 0,
      ...Object.values(this.db.users).map((x) => x.promoSlot || 0));
    return { slot: u.promoSlot || null, slots: this.cfg.promoSlots,
      slotsLeft: Math.max(0, this.cfg.promoSlots - taken),
      rateBps: this.cfg.promoRateBps, days: this.cfg.promoDays,
      boundAt: u.promoBoundAt || null,
      expiresAt: u.promoBoundAt ? u.promoBoundAt + this.cfg.promoDays * 86400000 : null,
      active: this.promoActive(u),
      earnedWei: u.promoEarnedWei || "0",
      claimableWei: u.promoClaimableWei || "0",
      claimedWei: u.promoClaimedWei || "0",
      rebateTrades: u.promoRebateTrades || 0,
      promoBuybackWei: this.db.promoBuybackWei || "0" };
  }
  accruePromo(chatId, feeWei, meta = {}) {
    const u = this.user(String(chatId));
    if (!this.promoActive(u) || feeWei <= 0n) return null;
    const rebate = (feeWei * BigInt(this.cfg.promoRateBps)) / 10000n;
    if (rebate <= 0n) return null;
    // official50 fee routing (user 2026-12-23): 50% of the fee is
    // self-rebated; the remaining 50% goes 100% to buyback-burn.
    // On-chain ShieldRouter already routes 50% of every fee to the
    // buyback bucket (= the remaining half); the ops 40% + relayer
    // 10% shares exactly fund the 50% rebate, so no promo fee is
    // retained as ops/relayer income. Ledger pins this accounting;
    // the 30-min buyback cron burns the bucket.
    const buybackWei = feeWei - rebate;
    u.promoEarnedWei = (BigInt(u.promoEarnedWei || "0") + rebate).toString();
    u.promoClaimableWei = (BigInt(u.promoClaimableWei || "0") + rebate).toString();
    u.promoRebateTrades = (u.promoRebateTrades || 0) + 1;
    this.db.promoBuybackWei = (BigInt(this.db.promoBuybackWei || "0") + buybackWei).toString();
    (this.db.promoLedger ||= []).push({ at: Date.now(),
      trader: String(chatId), feeWei: feeWei.toString(),
      rebateWei: rebate.toString(), buybackWei: buybackWei.toString(), ...meta });
    this.save();
    return { rebateWei: rebate.toString() };
  }
  async claimPromo(chatId) {
    this.risk.assertNotFrozen(chatId, "promo_claim");
    return this.enqueueUser(chatId, async () => {
      const u = this.user(String(chatId));
      const amount = BigInt(u.promoClaimableWei || "0");
      if (amount <= 0n)
        throw new Error("暂无可领取的活动返还（可领取 0 BNB）。活动期内每笔交易手续费的 50% 自动记账，任意金额可领、没有最低门槛，领取后直接进你的隐私 BNB。");
      const cooldownMs = this.cfg.referralClaimCooldownMs;
      const sinceLast = Date.now() - Number(u.promoLastClaimAt || 0);
      if (u.promoLastClaimAt && sinceLast < cooldownMs)
        throw new Error(`领取太频繁：两次领取至少间隔 ${Math.round(cooldownMs / 1000)} 秒，请 ${Math.ceil((cooldownMs - sinceLast) / 1000)} 秒后再领。你的活动返还已记账，不会丢。`);
      const bal = await this.provider.getBalance(this.relayer.address);
      const fee = await this.provider.getFeeData();
      const gasPrice = fee.gasPrice ?? fee.maxFeePerGas;
      if (bal < amount + this.cfg.sweepGasLimit * gasPrice)
        throw new Error("活动返还池待补充，稍后再领。你的返还余额已记账，不会丢。");
      const note = N.makeDepositNote({ depositor: this.relayer.address, amount });
      const rec = this.makeRec(note, { createdAt: Date.now(), referralClaim: true, promoClaim: true });
      u.notes.push(rec);
      u.promoClaimableWei = "0";
      u.promoClaimedWei = (BigInt(u.promoClaimedWei || "0") + amount).toString();
      u.promoLastClaimAt = Date.now();
      this.save();
      try {
        const tx = await this.broadcast((nonce) => this.shield.deposit(
          P.ownerId(note.ownerSecret), note.blinding,
          { value: amount, gasLimit: this.cfg.sweepGasLimit, gasPrice, nonce }));
        rec.depositTx = tx.hash; this.save();
        const receipt = await this.waitReceipt(tx, 35000);
        if (receipt.status !== 1) throw new Error("execution reverted");
        const ev = this.events(receipt).find((e) => e.name === "Deposit");
        rec.index = Number(ev.args.index); rec.pendingDeposit = false;
        this.save();
        this.syncTree().catch(() => {});
        return { claimedWei: amount.toString(), txHash: tx.hash,
                 shieldedBnbWei: this.balances(u).bnb.toString() };
      } catch (e) {
        if (e && e.code === "TX_UNKNOWN") { this.save(); throw humanError(e, "领取活动返还"); }
        u.notes = u.notes.filter((n) => n !== rec);
        u.promoClaimableWei = amount.toString();
        u.promoClaimedWei = (BigInt(u.promoClaimedWei) - amount).toString();
        this.save();
        throw humanError(e, "领取活动返还");
      }
    });
  }
  // Claim: pay the accrued rebate into the privacy pool as a shielded
  // BNB note for the claimer, funded by the relayer wallet (operations
  // tops it up from the on-chain operations bucket; user liabilities
  // are never used). Claim gas is paid by the relayer wallet on top of
  // the full rebate amount — nothing is deducted from the user.
  async claimReferral(chatId) {
    this.risk.assertNotFrozen(chatId, "referral_claim");
    return this.enqueueUser(chatId, async () => {
      const u = this.user(chatId);
      const amount = BigInt(u.refClaimableWei || "0");
      // No minimum: any positive amount claims; only zero is rejected.
      if (amount <= 0n)
        throw new Error("暂无可领取的返佣（可领取 0 BNB）。邀请好友交易，你拿协议收入的 20%，任意金额可提、没有最低门槛，提现手续费由中继钱包出、不扣你的返佣。");
      const cooldownMs = this.cfg.referralClaimCooldownMs;
      const sinceLast = Date.now() - Number(u.refLastClaimAt || 0);
      if (u.refLastClaimAt && sinceLast < cooldownMs)
        throw new Error(`领取太频繁：两次领取至少间隔 ${Math.round(cooldownMs / 1000)} 秒，请 ${Math.ceil((cooldownMs - sinceLast) / 1000)} 秒后再领。你的返佣余额已记账，不会丢。`);
      if (!u.refSlot) { this.ensureReferralSlot(u); this.save(); }
      const tier = this.referralTier(u);
      if (!tier.holdMet)
        throw new Error(`你是第 ${tier.slot} 位邀请人（前 ${tier.earlySlots} 名无门槛名额已满）：领取返佣需先在隐私池持有至少 ${ethers.formatEther(this.cfg.referralHoldMinWei)} UNN，你现在持有 ${ethers.formatEther(BigInt(tier.holdingWei))} UNN。在 bot 里买入 UNN（合约 ${this.cfg.referralHoldToken}）后即可领取，返佣已记账、不会丢。`);
      const bal = await this.provider.getBalance(this.relayer.address);
      const fee = await this.provider.getFeeData();
      const gasPrice = fee.gasPrice ?? fee.maxFeePerGas;
      if (bal < amount + this.cfg.sweepGasLimit * gasPrice)
        throw new Error("返佣池待补充，稍后再领。你的返佣余额已记账，不会丢。");
      const note = N.makeDepositNote({ depositor: this.relayer.address, amount });
      const rec = this.makeRec(note, { createdAt: Date.now(), referralClaim: true });
      u.notes.push(rec);
      u.refClaimableWei = "0";
      u.refClaimedWei = (BigInt(u.refClaimedWei || "0") + amount).toString();
      // Persist the cooldown start with the ledger debit, before
      // broadcast; kept even if the tx fails and the ledger rolls
      // back, so failed claims cannot be retried in a spam loop.
      u.refLastClaimAt = Date.now();
      this.save();
      try {
        const tx = await this.broadcast((nonce) => this.shield.deposit(
          P.ownerId(note.ownerSecret), note.blinding,
          { value: amount, gasLimit: this.cfg.sweepGasLimit, gasPrice, nonce }));
        rec.depositTx = tx.hash; this.save();
        const receipt = await this.waitReceipt(tx, 35000);
        if (receipt.status !== 1) throw new Error("execution reverted");
        const ev = this.events(receipt).find((e) => e.name === "Deposit");
        rec.index = Number(ev.args.index); rec.pendingDeposit = false;
        this.save();
        this.syncTree().catch(() => {});
        return { claimedWei: amount.toString(), txHash: tx.hash,
                 shieldedBnbWei: this.balances(u).bnb.toString() };
      } catch (e) {
        if (e && e.code === "TX_UNKNOWN") { this.save(); throw humanError(e, "领取返佣"); }
        // Roll the ledger back so the user can retry.
        u.notes = u.notes.filter((n) => n !== rec);
        u.refClaimableWei = amount.toString();
        u.refClaimedWei = (BigInt(u.refClaimedWei) - amount).toString();
        this.save();
        throw humanError(e, "领取返佣");
      }
    });
  }

  // User credential (like a private key): exports deposit key + all
  // unspent note secrets. Whoever holds it can import on the website
  // and withdraw without the bot/server. Losing it + losing TG access
  // = funds unrecoverable. Treat exactly like a private key.
  exportCredential(chatId) {
    // Frozen accounts cannot export either: the credential would bypass
    // the freeze via website self-custody withdrawal. Operator unfreezes
    // by removing the chatId from denylist.json / env.
    this.risk.assertNotFrozen(chatId, "export");
    const u = this.user(chatId);
    const payload = { v: 1, kind: "unnamed-credential", router: this.cfg.router,
      chainId: this.cfg.chainId, depositAddress: u.depositAddress,
      depositKey: this.vault.dec(u.keyEnc).pk,
      notes: u.notes.filter((n) => !n.spent && !n.pendingDeposit)
        .map((n) => ({ token: n.token, amount: n.amount, index: n.index,
                       secret: this.vault.dec(n.secretEnc) })) };
    return Buffer.from(JSON.stringify(payload)).toString("base64");
  }
  importCredential(chatId, credentialB64) {
    this.risk.assertNotFrozen(chatId, "import");
    const p = JSON.parse(Buffer.from(credentialB64, "base64").toString("utf8"));
    if (p.kind !== "unnamed-credential") throw new Error("凭证格式不对");
    const u = this.user(chatId);
    let added = 0;
    for (const n of p.notes) {
      if (u.notes.some((x) => x.index === n.index)) continue;
      const note = N.deserializeNote(n.secret);
      u.notes.push({ token: n.token, amount: n.amount, index: n.index,
        spent: false, pendingDeposit: false, secretEnc: this.vault.enc(n.secret) });
      added++;
    }
    this.save();
    return { added };
  }

  async withdraw(chatId, amountW, recipient) {
    if (!ethers.isAddress(recipient)) throw new Error("收款地址不对");
    // Re-screen at execution time (denylist may have changed since prepare).
    this.risk.assertNotFrozen(chatId, "withdraw");
    await this.risk.assertAddressAllowed(recipient, "recipient", chatId);
    // Per-user queue: proving here no longer blocks other users' buys.
    return this.enqueueUser(chatId, async () => {
      const u = this.riskCounters(this.user(chatId));
      const today = new Date().toISOString().slice(0, 10);
      if (u.withdrawDay !== today) { u.withdrawDay = today; u.withdrawnToday = "0"; }
      if (BigInt(u.withdrawnToday) + amountW > this.cfg.dailyWithdrawCapWei)
        throw new Error("超过每日提现限额");
      if (u.withdrawCountToday >= this.risk.limits.dailyWithdrawCount)
        throw new Error("超过每日提现次数限额");
      // split across multiple notes if needed
      let remaining = amountW; const txHashes = [];
      let sentWei = 0n, unknownChunkWei = 0n, lastErr = null;
      while (remaining > 0n) {
        const cands = u.notes.filter((n) => !n.spent && !n.pendingDeposit && !n.reservedBy && !n.unknownTx && !n.token)
          .sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : -1));
        if (!cands.length) { lastErr = new Error("隐私 BNB 不足"); break; }
        const rec = cands[0];
        const chunk = BigInt(rec.amount) < remaining ? BigInt(rec.amount) : remaining;
        let done = false; lastErr = null;
        for (let attempt = 0; attempt < 4 && !done; attempt++) {
          await this.syncTree();
          const note = this.noteOf(rec);
          const built = N.buildWithdrawInput({ note, tree: this.tree, recipient, amountW: chunk });
          const { proof, publicSignals } = await N.proveWithdraw(built.input);
          const { proof16 } = await N.proofToCalldata(proof, publicSignals);
          let changeRec = null;
          if (built.changeNote) {
            changeRec = this.makeRec(built.changeNote);
            u.notes.push(changeRec); this.save();
          }
          try {
            const tx = await this.broadcast((nonce) => this.shield.withdraw(proof16, publicSignals, ethers.ZeroAddress, recipient, chunk, { nonce }));
            if (changeRec) { changeRec.txHash = tx.hash; this.save(); }
            const receipt = await this.waitReceipt(tx);
            // A reverted withdraw must never mark the note spent.
            if (receipt.status !== 1) throw new Error("execution reverted");
            let mintedIdx = null;
            if (changeRec) {
              const minted = this.events(receipt).filter((e) => e.name === "NoteMinted");
              if (!minted.length) throw new Error("withdraw: no NoteMinted for change note");
              mintedIdx = Number(minted[0].args.index);
            }
            rec.spent = true; delete rec.reservedBy;
            if (changeRec) { changeRec.index = mintedIdx; changeRec.pendingDeposit = false; }
            txHashes.push(tx.hash); remaining -= chunk; sentWei += chunk;
            this.save(); done = true;
          } catch (e) {
            if (e && e.code === "TX_UNKNOWN") {
              // May still land: keep change note + reservation state,
              // report partial/unknown instead of claiming failure.
              unknownChunkWei = chunk; lastErr = e;
              rec.unknownTx = e.txHash || null; this.save();
              done = true; remaining = 0n; // stop; outcome unknown
              break;
            }
            if (changeRec) u.notes = u.notes.filter((n) => n !== changeRec);
            this.save(); lastErr = e; // stale root from concurrent trades -> retry
          }
        }
        if (!done) break;
      }
      if (sentWei > 0n) {
        u.withdrawnToday = (BigInt(u.withdrawnToday) + sentWei).toString();
        u.withdrawCountToday++;
        if (sentWei >= (this.cfg.dailyWithdrawCapWei * 4n) / 5n)
          this.risk.alert("large_withdraw", { chatId: String(chatId), address: recipient,
            amountWei: sentWei.toString(), txHash: txHashes[txHashes.length - 1] });
        this.save();
      }
      const partial = sentWei < amountW;
      if (partial && sentWei === 0n && unknownChunkWei === 0n)
        throw humanError(lastErr || new Error("提现失败"), "提现");
      return { txHash: txHashes[txHashes.length - 1] || null, txHashes,
        amountWei: sentWei.toString(), requestedWei: amountW.toString(),
        partial, unknownWei: unknownChunkWei.toString(), recipient,
        error: partial && lastErr ? humanError(lastErr, "提现").message : null };
    });
  }
}

// Aggregate headcounts ONLY — never chatIds, addresses or balances.
// Published for the operator dashboard via a stats file the relayer
// serves read-only at GET /v1/users/stats. depositedUsers counts users
// with at least one swept deposit note (depositTx set, referral claims
// excluded); holdingUsers counts users with a settled unspent note.
function computeUserStats(db, now = Date.now()) {
  const users = Object.values((db && db.users) || {});
  const day = 24 * 3600 * 1000;
  let depositedUsers = 0, holdingUsers = 0, tradedUsers = 0, totalTrades = 0;
  let invitedUsers = 0, inviters = 0, referralEarners = 0;
  let newUsers24h = 0, newUsers7d = 0;
  for (const u of users) {
    const notes = Array.isArray(u.notes) ? u.notes : [];
    if (notes.some((n) => n.depositTx && !n.referralClaim)) depositedUsers++;
    if (notes.some((n) => !n.spent && !n.pendingDeposit)) holdingUsers++;
    const trades = Number(u.tradeCountTotal || 0);
    if (trades > 0) tradedUsers++;
    totalTrades += trades;
    if (u.referrer) invitedUsers++;
    if (u.refSlot) inviters++;
    if (BigInt(u.refEarnedWei || "0") > 0n) referralEarners++;
    const age = now - Number(u.createdAt || 0);
    if (u.createdAt && age <= day) newUsers24h++;
    if (u.createdAt && age <= 7 * day) newUsers7d++;
  }
  return { totalUsers: users.length, newUsers24h, newUsers7d,
    depositedUsers, holdingUsers, tradedUsers, totalTrades,
    invitedUsers, inviters, referralEarners, updatedAt: now };
}

module.exports = { Custody, Vault, DEFAULTS, humanError, computeUserStats, TOKEN_DEPOSIT_WHITELIST };
