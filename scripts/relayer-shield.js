// UNNAMED ShieldRouter relayer — broadcasts website / TG Mini App
// trade + withdraw proofs so the user's wallet never appears next to
// the trade. Params are bound inside the proof (tradeParamsHash /
// recipient signal); the relayer cannot redirect funds. It pays gas;
// the 1% trade fee's 10% relayer bucket refills it (owner-claimable).
//
// Env: RPC_URL (default BSC testnet public), CHAIN_ID (97|56),
//      SHIELD_ROUTER (default testnet fee-v2 router),
//      RELAYER_PRIVATE_KEY (required; never printed), PORT (8790).
// Endpoints: GET /health, POST /relay/trade, POST /relay/withdraw.
// Public third-party API v1 (read-only, no key yet): GET /v1/health,
// /v1/config, /v1/quote, /v1/pool/stats, /v1/notes/leaves,
// /v1/users/stats (custody headcounts only, published by the custody
// service to a stats file; no identities).
// Payloads match frontend-live/src/adapters/shieldRouter.ts.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const PORT = Number(process.env.PORT || 8790);
const CHAIN_ID = Number(process.env.CHAIN_ID || 97);
const RPC_URL = process.env.RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const ROUTER = (process.env.SHIELD_ROUTER || "0xd7931429Ad66c04B792a3242Def78f410558FB44").toLowerCase();

// Leaf indexer: public BSC RPCs cap eth_getLogs hard (dataseed rejects
// it outright), so the relayer maintains the note-leaf list and serves
// it at GET /relay/leaves. Seeded via LEAF_SEED="idx:commitment,..."
// for leaves older than the RPC log window; cache persisted to disk.
const DEPLOY_BLOCK = Number(process.env.DEPLOY_BLOCK || 0);
const LEAF_CACHE = path.join(__dirname, "leaves-cache.json");
const leafState = { leaves: [], lastBlock: null, syncedAt: 0, syncing: null };
try {
  const c = JSON.parse(fs.readFileSync(LEAF_CACHE, "utf8"));
  if (c.router === ROUTER) { leafState.leaves = c.leaves; leafState.lastBlock = c.lastBlock; }
} catch {}
for (const part of (process.env.LEAF_SEED || "").split(",").filter(Boolean)) {
  const [i, v] = part.split(":");
  leafState.leaves[Number(i)] = BigInt(v).toString();
}
const LEAF_ABI = [
  "event Deposit(uint256 indexed index, uint256 commitment, uint256 amount, address indexed depositor)",
  "event NoteMinted(uint256 indexed index, uint256 commitment)",
  "function nextIndex() view returns (uint256)",
];
async function syncLeaves() {
  if (leafState.syncing) return leafState.syncing;
  leafState.syncing = (async () => {
    const head = await provider.getBlockNumber();
    const iface = new ethers.Interface(LEAF_ABI);
    const topics = [[iface.getEvent("Deposit").topicHash, iface.getEvent("NoteMinted").topicHash]];
    let from = leafState.lastBlock == null ? DEPLOY_BLOCK : leafState.lastBlock + 1;
    // RPC log window (48.club: latest 250 blocks): never ask older.
    from = Math.max(from, head - 200);
    for (; from <= head; from += 200) {
      const logs = await provider.getLogs({ address: ROUTER, topics, fromBlock: from, toBlock: Math.min(head, from + 199) });
      for (const l of logs) { const pa = iface.parseLog(l); leafState.leaves[Number(pa.args.index)] = pa.args.commitment.toString(); }
    }
    leafState.lastBlock = head; leafState.syncedAt = Date.now();
    fs.writeFileSync(LEAF_CACHE, JSON.stringify({ router: ROUTER, leaves: leafState.leaves, lastBlock: head }));
    return leafState.leaves;
  })().finally(() => { leafState.syncing = null; });
  return leafState.syncing;
}

const ABI = [
  "function trade(uint256[16] proof, uint256[10] publicSignals, address token, uint256 minAmountOut, uint256 outOwnerId, uint256 outBlinding, bytes extraData) returns (uint256)",
  "function withdraw(uint256[16] proof, uint256[6] publicSignals, address token, address recipient, uint256 amountW)",
];


