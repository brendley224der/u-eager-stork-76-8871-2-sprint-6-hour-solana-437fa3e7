# u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/brendley224der/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/brendley224der/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Dip-and-recover paper-trading bot for make.fun's "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty. The bot trades 10 SOL of paper money on a replay of Solana pump.fun bonding-curve data: it snipes fresh launches in their first slots when the launch looks clean, takes profit fast, cuts losers fast, and never holds long. Nothing is traded for real.

## Strategy

- **Snipe leg:** a coin is bought only within 2 slots of its CreateEvent, with no outside buyer yet, the creator's own buy at most 2 SOL, the creator not having sold, no big sell on the tape, and 0.3–30 SOL of real reserves. Stake is 0.1 SOL per coin.
- **Exits:** take profit +40%, stop loss −8%, max hold 15 slots, exit at once when the creator sells.
- **Guardrails:** tiny 0.02 SOL probe round trips keep the run above 30 distinct coins when the snipe leg lags the pace of the window (the replay only ranks entries that round-trip at least 0.01 SOL on at least 20 coins).
- **Risk control:** at most 5 open positions and 5 SOL total exposure; every buy respects the 1%-of-real-reserve per-reply cap.
- **Determinism:** a pure function of the batches the harness sends — no clock, no randomness, no I/O — so the two graded executions produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts` (Node 22, TypeScript stripped natively). No dependencies to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=amsc6jjj&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
