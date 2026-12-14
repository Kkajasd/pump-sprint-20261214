[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Kkajasd/pump-sprint-20261214/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Kkajasd/pump-sprint-20261214/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

# Pump.fun 6H Paper Sprint (Dec 14)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper capital). Self-contained
`main.ts`, Node stdlib only, speaking `agent-fun/replay/v2` on stdin/stdout:
hello, then one batch per slot, one reply of orders per batch.

Strategy: dip-buy survived coins — real SOL reserve in a solid band, many trades
and distinct buyers, price pulled back to 28–50% of its peak print, buy volume
returning in recent trades — one shot per coin, sized at the per-reply cap up to
0.08 SOL. Mechanical exits: bank half into strength, trail the rest off its peak,
hard stop on losers, time/stale stops to rotate the five position slots and meet
the 20-mint round-trip guardrail by turnover, with a late-window looser dip-buy
mode at small stake if round trips run short. On the kit dev window this shape
loses far less than the momentum/sniper/reversion pilot baselines.