// ---- Public third-party API v1 (read-only) ----
// For GMGN/DEBOT-style tools: config / quote / pool stats / leaf sync.
// No API key in v1; per-IP rate limit below. Write paths stay on
// /relay/* (proof-bound) — this API never custodies or signs for users.
const NETCFG = CHAIN_ID === 56 ? {
  wbnb: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
  pancakeRouter: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
  flapPortal: "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0",
  mockToken: "", mockRouter: "",
  // Multi-hop channel 4 (non-BNB-paired / coin-stock memes), same
  // addresses custody.js quotes against on mainnet.
  usdt: "0x55d398326f99059fF775485246999027B3197955",
  v3Quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
} : {
  wbnb: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd",
  pancakeRouter: "0xD99D1c33F9fC3444f8101754aBC46c52416550D1",
  flapPortal: "",
  mockToken: "0x0Bd65B560c5616f302635a4868FfceF3657f4848",
  mockRouter: "0xf5E8d5b01c747a4029e9937E7aE4Bb79aC7d1fe2",
  usdt: "", v3Quoter: "",
};
const WBNB = (process.env.WBNB || NETCFG.wbnb).toLowerCase();
const PANCAKE_ROUTER = process.env.PANCAKE_ROUTER || NETCFG.pancakeRouter;
const FLAP_PORTAL = process.env.FLAP_PORTAL || NETCFG.flapPortal;
const USDT = process.env.USDT || NETCFG.usdt;
const V3_QUOTER = process.env.V3_QUOTER || NETCFG.v3Quoter;
const POOL_ABI = [
  "function nextIndex() view returns (uint256)",
  "function currentRoot() view returns (uint256)",
  "function bnbNoteOutstanding() view returns (uint256)",
  "function totalProtocolFees() view returns (uint256)",
  "function maxDepositPerTx() view returns (uint256)",
  "function maxBnbNoteOutstanding() view returns (uint256)",
  "function channels(uint256) view returns (address,uint8,bool)",
  "function protocolBuckets() view returns (uint256,uint256,uint256)",
];
const ERC20_ABI = ["function symbol() view returns (string)", "function decimals() view returns (uint8)"];
const V2_ABI = ["function getAmountsOut(uint256,address[]) view returns (uint256[])"];
const FLAP_ABI = ["function quoteExactInput((address,address,uint256)) view returns (uint256)"];
const QUOTER_ABI = ["function quoteExactInputSingle((address,address,uint256,uint24,uint160)) returns (uint256,uint160,uint32,uint256)"];
const TRADE_FEE_BPS = 100n;
const feeSplit = (fee) => {
  const operations = fee * 4000n / 10000n, relayer = fee * 1000n / 10000n;
  return { buyback: (fee - operations - relayer).toString(), relayer: relayer.toString(), operations: operations.toString() };
};
// per-IP fixed-window rate limit (quote stricter than reads)
const rlBuckets = new Map();
function rateLimited(req, kind) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?").split(",")[0].trim();
  const limit = kind === "quote" ? 60 : 240, now = Date.now(), win = Math.floor(now / 60000);
  const key = `${kind}:${ip}:${win}`, n = (rlBuckets.get(key) || 0) + 1;
  rlBuckets.set(key, n);
  if (rlBuckets.size > 5000) for (const k of rlBuckets.keys()) if (!k.endsWith(":" + win)) rlBuckets.delete(k);
  return n > limit;
}
let cache = { config: null, stats: null, at: 0 };
async function poolView() {
  const c = new ethers.Contract(ROUTER, POOL_ABI, provider);
  const [nextIndex, root, outstanding, totalFees, capTx, capPool, buckets, bal, block] = await Promise.all([
    c.nextIndex(), c.currentRoot(), c.bnbNoteOutstanding(), c.totalProtocolFees(),
    c.maxDepositPerTx(), c.maxBnbNoteOutstanding(), c.protocolBuckets(),
    provider.getBalance(ROUTER), provider.getBlockNumber(),
  ]);
  return { c, nextIndex, root, outstanding, totalFees, capTx, capPool, buckets, bal, block };
}
async function v1Config() {
  if (cache.config && Date.now() - cache.at < 15000) return cache.config;
  const v = await poolView();
  const chan = async (id, name) => {
    try { const [adapter, , enabled] = await v.c.channels(id);
      return adapter !== ethers.ZeroAddress ? { id, name, adapter: adapter.toLowerCase(), enabled } : null;
    } catch { return null; }
  };
  const channels = (await Promise.all([
    chan(1, "PancakeSwap V2"), chan(2, "PancakeSwap V3"), chan(3, "flap Portal"), chan(4, "Multi-hop (non-BNB pair)"), chan(101, "Simulated pool (testnet)"),
  ])).filter(Boolean);
  cache = { at: Date.now(), stats: cache.stats, config: {
    chainId: CHAIN_ID, router: ROUTER, tradingEnabled: ready, version: "v1",
    fees: { depositBps: 0, withdrawBps: 0, tradeBps: 100, split: { buyback: 50, relayer: 10, operations: 40 } },
    channels,
    limits: { depositMaxWei: v.capTx === 0n ? null : v.capTx.toString(),
              poolMaxWei: v.capPool === 0n ? null : v.capPool.toString() },
    relayer: wallet ? wallet.address.toLowerCase() : null,
    updatedAtBlock: v.block,
  }};
  return cache.config;
}
async function v1Stats() {
  if (cache.stats && Date.now() - cache.at < 15000) return cache.stats;
  const v = await poolView();
  if (Date.now() - leafState.syncedAt > 5000) await syncLeaves().catch(() => {});
  cache = { at: Date.now(), config: cache.config, stats: {
    chainId: CHAIN_ID, router: ROUTER,
    noteCount: Number(v.nextIndex), // anonymity set size (all notes ever minted)
    leavesIndexed: leafState.leaves.filter((x) => x != null).length,
    currentRoot: v.root.toString(),
    bnbNoteOutstandingWei: v.outstanding.toString(),
    bnbInPoolWei: v.bal.toString(),
    totalProtocolFeesWei: v.totalFees.toString(),
    feeBucketsWei: { buyback: v.buckets[0].toString(), relayer: v.buckets[1].toString(), operations: v.buckets[2].toString() },
    updatedAtBlock: v.block, leavesSyncedToBlock: leafState.lastBlock,
  }};
  return cache.stats;
}
async function tryQuote(fn) { try { const x = await fn(); return x > 0n ? x : null; } catch { return null; } }
// ---- Multi-hop channel 4 quoting (ported from custody.js routeQuote,
// which is live-verified in the TG bot for coin-stock memes) ----
// flap Portal token state: status (1 = curve, 4 = migrated to DEX)
// and quote token (word 9 of getTokenV8Safe). Null when not a flap coin.
async function flapState(token) {
  if (!FLAP_PORTAL) return null;
  try {
    const data = "0x62fafcca" + token.replace(/^0x/, "").toLowerCase().padStart(64, "0");
    const r = await provider.call({ to: FLAP_PORTAL, data });
    const hex = r.replace(/^0x/, "");
    if (hex.length < 15 * 64) return null;
    const word = (i) => hex.slice(i * 64, (i + 1) * 64);
    return { status: Number(BigInt("0x" + word(0))),
             quoteToken: "0x" + word(9).slice(24) };
  } catch { return null; }
}
// Quote one multi-hop leg. venue 0=V2, 1=V3, 2=flap; 0-address = BNB.
async function hopQuote(hop, amountIn) {
  const { venue, tokenIn, tokenOut } = hop;
  const a = tokenIn === ethers.ZeroAddress ? WBNB : tokenIn;
  const b = tokenOut === ethers.ZeroAddress ? WBNB : tokenOut;
  if (venue === 0) {
    const v2 = new ethers.Contract(PANCAKE_ROUTER, V2_ABI, provider);
    return (await v2.getAmountsOut(amountIn, [a, b]))[1];
  }
  if (venue === 1) {
    const q = new ethers.Contract(V3_QUOTER, QUOTER_ABI, provider);
    const [out] = await q.quoteExactInputSingle.staticCall([a, b, amountIn, hop.fee, 0]);
    return out;
  }
  const flap = new ethers.Contract(FLAP_PORTAL, FLAP_ABI, provider);
  return flap.quoteExactInput([tokenIn, tokenOut, amountIn]);
}
async function hopsQuote(hops, amountIn) {
  let amount = amountIn;
  for (const hop of hops) {
    amount = await hopQuote(hop, amount);
    if (!amount || amount === 0n) return null;
  }
  return amount;
}
// Multi-hop candidates (channel 4) for non-BNB-paired coins, e.g.
// coin-stock memes paired with a stock token: BNB -> USDT -> quote
// -> token (V2/V3/flap legs), and the reverse for sells. The hop
// path is abi-encoded into extraData, bound by the proof routeHash
// (routeHash = keccak256(extraData) mod FIELD_R), so third parties
// must pass the returned extraData through proof + /relay/trade
// unchanged. Candidate pruning mirrors custody: quote tokens are
// USDT plus the flap quote token when it is not BNB; the final leg
// is flap curve only while bonding, else the V2 token/quote pair.
async function multiHopRoutes(token, isBuy, amountIn) {
  if (!USDT || !V3_QUOTER) return [];
  const Z = ethers.ZeroAddress, U = USDT;
  const st = await flapState(token);
  const quotes = [U];
  if (st && st.quoteToken !== Z &&
      st.quoteToken.toLowerCase() !== WBNB &&
      !quotes.some((q) => q.toLowerCase() === st.quoteToken.toLowerCase()))
    quotes.push(st.quoteToken);
  const H = (venue, tokenIn, tokenOut, fee = 0) => ({ venue, tokenIn, tokenOut, fee });
  const candidates = [];
  for (const Q of quotes) {
    const onCurve = st && st.status === 1 &&
      Q.toLowerCase() === st.quoteToken.toLowerCase();
    const finals = onCurve
      ? [isBuy ? H(2, Q, token) : H(2, token, Q)]
      : [isBuy ? H(0, Q, token) : H(0, token, Q)];
    const prefixes = isBuy
      ? [[H(0, Z, Q)],
         ...(Q !== U ? [[H(0, Z, U), H(0, U, Q)],
                        [H(0, Z, U), H(1, U, Q, 500)],
                        [H(0, Z, U), H(1, U, Q, 2500)],
                        [H(1, Z, Q, 500)]] : [])]
      : [[H(0, Q, Z)],
         ...(Q !== U ? [[H(0, Q, U), H(0, U, Z)],
                        [H(1, Q, U, 500), H(0, U, Z)],
                        [H(1, Q, U, 2500), H(0, U, Z)],
                        [H(1, Q, Z, 500)]] : [])];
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
  for (let i = 0; i < candidates.length; i += 4) {
    const batch = await Promise.all(candidates.slice(i, i + 4).map(async (hops) => {
      const out = await tryQuote(() => hopsQuote(hops, amountIn));
      if (!out) return null;
      return { channelId: 4, route: "Multi-hop (non-BNB pair)", grossOut: out,
               hops: hops.map((h) => ({ venue: h.venue, tokenIn: h.tokenIn.toLowerCase(),
                                         tokenOut: h.tokenOut.toLowerCase(), fee: h.fee })),
               extraData: coder.encode(["tuple(uint8,address,address,uint24)[]"],
                 [hops.map((h) => [h.venue, h.tokenIn, h.tokenOut, h.fee])]) };
    }));
    quoted.push(...batch.filter(Boolean));
  }
  return quoted;
}
async function v1Quote(url) {
  const token = (url.searchParams.get("token") || "").toLowerCase();
  const side = (url.searchParams.get("side") || "buy").toLowerCase();
  const amountIn = BigInt(url.searchParams.get("amountInWei") || "0");
  const slippageBps = BigInt(url.searchParams.get("slippageBps") || "500");
  if (!ethers.isAddress(token)) throw Object.assign(new Error("token must be an address"), { http: 400, code: "INVALID_REQUEST" });
  if (!["buy", "sell"].includes(side) || amountIn <= 0n || slippageBps < 0n || slippageBps > 5000n)
    throw Object.assign(new Error("side=buy|sell, amountInWei>0, slippageBps 0..5000"), { http: 400, code: "INVALID_REQUEST" });
  const erc = new ethers.Contract(token, ERC20_ABI, provider);
  const [symbol, decimals] = await Promise.all([
    erc.symbol().catch(() => "?"), erc.decimals().then(Number).catch(() => 18),
  ]);
  const isBuy = side === "buy";
  // Buy: 1% fee taken from BNB input before swap. Sell: 1% from gross BNB out.
  const fee = isBuy ? amountIn * TRADE_FEE_BPS / 10000n : null;
  const swapIn = isBuy ? amountIn - fee : amountIn;
  const path = isBuy ? [WBNB, token] : [token, WBNB];
  const routes = [];
  if (NETCFG.mockRouter && token === NETCFG.mockToken.toLowerCase()) {
    const mock = new ethers.Contract(NETCFG.mockRouter, V2_ABI, provider);
    const o = await tryQuote(async () => (await mock.getAmountsOut(swapIn, path))[1]);
    if (o) routes.push({ channelId: 101, route: "Simulated pool (testnet)", grossOut: o, extraData: "0x" });
  } else {
    // Same venue fan-out as custody routeQuote: Pancake V2 (ch1),
    // flap Portal (ch3) and multi-hop (ch4) quoted together, best
    // net output wins; the rest are returned as alternatives.
    const v2 = new ethers.Contract(PANCAKE_ROUTER, V2_ABI, provider);
    const [pancakeOut, flapOut, multi] = await Promise.all([
      tryQuote(async () => (await v2.getAmountsOut(swapIn, path))[1]),
      FLAP_PORTAL
        ? tryQuote(() => new ethers.Contract(FLAP_PORTAL, FLAP_ABI, provider)
            .quoteExactInput([isBuy ? ethers.ZeroAddress : token,
                              isBuy ? token : ethers.ZeroAddress, swapIn]))
        : Promise.resolve(null),
      multiHopRoutes(token, isBuy, swapIn).catch(() => []),
    ]);
    if (pancakeOut) routes.push({ channelId: 1, route: "PancakeSwap V2", grossOut: pancakeOut, extraData: "0x" });
    if (flapOut) routes.push({ channelId: 3, route: "flap Portal", grossOut: flapOut, extraData: "0x" });
    routes.push(...multi);
  }
  if (!routes.length) throw Object.assign(new Error("no route: no Pancake pair, not on flap curve, no multi-hop path, or wrong network"), { http: 404, code: "NO_ROUTE" });
  for (const r of routes) {
    r.feeWei = isBuy ? fee : r.grossOut * TRADE_FEE_BPS / 10000n;
    r.estimatedOut = isBuy ? r.grossOut : r.grossOut - r.feeWei;
  }
  routes.sort((a, b) => (b.estimatedOut > a.estimatedOut ? 1 : -1));
  const best = routes[0];
  const minOut = best.estimatedOut * (10000n - slippageBps) / 10000n;
  // price in BNB per whole token, 18dp string math (no floats)
  const tokenAmt = isBuy ? best.estimatedOut : amountIn;
  const bnbAmt = isBuy ? amountIn : best.estimatedOut;
  const priceScaled = tokenAmt > 0n ? bnbAmt * (10n ** BigInt(decimals)) * (10n ** 18n) / tokenAmt / (10n ** 18n) : 0n;
  return {
    token, symbol, decimals, side, chainId: CHAIN_ID, router: ROUTER,
    channelId: best.channelId, route: best.route,
    amountInWei: amountIn.toString(),
    serviceFeeWei: best.feeWei.toString(), feeSplitWei: feeSplit(best.feeWei),
    estimatedOutWei: best.estimatedOut.toString(), minAmountOutWei: minOut.toString(),
    slippageBps: Number(slippageBps),
    priceBnb: ethers.formatUnits(priceScaled, 18),
    // extraData is required to trade this route: channel 4 encodes
    // the hop path here and the proof binds it via routeHash =
    // keccak256(extraData) mod FIELD_R; channels 1/3/101 use "0x".
    // Pass it unchanged into proof generation and /relay/trade.
    extraData: best.extraData || "0x",
    ...(best.hops ? { hops: best.hops } : {}),
    alternatives: routes.slice(1).map((r) => ({
      channelId: r.channelId, route: r.route,
      estimatedOutWei: r.estimatedOut.toString(),
      serviceFeeWei: r.feeWei.toString(), feeSplitWei: feeSplit(r.feeWei),
      minAmountOutWei: (r.estimatedOut * (10000n - slippageBps) / 10000n).toString(),
      extraData: r.extraData || "0x",
      ...(r.hops ? { hops: r.hops } : {}),
    })),
    expiresAt: Math.floor(Date.now() / 1000) + 15,
    note: "estimatedOut is pre token-tax; tax tokens settle by balance difference on-chain",
  };
}

let provider, wallet, router, ready = false, initError = null;
let queue = Promise.resolve();

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 1_000_000) reject(new Error("body too large")); });
    req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch { reject(new Error("bad json")); } });
    req.on("error", reject);
  });
}
const bigArr = (a, n, name) => {
  if (!Array.isArray(a) || a.length !== n) throw new Error(`${name} must be ${n} values`);
  return a.map((x) => BigInt(x));
};

