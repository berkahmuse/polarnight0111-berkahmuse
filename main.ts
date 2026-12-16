// Polar Night — volatility-scaled mean reversion on hourly Solana bars.
//
// Idea, in one breath: buy the symbols that have fallen furthest below their
// own recent mean, sized inversely to how violently they move, and leave
// again once the stretch has healed. Cash is the default state; exposure is
// earned by dislocation, not assumed.
//
// Mechanics:
//   - Per symbol, keep the log closes of the last 24 hourly bars (fewer while
//     the window is still filling, minimum 6). The stretch z is the distance
//     of the latest log close from that window's mean, divided by the RMS
//     hourly log return over the window times sqrt(window/2), so z reads
//     roughly like a t-statistic of the dislocation.
//   - A dip entry fires at z < -1.15 on a symbol not held and not cooling
//     down, unless the symbol is in a steep 12h slide (trend < -5%) without
//     an extreme stretch (z > -1.85): falling knives are skipped, capitulation
//     is bought.
//   - Position size is volatility-scaled: base weight 11% of equity times
//     (median universe volatility / this symbol's volatility) times a depth
//     factor min(1.6, |z| / 1.15), clipped to [3%, 22%]. Calm symbols carry
//     more, wild ones less, deeper dips more than shallow ones.
//   - Market regime scales everything: when the average 12h trend across the
//     universe is below -2%, sizes halve; above +2% they grow by 1.3x.
//   - Idle-cash deployment: in a confirmed uptrend (average 12h trend above
//     +2%) with exposure under 85%, laggards (z < 0.5) are bought at 1.8x the
//     depth factor even without a dip, so a strong rally is not watched from
//     the sidelines. Mean reversion chooses *which* symbols; the regime
//     chooses *how much*.
//   - Exits sell the whole position when the stretch heals (z > 0.1, or
//     z > 1.6 while both the symbol and the market trend up, letting winners
//     run), on a -6% stop, on a +12% take (+25% in a strong market), or after
//     18 bars if the stretch is mostly healed (z > -0.3).
//   - After an exit the symbol cools down: 9 bars after a losing exit (no
//     revenge re-entry into the same slide), 2 bars after a winning one.
//   - Activity floor: the guardrails ask for at least 8 trades. If fewer
//     than 8 fills have landed by bar 52, the entry bar relaxes to any
//     laggard (z < 0) at 2% weight; by bar 62, to the least-stretched
//     symbols at 1.5%. Small, late, and only if needed.
//   - Every order caps slippage at 150 bps past the decision close, sells go
//     out before buys, deepest dip first, and buys never commit more cash
//     than the account holds or pass the harness weight cap.
//
// All arithmetic is float64 + - * / with Math.sqrt and Math.log on identical
// inputs, so two runs on the same bars emit byte-identical orders.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const WINDOW = 24;
const MIN_BARS = 6;
const TREND_BARS = 12;
const ENTRY_Z = -1.15;
const KNIFE_TREND = -0.05;
const KNIFE_Z = -1.85;
const EXIT_Z = 0.1;
const EXIT_Z_UP = 1.6;
const STOP = -0.06;
const TAKE = 0.12;
const TAKE_UP = 0.25;
const TIME_STOP = 18;
const BASE_WEIGHT = 0.11;
const MIN_WEIGHT = 0.03;
const MAX_WEIGHT = 0.22;
const REGIME_DOWN = -0.02;
const REGIME_UP = 0.02;
const SCALE_DOWN = 0.5;
const SCALE_UP = 1.3;
const IDLE_TREND = 0.02;
const IDLE_Z = 0.5;
const IDLE_DEPTH = 1.8;
const IDLE_MAX_EXPOSURE = 0.85;
const IDLE_AFTER = 8;
const COOL_LOSS = 9;
const COOL_WIN = 2;
const MAX_SLIPPAGE_BPS = 150;

interface Gauge {
  z: number;
  vol: number;
  trend: number;
}

const logCloses = new Map<string, number[]>();
const enteredAt = new Map<string, number>();
const coolingUntil = new Map<string, number>();
let filledTrades = 0;

