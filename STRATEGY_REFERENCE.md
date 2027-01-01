# Target Mode and chart P&L

Reviewed 31 December 2026 against the local workspace. This describes local code. Deployment and broker activity require separate verification. All times are IST.

## Live chart manual orders

With AUTO off and the account flat, BUY PE and BUY CE select the nearest expiry ATM NIFTY contract. The server rechecks the strike before submission and uses planLivePurchase with available margin and existing affordability and lot caps. Entry is allowed from 09:15 until the 15:15 square-off. AUTO cannot start while a chart order or position is open.

Chart orders use NIFTY spot at first order submission. CE starts with SL 50 points below and target 100 above. PE reverses those directions. Drag the right-hand handles to save a stop at least 10 points on the adverse side of current spot or a target on the favourable side. The last server-confirmed levels remain in chart_position.json across disconnects and restarts. SELL requests an exit through the order controller. Server monitoring requires a running worker, live prices and access to the same Kite account. These exits are not exchange-held orders. Existing AUTO and standalone Kite position rules are unchanged.

## Which strategy produced a date's P&L?

The chart uses **F7 O1 V2 + SR9 + G3 – Untouched Swing & Common Price Rejection (4 SL)**. The existing ID `F7_L11_O1_C6_R3` keeps saved selections compatible. An established pre-upgrade session keeps its legacy rules until rollover. The dropdown does not switch chart strategy. A single day starts with ₹30,000. The monthly worker starts with ₹30,000 and carries realised results between sessions in that month.

| Chart input | How the estimate works |
| --- | --- |
| Quantity | Recalculate lots before every simulated entry, respecting affordability and charges. Paper and replay use two lots from ₹1,00,000, then one more per ₹30,000 up to 80. |
| Option | ATM strike at entry, held through exit |
| Premium | Black-Scholes with 15% volatility and 6.5% annual risk-free rate |
| Price path | Completed one-minute candles when coverage is sufficient, otherwise five-minute candles. Rising or flat bars follow open → low → high → close. Falling bars follow open → high → low → close. |
| Net P&L | Sum of (exit premium − entry premium) × quantity less estimated charges for closed trades |
| Limitations | Open trades excluded. Check incomplete data, estimated expiry and lot size flags. Actual fills, manual exits and the true order of price movements can differ. |

## Strategy behaviour

- PDH and PDL come from the previous completed daily candle's high and low. Normal days use SR9, combining C6-R3 six-bar common intersections with SR2 strict two-neighbour pivots on each side. A pivot needs continuous five-minute coverage through 15:30 with no later wick touching or crossing it. Retain all sources at identical two-decimal prices. PDH/PDL win simultaneous activation, then nearest to the preceding price, then lower price. Gap days start with daily and eligible historical references.
- G3 freezes the 09:15–10:15 range excluding the 10:15 candle. At noon on eligible gap days with no prior reference or trade, it watches ±0.13% zones around the first-hour high and low. The F7 five-session average must be at least 0.85% for G3.
- The first breakout before 10:15 uses ±0.15%, or ±0.045% after an outside open and centre touch before 09:20. After 10:15 the first entry requires a directional completed candle beyond ±0.13%. F7 blocks the first qualifying signal in restricted periods below a five-session average of 0.85%.
- O1 checks the first six complete post-fill closes. V2 counts six consecutive intersecting bodies starting after favourable movement. A stop within an hour can supply the next trade with the most recent completed boundary candle. Expiry of a temporary stop never widens SR9 risk. Positive gross realised profit ends trading. Entry cutoff is 14:00 and square-off is 15:15.

## Paper and live execution

The Options P&L checkbox **disable profit lock | 4SL B2B** defaults on and persists in target_strategy.json. Live and paper use separate four-stop allowances from 09:15 inclusive to 14:00 exclusive, with no noon reset. The checkbox overrides the session allocations and disables profit locks including manual zone ratchets. Ordinary stops, dynamic candle stops, explicit HOLD protection, fixed targets, eligibility filters, profit termination and square-off still apply. Unchecking restores strategy rules with the existing counts. Daily and monthly estimates use the checkbox setting at request time. Refresh historical data after changing it.

App-triggered manual stop sales submitted during this window consume one live allowance per batch once the broker reports fills. External manual entries cannot be prevented by the app. Standalone Kite exits are not inferred to be stops. With AUTO off and the account flat, the green level previews a fresh live activation inside a qualifying zone without changing live selection.

Turning AUTO on while flat starts live level selection from the latest fresh index price or the next valid tick. Earlier touches and breakouts cannot trigger a live entry. Session ranges, eligibility, risk limits and open trades are preserved. Paper evaluation still begins at market open.

Every Target Mode strategy checks the NIFTY option book again after pricing and before each live buy. A manual position, pending order, active GTT, unmatched net buy fill or unavailable broker check blocks submission. An existing confirmed batch of the same purchase is allowed. The final broker check and submission are separate requests, so a simultaneous external order can still race the app. Paper trades are independent. With AUTO on, the manual manager tracks intraday long NIFTY options with its existing zone or premium stops.

SR9 keeps the selected reference after a confirmed strategy stop. A fresh inside tick after reconciliation arms the next full breakout immediately, even in the stop candle or after 10:15. No automatic reversal. Other strategies and standalone manual stop batches retain the next-five-minute-boundary rule.

Live strategies recalculate lot tiers before entry. Below ₹1,00,001 use one lot, from ₹1,00,001 use two, from ₹1,30,000 use three, then add one per ₹30,000 up to 80. Falling funds reduce the tier. Affordability and other controls can further limit orders.

For F7 and SR9 + G3, a verified manual app or Kite exit at a gross loss or breakeven consumes one allowance if adverse NIFTY movement reaches **at least 50%** of the original entry-to-initial-stop distance. CE measures a fall and PE measures a rise. Smaller moves preserve the count. Both require a fresh R2 setup and remaining allowance. Live entries also require AUTO and broker checks. Profit ends the day. Unverified exits block automatic re-entry.

## Where to verify changes

| Question | Files and functions |
| --- | --- |
| Daily and monthly estimates | `server.js` chart routes, `strategies/c6Replay.js` (`replayC6`), `strategies/c6Monthly.js`, `src/pages/C6Trades.jsx` |
| Chart lines and selection | `strategies/c6Chart.js`, `src/pages/Analysis.jsx` |
| Strategy identity and signals | `strategies/targetRegistry.js`, `strategies/f7.js` (`observe`), `strategies/g3.js` |
| Stops, exits and re-entry | `strategies/f7Risk.js` (`manage`, `closed`), `strategies/chExecution.js` (`controller`, `externalSale`) |
| Sizing and Rules page | `strategies/lotSizing.js`, `strategies/c6Rules.js`, `strategies/targetRules.js`, `src/pages/OptionsPnLRules.jsx` |
