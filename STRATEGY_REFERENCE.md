# Target Mode and chart P&L

Reviewed 29 December 2026 against the local workspace. This describes local code. Deployment and broker activity require separate verification. All times are IST.

## Which strategy produced a date's P&L?

The chart fixes its replay to **F7 L11 O1 + C6-R3 + G3 – Common Price Rejection (0.15% / 0.13%)**. Its ID is `F7_L11_O1_C6_R3`. The dashboard strategy dropdown does not switch the chart replay. Each replay starts with fresh state for the selected date. The monthly estimate runs through a separate worker.

| Chart input | How the estimate works |
| --- | --- |
| Quantity | Fixed five lots times the contract lot size, independent of account margin |
| Option | ATM strike at entry, held through exit |
| Premium | Black-Scholes with 15% volatility and 6.5% annual risk-free rate |
| Price path | Completed one-minute candles when coverage is sufficient, otherwise five-minute candles. Rising or flat bars follow open → low → high → close. Falling bars follow open → high → low → close. |
| Net P&L | Sum of (exit premium − entry premium) × quantity less estimated charges for closed trades |
| Limitations | Open trades excluded. Check incomplete data, estimated expiry and lot size flags. Actual fills, manual exits and the true order of price movements can differ. |

## Strategy behaviour

- PDH and PDL come from the previous completed daily candle's high and low. Normal days can use C6-R3 levels. Gap days start with daily and eligible historical references.
- G3 freezes the 09:15–10:15 range excluding the 10:15 candle. At noon on eligible gap days with no prior reference or trade, it watches ±0.13% zones around the first-hour high and low. The F7 five-session average must be at least 0.85% for G3.
- Risk controls include O1's first six complete five-minute candles after entry, V2 rolling stops, temporary candle stops and L11 premium locks where eligible. L11 locks are inactive on expiry day.
- Up to three morning stops, one afternoon stop plus at most one unused morning stop, maximum four per day. R2 requires a fresh inside-zone tick followed by a full breakout. Positive gross realised profit ends trading. Entry cutoff is 14:00 and square-off is 15:15.

## Paper and live execution

The Options P&L checkbox **disable profit lock | 4SL B2B** defaults on and persists in target_strategy.json. Live and paper use separate four-stop allowances from 09:15 inclusive to 14:00 exclusive, with no noon reset. The checkbox overrides the session allocations and disables profit locks including manual zone ratchets. Ordinary stops, dynamic candle stops, explicit HOLD protection, fixed targets, eligibility filters, profit termination and square-off still apply. Unchecking restores strategy rules with the existing counts. Historical chart and monthly replay retain their baseline rules.

App-triggered manual stop sales submitted during this window consume one live allowance per batch once the broker reports fills. External manual entries cannot be prevented by the app. Standalone Kite exits are not inferred to be stops. With AUTO off and the account flat, the green level previews a fresh live activation inside a qualifying zone without changing live selection.

Turning AUTO on while flat starts live level selection from the latest fresh index price or the next valid tick. Earlier touches and breakouts cannot trigger a live entry. Session ranges, eligibility, risk limits and open trades are preserved. Paper evaluation still begins at market open.

Across all strategies, a confirmed stop (including a manual exit counted as a stop) blocks re-arming and entry until the next five-minute boundary after the fill. A 10:02 fill requires a fresh zone visit at or after 10:05 followed by a breakout. Scenario H no longer reverses immediately.

All strategies recalculate lot tiers before entry. Below ₹1,00,001 use one lot, from ₹1,00,001 use two, from ₹1,30,000 use three, then add one per ₹30,000 up to 80. Falling funds reduce the tier. Affordability and other controls can further limit orders.

For F7 and C6-R3 + G3, a verified manual app or Kite exit at a gross loss or breakeven consumes one allowance if adverse NIFTY movement reaches **at least 50%** of the original entry-to-initial-stop distance. CE measures a fall and PE measures a rise. Smaller moves preserve the count. Both require a fresh R2 setup and remaining allowance. Live entries also require AUTO and broker checks. Profit ends the day. Unverified exits block automatic re-entry.

## Where to verify changes

| Question | Files and functions |
| --- | --- |
| Daily and monthly estimates | `server.js` chart routes, `strategies/c6Replay.js` (`replayC6`), `strategies/c6Monthly.js`, `src/pages/C6Trades.jsx` |
| Chart lines and selection | `strategies/c6Chart.js`, `src/pages/Analysis.jsx` |
| Strategy identity and signals | `strategies/targetRegistry.js`, `strategies/f7.js` (`observe`), `strategies/g3.js` |
| Stops, exits and re-entry | `strategies/f7Risk.js` (`manage`, `closed`), `strategies/chExecution.js` (`controller`, `externalSale`) |
| Sizing and Rules page | `strategies/lotSizing.js`, `strategies/c6Rules.js`, `strategies/targetRules.js`, `src/pages/OptionsPnLRules.jsx` |
