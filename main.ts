// Polar Night SOL Hourly Sprint entry: long-only defensive momentum.
//
// The final window is 72 hourly bars of seven Solana symbols, ranked by
// paper Net PnL, with prizes only for beating equal-weight buy-and-hold,
// at least 8 trades, and max drawdown at most 25%. Nothing here can
// short, so the edge has to come from two places: sitting in cash while
// the universe slides (buy-and-hold eats the whole slide), and
// concentrating in the strongest names while it rises.
//
// Design, checked on the kit's dev window (136 bars, plus overlapping
// 72-bar slices, fees and slippage modelled; the neighbourhood of these
// parameters behaves similarly, so this is not a knife-edge fit):
//   - First tradable bar: a 1%-of-equity probe in five liquid names.
//     It keeps a little beta while history builds and guarantees real
//     trading activity even if the momentum gate never opens.
//   - Every 8 bars from bar 18: rank by trailing 18-bar return. A name
//     qualifies only if that return is positive AND its last 6 bars are
//     not already rolling over (better than -1%). Hold the top four at
//     a 23% target weight each (under the 25% cap, with headroom for
//     the next open's move), topped up at each rebalance.
//   - Breadth gate: if the median symbol's 18-bar return is not
//     positive, the book goes to cash. One green memecoin in a red
//     universe is a trap, not a trend.
//   - Rotation sells first and buys on the next bar, because a sell's
//     proceeds cannot fund a buy in the same reply.
//   - Drawdown guardrail: 10% below the equity peak, flatten and stop,
//     keeping realised drawdown far inside the 25% limit.
//
// Orders fill at the next bar's open. The slippage allowance is sized
// from the pool's modelled impact for the order plus headroom, capped,
// so a wild gap is refused rather than chased. Deterministic: no
// clock, no randomness, no network, no environment.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // bars for the main momentum ranking
const CONFIRM = 6; // bars for the not-rolling-over check
const CONFIRM_FLOOR = -0.01;
const REBALANCE_EVERY = 8;
const TOP_N = 4;
const TARGET_WEIGHT_BPS = 2300n; // 23% of equity per name
const PROBE_WEIGHT_BPS = 100n; // 1% of equity per probe name
const PROBE = ['SOL', 'WETH', 'JITOSOL', 'RAY', 'WIF'];
const SELL_SLIPPAGE_BPS = 600;
const MAX_BUY_SLIPPAGE_BPS = 800; // hard cap on the impact-based buy allowance
const DRAWDOWN_HALT = 0.1;

/** Latest close per symbol per batch, as a float price. */
const closes = new Map<string, (number | null)[]>();
/** Names to buy on this batch, chosen on the rebalance bar before it. */
let entering: string[] | null = null;
let probed = false;
let halted = false;
let peakEquity = 0;

function record(state: BarsState): void {
  for (const s of state.hello.symbols) {
    const series = closes.get(s.symbol) ?? [];
    const close = state.close(s.symbol);
    series.push(close === null ? null : Number(close) / 10 ** s.price_scale);
    closes.set(s.symbol, series);
  }
}

/** Trailing `bars`-bar return as of the latest batch, or null. */
function trailingReturn(symbol: string, bars: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= bars) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - bars];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  return now / then - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The target book for this rebalance, or [] for cash. */
function targetBook(state: BarsState): string[] {
  const universe: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const ret = trailingReturn(symbol, LOOKBACK);
    if (ret !== null) universe.push({ symbol, ret });
  }
  // With fewer than four priced names the median is noise, not breadth.
  if (universe.length < 4) return [];
  // Breadth gate: most of the universe must be rising, not just a hero.
  if (median(universe.map((x) => x.ret)) <= 0) return [];
  const qualified = universe.filter((x) => {
    if (x.ret <= 0) return false;
    const recent = trailingReturn(x.symbol, CONFIRM);
    return recent !== null && recent > CONFIRM_FLOOR;
  });
  qualified.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  const slots = Math.min(TOP_N, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return qualified.slice(0, slots).map((x) => x.symbol);
}

/** Buys that bring each named symbol up to target weight, cash permitting. */
function buysToTarget(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: BuyInput[] = [];
  let cashLeft = state.cash;
  for (const symbol of symbols) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    let want = (TARGET_WEIGHT_BPS * state.equity) / BPS - heldValue;
    const room = state.weightRoom(symbol);
    if (want > room) want = room;
    if (want > cashLeft) want = cashLeft;
    if (want < minNotional) continue;
    const impact = state.impactBps(symbol, want);
    const allowance = Math.min(MAX_BUY_SLIPPAGE_BPS, 200 + Number(impact ?? 0n));
    orders.push({ side: 'buy', symbol, notional_quote_units: want, max_slippage_bps: allowance });
    cashLeft -= want;
  }
  return orders;
}

function sellAll(state: BarsState, symbols: readonly string[]): OrderInput[] {
  return symbols.flatMap((symbol): OrderInput[] => {
    const held = state.positions.get(symbol);
    if (!held) return [];
    return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS }];
  });
}

await runBars({
  onBatch(state, batch) {
    record(state);
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;

    // Drawdown guardrail: flatten and stop rather than ride a crash.
    if (!halted && peakEquity > 0 && equity < peakEquity * (1 - DRAWDOWN_HALT) && state.positions.size > 0) {
      halted = true;
      entering = null;
      return sellAll(state, [...state.positions.keys()]);
    }
    if (halted) return [];

    // Probe basket on the first tradable bar.
    if (!probed) {
      probed = true;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const slice = (PROBE_WEIGHT_BPS * state.equity) / BPS;
      if (slice < minNotional) return [];
      return PROBE
        .filter((symbol) => state.symbols.has(symbol) && state.close(symbol) !== null)
        .map((symbol): BuyInput => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SELL_SLIPPAGE_BPS }));
    }

    // Buys deferred from last bar's rotation sells, now that proceeds
    // have landed as cash.
    if (entering !== null) {
      const orders = buysToTarget(state, entering);
      entering = null;
      return orders;
    }

    if (seq < LOOKBACK || (seq - LOOKBACK) % REBALANCE_EVERY !== 0) return [];
    const want = targetBook(state);
    const leaving = [...state.positions.keys()].filter((symbol) => !want.includes(symbol));
    if (leaving.length === 0) return buysToTarget(state, want);
    entering = want;
    return sellAll(state, leaving);
  },
});
