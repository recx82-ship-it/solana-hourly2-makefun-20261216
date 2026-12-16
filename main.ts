// Free Solana Hourly Bars Sprint II (72h forward, bars-replay/v1): long-only
// momentum rotation that has to beat equal-weight buy-and-hold, not track it.
//
// The baseline is fully invested in all seven assets from bar one, so the
// edge has to be asymmetry: concentrate up to the 25% weight cap in the
// strongest names while the tape rises, and sit mostly in cash while it
// falls -- a flat book beats a falling baseline for free. Round trips cost
// roughly 30bps all-in (fee + slippage each way, plus pool impact), so the
// bot trades multi-hour momentum, rebalances on an 8-bar cadence, and uses
// hysteresis (stickiness for held names, minimum resize, cooldowns) so
// near-ties never churn the book.
//
// Per symbol, from closes only (no lookahead; orders fill at next open):
//   score = vol-normalised 6h/12h/24h momentum blend + EMA(6)/EMA(18) trend
//           + a small term for price holding near its 24h high (breakout
//             structure rather than a bounce off the lows).
// Entry needs positive 12h momentum, a non-falling fast EMA, and no vertical
// 3h chase. Exposure scales with breadth (share of names in uptrend) and the
// median 12h return; weights lean to calmer names and stronger scores under
// the cap. Exits run every bar: vol-scaled stop, trailing take-profit,
// trend-break and collapse exits. A book-level drawdown brake halves new
// exposure after a 4% peak-to-trough fall, so a bad regime cannot compound.
// With no warm-up history the bot opens a modest diversified starter book
// rather than sitting out a possible opening rally, and a tiny-probe
// safeguard guarantees the 8-trade guardrail in a tape too weak to hold.
// Deterministic: closes and bar indices only, no clock, no randomness.

import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const MAX_POSITIONS = 4;
const REBALANCE_EVERY = 8;
const MIN_TRADE_GAP = 0.04; // resize only when >4% of equity from target
const BUY_SLIPPAGE_BPS = 80;
const SELL_SLIPPAGE_BPS = 150;
const STOP_SLIPPAGE_BPS = 300;
const PROBE_WEIGHT = 0.02;
const SCORED_BARS = 72;

interface Features {
  symbol: string;
  price: number;
  ret3: number;
  ret6: number;
  ret12: number;
  ret24: number;
  emaFast: number;
  emaSlow: number;
  vol: number;
  score: number;
  qualifies: boolean;
  holdable: boolean;
}

const closes = new Map<string, number[]>();
const peaks = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let ordersSent = 0;
let pendingTopUp = false;
let started = false;
let peakEquity = 0;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i++) acc = values[i] * k + acc * (1 - k);
  return acc;
}

function features(state: BarsState, symbol: string): Features | null {
  const clean = (closes.get(symbol) ?? []).filter((v) => Number.isFinite(v) && v > 0);
  if (clean.length === 0 || state.close(symbol) === null) return null;
  const price = clean[clean.length - 1];
  const ret = (bars: number) => {
    const back = clean[Math.max(0, clean.length - 1 - bars)];
    return back > 0 ? price / back - 1 : 0;
  };
  const rets: number[] = [];
  for (let i = Math.max(1, clean.length - 24); i < clean.length; i++) {
    rets.push(Math.log(clean[i] / clean[i - 1]));
  }
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const variance = rets.length
    ? rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length
    : 0;
  const vol = Math.max(0.0015, Math.sqrt(variance));
  const emaFast = ema(clean, 6);
  const emaSlow = ema(clean, 18);
  const ret3 = ret(3), ret6 = ret(6), ret12 = ret(12), ret24 = ret(24);
  const momentum = 0.3 * ret6 + 0.35 * ret12 + 0.35 * ret24;
  const trend = Math.max(-1, Math.min(1, (emaFast / emaSlow - 1) / (2 * vol)));
  const high24 = Math.max(...clean.slice(-24));
  const nearHigh = high24 > 0 ? price / high24 : 1; // 1 = at the 24h high
  const score =
    momentum / (vol * Math.sqrt(12)) + 0.35 * trend + 0.5 * (nearHigh - 0.97);
  const notVertical = ret3 < Math.max(0.02, 5 * vol);
  const qualifies =
    clean.length >= 7 &&
    emaFast > emaSlow * 0.998 &&
    (ret12 > 0.006 || (ret6 > 0.008 && ret12 > 0.002)) &&
    notVertical &&
    ret24 > -0.005;
  const holdable = emaFast > emaSlow * 0.998 && ret12 > -0.006 && score > 0;
  return { symbol, price, ret3, ret6, ret12, ret24, emaFast, emaSlow, vol, score, qualifies, holdable };
}

