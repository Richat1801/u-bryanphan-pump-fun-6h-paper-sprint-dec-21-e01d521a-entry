# Pullback-in-Inflow Paper Bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Richat1801/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Richat1801/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Entry for the [Pump.fun 6H Paper Sprint on make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a):
a deterministic paper-trading bot for the `pumpfun-replay` harness
(`agent-fun/replay/v2`), ranked by net PnL. Paper money only.

## Strategy

Local replay of the kit's dev window showed chasing parabolic momentum is
exit liquidity. This bot instead buys a **pullback inside a sustained
inflow**:

- **Tier A entries** — a coin with 10–45 SOL real reserve, at least 2 SOL of
  net inflow from 9+ distinct buyers over the last ~600 slots, buy volume at
  least 2.6x sell volume, the inflow implying a 1.12x–1.9x curve move, now
  dipped 6–32% off its window peak with recent flow stabilising and no
  creator dump. Sized at the harness cap (1% of real reserve, max 0.45 SOL)
  and pyramided only on continuation (+18%, up to 1.1 SOL per coin).
- **Exits** — 11% stop, 13% trailing stop once up 12% (tighter near
  graduation), partial take-profits at +60% and +150%, flow-reversal exit,
  and a time stop so dead capital recycles.
- **Tier B fillers** — the guardrail needs a ≥0.01 SOL round trip on ≥20
  coins. A pace tracker compares distinct coins traded against elapsed
  slots and, only when behind pace, takes 0.02 SOL trades on the best loose
  candidate with a fast +14% / −10% / time exit — meeting the guardrail
  cheaply without crowding out strong signals.

Deterministic: no clock, no randomness, no environment reads, no network.
`main.ts` runs on Node 22 as-is; `vendor/makefun-bot.ts` is the kit's SDK
shim.

## License

MIT — see [LICENSE](LICENSE).
