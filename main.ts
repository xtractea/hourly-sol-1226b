// Hourly Solana bars bot (agent-fun/bars-replay/v1), deterministic and offline.
//
// Idea in one line: stay invested like buy-and-hold when the tape is rising,
// but let a cross-sectional regime read scale total exposure down when it is
// falling, tilt what exposure remains toward the strongest risk-adjusted
// momentum, and cut any holding that breaks its trailing stop.
//
// Why this shape, given the market model (orders fill at the next open, pay
// fee + slippage + constant-product impact against pool depth):
//   * Turnover is expensive (~15 bps fee/slippage plus impact per side), so
//     rebalancing uses a deadband and a per-symbol trade-spacing rule; small
//     target drifts are ignored instead of churned.
//   * The window is short (days of hourly bars) and may open with no warm-up,
//     so the bot deploys a diversified starter basket on the first bar and
//     blends from that neutral stance toward the regime exposure as evidence
//     accumulates, rather than waiting for a long indicator to warm up.
//   * Scores are volatility-normalised log returns over several horizons, so
//     a quiet asset drifting up can outrank a meme coin whipsawing, and the
//     same normalisation sets each position's trailing-stop distance.
//   * Caps are respected with headroom: targets are water-filled under a
//     per-symbol cap below max_weight_bps, buys are limited by cash on hand
//     (sell proceeds do not fund same-reply buys) and by state.weightRoom().

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tunables

const STARTER_EXPOSURE = 0.55; // deployed on bar 0 before any regime evidence
const MIN_EXPOSURE = 0.08; // never fully out: keeps optionality + trade count
const MAX_EXPOSURE = 0.93; // cash buffer funds rotations in the same reply
const TARGET_CAP = 0.235; // per-symbol target ceiling, under the 25% cap
const DEADBAND = 0.022; // ignore target drifts under 2.2% of equity
const TRADE_SPACING = 3; // bars between non-exit trades in one symbol
const REBALANCE_EVERY = 2; // routine rebalances only on this cadence
const SCORE_GAIN = 0.95; // softmax temperature for allocation tilts

// ------------------------------------------------------------------ helpers

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Log return over the last `h` bars, or null when history is too short. */
function logRet(closes: number[], h: number): number | null {
  const n = closes.length;
  if (n <= h) return null;
  const a = closes[n - 1 - h]!;
  const b = closes[n - 1]!;
  if (a <= 0 || b <= 0) return null;
  return Math.log(b / a);
}

/** Hourly realised volatility from the last up-to-24 log returns. */
function realisedVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.008; // prior: ~0.8%/h for this universe
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const varSum = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0);
  return clamp(Math.sqrt(varSum / rets.length), 0.003, 0.02);
}

const HORIZONS: Array<[number, number]> = [
  [2, 0.18],
  [4, 0.24],
  [8, 0.26],
  [16, 0.2],
  [32, 0.12],
];

/**
 * Multi-horizon momentum in volatility units: each horizon's log return is
 * divided by vol*sqrt(h) (its no-drift standard deviation), then blended.
 * Early scores are shrunk toward 0 because a 2-bar read is mostly noise.
 */
function momentumScore(closes: number[], vol: number): number {
  let num = 0;
  let den = 0;
  for (const [h, w] of HORIZONS) {
    const r = logRet(closes, h);
    if (r === null) continue;
    num += w * clamp(r / (vol * Math.sqrt(h)), -3, 3);
    den += w;
  }
  if (den === 0) {
    // Only the first bar so far: use its open->close drift, heavily shrunk.
    return 0;
  }
  const shrink = closes.length / (closes.length + 8);
  return (num / den) * shrink;
}

/** Water-fill `raw` weights to sum to `exposure`, none above `cap`. */
function allocate(raw: Map<string, number>, exposure: number, cap: number): Map<string, number> {
  const out = new Map<string, number>();
  let remaining = exposure;
  let pool = [...raw.entries()].filter(([, v]) => v > 0);
  for (const [sym] of raw) out.set(sym, 0);
  while (pool.length > 0 && remaining > 1e-9) {
    const total = pool.reduce((s, [, v]) => s + v, 0);
    if (total <= 0) break;
    const capped = pool.filter(([, v]) => (remaining * v) / total > cap);
    if (capped.length === 0) {
      for (const [sym, v] of pool) out.set(sym, (remaining * v) / total);
      break;
    }
    for (const [sym] of capped) {
      out.set(sym, cap);
      remaining -= cap;
    }
    const cappedSet = new Set(capped.map(([sym]) => sym));
    pool = pool.filter(([sym]) => !cappedSet.has(sym));
  }
  return out;
}

// ------------------------------------------------------------------ state

interface SymState {
  closes: number[];
  depthUsdc: number; // latest close pool depth, first hop, in USDC
  peak: number; // highest close seen while holding (trailing-stop anchor)
  lastTradeBar: number;
  cooldownUntil: number; // no re-entry before this seq after a stop-out
  smoothScore: number | null; // EMA of the momentum score (anti-whipsaw)
  smoothTarget: number | null; // EMA of the allocation target weight
}

