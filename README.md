# Deriv 15m Donchian crypto bot

Trades BTC/USD and ETH/USD multipliers on a **Deriv demo account** using the
15-minute Donchian breakout configs that survived a 45-day out-of-sample check
at 5bps round-trip cost (6-segment validation, Dec 2026).

| Symbol | Donchian N | Stop (x ATR14) | Max hold (15m bars) | Backtest (OOS) |
|--------|-----------|----------------|--------------------|----------------|
| BTCUSD | 55 | 2.5 | 72 | +0.388 R/trade, ~1.3 trades/day, 4/6 segments |
| ETHUSD | 20 | 1.5 | 48 | +0.224 R/trade, ~2.7 trades/day, 2/6 segments |

Rules (backtest-exact): a signal fires when a closed 15m bar crosses the prior
N-bar channel high (long) or low (short) and the previous bar had not already
crossed. Entry at the next bar open. Stop is sk x ATR14 from entry (set as the
multiplier stop-loss in money). No take profit. Position is sold when max-hold
bars elapse. One open position per symbol.

Safety: trades only if the loginid starts with `DOT` (demo). Skips an entry if
the real commission read from Deriv's proposal exceeds FEE_CAP_R x risk (1R in
money). Defaults: stake $2, multiplier 100.

Env vars: DERIV_APP_ID, DERIV_API_TOKEN, STAKE, MULT, FEE_CAP_R, PORT, CRYPTO_SYMBOLS.

Endpoints: `/` (health), `/stats` (balance, trades, P/L, commissions, open positions).
