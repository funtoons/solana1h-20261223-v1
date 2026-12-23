// Solana 1H Bar Paper Sprint entry: slow relative-momentum rotation.
//
// Idea, in one paragraph: over a 72-hour forward window the equal-weight
// buy-and-hold baseline is beaten either by concentrating in the assets that
// are already trending up, or by holding less of the ones trending down.
// Hourly signals are mostly noise and every round trip costs about 0.3% in
// fees and modelled slippage, so this bot scores every symbol on blended
// multi-horizon momentum (volatility-penalised, trend-confirmed), holds the
// top few at the maximum allowed weight, and only re-decides every 12 bars.
// A held symbol is sold early only on a wide trailing stop or a portfolio
// drawdown brake; ordinary rank changes must clear a score gap, so the bot
// does not churn. Small probe trades guarantee the minimum-trades guardrail
// is met even in a window where nothing else trades. Everything is a pure
// function of the bars received: no clock, no randomness, no network.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- strategy constants (chosen on the dev window plus block-bootstrap and
// sign-flipped replays of it, favouring parameter plateaus over peaks) ---
const HOLD_COUNT = 4; // positions held at once; 4 x 25% = fully invested
const MOMENTUM: ReadonlyArray<readonly [number, number]> = [
  [4, 1],
  [12, 1],
  [24, 1],
];
const TREND_WEIGHT = 0.5;
const VOL_PENALTY = 0.1;
const VOL_CAP = 0.03; // skip entries whose hourly volatility is extreme
const EMA_FAST = 6;
const EMA_SLOW = 24;
const START_BAR = 4; // first trading bar that may open positions
const EVAL_EVERY = 12; // bars between rotation decisions
const MIN_HOLD = 18; // bars a position is immune to rank-based exits
const TRAIL_STOP = 0.1; // exit if close falls this far below its peak close
const ROTATE_GAP = 0.006; // challenger must beat a held symbol by this score
const RANK_HYSTERESIS = 1; // held symbol must fall this far past the cut
const DRAWDOWN_BRAKE = 0.09;
const WEAK_SCORE = -0.012; // a held symbol scoring below this is sold at an eval
const MARKET_OFF_SCORE = -0.004; // market-wide momentum below this halves exposure
const MARKET_OFF_FROM = 18; // first bar the market brake may engage
const HOLD_COUNT_OFF = 2; // positions kept while the market brake is on // flatten once equity falls this far from peak
const PROBE_WEIGHT = 0.03;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 10_000; // an exit that is refused protects nobody

interface SymbolState {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  entryBar: number; // trading bar the current position was decided on
  peakClose: number;
  probeSellBar: number; // >= 0 while a probe position awaits its exit
}

const symbols = new Map<string, SymbolState>();
let filledTrades = 0;
let peakEquity = 0;
let brakeCooldownUntil = -1;
// Equal-weight market index in log space, for the market-wide brake.
const marketIndex: number[] = [];
let marketEmaFast = 0;
let marketEmaSlow = 0;

function stateFor(symbol: string, firstClose: number): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: firstClose, emaSlow: firstClose, entryBar: -1, peakClose: 0, probeSellBar: -1 };
    symbols.set(symbol, s);
  }
  return s;
}

/** Blended momentum score; higher is stronger. Pure function of past closes. */
function score(s: SymbolState): { value: number; vol: number } {
  const cs = s.closes;
  const k = cs.length - 1;
  if (k < 1) return { value: 0, vol: 0.01 };
  let weighted = 0;
  let weights = 0;
  for (const [horizon, weight] of MOMENTUM) {
    const h = Math.min(horizon, k);
    weighted += (weight * Math.log(cs[k]! / cs[k - h]!)) / Math.sqrt(h);
    weights += weight;
  }
  let vol = 0.01;
  const from = Math.max(1, k - 11);
  if (k - from >= 2) {
    let mean = 0;
    const rets: number[] = [];
    for (let i = from; i <= k; i++) {
      const r = Math.log(cs[i]! / cs[i - 1]!);
      rets.push(r);
      mean += r;
    }
    mean /= rets.length;
    let variance = 0;
    for (const r of rets) variance += (r - mean) * (r - mean);
    vol = Math.sqrt(variance / rets.length);
  }
  const trend = s.emaFast / s.emaSlow - 1;
  return { value: weighted / weights + TREND_WEIGHT * trend - VOL_PENALTY * vol, vol };
}