async function init() {
  if (![97, 56].includes(CHAIN_ID)) throw new Error("CHAIN_ID must be 97 or 56");
  if (!process.env.RELAYER_PRIVATE_KEY) throw new Error("RELAYER_PRIVATE_KEY env required");
  const _req = new ethers.FetchRequest(RPC_URL); _req.timeout = 12000;
  provider = new ethers.JsonRpcProvider(_req, CHAIN_ID, { staticNetwork: true });
  provider.pollingInterval = 800;
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== CHAIN_ID) throw new Error(`RPC chain ${net.chainId} != ${CHAIN_ID}`);
  wallet = new ethers.Wallet(process.env.RELAYER_PRIVATE_KEY, provider);
  router = new ethers.Contract(ROUTER, ABI, wallet);
  ready = true;
  syncLeaves().then((l) => console.log(`leaf indexer synced leaves=${l.length}`))
    .catch((e) => console.error("leaf indexer sync failed:", e.message));
  setInterval(() => syncLeaves().catch(() => {}), 15000);
  console.log(`shield relayer ready chainId=${CHAIN_ID} router=${ROUTER} sender=${wallet.address} port=${PORT}`);
}

// Parallel submit: the lock covers only broadcast (nonce fetch +
// send), confirmations wait in parallel — ten users buying at once
// no longer queue behind each other's tx.wait(). Custody shares this
// relayer wallet, so a cross-process nonce race is retried with a
// fresh nonce instead of failing the user's trade.
function submit(fn) {
  const attempt = async () => {
    for (let i = 0; ; i++) {
      try { return await fn(); }
      catch (e) {
        const m = String((e && (e.shortMessage || e.message)) || e);
        if (i >= 3 || !/nonce|already known|replacement transaction/i.test(m)) throw e;
        console.warn("[relayer] broadcast nonce race, retry", i + 1);
        await new Promise((r) => setTimeout(r, 700 * (i + 1)));
      }
    }
  };
  const sent = queue.then(attempt, attempt);
  queue = sent.catch(() => undefined);
  return sent.then(async (tx) => {
    const receipt = await tx.wait(1, 35000);
    if (receipt.status !== 1) throw new Error("tx reverted");
    return { txHash: tx.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() };
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") return sendJson(res, 200, { ok: true });
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, ready ? 200 : 503, {
        ok: ready, service: "shield-relayer", chainId: CHAIN_ID, router: ROUTER,
        sender: wallet ? wallet.address : null, error: initError,
        routes: ["/relay/trade", "/relay/withdraw", "/relay/leaves", "/v1/config", "/v1/quote", "/v1/pool/stats", "/v1/notes/leaves", "/v1/users/stats"],
      });
    }
    if (req.method === "GET" && url.pathname === "/relay/leaves") {
      if (!ready) return sendJson(res, 503, { error: "relayer not ready", retryable: true });
      if (Date.now() - leafState.syncedAt > 5000) await syncLeaves();
      return sendJson(res, 200, { router: ROUTER, chainId: CHAIN_ID, leaves: leafState.leaves, lastBlock: leafState.lastBlock });
    }

    if (req.method === "GET" && url.pathname.startsWith("/v1/")) {
      if (rateLimited(req, url.pathname === "/v1/quote" ? "quote" : "read"))
        return sendJson(res, 429, { error: "rate limited", code: "RATE_LIMITED", retryable: true });
      if (url.pathname === "/v1/health")
        return sendJson(res, ready ? 200 : 503, { ok: ready, service: "unnamed-api", version: "v1", chainId: CHAIN_ID, router: ROUTER });
      if (!ready) return sendJson(res, 503, { error: "api not ready", code: "RELAYER_NOT_READY", retryable: true });
      if (url.pathname === "/v1/config") return sendJson(res, 200, await v1Config());
      if (url.pathname === "/v1/pool/stats") return sendJson(res, 200, await v1Stats());
      if (url.pathname === "/v1/users/stats") {
        // Headcounts published by custody (counts only). Candidate
        // paths cover the server layout; USER_STATS_FILE overrides.
        const candidates = [process.env.USER_STATS_FILE,
          "/opt/unnamed-custody/scripts/custody/data/user-stats.json",
          "/opt/unnamed-custody/data/user-stats.json",
          path.join(__dirname, "user-stats.json")].filter(Boolean);
        for (const f of candidates) {
          try {
            const s = JSON.parse(fs.readFileSync(f, "utf8"));
            return sendJson(res, 200, { chainId: CHAIN_ID, ...s });
          } catch {}
        }
        return sendJson(res, 503, { error: "user stats not published yet", code: "STATS_UNAVAILABLE", retryable: true });
      }
      if (url.pathname === "/v1/quote") return sendJson(res, 200, await v1Quote(url));
      if (url.pathname === "/v1/notes/leaves") {
        if (Date.now() - leafState.syncedAt > 5000) await syncLeaves().catch(() => {});
        const from = Math.max(0, Number(url.searchParams.get("fromIndex") ?? url.searchParams.get("from") ?? 0) || 0);
        const limit = Math.min(5000, Math.max(1, Number(url.searchParams.get("limit") || 1000) || 1000));
        const leaves = leafState.leaves.slice(from, from + limit);
        const v = await poolView().catch(() => null);
        return sendJson(res, 200, {
          chainId: CHAIN_ID, router: ROUTER, fromIndex: from, leaves,
          totalLeaves: leafState.leaves.length,
          nextIndex: v ? Number(v.nextIndex) : leafState.leaves.length,
          nextFromIndex: from + leaves.length < leafState.leaves.length ? from + leaves.length : null,
          currentRoot: v ? v.root.toString() : null,
          lastBlock: leafState.lastBlock,
        });
      }
      return sendJson(res, 404, { error: "not found", code: "NOT_FOUND", retryable: false });
    }
    if (req.method === "POST" && ["/relay/trade", "/relay/withdraw"].includes(url.pathname)) {
      if (!ready) return sendJson(res, 503, { error: "relayer not ready: " + initError, code: "RELAYER_NOT_READY", retryable: true });
      const body = await readBody(req);
      if (body.routerAddress && String(body.routerAddress).toLowerCase() !== ROUTER)
        return sendJson(res, 400, { error: "routerAddress mismatch", code: "INVALID_REQUEST", retryable: false });
      const proof = bigArr(body.proof, 16, "proof");
      let result;
      if (url.pathname === "/relay/trade") {
        const signals = bigArr(body.publicSignals, 10, "publicSignals");
        result = await submit(() => router.trade(
          proof, signals, body.token, BigInt(body.minAmountOut),
          BigInt(body.outOwnerId), BigInt(body.outBlinding), body.extraData || "0x"
        ));
      } else {
        const signals = bigArr(body.publicSignals, 6, "publicSignals");
        // BNB withdraw token is the zero address; tolerate null from
        // older frontends instead of failing ABI encoding.
        result = await submit(() => router.withdraw(
          proof, signals, body.token || ethers.ZeroAddress, body.recipient, BigInt(body.amountW)
        ));
      }
      return sendJson(res, 200, { ...result, router: ROUTER });
    }
    return sendJson(res, 404, { error: "not found" });
  } catch (e) {
    const msg = (e.shortMessage || e.message || String(e)).slice(0, 300);
    console.error(`[relayer] ${req.method} ${req.url} failed: ${msg}`);
    return sendJson(res, e.http || 422, { error: msg, code: e.code || "SUBMIT_FAILED", retryable: (e.http || 422) >= 500 });
  }
});

init().catch((e) => { initError = e.message; console.error("shield relayer init failed:", e.message); });
server.listen(PORT, () => console.log(`shield relayer listening on http://127.0.0.1:${PORT}`));
