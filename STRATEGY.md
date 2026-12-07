# STRATEGY.md — how this bot decides

## The game

The bot starts with 1.0 BTC of paper money and answers one 15-minute candle
line at a time for ETH, SOL and RAY, each quoted in BTC. Every order fills at
the asset's next candle open and pays a 0.3% fee; a trade is at least 20% of
total holdings. Score = final BTC × (1 − worst drawdown), over the 288 steps
of the final window. At least one filled trade is required for prize
eligibility.

## The idea

The kit's momentum baseline destroys itself (440 trades, 21% drawdown,
score 0.62 on the practice data): in a 0.3%-per-trade world, churn is the
enemy. This bot trades rarely and only on confirmed breakouts, and it
protects the score with a drawdown circuit breaker — because the score
multiplies final BTC by (1 − drawdown), a shallow drawdown is worth as much
as a good trade.

## Indicators (per asset, per line)

- Closes as floats; EMA(8), EMA(28), EMA(64); EW variance of log returns
  (64-period alpha, seeded 0.0035²); sigma = max(0.002, √variance).
- Lookback lb = min(32, closes − 1); reference close lb steps back.
- ret = (close / reference − 1) in bps; z = ln(close / reference) /
  (sigma × √lb); efficiency ratio = |close − reference| / Σ|close-to-close
  moves| over the lookback; Donchian prev-high = max of the last 40 closes
  excluding the current one.

## Entry (only while flat, step ≤ 279, ≥ 4 steps since the last exit on that asset, ≥ 16 history points)

All of these must hold:

1. close ≥ Donchian prev-high × 0.999 (near/above the breakout),
2. EMA(8)/EMA(28) spread > 12 bps,
3. close above EMA(64),
4. 32-step return > 110 bps,
5. z-score > 1.25,
6. efficiency ratio > 0.22.

Size: 33% of equity, capped by the total-invested cap (99%) and by available
BTC; the order is sent only if the resulting whole percent is ≥ 20.

## Exit (while holding)

Sell 100% when the EMA(8)/EMA(28) spread falls under −15 bps, or when the
position has fallen from its peak close by the trailing stop: 5.5 × sigma,
clamped to 180–320 bps (tightened ×0.80 while true drawdown ≥ 150 bps).

## Drawdown control

- True drawdown (vs the all-time equity peak) throttles entries: ≥ 150 bps →
  thresholds ×1.10, target 25%, cap 70%; ≥ 250 bps → thresholds ×1.25,
  target 20%, cap 50%.
- Hard breaker: active drawdown ≥ 250 bps trips a 12-step cooldown and
  resets the active peak to current equity. During cooldown the bot sells
  100% of anything held and enters nothing.

## Money and fills

- BTC balance and order amounts are integer pBTC (BigInt); quantities are
  integer 10^-12 units; fees are 0.3% per side, exactly as the rules state.
- An order fills only if the asset's next line arrives exactly one step
  later; otherwise it was rejected and the position does not change. A buy
  whose quantity floors to 0 is treated as rejected. A pending buy's spend
  is reserved, so an order never exceeds available BTC.

## Compliance fallback

- If no trade has filled by step 283 and no order is in flight, buy 20% on
  the first asset line (guarantees prize eligibility).
- If at most one trade has filled by step 284 while holding, sell 100% to
  close it out.

## Parameters

fast 8, slow 28, long 64, Donchian 40, min return 110 bps, min z 1.25,
min efficiency 0.22, exit EMA buffer 15 bps, trailing 5.5σ clamped
180–320 bps, soft drawdown 150 bps, hard drawdown 250 bps, cooldown 12
steps, base size 33%, max invested 99%, last entry step 279, compliance
step 283.

## Local verification (practice window, kit `grade-local --driver process`)

- Score **1.0159** (final 1.0368 BTC, worst drawdown 2.01%), **8 trades**,
  0 rejected, 864/864 lines answered, two runs identical (L1 reproduced).
- The design's sensitivity is flat: sweeping the main parameters moves the
  practice score only ~1.0117–1.0247, so these numbers are a zone, not a
  point fit — the final window is different data and the bot is built to
  survive a regime change, not to memorise the practice window.
