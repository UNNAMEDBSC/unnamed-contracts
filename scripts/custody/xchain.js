// UNNAMED custody — cross-chain custodial delegated trading （托管代买）
// + Relay cross-chain in/out (子任务D, 2026-12-23).
//
// The user's existing BSC deposit wallet (same EVM address, key in the
// custody vault) is the trading wallet on Ethereum / Base / X Layer /
// Robinhood Chain. This module signs with that wallet via
// custody.depositWallet(u).connect(chainProvider); keys never leave
// the process and are never logged.
//
// PRIVACY WORDING (must match bot copy): custodial delegated trading.
// The server knows positions and PnL; holdings sit on the public
// deposit address. Privacy exists only inside the BSC ShieldRouter
// pool. Cross-chain amount/time/recipient are public and the bridge
// sees the order — weaker privacy, disclosed to users.
//
// Fees: buy/sell 1% native to the deploy wallet (buy: skimmed from
// input, sent AFTER the swap succeeds so a reverted swap never costs
// the fee; sell: 1% of actual native received). Withdrawals free.
// Relay cross-chain: 1% via appFees (100 bps) to the deploy wallet,
// plus Relay relayer/gas fees shown in the quote.
// Limits: single delegated buy <= 0.5 native (X Layer <= 50 OKB);
// single Relay cross-chain <= 1 native. Sells are uncapped (exit is
// always allowed). All money-moving methods are called by the bot
// only after user confirmation.
"use strict";
const { ethers } = require("ethers");
const engine = require("./xchain-engine");

const FEE_RECIPIENT = "0x55340a4187456BAE03Eb1BF5e851845e04BBFDa6"; // deploy wallet
const BSC_CHAIN_ID = 56;
const NATIVE_CURRENCY = "0x0000000000000000000000000000000000000000";
const RELAY_API = (process.env.RELAY_API_BASE || "https://api.relay.link").replace(/\/$/, "");
const CHAIN_KEYS = ["ethereum", "base", "xlayer", "robinhood"];
const BUY_CAP_WEI = {
  ethereum: ethers.parseEther("0.5"), base: ethers.parseEther("0.5"),
  robinhood: ethers.parseEther("0.5"), xlayer: ethers.parseEther("50"),
};
const RELAY_CAP_WEI = ethers.parseEther("1"); // per cross-chain transfer, native units
const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
];