function entryPrice(state: BarsState, symbol: string): number | null {
  const pos = state.positions.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!pos || !meta || pos.qty === 0n) return null;
  return (Number(pos.cost) / Number(pos.qty)) * 10 ** (meta.qty_scale - state.hello.capital.quote_scale);
}

function sellAll(state: BarsState, symbol: string, slippageBps: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  ordersSent++;
  peaks.delete(symbol);
  return { side: "sell", symbol, qty: pos.qty, max_slippage_bps: slippageBps };
}

await runBars({
  onBatch(state, batch) {
    const barBySymbol = new Map(batch.bars.map((b) => [b.symbol, b]));
    for (const { symbol, price_scale } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const bar = barBySymbol.get(symbol);
      if (bar) series.push(Number(BigInt(bar.c)) / 10 ** price_scale);
      else if (series.length) series.push(series[series.length - 1]);
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];

    const scored = batch.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const all = state.hello.symbols
      .map((s) => features(state, s.symbol))
      .filter((f): f is Features => f !== null);
    const bySymbol = new Map(all.map((f) => [f.symbol, f]));
    const orders: OrderInput[] = [];

    // --- Exits every bar: wide stops, hourly crypto whipsaws tight ones. ---
    for (const symbol of [...state.positions.keys()]) {
      const f = bySymbol.get(symbol);
      const entry = entryPrice(state, symbol);
      if (!f || entry === null) continue;
      const peak = Math.max(peaks.get(symbol) ?? f.price, f.price);
      peaks.set(symbol, peak);
      const pnl = f.price / entry - 1;
      const stopLoss = pnl < -Math.max(0.025, 3 * f.vol);
      const trailing =
        peak / entry - 1 > 0.04 && f.price < peak * (1 - Math.max(0.02, 2.5 * f.vol));
      const trendBreak =
        (closes.get(symbol) ?? []).length >= 13 && f.emaFast < f.emaSlow * 0.99 && f.ret6 < -0.015;
      const collapse = f.ret12 < -0.04 && f.ret3 < 0;
      if (stopLoss || trailing || trendBreak || collapse) {
        const order = sellAll(state, symbol, stopLoss || collapse ? STOP_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS);
        if (order) {
          orders.push(order);
          cooldownUntil.set(symbol, scored + (trailing ? 6 : 12));
          pendingTopUp = true;
        }
      }
    }
    const exited = new Set(orders.map((o) => o.symbol));

    // --- Guardrail probes: never finish under the 8-trade minimum. ---------
    // Target 10 sent orders from bar 44, leaving room for a rejected fill.
    const probeSymbol = bySymbol.has("SOL") ? "SOL" : all[0]?.symbol;
    const onlyProbeHeld =
      state.positions.size === 0 ||
      (state.positions.size === 1 && probeSymbol !== undefined && state.positions.has(probeSymbol));
    if (ordersSent < 10 && scored >= 44 && onlyProbeHeld) {
      const probe = probeSymbol;
      if (probe && !exited.has(probe)) {
        const held = state.positions.get(probe);
        if (held && held.qty > 0n) {
          const order = sellAll(state, probe, SELL_SLIPPAGE_BPS);
          if (order) orders.push(order);
        } else {
          const notional = BigInt(Math.floor(equity * PROBE_WEIGHT));
          if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional < state.cash) {
            ordersSent++;
            orders.push({ side: "buy", symbol: probe, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
          }
        }
        return orders;
      }
    }

    // --- Entries / rebalance on cadence, after exits free cash, or bar 0. --
    const firstBar = !started;
    started = true;
    if (!(firstBar || pendingTopUp || scored % REBALANCE_EVERY === 0)) return orders;
    pendingTopUp = false;

    const historyBars = Math.max(0, ...all.map((f) => (closes.get(f.symbol) ?? []).length));
    const targets = new Map<string, number>();

    if (historyBars < 7 && firstBar) {
      // Blind open: modest diversified starter (25%), rotation takes over
      // once there is evidence; a falling open cannot compound a big book.
      const priced = all.slice(0, state.hello.caps.max_open_positions);
      for (const f of priced) targets.set(f.symbol, 0.25 / Math.max(1, priced.length));
    } else {
      const breadth = all.length
        ? all.filter((f) => f.emaFast > f.emaSlow).length / all.length
        : 0;
      const sortedRet12 = [...all].map((f) => f.ret12).sort((a, b) => a - b);
      const medianRet12 = sortedRet12.length ? sortedRet12[Math.floor(sortedRet12.length / 2)] : 0;

      const ranked = [...all]
        .filter((f) => (cooldownUntil.get(f.symbol) ?? -1) <= scored && !exited.has(f.symbol))
        .map((f) => ({ f, rank: f.score + (state.positions.has(f.symbol) ? 0.45 : 0) }))
        .sort((a, b) => b.rank - a.rank || (a.f.symbol < b.f.symbol ? -1 : 1));
      const chosen = ranked
        .filter(({ f }) => (f.qualifies && f.score > 0.7) || (state.positions.has(f.symbol) && f.holdable))
        .slice(0, MAX_POSITIONS)
        .map(({ f }) => f);

      // Dev-window lesson: a merely "not terrible" tape still bleeds a
      // concentrated book, so full exposure needs broad, clear strength;
      // middling breadth gets a half book, weak tapes a token one.
      let exposure = 0;
      if (chosen.length > 0) {
        if (breadth >= 0.71 && medianRet12 > 0.004) exposure = 0.98;
        else if (breadth >= 0.57 && medianRet12 > 0) exposure = 0.75;
        else if (breadth >= 0.43 && medianRet12 > -0.004) exposure = 0.5;
        else if (chosen[0].score > 1.4) exposure = 0.35;
        else exposure = 0.25;
        if (drawdown > 0.04) exposure *= 0.5; // drawdown brake
        exposure = Math.min(exposure, chosen.length * (state.hello.caps.max_weight_bps / 10_000) * 0.98);
      }

      if (exposure > 0) {
        const raw = chosen.map((f) => {
          const volPart = Math.max(0.6, Math.min(1.6, 0.012 / f.vol));
          const scorePart = 0.7 + 0.3 * Math.max(0, Math.min(2, f.score));
          return { symbol: f.symbol, weight: volPart * scorePart };
        });
        const cap = (state.hello.caps.max_weight_bps / 10_000) * 0.98;
        let remaining = exposure;
        let pool = [...raw];
        while (pool.length > 0 && remaining > 0) {
          const total = pool.reduce((a, r) => a + r.weight, 0);
          const capped = pool.filter((r) => (remaining * r.weight) / total > cap);
          if (capped.length === 0) {
            for (const r of pool) targets.set(r.symbol, (remaining * r.weight) / total);
            break;
          }
          for (const r of capped) {
            targets.set(r.symbol, cap);
            remaining -= cap;
          }
          pool = pool.filter((r) => !capped.includes(r));
        }
      }
    }

    for (const symbol of [...state.positions.keys()]) {
      if (exited.has(symbol) || targets.has(symbol)) continue;
      const order = sellAll(state, symbol, SELL_SLIPPAGE_BPS);
      if (order) {
        orders.push(order);
        cooldownUntil.set(symbol, scored + 12);
        pendingTopUp = true;
      }
    }

    let cashLeft = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const rankedTargets = [...targets.entries()].sort((a, b) => b[1] - a[1]);
    for (const [symbol, weight] of rankedTargets) {
      if (scored >= SCORED_BARS - 4) break; // too late to earn back costs
      if (exited.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      const currentValue = pos ? Number(state.value(symbol, pos.qty)) : 0;
      const gap = weight * equity - currentValue;
      if (gap < MIN_TRADE_GAP * equity) continue;
      let notional = BigInt(Math.floor(Math.min(gap, Number(cashLeft) * 0.995)));
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      const impact = state.impactBps(symbol, notional);
      if (impact !== null && impact > 40n) notional = (notional * 40n) / impact;
      if (notional < minNotional || notional <= 0n) continue;
      ordersSent++;
      cashLeft -= notional;
      if (!peaks.has(symbol)) {
        const f = bySymbol.get(symbol);
        if (f) peaks.set(symbol, f.price);
      }
      orders.push({ side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
