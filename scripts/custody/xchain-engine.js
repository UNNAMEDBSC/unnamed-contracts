// UNNAMED TG bot — multichain custodial buy engine (子任务B, 2026-12-23).
//
// Scope: user pastes a token contract on Ethereum / Base / X Layer /
// Robinhood Chain; the bot quotes the deepest Uniswap V2/V3 pool,
// takes a 1% service fee, and trades from the user's existing custody
// deposit wallet (same EVM address on every chain; key stays in the
// custody vault — this module NEVER sees a private key, it only
// builds unsigned transactions for the custody signer to execute).
//
// PRIVACY WORDING (must match bot copy): this is custodial delegated
// trading （托管代买）. The server knows the user's positions and PnL.
// Do NOT promise privacy / hidden holdings here — that is the BSC
// ShieldRouter pool only. Single-trade amount/time are public on-chain
// as usual.
//
// CJS port for custody service (子任务D, 2026-12-23): converted from
// multichain.js (ESM) with chain-verify.md corrections applied:
//  1. Base SwapRouter02 -> 0x2626664c2603336E57B271c5C0b26F421741e481
//     (the ESM copy's address had NO code on-chain — black hole).
//  2. X Layer Uniswap V2 factory/router filled in (was null); its
//     mainstream pools are dust, the shallow/impact gates must pass
//     before any V2 route can execute.
//  3. Base USDT 0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2 added
//     (the 0x50c5... candidate is DAI, not USDT).
// Plus: price-impact hard block tightened 25% -> 15% (custodial
// users cannot see the pool), Base default RPC moved off
// mainnet.base.org (connection drops in verification) to publicnode,
// X Layer native USDC added as a routing stable, RPC fetch timeout,
// and selfCheckRouters() startup getCode check for every router /
// quoter / factory so a mistyped address can never silently trade.

"use strict";
const { ethers } = require("ethers");

// ------------------------------------------------------------------
// Chain config. RPC overridable per chain via env:
//   MC_RPC_ETHEREUM / MC_RPC_BASE / MC_RPC_XLAYER / MC_RPC_ROBINHOOD
// Fee recipient (1% service fee) via env MC_FEE_RECIPIENT; the caller
// may also pass feeRecipient per call. No default is hardcoded on
// purpose — wiring must set it explicitly (deploy wallet).
// ------------------------------------------------------------------

const SERVICE_FEE_BPS = 100; // 1%
const DEFAULT_SLIPPAGE_BPS = 300; // 3% minOut buffer
const IMPACT_WARN_BPS = 300; // >3% price impact: warn
const IMPACT_BLOCK_BPS = 1500; // >15% price impact: block (tightened from 25%, chain-verify.md)
const DEPTH_RATIO_BLOCK = 10n; // deepest pool >10x exec pool: block (NIAO rule)

