# btc-race-4h-20261201-1000

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/duckey11/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/duckey11/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/btc-race-4h-20261201-1000)

A 1-minute cbBTC/USDC scalp bot for the make.fun BTC scalp race. One-minute
returns look like a random walk with a small upward drift, while a full-size
round trip costs about 26-38 bps, so the bot stays almost fully invested in
small $100 slices, builds the position by dip-preferring dollar-cost
averaging against EMA20 and RSI, and keeps the trade count above the
guardrail with cheap slice refreshes. A wide 8% emergency stop only guards
against a genuine crash. All arithmetic is integer BigInt, so two runs on
the same data produce byte-identical action logs.

## Run it

Grade locally on the dev window (needs the kit next to this repo):

```sh
node ../btc-race-4h-20261201-1000-kit/btc-race-4h-20261201-1000-kit/cli/makefun.mjs grade-local --kit ../btc-race-4h-20261201-1000-kit/btc-race-4h-20261201-1000-kit --bot . --driver process
```

Entered on [make.fun](https://make.fun/btc-race-4h-20261201-1000?ref=4thwrkqf)
