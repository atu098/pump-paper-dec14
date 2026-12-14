# pump-paper-dec14

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/atu098/pump-paper-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/atu098/pump-paper-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Entry for the make.fun bounty "Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid".

## Strategy

Breadth-and-velocity paper trading on the pump.fun bonding-curve replay
(10 SOL, at most five open positions, orders fill two slots after the batch
that decided them).

- **Core book**: a coin earns a real ticket only with many distinct buyers,
  few distinct sellers, low sell share, a real SOL reserve in a tradable
  band, a positive short-window reserve slope, decayed buy flow dominating
  sell flow, and no creator sale (a hard veto). Ticket size respects the
  1%-of-reserve order cap.
- **Filler book**: near-minimum tickets (barely above 0.01 SOL) on
  merely-decent coins, exited fast, whose job is the guardrail of round
  trips on at least 20 distinct coins.
- **Exits** are mechanical: take-profit, stop-loss, trailing stop after a
  run, time stop, staleness stop, creator-sold exit, and a sell-pressure
  exit when decayed sell flow overwhelms buy flow.
- One entry per coin ever, tight buy slippage (a jumped price means someone
  else took the move), wider sell slippage, and a cash reserve kept back so
  a fresh core candidate can always be taken.

Deterministic: no clock, no randomness, no network. `main.ts` runs on
Node 22.18+ against the vendored `vendor/makefun-bot.ts` protocol shim.
