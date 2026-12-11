# Pump.fun 6h Paper Sprint — Scalp-and-Ride Bot

[![Competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/samidyt/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/samidyt/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) on make.fun. Paper money only — no real funds are traded.

## Strategy: scalp-and-ride

- **Entry:** a coin heating up inside a 20-slot window — net inflow ≥ 0.5 SOL, ≥ 3 buys from ≥ 12 distinct buyers, price up 5–150% in-window and still ≥ 95% of its window high, newer-half inflow ≥ older-half inflow, real SOL reserve 0.5–20, curve age ≥ 1200 slots.
- **Size:** 0.02 SOL per position, one buy per coin, max 8 SOL exposure, max 5 open positions.
- **Exits:** stop loss −10% vs cost, or a 300-slot time limit (waived while up ≥ 50%). No take-profit cap — winners ride.
- **Guardrail pacing:** when filled coins/fills lag the pace (30 coins / 240 fills over the 6h window), small 0.011 SOL probe round trips top the count up toward the 20-coin minimum bar.
- **Deterministic:** no clock, no randomness, no environment reads. Two runs on the same tape produce byte-identical order logs.

## Run

```sh
node main.ts
```

Runs on Node 22.18+ (the grader runs Node 22.23.4). The entrypoint is `main.ts`; the strategy lives in `strategy.ts`; `vendor/makefun-bot.ts` is the kit's agent-fun/replay/v2 shim, vendored unchanged.

## License

MIT — see [LICENSE](LICENSE).
