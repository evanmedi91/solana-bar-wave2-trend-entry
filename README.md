# Wave Two Trend Rider

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/evanmedi91/solana-bar-wave2-trend-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/evanmedi91/solana-bar-wave2-trend-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)

A Solana 1-hour paper-trading bot for the make.fun bounty
`u-bryanphan-solana-1h-bar-paper-e74995a9`. It reads one JSON object from
stdin and writes one JSON object with orders to stdout. Plain JavaScript in
`main.ts`, no dependencies, no network, no keys — paper trading only.

## Strategy

Ride the second wave of an established trend instead of chasing the first
spike:

- **Entry (buy SOL/USDC)** only when all three agree on the latest 1h bar:
  - **Donchian-20 breakout** — close above the highest high of the prior
    20 bars;
  - **EMA trend** — EMA9 above EMA21, close above EMA21, EMA21 not falling;
  - **Rising volume** — latest volume above the previous bar and above the
    20-bar average (skipped when the feed carries no volume).
- **Position sizing** — risk **15% of cash** per entry
  (`amount = cash * 0.15 / close`). Never pyramids into an open position.
- **Exits (sell the whole position)**, checked before any entry:
  - **Stop loss** at **-5%** from entry;
  - **Take profit** at **+12%** from entry;
  - **Trailing stop** — once the peak is at least +3% above entry, exit if
    the close falls **6%** below that peak;
  - **EMA cross down** — EMA9 crosses below EMA21.
- **Cooldown** — after an exit, no re-entry for **3 bars (3 hours)**, so the
  bot does not churn in chop right after being stopped out. The cooldown
  state may be reported as `cooldownBarsRemaining`, `barsSinceExit`,
  `lastExitIndex`, or `lastExitTime` (top level or under `state`); absent
  state means no cooldown. Exits are never blocked by the cooldown.
- **Insufficient data** (fewer than 21 bars) or no setup → `{"orders":[]}`.

## Input

Tolerant JSON on stdin. Bars may arrive as `candles`, `bars`, or `prices`;
each bar may be an object (`open/high/low/close/volume`, short keys also
accepted), an array (`[ts, open, high, low, close, volume]`), or a bare
close price. `position` may be a number, an object
(`amount`, `entryPrice`, `highestPrice`, ...), an array of positions, or
absent/`null`. `cash` is the available USDC balance.

```json
{
  "candles": [
    {"open": 100, "high": 101, "low": 99, "close": 100.5, "volume": 1200}
  ],
  "position": null,
  "cash": 10000
}
```

## Output

```json
{"orders":[{"side":"buy","symbol":"SOL/USDC","amount":12.5,"reason":"Wave Two breakout: Donchian-20 high broken, EMA9>EMA21 uptrend, volume rising; risk 15% of cash"}]}
```

No trade: `{"orders":[]}`.

## Run

```sh
node main.ts < input.json
# or
echo '{"candles":[100,101,102],"position":null,"cash":10000}' | node main.ts
# -> {"orders":[]}  (not enough bars yet)
```

## License

MIT — see [LICENSE](LICENSE).
