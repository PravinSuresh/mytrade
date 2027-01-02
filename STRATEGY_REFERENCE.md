# Target Mode and chart P&L

Reviewed 1 January 2027 against the local workspace. Deployment and broker activity require separate verification. All times are IST.

## SEMI MANUAL

Manual and SEMI MANUAL chart entries run from 09:15 inclusive to 14:00 exclusive IST, including expiry. At 14:00 cancel remaining buy quantities and keep managing confirmed fills. Request square-off at 15:25 IST. Until then a non-expiry trade exits at its 120-point target or the latest saved dragged target in its place. Existing SL, breakeven, expiry locks and SELL remain active throughout.

From 15:30 IST until midnight, Submit and CLEAR affect only temporary marks in the open chart. No level request is sent. Refreshing or leaving the chart discards the marks. They never become live trading levels.

CLEAR removes submitted levels and the armed zone from server memory and chart_position.json. The server also clears them at 15:30 IST daily and on restart if overdue. New levels can be saved again after midnight IST. Clearing preserves open positions, SL, target, mode and stop count. PDH and PDL remain eligible after CLEAR. Gap-day historical levels and the morning range remain independent.

Submit up to four NIFTY prices on the live chart. Empty submission clears them. The account's levels, armed zone, mode and stop count persist for the IST day in chart_position.json. Switching SEMI MANUAL on disables AUTO. Turn SEMI MANUAL off to re-enable AUTO. Changing levels resets the armed zone. While flat entering or crossing the ±30-point zone arms a level without touching its centre. A strict upper break buys CE, a lower break buys PE. A fresh zone entry is needed for a new level setup.

For both manual and SEMI MANUAL level breakouts, CE starts with SL 10 points below the centre level and PE 10 above. The default target is 120 points from submission spot in the trade direction. Both remain draggable on non-expiry days. When SEMI MANUAL is off or its three stops are exhausted, the most recently entered zone is tracked for manual buys only. A buy qualifies beyond the matching boundary and is cancelled if the breakout reverses before submission. Direct morning-range breaks use a 40-point stop and 120-point default target.

Manual and SEMI MANUAL always include PDH and PDL once daily data is available, even with no submitted prices. They use the same zone, SL, target and expiry locks and do not consume the four custom slots. Only on an open outside PDH/PDL do additional historical levels qualify. On those days from 11:00, a direct break of the complete 09:15–10:59 range competes with the zone breakout. Three confirmed SEMI MANUAL stop exits block additional semi entries that day. Manual chart orders and the separate AUTO strategy retain independent controls.

Manual and SEMI MANUAL chart buys recalculate ATM lots from available margin before every entry, including expiry days. Use one lot through INR 75,000. Above that, use two lots through INR 85,000, three through INR 1,05,000, four through INR 1,35,000, five through INR 1,75,000 and six through INR 2,25,000. Each successive band widens by INR 10,000. Any amount above an upper limit starts the next tier. Crossing a tier downward reduces the next order accordingly. Limit lots to the cap and what available margin and net funds cover at the protected limit price. Skip the order if one lot is unaffordable. SELL and drag controls apply to both.

For all Manual and SEMI MANUAL entries, move the SL to the recorded NIFTY entry spot after three consecutive completed five-minute candles entirely on the favourable side. Count only candles starting at or after the first confirmed fill. CE requires each low strictly above entry and PE each high strictly below. A touch, crossing or missing candle breaks the sequence. Preserve tighter stops, prevent dragging past breakeven into loss and retain expiry locks. Spot breakeven does not guarantee option P&L.

A confirmed gross profit ends both Manual and SEMI MANUAL chart entries for that account for the IST day. Clearing levels or switching modes preserves the block.

On expiry, all chart entries replace the 120-point target with a fixed trigger. At a favourable 120-point NIFTY move from submission, lock 50 points from entry without loosening a tighter stop. Independently, a 200% premium gain locks 75% gain over average fill, 300% locks 200%, and each additional 100 percentage points raises that lock by 100 percentage points. Either active floor can trigger an exit. SELL and square-off still apply.

## Live chart manual orders outside a level breakout

With AUTO off and the account flat, BUY PE and BUY CE select the nearest expiry ATM NIFTY contract. The server rechecks the strike before submission and uses chartLots. Entry is allowed from 09:15 until the 15:15 square-off. AUTO cannot start while a chart order or position is open.

Chart orders use NIFTY spot at first order submission. CE starts with SL 40 points below and target 120 above. PE reverses those directions. Drag the right-hand handles to save a stop at least 10 points on the adverse side of current spot or a non-expiry target on the favourable side. The last server-confirmed levels remain in chart_position.json across disconnects and restarts. SELL requests an exit through the order controller. Server monitoring requires a running worker, live prices and access to the same Kite account. These exits are not exchange-held orders. Existing AUTO and standalone Kite position rules are unchanged.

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