const CHAINS = {
  ethereum: {
    key: "ethereum",
    chainId: 1,
    name: "Ethereum",
    nativeSymbol: "ETH",
    rpcEnv: "MC_RPC_ETHEREUM",
    rpcDefault: "https://ethereum-rpc.publicnode.com",
    explorer: "https://etherscan.io",
    wrappedNative: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
    // Uniswap V2 / V3 — well-known public deployments, 待核实 (subtask A)
    v2: {
      factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f",
      router: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D", // Router02
    },
    v3: {
      factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45", // SwapRouter02
      quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e", // QuoterV2
      feeTiers: [100, 500, 3000, 10000],
    },
    stables: [
      { symbol: "USDT", address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6 },
      { symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6 },
    ],
    // Shallow-pool gate: exec pool wrapped-native side below this blocks
    // the buy. BSC bot uses 0.5 BNB (~$225); 0.1 ETH is the same order.
    minPoolNativeWei: ethers.parseEther("0.1"),
  },
  base: {
    key: "base",
    chainId: 8453,
    name: "Base",
    nativeSymbol: "ETH",
    rpcEnv: "MC_RPC_BASE",
    rpcDefault: "https://base.publicnode.com", // mainnet.base.org dropped connections in verification; env MC_RPC_BASE overrides
    explorer: "https://basescan.org",
    wrappedNative: "0x4200000000000000000000000000000000000006", // WETH
    v2: {
      factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", // 待核实
      router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24", // 待核实
    },
    v3: {
      factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", // 待核实
      router: "0x2626664c2603336E57B271c5C0b26F421741e481", // SwapRouter02, chain-verified 2026-12-23 (old copy had no code)
      quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a", // QuoterV2, 待核实
      feeTiers: [100, 500, 3000, 10000],
    },
    stables: [
      { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
      { symbol: "USDT", address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", decimals: 6 }, // chain-verified 2026-12-23
    ],
    minPoolNativeWei: ethers.parseEther("0.1"),
  },
  xlayer: {
    key: "xlayer",
    chainId: 196,
    name: "X Layer",
    nativeSymbol: "OKB",
    rpcEnv: "MC_RPC_XLAYER",
    rpcDefault: "https://rpc.xlayer.tech",
    explorer: "https://www.oklink.com/xlayer",
    wrappedNative: "0xe538905cf8410324e03A5A23C1c177a474D59b2b", // WOKB (doc-verified 2026-12-23)
    // Official Uniswap V2 exists (chain-verified 2026-12-23,
    // allPairsLength 14,275) but mainstream V2 pools are dust
    // (1 OKB -> 0.0457 USDT0 vs fair 81.4): V2 candidates must pass
    // the shallow-depth + 15% impact gates like every other route.
    // Value is launchpad-graduate tokens, not mainstream pairs.
    v2: {
      factory: "0xDf38F24fE153761634Be942F9d859f3DBA857E95",
      router: "0x182a927119d56008d921126764bf884221b10f59", // Router02
    },
    v3: {
      factory: "0x4B2ab38DBF28D31D467aA8993f6c2585981D6804", // doc-verified (eth_getCode)
      router: "0x4f0C28f5926AFDA16bf2506D5D9e57Ea190f9bcA", // SwapRouter02, doc-verified
      quoter: "0xD1b797D92d87B688193A2B976eFc8D577D204343", // QuoterV2, 待核实
      feeTiers: [100, 500, 3000, 10000],
    },
    stables: [
      { symbol: "USDG", address: "0x4ae46a509F6b1D9056937BA4500cb143933D2dc8", decimals: 6 }, // decimals 待核实
      { symbol: "USDT0", address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", decimals: 6 },
      // Circle-native USDC only; bridge USDC / USDC.e pools are dust
      // and must never be routing stables (chain-verify.md).
      { symbol: "USDC", address: "0xB6CEceAB302E2E4948951eE7843FC24E92933061", decimals: 6 },
    ],
    minPoolNativeWei: ethers.parseEther("3"), // ~3 OKB ≈ BSC gate order of magnitude
  },
  robinhood: {
    key: "robinhood",
    chainId: 4663,
    name: "Robinhood Chain",
    nativeSymbol: "ETH",
    rpcEnv: "MC_RPC_ROBINHOOD",
    rpcDefault: "https://rpc.mainnet.chain.robinhood.com",
    explorer: "https://robinhoodchain.blockscout.com",
    wrappedNative: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", // WETH, 待核实
    v2: {
      factory: "0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f", // 待核实
      router: "0x89e5DB8B5aA49aA85AC63f691524311AEB649eba", // 待核实
    },
    v3: {
      factory: "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA", // 待核实
      router: "0xCaf681a66D020601342297493863E78C959E5cb2", // SwapRouter02, 待核实
      quoter: "0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7", // QuoterV2, 待核实
      feeTiers: [100, 500, 3000, 10000],
    },
    stables: [
      { symbol: "USDG", address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", decimals: 6 }, // 待核实
    ],
    minPoolNativeWei: ethers.parseEther("0.1"),
    // NOTE: Robinhood Chain liquidity is heavily Uniswap V4 (stock
    // tokens / USDG). V4 routing is NOT in this module yet; a token
    // whose only pool is V4 will quote as "no route" and be blocked,
    // never silently routed into a shallow V2/V3 pool.
  },
};

const BY_ID = new Map(Object.values(CHAINS).map((c) => [c.chainId, c]));

function getChain(chain) {
  if (chain && typeof chain === "object" && chain.key && CHAINS[chain.key]) return CHAINS[chain.key];
  const c = typeof chain === "number" ? BY_ID.get(chain) : CHAINS[String(chain).toLowerCase()];
  if (!c) throw new Error(`unknown chain: ${chain} (use ${Object.keys(CHAINS).join("/")})`);
  return c;
}

const _providers = new Map();
function getProvider(chain, rpcUrl) {
  const c = getChain(chain);
  const url = rpcUrl || process.env[c.rpcEnv] || c.rpcDefault;
  const cacheKey = `${c.key}:${url}`;
  if (!_providers.has(cacheKey)) {
    const req = new ethers.FetchRequest(url);
    req.timeout = 12000; // a hung public RPC must not stall a user queue
    const p = new ethers.JsonRpcProvider(req, c.chainId, { staticNetwork: true });
    p.pollingInterval = 2000;
    _providers.set(cacheKey, p);
  }
  return _providers.get(cacheKey);
}

// ------------------------------------------------------------------
// ABIs (minimal)
// ------------------------------------------------------------------
const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
];
const V2_FACTORY_ABI = ["function getPair(address,address) view returns (address)"];
const V2_PAIR_ABI = [
  "function getReserves() view returns (uint112,uint112,uint32)",
  "function token0() view returns (address)",
];
const V2_ROUTER_ABI = [
  "function getAmountsOut(uint256,address[]) view returns (uint256[])",
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256,address[],address,uint256) payable",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)",
];
const V3_FACTORY_ABI = ["function getPool(address,address,uint24) view returns (address)"];
const V3_POOL_ABI = ["function liquidity() view returns (uint128)"];
const QUOTER_ABI = [
  "function quoteExactInputSingle((address,address,uint256,uint24,uint160)) returns (uint256,uint160,uint32,uint256)",
];
const SWAP_ROUTER02_ABI = [
  "function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160)) payable returns (uint256)",
  "function exactInput((bytes,address,uint256,uint256)) payable returns (uint256)",
  "function unwrapWETH9(uint256,address) payable",
  "function multicall(bytes[]) payable returns (bytes[])",
  "function refundETH() payable",
];

const erc20Iface = new ethers.Interface(ERC20_ABI);
const v2RouterIface = new ethers.Interface(V2_ROUTER_ABI);
const swapRouterIface = new ethers.Interface(SWAP_ROUTER02_ABI);

// ------------------------------------------------------------------
// 1% service fee
// ------------------------------------------------------------------
function applyServiceFee(amountWei, feeBps = SERVICE_FEE_BPS) {
  const gross = BigInt(amountWei);
  const fee = (gross * BigInt(feeBps)) / 10000n;
  return { gross, fee, net: gross - fee, feeBps };
}

function feeRecipientOf(opts = {}) {
  const r = opts.feeRecipient || process.env.MC_FEE_RECIPIENT || "";
  return r && ethers.isAddress(r) ? ethers.getAddress(r) : null;
}

// ------------------------------------------------------------------
// Pool discovery + quoting
//
// Candidate routes (buy: native -> token; sell: token -> native):
//   V2 direct   [W, token]
//   V2 2-hop    [W, stable, token]           (per stable)
//   V3 direct   W/token each fee tier
//   V3 2-hop    W/stable -> stable/token     (best tier per leg)
// Depth is measured in wrapped-native wei held by the pool (V2:
// reserve; V3: balanceOf — concentrated liquidity means balance is a
// magnitude proxy, not executable depth; the impact gate is the real
// protection, same caveat as the BSC bot).
// ------------------------------------------------------------------

async function tokenMeta(provider, token) {
  const c = new ethers.Contract(token, ERC20_ABI, provider);
  const [symbol, decimals] = await Promise.all([
    c.symbol().catch(() => "?"),
    c.decimals().catch(() => 18),
  ]);
  return { address: ethers.getAddress(token), symbol, decimals: Number(decimals) };
}

async function v2Candidates(chain, provider, token, direction, amountIn) {
  if (!chain.v2) return [];
  const W = chain.wrappedNative;
  const factory = new ethers.Contract(chain.v2.factory, V2_FACTORY_ABI, provider);
  const router = new ethers.Contract(chain.v2.router, V2_ROUTER_ABI, provider);
  const wrapped = new ethers.Contract(W, ERC20_ABI, provider);
  const out = [];

  const legs = [{ via: null, path: direction === "buy" ? [W, token] : [token, W] }];
  for (const s of chain.stables) {
    legs.push({
      via: s,
      path: direction === "buy" ? [W, s.address, token] : [token, s.address, W],
    });
  }

  for (const leg of legs) {
    // Every hop must have a pair; depth = wrapped-native reserve of the
    // native-side pair (for 2-hop, the W/stable pair), plus we record
    // the token-side pair's quote reserve converted at spot for the
    // shallow check on the token leg.
    let ok = true;
    let depthNativeWei = null;
    let tokenLegQuoteNativeWei = null;
    for (let i = 0; i + 1 < leg.path.length; i++) {
      const [a, b] = [leg.path[i], leg.path[i + 1]];
      const pairAddr = await factory.getPair(a, b).catch(() => ethers.ZeroAddress);
      if (!pairAddr || pairAddr === ethers.ZeroAddress) { ok = false; break; }
      const pair = new ethers.Contract(pairAddr, V2_PAIR_ABI, provider);
      const [t0, reserves] = await Promise.all([pair.token0(), pair.getReserves()]).catch(() => [null, null]);
      if (!t0) { ok = false; break; }
      const reserveOf = (addr) =>
        t0.toLowerCase() === addr.toLowerCase() ? reserves[0] : reserves[1];
      if (a.toLowerCase() === W.toLowerCase() || b.toLowerCase() === W.toLowerCase()) {
        depthNativeWei = reserveOf(W);
      }
      if (a.toLowerCase() === token.toLowerCase() || b.toLowerCase() === token.toLowerCase()) {
        const quoteAddr = a.toLowerCase() === token.toLowerCase() ? b : a;
        if (quoteAddr.toLowerCase() === W.toLowerCase()) {
          tokenLegQuoteNativeWei = reserveOf(W);
        } else {
          // stable-quoted token leg: convert stable reserve to native
          // at the W/stable spot price.
          const wsPairAddr = await factory.getPair(W, quoteAddr).catch(() => ethers.ZeroAddress);
          if (wsPairAddr && wsPairAddr !== ethers.ZeroAddress) {
            const wsPair = new ethers.Contract(wsPairAddr, V2_PAIR_ABI, provider);
            const [wt0, wr] = await Promise.all([wsPair.token0(), wsPair.getReserves()]).catch(() => [null, null]);
            if (wt0) {
              const wRes = wt0.toLowerCase() === W.toLowerCase() ? wr[0] : wr[1];
              const sRes = wt0.toLowerCase() === W.toLowerCase() ? wr[1] : wr[0];
              if (sRes > 0n) tokenLegQuoteNativeWei = (reserveOf(quoteAddr) * wRes) / sRes;
            }
          }
        }
      }
      leg.pair = pairAddr; // last hop pair, for display
    }
    if (!ok) continue;
    const amounts = await router.getAmountsOut(amountIn, leg.path).catch(() => null);
    if (!amounts || amounts[amounts.length - 1] === 0n) continue;
    const depth = [depthNativeWei, tokenLegQuoteNativeWei].filter((x) => x !== null);
    out.push({
      kind: "v2",
      via: leg.via ? leg.via.symbol : null,
      path: leg.path,
      pool: leg.pair,
      amountOut: amounts[amounts.length - 1],
      // exec depth = shallowest leg in native terms
      depthNativeWei: depth.length ? depth.reduce((m, x) => (x < m ? x : m)) : 0n,
    });
  }
  return out;
}

async function v3QuoteLeg(chain, provider, tokenIn, tokenOut, amountIn) {
  // Best-output tier for one leg; returns null if no pool quotes.
  const factory = new ethers.Contract(chain.v3.factory, V3_FACTORY_ABI, provider);
  const quoter = new ethers.Contract(chain.v3.quoter, QUOTER_ABI, provider);
  const quoted = await Promise.all(chain.v3.feeTiers.map(async (fee) => {
    const pool = await factory.getPool(tokenIn, tokenOut, fee).catch(() => ethers.ZeroAddress);
    if (!pool || pool === ethers.ZeroAddress) return null;
    const res = await quoter.quoteExactInputSingle
      .staticCall([tokenIn, tokenOut, amountIn, fee, 0])
      .catch(() => null);
    if (!res || res[0] === 0n) return null;
    return { fee, pool, amountOut: res[0] };
  }));
  return quoted.filter(Boolean)
    .reduce((best, q) => (!best || q.amountOut > best.amountOut ? q : best), null);
}

async function v3PoolNativeDepth(chain, provider, pool) {
  const wrapped = new ethers.Contract(chain.wrappedNative, ERC20_ABI, provider);
  return wrapped.balanceOf(pool).catch(() => 0n);
}

async function v3Candidates(chain, provider, token, direction, amountIn) {
  const W = chain.wrappedNative;
  const factory = new ethers.Contract(chain.v3.factory, V3_FACTORY_ABI, provider);
  const quoter = new ethers.Contract(chain.v3.quoter, QUOTER_ABI, provider);
  const out = [];

  // Direct W/token, every tier as its own candidate (depth differs).
  const [tin, tout] = direction === "buy" ? [W, token] : [token, W];
  const direct = await Promise.all(chain.v3.feeTiers.map(async (fee) => {
    const pool = await factory.getPool(tin, tout, fee).catch(() => ethers.ZeroAddress);
    if (!pool || pool === ethers.ZeroAddress) return null;
    const res = await quoter.quoteExactInputSingle
      .staticCall([tin, tout, amountIn, fee, 0])
      .catch(() => null);
    if (!res || res[0] === 0n) return null;
    return {
      kind: "v3",
      via: null,
      feeTier: fee,
      pool,
      path: [tin, tout],
      amountOut: res[0],
      depthNativeWei: await v3PoolNativeDepth(chain, provider, pool),
    };
  }));
  out.push(...direct.filter(Boolean));

  // 2-hop via each stable: best tier per leg, chained quote.
  const viaStable = await Promise.all(chain.stables.map(async (s) => {
    const leg1 = direction === "buy"
      ? await v3QuoteLeg(chain, provider, W, s.address, amountIn)
      : await v3QuoteLeg(chain, provider, token, s.address, amountIn);
    if (!leg1) return null;
    const leg2 = direction === "buy"
      ? await v3QuoteLeg(chain, provider, s.address, token, leg1.amountOut)
      : await v3QuoteLeg(chain, provider, s.address, W, leg1.amountOut);
    if (!leg2) return null;
    // Depth proxy: native balance of the native-side pool; token leg
    // depth is covered by the impact gate (stable balance conversion
    // would need a second spot read — noted as TODO for wiring).
    const nativePool = direction === "buy" ? leg1.pool : leg2.pool;
    return {
      kind: "v3",
      via: s.symbol,
      feeTiers: [leg1.fee, leg2.fee],
      pool: direction === "buy" ? leg2.pool : leg1.pool,
      path: direction === "buy" ? [W, s.address, token] : [token, s.address, W],
      amountOut: leg2.amountOut,
      depthNativeWei: await v3PoolNativeDepth(chain, provider, nativePool),
    };
  }));
  out.push(...viaStable.filter(Boolean));
  return out;
}

// Price impact via a small probe quote on the same route shape:
// impact = 1 - (out/in) / (probeOut/probeIn). Uniform across V2/V3.
async function probeImpactBps(chain, provider, token, direction, route, amountIn) {
  const probeIn = amountIn / 1000n;
  if (probeIn === 0n) return 0;
  const cands = route.kind === "v2"
    ? await v2Candidates(chain, provider, token, direction, probeIn)
    : await v3Candidates(chain, provider, token, direction, probeIn);
  const same = cands.find((c) =>
    c.kind === route.kind &&
    (c.via || null) === (route.via || null) &&
    (route.kind === "v2" || c.feeTier === route.feeTier || JSON.stringify(c.feeTiers) === JSON.stringify(route.feeTiers)));
  if (!same || same.amountOut === 0n) return 0;
  // ratio = (out * probeIn) / (in * probeOut), scaled 1e6
  const ratioPpm = (route.amountOut * probeIn * 1000000n) / (amountIn * same.amountOut);
  const impactPpm = ratioPpm >= 1000000n ? 0n : 1000000n - ratioPpm;
  return Number(impactPpm / 100n); // ppm -> bps
}

/**
 * Quote a buy: amountInWei is GROSS native (before 1% fee). The swap
 * itself runs on net = gross - fee; the fee is a separate native
 * transfer to the fee recipient (see buildBuy).
 */
async function quoteToken(chainKey, tokenAddress, amountInWei, opts = {}) {
  return quote(chainKey, tokenAddress, amountInWei, "buy", opts);
}

/** Quote a sell: amountInWei is token amount; 1% fee comes out of the
 *  native proceeds (expected fee reported; actual fee is computed on
 *  the received amount at execution). */
async function quoteSell(chainKey, tokenAddress, tokenAmountWei, opts = {}) {
  return quote(chainKey, tokenAddress, tokenAmountWei, "sell", opts);
}

async function quote(chainKey, tokenAddress, amountInWei, direction, opts) {
  const chain = getChain(chainKey);
  if (!ethers.isAddress(tokenAddress)) throw new Error(`bad token address: ${tokenAddress}`);
  const token = ethers.getAddress(tokenAddress);
  const provider = opts.provider || getProvider(chain, opts.rpcUrl);
  const grossIn = BigInt(amountInWei);
  if (grossIn <= 0n) throw new Error("amountIn must be > 0");
  const feeBps = opts.feeBps ?? SERVICE_FEE_BPS;
  const slippageBps = opts.slippageBps ?? DEFAULT_SLIPPAGE_BPS;

  // Buy: fee skimmed from input, swap runs on net.
  // Sell: full token amount swaps, fee skimmed from native output.
  const swapIn = direction === "buy" ? applyServiceFee(grossIn, feeBps).net : grossIn;

  const meta = await tokenMeta(provider, token);
  const [v2, v3] = await Promise.all([
    v2Candidates(chain, provider, token, direction, swapIn),
    v3Candidates(chain, provider, token, direction, swapIn),
  ]);
  const candidates = [...v2, ...v3].sort((a, b) => (b.amountOut > a.amountOut ? 1 : -1));

  const base = {
    chain: chain.key,
    chainId: chain.chainId,
    direction,
    token: meta,
    grossIn,
    swapIn,
    feeBps,
    pools: candidates.map((c) => ({
      kind: c.kind, via: c.via, feeTier: c.feeTier ?? null,
      feeTiers: c.feeTiers ?? null, pool: c.pool,
      amountOut: c.amountOut, depthNativeWei: c.depthNativeWei,
    })),
    ts: Date.now(),
  };

  if (!candidates.length) {
    return {
      ...base, ok: false, blocked: true,
      blockReason: `no ${chain.name} V2/V3 pool route for this token (main pool may be V4 or another DEX — not supported yet)`,
      warnings: [],
    };
  }

  const route = candidates[0]; // best output = executable route
  const deepest = candidates.reduce((m, c) => (c.depthNativeWei > m.depthNativeWei ? c : m));
  const impactBps = await probeImpactBps(chain, provider, token, direction, route, swapIn);

  const warnings = [];
  let blockReason = null;
  if (route.depthNativeWei < chain.minPoolNativeWei) {
    blockReason = `shallow pool: exec depth ${ethers.formatEther(route.depthNativeWei)} ${chain.nativeSymbol} < gate ${ethers.formatEther(chain.minPoolNativeWei)} ${chain.nativeSymbol}`;
  } else if (
    deepest !== route &&
    deepest.depthNativeWei > route.depthNativeWei * DEPTH_RATIO_BLOCK &&
    route.amountOut * 100n < deepest.amountOut * 90n
  ) {
    // NIAO rule, adapted: on BSC the exec channel was restricted, so a
    // >10x deeper main pool alone blocked. Here every discovered pool
    // is executable and V3 depth is a balanceOf proxy (concentrated
    // liquidity inflates it), so depth ratio alone false-blocks (Base
    // BRETT: best route 12 ETH "depth" vs 300 ETH in another tier at a
    // worse price). Block only when the exec price is also >10% worse
    // than the deepest pool's price — that is the actual NIAO harm.
    blockReason = `exec price >10% worse than deepest pool (exec depth ${ethers.formatEther(route.depthNativeWei)} vs deepest ${ethers.formatEther(deepest.depthNativeWei)} ${chain.nativeSymbol})`;
  } else if (impactBps > IMPACT_BLOCK_BPS) {
    blockReason = `price impact ${(impactBps / 100).toFixed(2)}% > ${IMPACT_BLOCK_BPS / 100}% gate`;
  }
  if (!blockReason && impactBps > IMPACT_WARN_BPS) {
    warnings.push(`price impact ${(impactBps / 100).toFixed(2)}% — confirm page must show this`);
  }
  if (route.kind === "v3") {
    warnings.push("V3 route: fee-on-transfer tokens are not specially handled; minOut is the protection");
  }

  const amountOut = route.amountOut;
  const minOut = (amountOut * BigInt(10000 - slippageBps)) / 10000n;
  const fee = direction === "buy"
    ? applyServiceFee(grossIn, feeBps).fee
    : applyServiceFee(amountOut, feeBps).fee; // expected; settle on actual
  const netOut = direction === "buy" ? amountOut : amountOut - fee;

  return {
    ...base,
    ok: !blockReason,
    blocked: !!blockReason,
    blockReason,
    warnings,
    route: {
      kind: route.kind, via: route.via, feeTier: route.feeTier ?? null,
      feeTiers: route.feeTiers ?? null, pool: route.pool, path: route.path,
      depthNativeWei: route.depthNativeWei,
    },
    deepestDepthNativeWei: deepest.depthNativeWei,
    amountOut, // gross out of the swap
    netOut, // what the user keeps (buy: tokens; sell: native after fee)
    minOut,
    slippageBps,
    priceImpactBps: impactBps,
    feeWei: fee, // native wei (buy: from input; sell: expected from output)
  };
}

// ------------------------------------------------------------------
// Transaction builders. All return unsigned tx objects
// { to, value, data, description } for the custody signer.
// Buy txs: [feeTransfer?, swap]. Sell txs: [approve?, swap] and the
// fee is settled after execution via buildFeeTransfer(actualOut).
// ------------------------------------------------------------------

function deadlineOf(opts = {}) {
  return BigInt(Math.floor(Date.now() / 1000) + (opts.deadlineSec ?? 600));
}

function buildFeeTransfer(chainKey, feeWei, opts = {}) {
  const chain = getChain(chainKey);
  const to = feeRecipientOf(opts);
  if (!to) throw new Error("fee recipient not set: pass opts.feeRecipient or env MC_FEE_RECIPIENT");
  if (BigInt(feeWei) <= 0n) return null;
  return {
    to, value: BigInt(feeWei), data: "0x",
    description: `service fee 1% (${ethers.formatEther(feeWei)} ${chain.nativeSymbol})`,
  };
}

function encodeV3Path(path, feeTiers) {
  const types = [];
  const values = [];
  path.forEach((addr, i) => {
    types.push("address"); values.push(addr);
    if (i < feeTiers.length) { types.push("uint24"); values.push(feeTiers[i]); }
  });
  return ethers.solidityPacked(types, values);
}

async function buildBuy(chainKey, tokenAddress, grossNativeWei, recipient, opts = {}) {
  const chain = getChain(chainKey);
  const q = opts.quote || (await quoteToken(chain, tokenAddress, grossNativeWei, opts));
  if (q.blocked) throw new Error(`buy blocked: ${q.blockReason}`);
  const txs = [];
  const feeTx = buildFeeTransfer(chain, q.feeWei, opts);
  if (feeTx) txs.push(feeTx);

  const W = chain.wrappedNative;
  if (q.route.kind === "v2") {
    txs.push({
      to: chain.v2.router,
      value: q.swapIn,
      data: v2RouterIface.encodeFunctionData(
        "swapExactETHForTokensSupportingFeeOnTransferTokens",
        [q.minOut, q.route.path, recipient, deadlineOf(opts)]),
      description: `buy ${q.token.symbol} via V2${q.route.via ? " via " + q.route.via : ""} (FoT-safe)`,
    });
  } else if (!q.route.via) {
    txs.push({
      to: chain.v3.router,
      value: q.swapIn,
      data: swapRouterIface.encodeFunctionData("exactInputSingle", [[
        W, q.token.address, q.route.feeTier, recipient, q.swapIn, q.minOut, 0,
      ]]),
      description: `buy ${q.token.symbol} via V3 fee ${q.route.feeTier}`,
    });
  } else {
    txs.push({
      to: chain.v3.router,
      value: q.swapIn,
      data: swapRouterIface.encodeFunctionData("exactInput", [[
        encodeV3Path(q.route.path, q.route.feeTiers), recipient, q.swapIn, q.minOut,
      ]]),
      description: `buy ${q.token.symbol} via V3 via ${q.route.via}`,
    });
  }
  return { quote: q, txs };
}

async function buildSell(chainKey, tokenAddress, tokenAmountWei, recipient, opts = {}) {
  const chain = getChain(chainKey);
  const q = opts.quote || (await quoteSell(chain, tokenAddress, tokenAmountWei, opts));
  if (q.blocked) throw new Error(`sell blocked: ${q.blockReason}`);
  const amountIn = BigInt(tokenAmountWei);
  const spender = q.route.kind === "v2" ? chain.v2.router : chain.v3.router;
  const txs = [];

  // Approve exact amount (never unlimited). USDT-style tokens revert on
  // non-zero -> non-zero approve, so reset to 0 first when needed.
  // opts.owner (custody wallet) enables the allowance check; without it
  // we always emit the approve.
  let allowance = 0n;
  if (opts.owner) {
    const provider = opts.provider || getProvider(chain, opts.rpcUrl);
    allowance = await new ethers.Contract(q.token.address, ERC20_ABI, provider)
      .allowance(opts.owner, spender).catch(() => 0n);
  }
  if (allowance < amountIn) {
    if (allowance > 0n) {
      txs.push({
        to: q.token.address, value: 0n,
        data: erc20Iface.encodeFunctionData("approve", [spender, 0]),
        description: `reset ${q.token.symbol} allowance to 0 (USDT-style approve)`,
      });
    }
    txs.push({
      to: q.token.address, value: 0n,
      data: erc20Iface.encodeFunctionData("approve", [spender, amountIn]),
      description: `approve ${q.token.symbol} exact amount to ${q.route.kind.toUpperCase()} router`,
    });
  }

  const W = chain.wrappedNative;
  if (q.route.kind === "v2") {
    txs.push({
      to: chain.v2.router,
      value: 0n,
      data: v2RouterIface.encodeFunctionData(
        "swapExactTokensForETHSupportingFeeOnTransferTokens",
        [amountIn, q.minOut, q.route.path, recipient, deadlineOf(opts)]),
      description: `sell ${q.token.symbol} via V2${q.route.via ? " via " + q.route.via : ""} (FoT-safe)`,
    });
  } else {
    // Swap to WETH held by the router, then unwrap to native in the
    // same multicall. minOut is enforced on both legs.
    const swapData = !q.route.via
      ? swapRouterIface.encodeFunctionData("exactInputSingle", [[
          q.token.address, W, q.route.feeTier, chain.v3.router, amountIn, q.minOut, 0,
        ]])
      : swapRouterIface.encodeFunctionData("exactInput", [[
          encodeV3Path(q.route.path, q.route.feeTiers), chain.v3.router, amountIn, q.minOut,
        ]]);
    const unwrapData = swapRouterIface.encodeFunctionData("unwrapWETH9", [q.minOut, recipient]);
    txs.push({
      to: chain.v3.router,
      value: 0n,
      data: swapRouterIface.encodeFunctionData("multicall", [[swapData, unwrapData]]),
      description: `sell ${q.token.symbol} via V3${q.route.via ? " via " + q.route.via : ""} + unwrap to ${chain.nativeSymbol}`,
    });
  }
  // Fee settles on ACTUAL native received: executor measures the
  // custody wallet balance delta and calls buildFeeTransfer with
  // applyServiceFee(actualOut).fee. Expected fee is in q.feeWei.
  return { quote: q, txs, feeSettle: "after-swap-on-actual-out" };
}

// Withdrawals from the custody wallet to the user's own address.
// No service fee on withdrawal (deposit/withdraw free, same as BSC).
function buildWithdrawNative(chainKey, to, amountWei) {
  const chain = getChain(chainKey);
  if (!ethers.isAddress(to)) throw new Error(`bad withdraw address: ${to}`);
  return {
    to: ethers.getAddress(to), value: BigInt(amountWei), data: "0x",
    description: `withdraw ${ethers.formatEther(amountWei)} ${chain.nativeSymbol}`,
  };
}

function buildWithdrawToken(chainKey, tokenAddress, to, amountWei) {
  getChain(chainKey);
  if (!ethers.isAddress(to) || !ethers.isAddress(tokenAddress)) {
    throw new Error("bad withdraw token/address");
  }
  return {
    to: ethers.getAddress(tokenAddress), value: 0n,
    data: erc20Iface.encodeFunctionData("transfer", [ethers.getAddress(to), BigInt(amountWei)]),
    description: `withdraw token ${tokenAddress}`,
  };
}

// ------------------------------------------------------------------
// Position ledger (in-memory shape; persistence is the caller's DB).
//
// ledger = {
//   positions: { [chatId]: { [chainKey]: { [tokenLower]: Position } } },
//   trades: [ TradeRecord ]   // append-only audit trail
// }
// Position = {
//   token, symbol, decimals,
//   amountWei: bigint,          // tokens held in custody wallet
//   costNativeWei: bigint,      // remaining cost basis, GROSS native
//                               // paid incl. 1% fee (what user spent)
//   realizedPnlNativeWei: bigint,
//   updatedAt: number,
// }
// All bigint fields serialize via serializeLedger (strings in JSON).
// ------------------------------------------------------------------

function createLedger() {
  return { positions: {}, trades: [] };
}

function positionOf(ledger, chatId, chainKey, token, create = false) {
  const chain = getChain(chainKey);
  const t = token.toLowerCase();
  ledger.positions[chatId] ??= {};
  ledger.positions[chatId][chain.key] ??= {};
  if (!ledger.positions[chatId][chain.key][t] && create) {
    ledger.positions[chatId][chain.key][t] = {
      token: ethers.getAddress(token), symbol: "?", decimals: 18,
      amountWei: 0n, costNativeWei: 0n, realizedPnlNativeWei: 0n,
      updatedAt: Date.now(),
    };
  }
  return ledger.positions[chatId][chain.key][t] || null;
}

function getPosition(ledger, chatId, chainKey, token) {
  return positionOf(ledger, chatId, chainKey, token, false);
}

function listPositions(ledger, chatId) {
  const out = [];
  for (const [chainKey, byToken] of Object.entries(ledger.positions[chatId] || {})) {
    for (const pos of Object.values(byToken)) {
      if (pos.amountWei > 0n) out.push({ chain: chainKey, ...pos });
    }
  }
  return out;
}

/** Record a filled buy. tokenAmountWei = actual tokens received
 *  (balance delta, FoT-safe); grossNativeWei = total native spent
 *  including the 1% fee; feeWei recorded separately for revenue. */
function recordBuy(ledger, chatId, chainKey, token, fill) {
  const pos = positionOf(ledger, chatId, chainKey, token, true);
  if (fill.symbol) pos.symbol = fill.symbol;
  if (fill.decimals != null) pos.decimals = fill.decimals;
  pos.amountWei += BigInt(fill.tokenAmountWei);
  pos.costNativeWei += BigInt(fill.grossNativeWei);
  pos.updatedAt = Date.now();
  const rec = {
    chatId: String(chatId), chain: getChain(chainKey).key, token: pos.token,
    side: "buy", tokenAmountWei: BigInt(fill.tokenAmountWei),
    grossNativeWei: BigInt(fill.grossNativeWei), feeWei: BigInt(fill.feeWei ?? 0),
    txHash: fill.txHash || null, ts: fill.ts || Date.now(),
  };
  ledger.trades.push(rec);
  return { position: pos, trade: rec };
}

/** Record a filled sell. tokenAmountWei = tokens actually sold;
 *  grossNativeWei = native received from swap BEFORE 1% fee;
 *  feeWei = fee actually taken. Average-cost basis; returns the
 *  realized PnL of this sell (net proceeds - cost of tokens sold). */
function recordSell(ledger, chatId, chainKey, token, fill) {
  const pos = positionOf(ledger, chatId, chainKey, token, false);
  if (!pos || pos.amountWei === 0n) throw new Error("sell with no position");
  const sold = BigInt(fill.tokenAmountWei);
  if (sold > pos.amountWei) throw new Error("sell amount exceeds position");
  const gross = BigInt(fill.grossNativeWei);
  const fee = BigInt(fill.feeWei ?? 0);
  const netProceeds = gross - fee;
  const costOfSold = sold === pos.amountWei
    ? pos.costNativeWei
    : (pos.costNativeWei * sold) / pos.amountWei;
  const pnl = netProceeds - costOfSold;
  pos.amountWei -= sold;
  pos.costNativeWei -= costOfSold;
  pos.realizedPnlNativeWei += pnl;
  pos.updatedAt = Date.now();
  const rec = {
    chatId: String(chatId), chain: getChain(chainKey).key, token: pos.token,
    side: "sell", tokenAmountWei: sold, grossNativeWei: gross, feeWei: fee,
    netNativeWei: netProceeds, realizedPnlNativeWei: pnl,
    txHash: fill.txHash || null, ts: fill.ts || Date.now(),
  };
  ledger.trades.push(rec);
  return { position: pos, trade: rec, realizedPnlNativeWei: pnl };
}

/** Record a token withdrawal to the user's own address: reduces the
 *  position and its cost basis pro-rata, no PnL event. */
function recordWithdrawToken(ledger, chatId, chainKey, token, amountWei, txHash) {
  const pos = positionOf(ledger, chatId, chainKey, token, false);
  if (!pos) throw new Error("withdraw with no position");
  const amt = BigInt(amountWei);
  if (amt > pos.amountWei) throw new Error("withdraw exceeds position");
  const costOut = amt === pos.amountWei
    ? pos.costNativeWei
    : (pos.costNativeWei * amt) / pos.amountWei;
  pos.amountWei -= amt;
  pos.costNativeWei -= costOut;
  pos.updatedAt = Date.now();
  const rec = {
    chatId: String(chatId), chain: getChain(chainKey).key, token: pos.token,
    side: "withdraw-token", tokenAmountWei: amt,
    grossNativeWei: 0n, feeWei: 0n, txHash: txHash || null, ts: Date.now(),
  };
  ledger.trades.push(rec);
  return { position: pos, trade: rec };
}

const BIGINT_FIELDS = [
  "amountWei", "costNativeWei", "realizedPnlNativeWei",
  "tokenAmountWei", "grossNativeWei", "feeWei", "netNativeWei",
];

function serializeLedger(ledger) {
  return JSON.stringify(ledger, (k, v) => (typeof v === "bigint" ? v.toString() : v));
}

function deserializeLedger(json) {
  const raw = typeof json === "string" ? JSON.parse(json) : json;
  const revive = (obj) => {
    if (!obj || typeof obj !== "object") return obj;
    for (const [k, v] of Object.entries(obj)) {
      if (BIGINT_FIELDS.includes(k) && typeof v === "string") obj[k] = BigInt(v);
      else if (v && typeof v === "object") revive(v);
    }
    return obj;
  };
  return revive(raw);
}

// ------------------------------------------------------------------
// Startup self-check: every router/quoter/factory must have code on
// its chain. Catches mistyped addresses (the Base SwapRouter02 copy
// error had code=0 bytes; a swap sent there burns the input).
// Returns { [chainKey]: { ok, checks: [{what,address,codeBytes}], error? } }
// ------------------------------------------------------------------
async function selfCheckRouters() {
  const out = {};
  await Promise.all(Object.values(CHAINS).map(async (c) => {
    const provider = getProvider(c);
    const targets = [];
    if (c.v2) targets.push(["v2.factory", c.v2.factory], ["v2.router", c.v2.router]);
    targets.push(["v3.factory", c.v3.factory], ["v3.router", c.v3.router], ["v3.quoter", c.v3.quoter]);
    try {
      const checks = await Promise.all(targets.map(async ([what, address]) => {
        const code = await provider.getCode(address);
        return { what, address, codeBytes: (code.length - 2) / 2 };
      }));
      out[c.key] = { ok: checks.every((x) => x.codeBytes > 0), checks };
    } catch (e) {
      out[c.key] = { ok: false, checks: [], error: String((e && e.message) || e).slice(0, 200) };
    }
  }));
  return out;
}

module.exports = {
  SERVICE_FEE_BPS, DEFAULT_SLIPPAGE_BPS, IMPACT_WARN_BPS, IMPACT_BLOCK_BPS,
  CHAINS, getChain, getProvider, applyServiceFee,
  quoteToken, quoteSell, buildBuy, buildSell, buildFeeTransfer,
  buildWithdrawNative, buildWithdrawToken,
  createLedger, getPosition, listPositions,
  recordBuy, recordSell, recordWithdrawToken,
  serializeLedger, deserializeLedger, selfCheckRouters,
};