const fmt = (wei) => ethers.formatEther(BigInt(wei));
const jsonSafe = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class XChain {
  constructor(custody, opts = {}) {
    this.custody = custody;
    this.feeRecipient = opts.feeRecipient || FEE_RECIPIENT;
    this.queues = new Map(); // `${chatId}:${chainKey}` -> promise chain
    this.chainOk = {}; // chainKey -> {ok, at, detail}
    if (!process.env.RELAY_API_KEY)
      console.warn("[xchain] RELAY_API_KEY not configured in custody env — Relay quotes run keyless (rate limits / appFees may fail); set it in the custody .env");
    else console.log("[xchain] RELAY_API_KEY configured");
    this._selfCheck = this.runSelfCheck().catch((e) =>
      console.error("[xchain] router self-check failed:", e.message));
    this.resumeRelayPolls();
  }

  // ---- infrastructure ----
  async runSelfCheck() {
    const res = await engine.selfCheckRouters();
    for (const [key, r] of Object.entries(res)) {
      this.chainOk[key] = { ok: r.ok, at: Date.now(), detail: r };
      if (r.ok) console.log(`[xchain] router self-check ${key} ok (${r.checks.map((c) => c.what + "=" + c.codeBytes + "B").join(" ")})`);
      else console.error(`[xchain] router self-check ${key} FAILED`, JSON.stringify(r).slice(0, 400));
    }
    return res;
  }
  // A chain whose routers have no code (mistyped address) or whose RPC
  // was down at startup must not trade until a re-check passes.
  async ensureChainOk(chainKey) {
    await this._selfCheck;
    const st = this.chainOk[chainKey];
    if (st && st.ok) return;
    if (!st || Date.now() - st.at > 60000) await this.runSelfCheck();
    if (!this.chainOk[chainKey] || !this.chainOk[chainKey].ok)
      throw new Error(`${engine.getChain(chainKey).name} 链路由自检没通过，暂时不能在这条链交易。你的钱没动，稍后再试。`);
  }
  enqueue(chatId, chainKey, fn) {
    const key = `${chatId}:${chainKey}`;
    const prev = this.queues.get(key) || Promise.resolve();
    const run = prev.then(() => fn(), () => fn());
    this.queues.set(key, run.catch(() => {}));
    return run;
  }
  chainOf(chain) {
    const c = engine.getChain(chain); // accepts key or chainId, throws on unknown
    if (!CHAIN_KEYS.includes(c.key)) throw new Error(`不支持的链：${chain}`);
    return c;
  }
  store(u) {
    u.xchain ||= { positions: {}, trades: [], intents: [], relay: [] };
    u.xchain.positions ||= {}; u.xchain.trades ||= [];
    u.xchain.intents ||= []; u.xchain.relay ||= [];
    return u.xchain;
  }
  walletOn(u, chain) {
    return this.custody.depositWallet(u).connect(engine.getProvider(chain));
  }
  // Engine ledger adapter: db stores wei as strings; engine wants
  // BigInt positions keyed [chatId][chain][token].
  ledgerOf(chatId, u) {
    const store = this.store(u);
    const ledger = engine.deserializeLedger({
      positions: { [chatId]: JSON.parse(JSON.stringify(store.positions)) },
      trades: [],
    });
    const commit = () => {
      store.positions = jsonSafe(ledger.positions[chatId] || {});
      for (const t of ledger.trades) store.trades.push(jsonSafe(t));
      if (store.trades.length > 500) store.trades = store.trades.slice(-500);
      this.custody.save();
    };
    return { ledger, commit };
  }
  addIntent(u, intent) {
    const store = this.store(u);
    intent.id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    intent.ts = Date.now();
    store.intents.push(intent);
    if (store.intents.length > 200) store.intents = store.intents.slice(-200);
    this.custody.save(); // persist BEFORE broadcast (crash recovery)
    return intent;
  }
  async gasPriceOf(provider) {
    const fd = await provider.getFeeData().catch(() => null);
    return (fd && (fd.maxFeePerGas || fd.gasPrice)) || 0n;
  }
  // Estimated gas cost (wei) for txs from `from`, with 1.5x headroom.
  async gasReserveWei(provider, from, txs) {
    const price = await this.gasPriceOf(provider);
    let gas = 0n;
    for (const tx of txs) {
      const est = await provider.estimateGas({ from, to: tx.to, value: tx.value || 0n, data: tx.data || "0x" })
        .catch(() => null);
      gas += est || (tx.data && tx.data !== "0x" ? 250000n : 21000n);
    }
    return (gas * price * 3n) / 2n;
  }
  async sendAndWait(wallet, tx, what) {
    const sent = await wallet.sendTransaction({ to: tx.to, value: tx.value || 0n, data: tx.data || "0x" });
    const receipt = await this.waitReceipt(wallet.provider, sent.hash, what);
    return { hash: sent.hash, receipt };
  }
  async waitReceipt(provider, hash, what, timeoutMs = 180000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const r = await provider.getTransactionReceipt(hash).catch(() => null);
      if (r) {
        if (r.status === 0) throw new Error(`${what}没成功：链上交易被拒绝（revert）。先看持仓确认状态，别重复下单。tx: ${hash}`);
        return r;
      }
      await sleep(2000);
    }
    throw new Error(`${what}还没确认：网络繁忙。先看持仓确认到账没，别重复下单。tx: ${hash}`);
  }
  checkBuyCap(chain, amountWei) {
    const cap = BUY_CAP_WEI[chain.key];
    if (BigInt(amountWei) > cap)
      throw new Error(`单笔代买上限 ${fmt(cap)} ${chain.nativeSymbol}，你填了 ${fmt(amountWei)}。减小金额或分几笔买。`);
  }
  checkRelayCap(chain, amountWei) {
    if (BigInt(amountWei) > RELAY_CAP_WEI)
      throw new Error(`单笔跨链上限 ${fmt(RELAY_CAP_WEI)} ${chain.nativeSymbol}，你填了 ${fmt(amountWei)}。减小金额或分几笔跨。`);
  }

  // ---- read-only ----
  // opts.create=false: unknown chatId gets an ephemeral read-only view
  // (zero-address balances) instead of creating a custody user — used
  // for health checks so test ids never pollute the user table/stats.
  async balances(chatId, opts = {}) {
    let u = this.custody.db.users[chatId];
    let ephemeral = false;
    if (!u) {
      if (opts.create === false) { ephemeral = true; u = { depositAddress: ethers.ZeroAddress, xchain: null }; }
      else u = this.custody.user(chatId);
    }
    const store = u.xchain || { positions: {}, relay: [] };
    const chains = {};
    await Promise.all(CHAIN_KEYS.map(async (key) => {
      const c = engine.getChain(key);
      const provider = engine.getProvider(c);
      const [bal, block] = await Promise.all([
        provider.getBalance(u.depositAddress).catch((e) => { throw e; }),
        provider.getBlockNumber().catch(() => null),
      ]).catch((e) => [{ error: String((e && e.message) || e).slice(0, 160) }, null]);
      const positions = Object.values((store.positions || {})[key] || {})
        .filter((p) => BigInt(p.amountWei) > 0n)
        .map((p) => ({ ...p, amount: p.amountWei,
          costWei: p.costNativeWei ?? "0" })); // bot field names
      chains[key] = {
        key, chainId: c.chainId, name: c.name, symbol: c.nativeSymbol,
        balanceWei: bal && bal.error ? "0" : bal.toString(),
        nativeWei: bal && bal.error ? null : bal.toString(),
        block, error: (bal && bal.error) || null,
        routerOk: !!(this.chainOk[key] && this.chainOk[key].ok),
        positions,
      };
    }));
    return {
      depositAddress: u.depositAddress, ephemeral,
      chains: CHAIN_KEYS.map((k) => chains[k]), chainsByKey: chains,
      relayKeyConfigured: !!process.env.RELAY_API_KEY,
      relay: (store.relay || []).slice(-10),
      limits: {
        buyCapWei: Object.fromEntries(Object.entries(BUY_CAP_WEI).map(([k, v]) => [k, v.toString()])),
        relayCapWei: RELAY_CAP_WEI.toString(),
      },
    };
  }
  // Bot contract fields (symbol/decimals/impactPct/poolDepthNative)
  // alongside the engine's nested token/priceImpactBps/depthNativeWei.
  normalizeQuote(q) {
    const out = jsonSafe(q);
    out.symbol = (q.token && q.token.symbol) || "TOKEN";
    out.decimals = q.token && q.token.decimals != null ? q.token.decimals : 18;
    out.amountOut = out.amountOut ?? "0";
    out.minOut = out.minOut ?? "0";
    out.feeWei = out.feeWei ?? "0";
    out.impactPct = q.priceImpactBps != null ? q.priceImpactBps / 100 : null;
    const depth = (q.route && q.route.depthNativeWei) ?? q.deepestDepthNativeWei;
    out.poolDepthNative = depth != null ? depth.toString() : "0";
    out.blocked = !!q.blocked;
    out.blockReason = q.blockReason || null;
    return out;
  }
  async quoteBuy(chain, token, amountWei) {
    const c = this.chainOf(chain);
    this.checkBuyCap(c, amountWei);
    await this.ensureChainOk(c.key);
    const q = await engine.quoteToken(c, token, BigInt(amountWei), { feeRecipient: this.feeRecipient });
    return this.normalizeQuote(q);
  }
  async quoteSell(chain, token, amountWei) {
    const c = this.chainOf(chain);
    await this.ensureChainOk(c.key);
    const q = await engine.quoteSell(c, token, BigInt(amountWei), { feeRecipient: this.feeRecipient });
    return this.normalizeQuote(q);
  }

  // ---- delegated buy / sell (bot-confirmed only) ----
  async buy(chatId, chain, token, amountWei) {
    const c = this.chainOf(chain);
    const gross = BigInt(amountWei);
    this.checkBuyCap(c, gross);
    return this.enqueue(chatId, c.key, async () => {
      await this.ensureChainOk(c.key);
      const u = this.custody.user(chatId);
      const wallet = this.walletOn(u, c);
      const provider = wallet.provider;
      const { quote, txs } = await engine.buildBuy(c, token, gross, u.depositAddress,
        { feeRecipient: this.feeRecipient });
      const swapTx = txs[txs.length - 1];
      const feeTx = txs.length > 1 ? txs[0] : null;
      const reserve = await this.gasReserveWei(provider, u.depositAddress, txs);
      const bal = await provider.getBalance(u.depositAddress);
      if (bal < gross + reserve)
        throw new Error(`${c.name} 链上你的 ${c.nativeSymbol} 不够：现有 ${fmt(bal)}，买入要 ${fmt(gross)}（含 1% 服务费），另外还要约 ${fmt(reserve)} 付 gas。先往充值地址充 ${c.nativeSymbol}，或减小买入金额。`);
      const tokenC = new ethers.Contract(quote.token.address, ERC20_ABI, provider);
      const before = await tokenC.balanceOf(u.depositAddress).catch(() => 0n);
      const intent = this.addIntent(u, { kind: "xbuy", chain: c.key, token: quote.token.address,
        amountWei: gross.toString(), state: "broadcasting", txHashes: [] });
      try {
        // Swap first, fee after success: a reverted swap costs no fee.
        const swap = await this.sendAndWait(wallet, swapTx, "买入");
        intent.txHashes.push(swap.hash); intent.state = "swap_done"; this.custody.save();
        let feeHash = null, feeWei = 0n;
        if (feeTx) {
          const f = await this.sendAndWait(wallet, feeTx, "服务费转账");
          feeHash = f.hash; feeWei = BigInt(feeTx.value);
          intent.txHashes.push(feeHash);
        }
        const after = await tokenC.balanceOf(u.depositAddress).catch(() => before);
        const received = after > before ? after - before : 0n;
        const { ledger, commit } = this.ledgerOf(chatId, u);
        const { position } = engine.recordBuy(ledger, chatId, c.key, quote.token.address, {
          tokenAmountWei: received, grossNativeWei: gross, feeWei,
          symbol: quote.token.symbol, decimals: quote.token.decimals, txHash: swap.hash,
        });
        intent.state = "done"; commit();
        return jsonSafe({ ok: true, chain: c.key, token: quote.token, spentWei: gross,
          feeWei, receivedWei: received, amountOut: received,
          txHash: swap.hash, feeTxHash: feeHash,
          priceImpactBps: quote.priceImpactBps, warnings: quote.warnings, position });
      } catch (e) {
        intent.state = intent.txHashes.length ? "partial" : "failed";
        intent.error = String((e && e.message) || e).slice(0, 300);
        this.custody.save();
        throw e;
      }
    });
  }

  async sell(chatId, chain, token, amountWei) {
    const c = this.chainOf(chain);
    const amount = BigInt(amountWei);
    if (amount <= 0n) throw new Error("卖出数量要大于 0。");
    return this.enqueue(chatId, c.key, async () => {
      await this.ensureChainOk(c.key);
      const u = this.custody.user(chatId);
      const wallet = this.walletOn(u, c);
      const provider = wallet.provider;
      const { quote, txs } = await engine.buildSell(c, token, amount, u.depositAddress,
        { feeRecipient: this.feeRecipient, owner: u.depositAddress });
      const tokenC = new ethers.Contract(quote.token.address, ERC20_ABI, provider);
      const tokenBal = await tokenC.balanceOf(u.depositAddress).catch(() => 0n);
      if (tokenBal < amount)
        throw new Error(`你的 ${quote.token.symbol} 不够卖：充值地址上只有 ${ethers.formatUnits(tokenBal, quote.token.decimals)}，你要卖 ${ethers.formatUnits(amount, quote.token.decimals)}。`);
      const reserve = await this.gasReserveWei(provider, u.depositAddress, txs);
      const bal = await provider.getBalance(u.depositAddress);
      if (bal < reserve)
        throw new Error(`${c.name} 链上你的 ${c.nativeSymbol} 不够付 gas：现有 ${fmt(bal)}，卖出大约要 ${fmt(reserve)}。先往充值地址充少量 ${c.nativeSymbol} 再卖。`);
      const intent = this.addIntent(u, { kind: "xsell", chain: c.key, token: quote.token.address,
        amountWei: amount.toString(), state: "broadcasting", txHashes: [] });
      try {
        const balBefore = await provider.getBalance(u.depositAddress);
        let swapHash = null, swapGasWei = 0n, gasBeforeSwapWei = 0n;
        for (let i = 0; i < txs.length; i++) {
          const r = await this.sendAndWait(wallet, txs[i], i === txs.length - 1 ? "卖出" : "授权");
          intent.txHashes.push(r.hash); this.custody.save();
          const gasWei = r.receipt.gasUsed * (r.receipt.gasPrice ?? 0n);
          if (i === txs.length - 1) { swapHash = r.hash; swapGasWei = gasWei; }
          else gasBeforeSwapWei += gasWei;
        }
        const balAfter = await provider.getBalance(u.depositAddress);
        // Gross native proceeds = balance delta + all gas spent on the
        // way (approve gas is a selling cost, counted in proceeds so
        // the 1% fee and PnL reflect what the swap actually paid).
        const grossOut = balAfter - balBefore + swapGasWei + gasBeforeSwapWei;
        if (grossOut <= 0n) throw new Error("卖出已上链但到账异常，先看持仓确认，别重复下单。");
        const feeWei = engine.applyServiceFee(grossOut).fee;
        let feeHash = null, feePaid = 0n;
        const feeTx = engine.buildFeeTransfer(c, feeWei, { feeRecipient: this.feeRecipient });
        if (feeTx) {
          try {
            const f = await this.sendAndWait(wallet, feeTx, "服务费转账");
            feeHash = f.hash; feePaid = feeWei; intent.txHashes.push(feeHash);
          } catch (e) {
            intent.feeOwedWei = feeWei.toString(); // sell stands; fee retry is ops' job
            console.error("[xchain] sell fee transfer failed", chatId, c.key, e.message);
          }
        }
        const { ledger, commit } = this.ledgerOf(chatId, u);
        let pos = engine.getPosition(ledger, chatId, c.key, quote.token.address);
        if (!pos || pos.amountWei < amount) {
          // Tokens arrived outside delegated buys (direct transfer):
          // seed the missing amount at current quote value so the
          // average-cost ledger can settle; flagged as estimated.
          const missing = amount - (pos ? pos.amountWei : 0n);
          engine.recordBuy(ledger, chatId, c.key, quote.token.address, {
            tokenAmountWei: missing,
            grossNativeWei: (quote.netOut * missing) / amount,
            feeWei: 0n, symbol: quote.token.symbol, decimals: quote.token.decimals,
            txHash: null,
          });
          pos = engine.getPosition(ledger, chatId, c.key, quote.token.address);
          intent.costEstimated = true;
        }
        const { position, realizedPnlNativeWei } = engine.recordSell(ledger, chatId, c.key,
          quote.token.address, { tokenAmountWei: amount, grossNativeWei: grossOut,
            feeWei: feePaid, txHash: swapHash });
        intent.state = "done"; commit();
        return jsonSafe({ ok: true, chain: c.key, token: quote.token, soldWei: amount,
          grossOutWei: grossOut, feeWei: feePaid, netOutWei: grossOut - feePaid,
          amountOut: grossOut - feePaid,
          realizedPnlNativeWei, txHash: swapHash, feeTxHash: feeHash,
          priceImpactBps: quote.priceImpactBps, warnings: quote.warnings, position });
      } catch (e) {
        intent.state = intent.txHashes.length ? "partial" : "failed";
        intent.error = String((e && e.message) || e).slice(0, 300);
        this.custody.save();
        throw e;
      }
    });
  }

  // ---- withdrawals (free; bot-confirmed only) ----
  async withdrawNative(chatId, chain, amountWei, recipient) {
    const c = this.chainOf(chain);
    const amount = BigInt(amountWei);
    if (!ethers.isAddress(recipient)) throw new Error("收款地址格式不对，检查一下再填。");
    return this.enqueue(chatId, c.key, async () => {
      const u = this.custody.user(chatId);
      const wallet = this.walletOn(u, c);
      const tx = engine.buildWithdrawNative(c, recipient, amount);
      const reserve = await this.gasReserveWei(wallet.provider, u.depositAddress, [tx]);
      const bal = await wallet.provider.getBalance(u.depositAddress);
      if (bal < amount + reserve) {
        const maxOut = bal > reserve ? bal - reserve : 0n;
        throw new Error(`${c.name} 链上你的 ${c.nativeSymbol} 不够：现有 ${fmt(bal)}，提现 ${fmt(amount)} 还要留约 ${fmt(reserve)} 付 gas，最多能提 ${fmt(maxOut)}。`);
      }
      const intent = this.addIntent(u, { kind: "xwithdraw-native", chain: c.key,
        amountWei: amount.toString(), recipient, state: "broadcasting", txHashes: [] });
      try {
        const r = await this.sendAndWait(wallet, tx, "提现");
        intent.txHashes.push(r.hash); intent.state = "done"; this.custody.save();
        return { ok: true, chain: c.key, amountWei: amount.toString(), recipient, txHash: r.hash };
      } catch (e) {
        intent.state = "failed"; intent.error = String((e && e.message) || e).slice(0, 300);
        this.custody.save(); throw e;
      }
    });
  }
  async withdrawToken(chatId, chain, token, amountWei, recipient) {
    const c = this.chainOf(chain);
    const amount = BigInt(amountWei);
    if (!ethers.isAddress(recipient) || !ethers.isAddress(token))
      throw new Error("收款地址或币的合约地址格式不对，检查一下再填。");
    return this.enqueue(chatId, c.key, async () => {
      const u = this.custody.user(chatId);
      const wallet = this.walletOn(u, c);
      const tokenC = new ethers.Contract(token, ERC20_ABI, wallet.provider);
      const [tokenBal, symbol, decimals] = await Promise.all([
        tokenC.balanceOf(u.depositAddress).catch(() => 0n),
        tokenC.symbol().catch(() => "TOKEN"), tokenC.decimals().catch(() => 18),
      ]);
      if (tokenBal < amount)
        throw new Error(`你的 ${symbol} 不够提：充值地址上只有 ${ethers.formatUnits(tokenBal, decimals)}，你要提 ${ethers.formatUnits(amount, decimals)}。`);
      const tx = engine.buildWithdrawToken(c, token, recipient, amount);
      const reserve = await this.gasReserveWei(wallet.provider, u.depositAddress, [tx]);
      const bal = await wallet.provider.getBalance(u.depositAddress);
      if (bal < reserve)
        throw new Error(`${c.name} 链上你的 ${c.nativeSymbol} 不够付 gas：现有 ${fmt(bal)}，提现大约要 ${fmt(reserve)}。先往充值地址充少量 ${c.nativeSymbol} 再提。`);
      const intent = this.addIntent(u, { kind: "xwithdraw-token", chain: c.key, token,
        amountWei: amount.toString(), recipient, state: "broadcasting", txHashes: [] });
      try {
        const r = await this.sendAndWait(wallet, tx, "提现");
        intent.txHashes.push(r.hash); intent.state = "done";
        const { ledger, commit } = this.ledgerOf(chatId, u);
        const pos = engine.getPosition(ledger, chatId, c.key, token);
        if (pos && pos.amountWei >= amount) {
          engine.recordWithdrawToken(ledger, chatId, c.key, token, amount, r.hash);
          commit();
        } else if (pos && pos.amountWei > 0n) {
          engine.recordWithdrawToken(ledger, chatId, c.key, token, pos.amountWei, r.hash);
          commit();
        } else this.custody.save();
        return { ok: true, chain: c.key, token, symbol, amountWei: amount.toString(), recipient, txHash: r.hash };
      } catch (e) {
        intent.state = "failed"; intent.error = String((e && e.message) || e).slice(0, 300);
        this.custody.save(); throw e;
      }
    });
  }
  async withdraw(chatId, chain, token, amountWei, recipient) {
    return token
      ? this.withdrawToken(chatId, chain, token, amountWei, recipient)
      : this.withdrawNative(chatId, chain, amountWei, recipient);
  }

  // ---- Relay cross-chain ----
  async relayFetchQuote({ direction, chain, amountWei, user, recipient }) {
    const inbound = direction === "in";
    const body = {
      user, recipient,
      originChainId: inbound ? chain.chainId : BSC_CHAIN_ID,
      destinationChainId: inbound ? BSC_CHAIN_ID : chain.chainId,
      originCurrency: NATIVE_CURRENCY,
      destinationCurrency: NATIVE_CURRENCY,
      amount: BigInt(amountWei).toString(),
      tradeType: "EXACT_INPUT",
      appFees: [{ recipient: this.feeRecipient, fee: "100" }], // 1%, server-forced
    };
    const headers = { "content-type": "application/json" };
    if (process.env.RELAY_API_KEY) headers["x-api-key"] = process.env.RELAY_API_KEY;
    const res = await fetch(`${RELAY_API}/quote/v2`, {
      method: "POST", headers, body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.details) {
      const keyHint = (res.status === 401 || res.status === 403)
        ? "（Relay API key 配置问题，已记录，运营处理中）" : "";
      throw new Error(`跨链报价失败（${(data && data.message) || "HTTP " + res.status}）${keyHint}。金额太小会被桥费吃掉，换大一点或稍后再试。`);
    }
    return data;
  }
  relayQuoteSummary(direction, chain, amountWei, recipient, data) {
    const d = data.details;
    const feeLine = (f) => f ? {
      amount: f.amount, amountFormatted: f.amountFormatted,
      amountUsd: f.amountUsd, symbol: f.currency && f.currency.symbol,
    } : null;
    return {
      direction, chain: chain.key, chainId: chain.chainId,
      symbolIn: d.currencyIn.currency.symbol, amountInWei: BigInt(amountWei).toString(),
      amountInFormatted: d.currencyIn.amountFormatted,
      symbolOut: d.currencyOut.currency.symbol,
      amountOutWei: d.currencyOut.amount, amountOut: d.currencyOut.amount,
      amountOutFormatted: d.currencyOut.amountFormatted,
      amountOutUsd: d.currencyOut.amountUsd,
      minAmountOutWei: d.currencyOut.minimumAmount,
      appFee: feeLine(data.fees && data.fees.app),       // UNNAMED 1%
      bridgeFee: feeLine(data.fees && data.fees.relayer), // Relay relayer fee
      gasFee: feeLine(data.fees && data.fees.gas),
      appFeeWei: data.fees && data.fees.app ? data.fees.app.amount : null,
      bridgeFeeWei: data.fees && data.fees.relayer ? data.fees.relayer.amount : null,
      swapImpactPct: d.swapImpact && d.swapImpact.percent,
      totalImpactPct: d.totalImpact && d.totalImpact.percent,
      timeEstimateSec: d.timeEstimate, recipient,
      requestId: data.requestId, fetchedAt: Date.now(),
    };
  }
  // direction "in": chain -> BSC deposit address (then existing sweep
  // into the privacy pool). direction "out": BSC -> chain, recipient
  // required. Quote only; execution re-quotes fresh in relayIn/Out.
  // Resolve "all" / full-balance amounts: bridging the entire balance
  // must leave gas behind, so amount = balance - reserve. Returns
  // { amount, adjusted } — adjusted when reduced below the request.
  async relayAmountIn(u, c, amountWei) {
    const wallet = this.walletOn(u, c);
    const bal = await wallet.provider.getBalance(u.depositAddress);
    const reserve = await this.gasReserveWei(wallet.provider, u.depositAddress,
      [{ to: u.depositAddress, value: 0n, data: "0x12345678" }]);
    const maxOut = bal > reserve ? bal - reserve : 0n;
    if (amountWei === "all") {
      if (maxOut <= 0n)
        throw new Error(`${c.name} 链上你的 ${c.nativeSymbol} 不够跨链：现有 ${fmt(bal)}，还要留约 ${fmt(reserve)} 付 gas。先充值或减小金额。`);
      return { amount: maxOut, adjusted: true, bal, reserve };
    }
    const amount = BigInt(amountWei);
    if (amount > maxOut && amount <= bal) // full-balance request: leave gas
      return { amount: maxOut, adjusted: true, bal, reserve };
    if (bal < amount + reserve)
      throw new Error(`${c.name} 链上你的 ${c.nativeSymbol} 不够跨链：现有 ${fmt(bal)}，跨链要 ${fmt(amount)}，另外还要约 ${fmt(reserve)} 付 gas。减小跨链金额（留一点付 gas）或先充值。`);
    return { amount, adjusted: false, bal, reserve };
  }
  shieldedBnbWei(u) {
    return (u.notes || []).filter((n) => !n.spent && !n.pendingDeposit && !n.token)
      .reduce((a, n) => a + BigInt(n.amount), 0n);
  }
  async relayQuote(direction, chain, amountWei, chatId, recipient) {
    const c = this.chainOf(chain);
    if (direction !== "in" && direction !== "out") throw new Error("direction 只能是 in 或 out。");
    const u = this.custody.user(chatId);
    const dest = direction === "in" ? u.depositAddress : recipient;
    if (!dest || !ethers.isAddress(dest)) throw new Error("收款地址格式不对，检查一下再填。");
    let amount, adjusted = false;
    if (direction === "in") {
      ({ amount, adjusted } = await this.relayAmountIn(u, c, amountWei));
    } else if (amountWei === "all") {
      const wallet = this.custody.depositWallet(u);
      const bal = await wallet.provider.getBalance(u.depositAddress);
      const reserve = await this.gasReserveWei(wallet.provider, u.depositAddress,
        [{ to: u.depositAddress, value: 0n, data: "0x12345678" }]);
      const total = bal + this.shieldedBnbWei(u);
      amount = total > reserve ? total - reserve : 0n;
      adjusted = true;
      if (amount <= 0n) throw new Error("隐私 BNB 余额不足，没有可跨出的。先充值。");
    } else amount = BigInt(amountWei);
    this.checkRelayCap(c, amount);
    const data = await this.relayFetchQuote({ direction, chain: c, amountWei: amount,
      user: u.depositAddress, recipient: dest });
    const summary = this.relayQuoteSummary(direction, c, amount, dest, data);
    summary.adjustedForGas = adjusted;
    return summary;
  }

  async relayStatus(requestId, checkEndpoint) {
    const url = checkEndpoint
      ? (checkEndpoint.startsWith("http") ? checkEndpoint : RELAY_API + checkEndpoint)
      : `${RELAY_API}/intents/status/v2?requestId=${encodeURIComponent(requestId)}`;
    const headers = {};
    if (process.env.RELAY_API_KEY) headers["x-api-key"] = process.env.RELAY_API_KEY;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) return { status: "unknown" };
    return { status: data.status || "unknown", details: data.details || null };
  }
  // Poll until success/refund (only final states; failure keeps
  // polling, same as the website). Updates the persisted record.
  async pollRelay(chatId, record, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { status, details } = await this.relayStatus(record.requestId, record.checkEndpoint)
        .catch(() => ({ status: "unknown" }));
      if (status === "success" || status === "refund") {
        record.state = status; record.statusDetails = details;
        record.finishedAt = Date.now(); this.custody.save();
        console.log(`[xchain] relay ${record.direction} ${record.chain} ${status} chat=${chatId} req=${record.requestId}`);
        return status;
      }
      if (Date.now() > deadline) return status;
      await sleep(3000);
    }
  }
  resumeRelayPolls() {
    for (const [chatId, u] of Object.entries(this.custody.db.users || {})) {
      for (const rec of (u.xchain && u.xchain.relay) || []) {
        if ((rec.state === "relay_pending" || rec.state === "origin_sent") && rec.requestId) {
          console.log(`[xchain] resuming relay poll chat=${chatId} req=${rec.requestId}`);
          this.pollRelay(chatId, rec, 30 * 60 * 1000).catch(() => {});
        }
      }
    }
  }
  // Execute a fresh Relay quote's origin-chain steps with `wallet`.
  async executeRelaySteps(wallet, quoteData, record, u) {
    for (const step of quoteData.steps || []) {
      for (const item of step.items || []) {
        if (item.status === "complete") continue;
        if (item.check && item.check.endpoint) record.checkEndpoint = item.check.endpoint;
        if (step.kind === "signature")
          throw new Error("这笔跨链需要签名型授权，bot 暂时不支持。你的钱没动，换个金额或稍后再试。");
        const d = item.data || {};
        if (!d.to) continue;
        const tx = { to: d.to, value: BigInt(d.value || "0"), data: d.data || "0x" };
        if (d.gas) tx.gasLimit = (BigInt(d.gas) * 3n) / 2n;
        if (d.maxFeePerGas) tx.maxFeePerGas = BigInt(d.maxFeePerGas);
        if (d.maxPriorityFeePerGas) tx.maxPriorityFeePerGas = BigInt(d.maxPriorityFeePerGas);
        const sent = await wallet.sendTransaction(tx);
        record.txHashes.push(sent.hash); record.state = "origin_sent";
        this.custody.save(); // hash persisted before waiting
        await this.waitReceipt(wallet.provider, sent.hash, "跨链");
      }
    }
  }
  async relayExecute(chatId, direction, chain, amountWei, recipient, wallet, u) {
    const amount = BigInt(amountWei);
    const data = await this.relayFetchQuote({ direction, chain, amountWei: amount,
      user: u.depositAddress, recipient });
    const summary = this.relayQuoteSummary(direction, chain, amount, recipient, data);
    const store = this.store(u);
    const record = { direction, chain: chain.key, amountWei: amount.toString(),
      recipient, requestId: data.requestId, state: "quoted", txHashes: [],
      quote: summary, ts: Date.now() };
    store.relay.push(record);
    if (store.relay.length > 100) store.relay = store.relay.slice(-100);
    this.custody.save(); // intent persisted before any broadcast
    try {
      await this.executeRelaySteps(wallet, data, record, u);
    } catch (e) {
      record.state = record.txHashes.length ? "origin_sent" : "failed";
      record.error = String((e && e.message) || e).slice(0, 300);
      this.custody.save();
      if (!record.txHashes.length) throw e;
      // Origin tx may still land; keep polling in background.
      this.pollRelay(chatId, record, 30 * 60 * 1000).catch(() => {});
      throw e;
    }
    record.state = "relay_pending"; this.custody.save();
    // Most Relay fills land in seconds: poll inline up to 90s, then
    // hand off to a background poller and report pending.
    const status = await this.pollRelay(chatId, record, 90000);
    if (status !== "success" && status !== "refund") {
      this.pollRelay(chatId, record, 30 * 60 * 1000).catch(() => {});
      return { ok: true, state: "relay_pending", status: "relay_pending",
        requestId: record.requestId, txHash: record.txHashes[0] || null,
        txHashes: record.txHashes, quote: summary };
    }
    return { ok: status === "success", state: status, status,
      requestId: record.requestId, txHash: record.txHashes[0] || null,
      txHashes: record.txHashes, quote: summary };
  }
  // Origin chain -> BSC deposit address; existing sweep then moves the
  // BNB into the privacy pool automatically. amountWei may be "all"
  // (full balance minus gas reserve) or the full balance (auto-reduced).
  async relayIn(chatId, chain, amountWei) {
    const c = this.chainOf(chain);
    return this.enqueue(chatId, c.key, async () => {
      const u = this.custody.user(chatId);
      const wallet = this.walletOn(u, c);
      const { amount, adjusted } = await this.relayAmountIn(u, c, amountWei);
      this.checkRelayCap(c, amount);
      const r = await this.relayExecute(chatId, "in", c, amount, u.depositAddress, wallet, u);
      return { ...r, adjustedForGas: adjusted };
    });
  }
  // Shielded BNB -> destination chain recipient. Funds live in the
  // privacy pool, so first withdraw (free) to the user's own deposit
  // address, then Relay out from there. A sweep hold stops the deposit
  // watcher from sweeping the withdrawn BNB straight back into the
  // pool before the bridge tx is broadcast; leftover BNB sweeps back
  // in after the hold is released. amountWei may be "all".
  async relayOut(chatId, chain, amountWei, recipient) {
    const c = this.chainOf(chain);
    if (!recipient || !ethers.isAddress(recipient)) throw new Error("收款地址格式不对，检查一下再填。");
    return this.enqueue(chatId, "bsc", async () => {
      const u = this.custody.user(chatId);
      const wallet = this.custody.depositWallet(u); // BSC provider
      if (this.custody.holdSweep) this.custody.holdSweep(chatId, 10 * 60 * 1000);
      try {
        const reserve = await this.gasReserveWei(wallet.provider, u.depositAddress,
          [{ to: u.depositAddress, value: 0n, data: "0x12345678" }]);
        let bal = await wallet.provider.getBalance(u.depositAddress);
        const shielded = this.shieldedBnbWei(u);
        let amount, adjusted = false;
        if (amountWei === "all") {
          const total = bal + shielded;
          amount = total > reserve ? total - reserve : 0n;
          adjusted = true;
          if (amount <= 0n) throw new Error("隐私 BNB 余额不足，没有可跨出的。先充值。");
        } else {
          amount = BigInt(amountWei);
          if (amount > bal + shielded - reserve && amount <= bal + shielded) {
            amount = bal + shielded - reserve; adjusted = true; // leave gas
          }
        }
        this.checkRelayCap(c, amount);
        if (bal < amount + reserve) {
          const need = amount + reserve - bal;
          if (need > shielded)
            throw new Error(`隐私 BNB 不够跨出：隐私池 ${fmt(shielded)} BNB，充值地址 ${fmt(bal)} BNB，跨出要 ${fmt(amount)} 还要留约 ${fmt(reserve)} 付 gas。减小金额或先充值。`);
          // Withdraw from the pool to the deposit address first (free).
          const wr = await this.custody.withdraw(chatId, need, u.depositAddress);
          if (wr.partial)
            throw new Error(`从隐私池提现到充值地址只到账 ${fmt(wr.amountWei)} BNB（共需 ${fmt(need)}），已到账部分在充值地址上、稍后自动回隐私池。稍后再试跨链。`);
          bal = await wallet.provider.getBalance(u.depositAddress);
          if (bal < amount + reserve) {
            // Balance moved under us (float/sweep): bridge what fits.
            if (bal <= reserve)
              throw new Error("提现到充值地址后余额异常，BNB 稍后自动回隐私池。稍后再试跨链，别重复点。");
            amount = bal - reserve; adjusted = true;
          }
        }
        const r = await this.relayExecute(chatId, "out", c, amount, recipient, wallet, u);
        return { ...r, adjustedForGas: adjusted };
      } finally {
        if (this.custody.holdSweep) this.custody.holdSweep(chatId, 0);
      }
    });
  }
}

module.exports = { XChain, FEE_RECIPIENT, CHAIN_KEYS };
