// BTC 24h race bot: wait for the first pullback, then go all-in and hold.
//
// Strategy (researched against the 24h dev window, 1,440 1-minute cbBTC bars,
// and cross-checked on the 4h race kit's overlapping 24h window + 200
// block-bootstrapped windows):
//
//   - The dev window drifts up +2.87% but its 1-minute noise (stdev ~7.25 bps)
//     is larger than any 1-minute signal: EMA crossovers, RSI/Bollinger mean
//     reversion, ADX/momentum and Donchian breakouts all lose money net of the
//     ~26 bps full-size round-trip cost (4 bps fee + 2 bps slippage + ~10-14 bps
//     price impact at the pool's ~$958k median depth). The only reliable profit
//     is riding the slow drift, so the bot ends up fully long — the question is
//     only WHEN to buy the $1,000.
//   - Buying at the first bar (buy-and-hold, +$25.26 dev) leaves money on the
//     table: the window's first hours always contain a pullback, and buying
//     150 bps below the running high instead of at the open is worth about
//     +$15 on average. Measured on the dev window the first 150 bps pullback
//     bottomed at bar 149 ($57,832 vs the $58,778 open); on the 4h kit's window
//     it bottomed at bar 248 ($58,902 vs the $59,207 open). A paired
//     block-bootstrap (200 resampled 24h windows, same windows for every
//     candidate) puts this rule at +$14.82 +/- $1.40 over buy-and-hold, beating
//     it in 81% of windows; thresholds 125/150/175/200 were all tested and 150
//     bps is the consistent plateau across both real windows (175/200 win the
//     bootstrap but miss the dev window's 161 bps dip entirely and fall back to
//     a late, expensive buy: dev +$13.04/+$14.87).
//   - So: ONE trade. Wait for the close to print 150 bps below the running
//     high (tracked from the first bar), then buy 100% of cash and hold to the
//     end; if no 150 bps pullback comes within 360 bars (6 hours), buy anyway
//     at bar 360 rather than sit in cash while the drift runs away. No exits:
//     trailing stops and SMA trend filters were tested and REJECTED — on both
//     real windows they sell the bottom of a 1-2% dip and miss the recovery
//     (SMA-120 exit 200 bps: dev4h -$21.97; a 300 bps one-time stop: reversed
//     window -$43.17 vs -$32.02 without it), and a dip-buying tranche only
//     pays its own costs (core 85% + $110 tranche: dev +$8.73 vs +$25.26 for
//     buy-and-hold).
//   - The 24h race needs only >= 1 trade and max drawdown <= 25%, so a single
//     all-in buy clears the guardrail with room to spare (dev max DD 1.94%).
//
// Backtest (exact integer replica of the harness fill model, verified against
// grade-local --driver process to the micro-USDC on buy-and-hold):
//   dev window (this kit):  net PnL +$40.90, 1 trade, max drawdown 1.94%
//   4h kit dev window:     net PnL +$30.28, 1 trade, max drawdown 2.76%
//   reversed (falling) window: net PnL -$32.02, 1 trade, max drawdown 4.53%
//   (a falling window behaves like buy-and-hold: the pullback triggers at once)
//
// Determinism: only float64 arithmetic on the closes the harness sends, no
// clock, no environment, no randomness; the single buy carries a fixed
// max_slippage_bps of 10,000 (the fill is at the next bar's open whatever it
// does — a tight cap could reject the one trade that matters). Two runs on the
// same data give the same orders.

import { runBars, type BarsState, type Batch, type BuyInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Pullback entry: close >= 150 bps below the running high. */
const DIP_BPS = 150;
/** Fallback: buy anyway once 360 bars have been seen, dip or no dip. */
const MAX_WAIT_BARS = 360;
/** Wide-open slippage: the one buy must land at the next open. */
const MAX_SLIPPAGE_BPS = 10_000;
/** Price level that triggers the dip entry: the running high less DIP_BPS. */
function dipEntryLevel(runningHigh: number): number {
  return runningHigh * (1 - DIP_BPS / 10000);
}

let high = -Infinity;
/** Bars seen so far (batches carrying a CBBTC bar). */
let barsSeen = 0;
/** True once the entry (dip or fallback) has been decided. */
let decided = false;
/** True once the all-in buy has filled. */
let bought = false;
/** Client id of the outstanding buy, if any. */
let buyId: string | null = null;
let nextId = 1;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // 1. Fold this batch's fills into the entry state first: a fill is the
    //    only proof an order landed. A rejected buy is retried on the next
    //    bar with a fresh client id (the decision stands once made).
    for (const fill of batch.fills) {
      if (fill.client_id === buyId) {
        buyId = null;
        if (fill.status === 'filled') bought = true;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // gap minute: no new information, no orders
    const close = Number(bar.c);
    if (close > high) high = close;
    barsSeen += 1;
    if (state.warmingUp) return []; // warm-up batches never trade
    if (bought || buyId !== null) return [];

    // 2. Decide once: first 150 bps pullback below the running high, or the
    //    bar-360 fallback. After deciding, buy 100% of cash every bar until
    //    the fill lands.
    if (!decided) {
      const dipped = close <= dipEntryLevel(high);
      const timedOut = barsSeen - 1 >= MAX_WAIT_BARS;
      if (!dipped && !timedOut) return [];
      decided = true;
    }
    buyId = `bubu-dip${nextId++}`;
    const order: BuyInput = {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: state.cash,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: buyId,
    };
    return [order];
  },
});