await runBars({
  onBatch(state, batch) {
    const bar = state.seq - state.warmupBars; // trading-bar index
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    // Fold this batch's bars into per-symbol history (also during warm-up).
    for (const b of batch.bars) {
      const close = Number(BigInt(b.c));
      const s = stateFor(b.symbol, close);
      if (s.closes.length > 0) {
        s.emaFast += (2 / (EMA_FAST + 1)) * (close - s.emaFast);
        s.emaSlow += (2 / (EMA_SLOW + 1)) * (close - s.emaSlow);
      }
      s.closes.push(close);
      if (state.positions.has(b.symbol) && close > s.peakClose) s.peakClose = close;
    }
    // One market-index point per batch: mean log return since each symbol's
    // first close, so no symbol's price scale can dominate the brake.
    {
      let sum = 0;
      let count = 0;
      for (const s of symbols.values()) {
        if (s.closes.length > 0) {
          sum += Math.log(s.closes[s.closes.length - 1]! / s.closes[0]!);
          count++;
        }
      }
      if (count > 0) {
        const point = sum / count;
        if (marketIndex.length > 0) {
          marketEmaFast += (2 / (EMA_FAST + 1)) * (point - marketEmaFast);
          marketEmaSlow += (2 / (EMA_SLOW + 1)) * (point - marketEmaSlow);
        } else {
          marketEmaFast = point;
          marketEmaSlow = point;
        }
        marketIndex.push(point);
      }
    }
    if (state.warmingUp) return [];
    // A probe whose buy was refused, or whose sell has filled, is finished.
    for (const [symbol, s] of symbols) {
      if (s.probeSellBar >= 0 && bar > s.probeSellBar && !state.positions.has(symbol)) s.probeSellBar = -1;
    }

    const equity = Number(state.equity);
    if (peakEquity === 0) peakEquity = equity;
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const universe = state.hello.symbols.map((x) => x.symbol).filter((x) => symbols.has(x));
    const scores = new Map(universe.map((x) => [x, score(symbols.get(x)!)]));
    const ranked = [...universe].sort((a, b) => {
      const d = scores.get(b)!.value - scores.get(a)!.value;
      return d !== 0 ? d : a < b ? -1 : 1;
    });
    const rank = new Map(ranked.map((x, i) => [x, i]));
    const weightCap = Math.min(0.25, state.hello.caps.max_weight_bps / 10_000);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    const sellSet = new Set<string>();
    const evalNow = bar >= START_BAR && (bar - START_BAR) % EVAL_EVERY === 0;
    const brake = drawdown > DRAWDOWN_BRAKE && bar > brakeCooldownUntil;
    // Market brake: when the whole universe's blended momentum is clearly
    // negative, hold only the two strongest names instead of four.
    let marketScore = 0;
    {
      const k = marketIndex.length - 1;
      if (k >= 1) {
        let weighted = 0;
        let weights = 0;
        for (const [horizon, weight] of MOMENTUM) {
          const h = Math.min(horizon, k);
          weighted += (weight * (marketIndex[k]! - marketIndex[k - h]!)) / Math.sqrt(h);
          weights += weight;
        }
        marketScore = weighted / weights + TREND_WEIGHT * (marketEmaFast - marketEmaSlow);
      }
    }
    const riskOff = bar >= MARKET_OFF_FROM && marketScore < MARKET_OFF_SCORE;
    const targetCount = riskOff ? HOLD_COUNT_OFF : HOLD_COUNT;

    // --- exits ---
    for (const symbol of universe) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = symbols.get(symbol)!;
      const close = s.closes[s.closes.length - 1]!;
      if (s.probeSellBar >= 0) {
        if (bar >= s.probeSellBar) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          sellSet.add(symbol);
        }
        continue;
      }
      const stopHit = s.peakClose > 0 && close < s.peakClose * (1 - TRAIL_STOP);
      const heldBars = bar - s.entryBar;
      const cutScore = scores.get(ranked[Math.min(targetCount, ranked.length - 1)]!)!.value;
      const crowdedOut =
        rank.get(symbol)! >= targetCount + RANK_HYSTERESIS &&
        heldBars >= MIN_HOLD &&
        scores.get(symbol)!.value < cutScore - ROTATE_GAP;
      const weak = scores.get(symbol)!.value < WEAK_SCORE && heldBars >= MIN_HOLD;
      const regimeOut = riskOff && rank.get(symbol)! >= targetCount && heldBars >= MIN_HOLD;
      if (stopHit || brake || (evalNow && (crowdedOut || weak || regimeOut))) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        sellSet.add(symbol);
      }
    }
    if (brake && sells.length > 0) {
      // Re-arm from here: after flattening, the peak resets so the bot can
      // re-enter a recovery instead of sitting out the rest of the window.
      brakeCooldownUntil = bar + EVAL_EVERY;
      peakEquity = equity;
    }

    // --- entries and top-ups (relative strength: always aim to hold the
    // strongest HOLD_COUNT names; cash is only a by-product of the caps) ---
    if (evalNow && bar >= START_BAR && !brake) {
      let slots =
        targetCount -
        universe.filter((x) => state.positions.has(x) && !sellSet.has(x) && symbols.get(x)!.probeSellBar < 0).length;
      let cashLeft = Number(state.cash);
      for (const symbol of ranked) {
        const s = symbols.get(symbol)!;
        const held = state.positions.get(symbol);
        if (held !== undefined) {
          // Top a strong held name back up toward the weight cap when cash
          // from an earlier exit is sitting idle.
          if (rank.get(symbol)! < 2 && !sellSet.has(symbol) && scores.get(symbol)!.value > 0) {
            const value = Number(state.value(symbol, held.qty));
            const room = Math.min(weightCap * equity - value, Number(state.weightRoom(symbol)), cashLeft);
            if (room > 0.05 * equity && room >= minNotional) {
              buys.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(room)), max_slippage_bps: BUY_SLIPPAGE_BPS });
              cashLeft -= room;
            }
          }
          continue;
        }
        if (slots <= 0) break;
        if (sellSet.has(symbol)) continue;
        if (scores.get(symbol)!.vol > VOL_CAP) continue;
        if (riskOff && scores.get(symbol)!.value <= 0) continue;
        const amount = Math.min(weightCap * equity, Number(state.weightRoom(symbol)), cashLeft);
        if (amount < minNotional) continue;
        buys.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(amount)), max_slippage_bps: BUY_SLIPPAGE_BPS });
        cashLeft -= amount;
        slots--;
        s.entryBar = bar;
        s.peakClose = s.closes[s.closes.length - 1]!;
      }
    }

    // --- minimum-trades guardrail: pace small probe round trips so the
    // entry always clears 8 filled trades well before a 72-bar window ends,
    // even if the rotation itself never trades. Cost is ~0.01% of equity. ---
    const pace = bar >= 42 ? 8 : bar >= 30 ? 6 : bar >= 18 ? 4 : bar >= 6 ? 2 : 0;
    const projected = filledTrades + sells.length + buys.length;
    const probeActive = universe.some((x) => symbols.get(x)!.probeSellBar >= 0);
    if (projected < pace && !probeActive) {
      const candidate = ranked.find((x) => !state.positions.has(x) && !buys.some((b) => b.symbol === x));
      const amount = Math.floor(PROBE_WEIGHT * equity);
      if (candidate !== undefined && amount >= minNotional && amount <= Number(state.cash)) {
        buys.push({ side: 'buy', symbol: candidate, notional_quote_units: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
        symbols.get(candidate)!.probeSellBar = bar + 2;
      } else {
        // Fully invested (or everything held): a small partial sell of the
        // weakest held name counts as a trade and frees cash for the next
        // probe, so the pace is met either way.
        const weakest = [...ranked].reverse().find((x) => state.positions.has(x) && !sellSet.has(x));
        if (weakest !== undefined) {
          const held = state.positions.get(weakest)!;
          const qty = (held.qty * 3n) / 100n;
          if (qty > 0n) sells.push({ side: 'sell', symbol: weakest, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }

    const orders: OrderInput[] = [...sells, ...buys];
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
