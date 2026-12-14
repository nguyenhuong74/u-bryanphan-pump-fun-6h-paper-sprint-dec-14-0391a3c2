# Second-Wave Reserve Momentum

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/nguyenhuong74/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/nguyenhuong74/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`), built for the
[Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2).
Paper money only; no real funds are traded.

## Strategy

Most fresh bonding curves die within minutes, and chasing the opening candle means buying
the top of a creator-cluster pump. This bot waits for a *second wave*: a curve that has
already attracted a double-digit real SOL reserve and is still receiving sustained net
inflow over a rolling window, with buy-side dominance and a price that is rising but not
yet vertical. One order per coin (sized by the harness's 1%-of-real-reserve cap), no
averaging down, no pyramiding.

Exits are mechanical: a stop-loss cuts losers, a trailing stop protects winners once
armed, a hard take-profit banks vertical moves, a flow-flip and a time stop recycle the
five position slots. Because the scored window is six hours and the guardrail needs round
trips on at least 20 coins, a pace check against block time spends tiny probe orders
(just over the 0.01 SOL round-trip minimum) on liquid untouched coins whenever the main
strategy is trading too rarely to finish above the guardrail.

The bot is deterministic: no clock, no randomness, no network, no secrets. Every decision
is a pure function of the hello caps and the batch stream.

## Run

Requires Node 22.18 or later (TypeScript runs as-is, no build, no install):

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts` (copied from the competition kit, as the kit intends).
Grade it locally from the kit directory with:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
