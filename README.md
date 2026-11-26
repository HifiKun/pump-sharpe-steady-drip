# pump-sharpe-steady-drip

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/HifiKun/pump-sharpe-steady-drip/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/HifiKun/pump-sharpe-steady-drip/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A small-stake, early-launch paper-trading bot for pump.fun bonding curves. Places are ranked by hourly Sharpe ratio, so Steady Drip optimises for many small, steady, low-variance wins instead of one lucky moonshot: it buys young coins in their first slots after creation — before the crowd arrives — and only when the opening tape looks honest (the creator has not sold, early sells are a small share of the flow, and the buyer set is neither a single wallet nor an instant bundle). Each position risks a fixed 0.10 SOL and exits fast on a +10% take-profit, a −4.5% stop, a 3% trailing stop, or a 400-slot time stop. A catch-up mode loosens entries late in the run so the 20-coin guardrail is still met.

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts`; the bot speaks agent-fun/replay/v2 on stdin/stdout through the vendored shim in `vendor/makefun-bot.ts` (a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`). No dependencies, no network, no secrets.

---

<sub>Entered on [make.fun](https://make.fun/?ref=6a1ay90r&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