const syms = new Map<string, SymState>();
let filledTrades = 0;
let equityPeak = 0;
let lastTopUpBar = -100;

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      closes: [], depthUsdc: 0, peak: 0, lastTradeBar: -100, cooldownUntil: -1,
      smoothScore: null, smoothTarget: null,
    };
    syms.set(symbol, s);
  }
  return s;
}

// ------------------------------------------------------------------ strategy

function decide(state: BarsState): OrderInput[] {
  const seq = state.seq;
  const equity = Number(state.equity);
  const cash = Number(state.cash);
  if (equity <= 0) return [];
  if (equity > equityPeak) equityPeak = equity;

  // Per-symbol reads.
  interface Read {
    symbol: string;
    st: SymState;
    close: number;
    vol: number;
    score: number; // smoothed momentum score
    allocScore: number; // score plus relative strength vs the median symbol
    climax: boolean; // vertical 2h move: do not chase with fresh buys
    weight: number; // current position value / equity
    qty: bigint;
    value: number;
    cost: number;
  }
  const reads: Read[] = [];
  for (const symbol of state.symbols.keys()) {
    const st = symState(symbol);
    if (st.closes.length === 0) continue;
    const pos = state.positions.get(symbol);
    const qty = pos?.qty ?? 0n;
    const value = qty > 0n ? Number(state.value(symbol, qty)) : 0;
    const close = st.closes[st.closes.length - 1]!;
    if (qty > 0n) {
      if (close > st.peak) st.peak = close;
    } else {
      st.peak = 0;
    }
    const vol = realisedVol(st.closes);
    const rawScore = momentumScore(st.closes, vol);
    st.smoothScore = st.smoothScore === null ? rawScore : 0.45 * st.smoothScore + 0.55 * rawScore;
    const ret2 = logRet(st.closes, 2);
    reads.push({
      symbol,
      st,
      close,
      vol,
      score: st.smoothScore,
      allocScore: st.smoothScore, // relative-strength term added below
      climax: ret2 !== null && ret2 / (vol * Math.SQRT2) > 2.2,
      weight: value / equity,
      qty,
      value,
      cost: pos ? Number(pos.cost) : 0,
    });
  }
  if (reads.length === 0) return [];

  // Regime: median momentum plus breadth (share of symbols up over ~6h).
  const medScore = median(reads.map((r) => r.score));
  const breadthReads = reads
    .map((r) => logRet(r.st.closes, Math.min(6, r.st.closes.length - 1)))
    .filter((r): r is number => r !== null);
  const breadth = breadthReads.length > 0
    ? breadthReads.filter((r) => r > 0).length / breadthReads.length
    : 0.5;
  const regime = 0.75 * medScore + 0.9 * (breadth - 0.5);
  const regimeExposure = clamp(0.5 + 0.42 * regime, MIN_EXPOSURE, MAX_EXPOSURE);
  // Blend from the neutral starter stance to the regime stance over ~10 bars.
  const blend = clamp(seq / 10, 0, 1);
  // Relative strength: in a correlated universe, what beats buy-and-hold is
  // owning more of the leaders and less of the laggards, so allocation sees
  // each score amplified by its distance from the median symbol.
  for (const r of reads) r.allocScore = r.score + 0.35 * (r.score - medScore);
  let exposure = (1 - blend) * STARTER_EXPOSURE + blend * regimeExposure;
  // Portfolio drawdown brake: de-risk progressively past a 5% drawdown.
  const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  if (drawdown > 0.05) exposure *= clamp(1 - (drawdown - 0.05) * 6, 0.35, 1);

  // Allocation tilts: momentum softmax, damped for volatility, nudged toward
  // deeper pools (cheaper impact), losers starved in a weak regime.
  const raw = new Map<string, number>();
  for (const r of reads) {
    let w = Math.exp(SCORE_GAIN * clamp(r.allocScore, -2, 2));
    w *= clamp(0.008 / r.vol, 0.55, 1.5);
    if (r.st.depthUsdc > 0) w *= clamp(Math.sqrt(r.st.depthUsdc / 3_000_000), 0.8, 1.35);
    if (r.score < -0.55 && regime < 0.2) w *= 0.15;
    if (r.climax && r.qty === 0n) w *= 0.4; // let a vertical move cool off
    if (r.qty === 0n && seq < r.st.cooldownUntil) w = 0;
    raw.set(r.symbol, w);
  }
  // Smooth targets bar to bar: the raw optimum jitters with every hourly
  // print, and chasing that jitter is what fees and impact feed on.
  const freshTargets = allocate(raw, exposure, TARGET_CAP);
  const targets = new Map<string, number>();
  for (const r of reads) {
    const fresh = freshTargets.get(r.symbol) ?? 0;
    r.st.smoothTarget = r.st.smoothTarget === null
      ? fresh
      : 0.35 * r.st.smoothTarget + 0.65 * fresh;
    targets.set(r.symbol, r.st.smoothTarget);
  }
  const rebalanceBar = seq < 2 || seq % REBALANCE_EVERY === 0;

  const orders: OrderInput[] = [];
  const maxOrders = Math.min(state.hello.caps.max_orders_per_bar, 14);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));

  // Exits first: trailing stop, hard stop from cost, or broken trend.
  const exited = new Set<string>();
  for (const r of reads) {
    if (r.qty === 0n || orders.length >= maxOrders) continue;
    const stopDist = clamp(3.2 * r.vol, 0.022, 0.055);
    const peakDrop = r.st.peak > 0 ? 1 - r.close / r.st.peak : 0;
    const trailingHit = peakDrop > stopDist && r.score < 0.25;
    const hardHit = r.cost > 0 && r.value < 0.93 * r.cost && r.score < 0;
    const trendHit = r.score < -1.15 && seq - r.st.lastTradeBar >= 3;
    if (trailingHit || hardHit || trendHit) {
      orders.push({ side: 'sell', symbol: r.symbol, qty: r.qty, max_slippage_bps: 700 });
      exited.add(r.symbol);
      r.st.cooldownUntil = seq + 7;
      r.st.smoothTarget = 0;
      r.st.lastTradeBar = seq;
      r.st.peak = 0;
    }
  }

  // Trims toward target (partial sells), respecting trade spacing.
  for (const r of reads) {
    if (r.qty === 0n || exited.has(r.symbol) || orders.length >= maxOrders) continue;
    const target = targets.get(r.symbol) ?? 0;
    const excess = r.weight - target;
    if (excess <= DEADBAND) continue;
    if (!rebalanceBar && excess < 0.08) continue;
    if (seq - r.st.lastTradeBar < TRADE_SPACING && excess < 0.08) continue;
    const sellValue = excess * equity;
    if (sellValue < Math.max(minNotional * 2, equity * 0.02)) continue;
    const frac = clamp(sellValue / Math.max(r.value, 1), 0, 1);
    const qty = frac > 0.92 ? r.qty : (r.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol: r.symbol, qty, max_slippage_bps: 300 });
    r.st.lastTradeBar = seq;
  }

  // Buys toward target, strongest score first, bounded by cash on hand and
  // by the harness weight cap (with a small safety margin for price drift
  // between decision close and fill open).
  let cashLeft = cash * 0.985;
  const buyCandidates = reads
    .filter((r) => !exited.has(r.symbol) && seq >= r.st.cooldownUntil)
    .filter((r) => !(r.climax && r.qty === 0n && seq > 0))
    .map((r) => ({ r, delta: (targets.get(r.symbol) ?? 0) - r.weight }))
    .filter(({ r, delta }) => delta > DEADBAND || (r.qty === 0n && delta > 0.012 && seq === 0))
    .sort((a, b) => b.r.allocScore - a.r.allocScore);
  for (const { r, delta } of buyCandidates) {
    if (orders.length >= maxOrders || cashLeft <= 0) break;
    if (!rebalanceBar && delta < 0.08) continue;
    if (seq - r.st.lastTradeBar < TRADE_SPACING && delta < 0.08 && seq > 0) continue;
    const room = Number(state.weightRoom(r.symbol)) * 0.98;
    const spend = Math.min(delta * equity, cashLeft, room);
    if (spend < Math.max(minNotional * 3, equity * 0.015) && seq > 0) continue;
    if (spend < minNotional * 3) continue;
    orders.push({
      side: 'buy',
      symbol: r.symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: 200,
    });
    cashLeft -= spend;
    r.st.lastTradeBar = seq;
  }

  // Guardrail insurance: the minimum-trades bar must be cleared even in a
  // tape so flat that nothing else ever trades.
  if (orders.length === 0 && seq >= 30 && filledTrades < 10 && seq - lastTopUpBar >= 6) {
    const best = [...reads]
      .filter((r) => seq >= r.st.cooldownUntil)
      .sort((a, b) => b.score - a.score)[0];
    if (best !== undefined) {
      const spend = Math.min(equity * 0.006, cash * 0.5, Number(state.weightRoom(best.symbol)) * 0.98);
      if (spend >= minNotional * 3) {
        orders.push({
          side: 'buy',
          symbol: best.symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: 200,
        });
        lastTopUpBar = seq;
        best.st.lastTradeBar = seq;
      } else if (best.qty > 0n) {
        const qty = best.qty / 20n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: best.symbol, qty, max_slippage_bps: 300 });
          lastTopUpBar = seq;
          best.st.lastTradeBar = seq;
        }
      }
    }
  }

  return orders;
}

// ------------------------------------------------------------------ wire

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const st = symState(bar.symbol);
      st.closes.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      if (st.closes.length > 96) st.closes.shift();
      const depth = bar.c_depth[0];
      if (depth !== undefined) st.depthUsdc = Number(BigInt(depth)) / 1_000_000;
    }
    if (state.warmingUp) return [];
    return decide(state);
  },
});
