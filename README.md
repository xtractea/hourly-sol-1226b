# Hourly Solana Trading Bot

Entry for make.fun competition `u-anhtan7d123-hourly-solana-trading-3554cf3e`
(repository `xtractea/hourly-sol-1226b`): a deterministic, offline TypeScript
bot for the `agent-fun/bars-replay/v1` hourly Solana bars replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), ranked by Net PnL against
the buy-and-hold baseline. No dependencies, no network, no clock, no
randomness: two runs produce byte-identical action logs.

## Strategy

Stay invested like buy-and-hold when the tape is rising; scale exposure down
when it is falling; tilt what remains toward the strongest risk-adjusted
momentum; cut holdings that break their trailing stop.

- **Starter basket, then regime blend.** The window may open with no warm-up,
  so bar 0 deploys a diversified ~55% basket. Over the next ~10 bars the
  stance blends toward a regime exposure (8%–93%) read from median
  cross-sectional momentum plus breadth (share of symbols up over ~6h).
- **Volatility-normalised momentum rotation.** Each symbol is scored by
  log returns over 2/4/8/16/32h horizons, each divided by
  `vol * sqrt(horizon)`, shrunk toward zero while history is short.
  Allocation is a softmax of the score amplified by relative strength versus
  the median symbol, damped for volatility, nudged toward deeper pools
  (cheaper price impact), with losers starved in a weak regime and fresh buys
  blocked into a vertical 2h climax move.
  Targets are water-filled under a 23.5% per-symbol cap, inside the 25%
  `max_weight_bps` cap.
- **Trailing stops.** A holding is sold in full when it falls more than
  `clamp(3.2 * hourly vol, 2.2%, 5.5%)` from its peak close while momentum
  is no longer positive, on a 7% loss from cost with negative momentum, or
  on a deeply broken trend score. Stop-outs cool down for 7 bars.
- **Cost discipline.** Fills pay fee + slippage + constant-product impact,
  so rebalancing ignores target drifts under 2.2% of equity, spaces
  non-exit trades in a symbol at least 3 bars apart, smooths scores and
  targets with EMAs, and only rebalances routinely every 2 bars (exits and
  large drifts act immediately). Buys are bounded by
  cash on hand (sell proceeds do not fund same-reply buys) and by the
  harness weight room; a cash buffer is kept to fund rotations.
- **Guardrails.** A portfolio drawdown brake de-risks past 5% drawdown
  (guardrail is 25%), and a small top-up trade rule guarantees the
  minimum-trades bar is cleared even in a flat tape.

## Layout

- `main.ts` — the strategy (entrypoint, Node 22 type-stripping, erasable TS).
- `vendor/makefun-bars.ts` — the kit's `sdk/makefun-bars.ts` protocol shim,
  copied verbatim as the kit instructs; it owns the stdin/stdout wire.
- `LICENSE` — MIT.
- `.makefun/owner.json` — make.fun claim file.

## Run / grade locally

```sh
node main.ts            # speaks bars-replay/v1 on stdin/stdout
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```


[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/xtractea/hourly-sol-1226b/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/xtractea/hourly-sol-1226b/reward.svg)
