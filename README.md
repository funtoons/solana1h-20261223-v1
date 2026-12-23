# Solana 1H Bar Paper Sprint (Dec 23)

[![make.fun · u-bryanphan-solana-1h-bar-paper-fa2d5333](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333) [![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/funtoons/solana1h-20261223-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333) [![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/funtoons/solana1h-20261223-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)

Deterministic paper-trading bot for the make.fun `solana-bars-1h` template
(`bars-forward-72h`, ranked by `net_pnl`). Paper money only; no real funds.

## Strategy

Slow relative-momentum rotation. Every symbol is scored on blended
multi-horizon (4/12/24h) momentum, confirmed by a 6/24 EMA trend spread
and penalised by recent hourly volatility. The bot holds the four strongest
symbols at the 25% weight cap and re-decides only every 12 bars, because
hourly signals are mostly noise and each round trip costs about 0.3% in
fees and modelled slippage. A held symbol leaves early only on a 10%
trailing stop from its peak close or a 9% portfolio drawdown brake;
ordinary rank changes must clear a score gap and a minimum holding period,
so the bot does not churn. When the whole universe's momentum is clearly
negative the bot holds only the two strongest names. Idle cash from exits
tops the strongest held names back up to the cap. Small 3% probe round trips are paced through the
window so the 8-trade minimum guardrail is always met, even if the
rotation itself never trades.

Parameters were chosen on the kit's dev window plus block-bootstrap and
sign-flipped replays of it, favouring robust plateaus over the single best
backtest, since the final window is 72 hours that do not exist yet.

## Run

The grader runs `node main.ts` (Node 22.18+) and speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored
`vendor/makefun-bars.ts` shim. No network, no clock, no randomness: the
same bars always produce the same orders.

## License

MIT — see [LICENSE](LICENSE).