function gauge(symbol: string): Gauge | null {
  const h = logCloses.get(symbol);
  if (h === undefined || h.length < MIN_BARS) return null;
  const win = h.slice(-WINDOW);
  const mean = win.reduce((a, x) => a + x, 0) / win.length;
  let sq = 0;
  let n = 0;
  for (let i = Math.max(1, h.length - WINDOW); i < h.length; i++) {
    const r = h[i]! - h[i - 1]!;
    sq += r * r;
    n++;
  }
  const vol = Math.max(n > 0 ? Math.sqrt(sq / n) : 0.01, 0.002);
  const z = (h[h.length - 1]! - mean) / (vol * Math.sqrt(win.length / 2));
  const trend = h[h.length - 1]! - h[Math.max(0, h.length - 1 - TREND_BARS)]!;
  return { z, vol, trend };
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const close = Number(bar.c);
      // A zero/negative/NaN close would make Math.log NaN/-Infinity and
      // poison this symbol's gauge for the rest of the run; skip the bar.
      if (!Number.isFinite(close) || close <= 0) continue;
      let h = logCloses.get(bar.symbol);
      if (h === undefined) logCloses.set(bar.symbol, (h = []));
      h.push(Math.log(close));
      if (h.length > WINDOW + TREND_BARS + 2) h.shift();
    }
    if (state.warmingUp) return [];

    const barIndex = state.seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const equity = Number(state.equity);
    if (equity <= 0) return [];

    // Remember when each live position first appeared (for the time stop).
    for (const symbol of state.positions.keys()) {
      if (!enteredAt.has(symbol)) enteredAt.set(symbol, barIndex);
    }
    for (const symbol of [...enteredAt.keys()]) {
      if (!state.positions.has(symbol)) enteredAt.delete(symbol);
    }

    const gauges = new Map<string, Gauge>();
    for (const { symbol } of state.hello.symbols) {
      const g = gauge(symbol);
      if (g !== null) gauges.set(symbol, g);
    }
    if (gauges.size === 0) return [];

    const vols = [...gauges.values()].map((g) => g.vol).sort((a, b) => a - b);
    const medianVol = vols[Math.floor(vols.length / 2)]!;
    const marketTrend =
      [...gauges.values()].reduce((a, g) => a + g.trend, 0) / gauges.size;
    const regime =
      marketTrend < REGIME_DOWN ? SCALE_DOWN : marketTrend > REGIME_UP ? SCALE_UP : 1;

    let exposureValue = 0n;
    for (const [symbol, held] of state.positions) {
      exposureValue += state.value(symbol, held.qty);
    }
    const exposure = Number(exposureValue) / equity;

    const orders: (SellInput | BuyInput)[] = [];
    const fresh = new Set(batch.bars.map((b) => b.symbol));

    // Exits first: healed stretch, stop, take, or stale position.
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      const g = gauges.get(symbol);
      if (held === undefined || g === undefined || !fresh.has(symbol)) continue;
      const pnl = held.cost > 0n ? Number(state.value(symbol, held.qty)) / Number(held.cost) - 1 : 0;
      const exitZ = g.trend > 0.01 && marketTrend > 0 ? EXIT_Z_UP : EXIT_Z;
      const take = marketTrend > 0.01 ? TAKE_UP : TAKE;
      const age = barIndex - (enteredAt.get(symbol) ?? barIndex);
      if (
        g.z > exitZ ||
        pnl < STOP ||
        pnl > take ||
        (age >= TIME_STOP && g.z > -0.3)
      ) {
        orders.push({
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        coolingUntil.set(symbol, barIndex + (pnl > 0 ? COOL_WIN : COOL_LOSS));
      }
    }

    // Entries, deepest stretch first.
    const candidates = [...gauges.entries()]
      .filter(([symbol]) => !state.positions.has(symbol) && fresh.has(symbol))
      .sort((a, b) => a[1].z - b[1].z);

    let cashLeft = state.cash;
    for (const [symbol, g] of candidates) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (barIndex < (coolingUntil.get(symbol) ?? -1)) continue;

      const dip = g.z < ENTRY_Z && !(g.trend < KNIFE_TREND && g.z > KNIFE_Z);
      const laggard =
        exposure < IDLE_MAX_EXPOSURE &&
        marketTrend > IDLE_TREND &&
        g.z < IDLE_Z &&
        barIndex >= IDLE_AFTER;
      const activity =
        (barIndex >= 52 && filledTrades < 8 && g.z < 0) ||
        (barIndex >= 62 && filledTrades < 8);
      if (!dip && !laggard && !activity) continue;

      let weight: number;
      if (dip || laggard) {
        const depth = dip ? Math.min(1.6, Math.abs(g.z) / Math.abs(ENTRY_Z)) : IDLE_DEPTH;
        weight = BASE_WEIGHT * (medianVol / g.vol) * depth * regime;
        weight = Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, weight));
      } else {
        weight = barIndex >= 62 ? 0.015 : 0.02;
      }

      let notional = BigInt(Math.floor(weight * equity));
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      const cashCap = (cashLeft * 98n) / 100n;
      if (notional > cashCap) notional = cashCap;
      if (notional < BigInt(fees.min_notional_quote_units)) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= notional;
    }

    return orders.slice(0, caps.max_orders_per_bar);
  },
});
