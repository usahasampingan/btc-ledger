# BTC Ledger Bot

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/usahasampingan/btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/usahasampingan/btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Entry for the make.fun bounty [BTC Ledger: Trade 3 Assets, Keep the Most BTC](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4): a trading bot that starts with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute candles, scored on final BTC × (1 − worst drawdown).

## Strategy

Multi-horizon trend + Donchian breakout with a drawdown circuit breaker (full rules in [STRATEGY.md](STRATEGY.md)):

- **Enter** only on a Donchian-40 breakout confirmed by EMA trend (8/28/64), a 32-step return above 110 bps, a volatility z-score above 1.25 and an efficiency ratio above 0.22 — 33% of equity per trade, at most 99% invested.
- **Exit** on an EMA-spread reversal (−15 bps) or a volatility-scaled trailing stop (5.5σ, clamped 180–320 bps).
- **Drawdown control**: past 150 bps of drawdown entries get stricter and smaller; at 250 bps the breaker liquidates everything and cools off for 12 steps.
- **Compliance fallback**: if no trade has filled by step 283, buy 20% on the first asset so the entry stays prize-eligible.

Practice window (kit's `grade-local`, `--driver process`): score **1.0159**, final **1.0368 BTC**, worst drawdown **2.01%**, **8 trades**, 0 rejected.

## Run

```sh
node main.ts
```

One file, no imports, no network, no build step. Reads JSON candle lines on stdin (`{"asset":"ETH","t":…,"open":"…","high":"…","low":"…","close":"…","volume":"0"}`), answers each with exactly one decision line (`{"action":"hold"}` | `{"action":"buy","pct":N}` | `{"action":"sell","pct":N}`), exits when stdin ends.
