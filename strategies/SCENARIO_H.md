# Scenario H (C-H Hybrid Timing)

Target Mode uses the configuration in `ch.js`. The server runs paper trading with a connected market feed. Live AUTO requires explicit activation each IST session. Older AUTO preferences cannot enable Scenario H. Before upgrading, reconcile any open C-H trade or pending order in Kite. The new engine blocks automated handling of legacy positions.

## Schedule and levels

All times are Asia/Kolkata, with exclusive end times.

| Rule | Expiry | Non-expiry |
| --- | --- | --- |
| Entries | 09:15–13:30 | 09:15–09:20, 09:20–10:15 and 12:00–14:00 |
| Profit locks | D-Hybrid | Weekday schedule |
| First positive net trade | Finished | At most one extra entry before 09:20 |
| Mandatory exit request | 15:15 | 15:15 |

Use the nearest listed NIFTY option expiry, including holiday shifts. The instrument file serves as the expiry calendar. There is no independent holiday feed or weekday guess. Select the nearest listed strike for each entry, preferring the higher strike on a tie. Buy CE on an upper break and PE on a lower break.

Use the previous completed session high and low. Gap opens also admit daily highs and lows from one calendar year untouched by later completed trading ranges. The first touch before 10:15 fixes the level. Otherwise freeze both pre-10:15 extremes. On expiry days, use these zones immediately and rebuild after an initial stop. On non-expiry days both morning windows share two stops. Monitor PDH/PDL through the pause and until 14:00. From noon require a new zone entry and breakout. A frozen zone entered before a late PDH/PDL touch retains priority for that setup. After a stop use the first late PDH/PDL touch if available, otherwise retain the frozen extremes. Ambiguous missing morning data blocks entries. Restricted breakouts expire.

Before 09:20 the zone extends 0.045% each way and the fixed spot stop is 0.09% from entry. From 09:20 the zone extends 0.12% each way and the fixed stop is 0.135% from entry. Zone expansion leaves an existing stop unchanged. Entry spot and time come from the signal. The broker average determines entry premium.

## Exits and sizing

Use the highest confirmed-position premium observed. Apply the highest reached milestone and exit on retracement to or below its floor, an initial spot stop, or square-off.

| Peak gain | 50% | 75% | 100% | 150% | 200% | 300% | 400% and higher |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Non-expiry Tuesday | 5% | 20% | 50% | 75% | 100% | 200% | 200% |
| D-Hybrid lock | None | None | 50% | 50% | 100% | 200% | Add 50 percentage points per completed 100-point step above 300% |

Allow two initial stops before noon and two from noon. Use final exchange fill time when reported, otherwise paper submission time or live reconciliation time. A confirmed opening stop may reverse once before 09:20. Other re-entries require a zone return and fresh breakout. The extra post-profit trade consumes a morning allowance on confirmed purchase, even if it wins. Its stop cannot consume the same allowance twice.

Non-expiry peak → floor and booking thresholds in percent of entry premium gain

| Day | Peak → floor | Book |
|---|---|---|
| Wednesday | 50→30, 75→50 | ≥100 |
| Thursday and Monday | 50→5, 75→20, 100→50, 150→75, 200→100, 250→100, 300→200 | No fixed target |
| Friday | 50→5, 75→20, 100→50, 150→100 | ≥200 |

Paper starts at ₹30,000 and carries realised capital forward, checking estimated round-trip charges. Live sizing uses the dashboard available margin for tiers and Kite equity.net for affordability at entry. Use one lot through ₹50,000, two above it and three at ₹80,000. Add one per further ₹30,000 up to 80. Reduce live lots to fit the protected premium and split orders at the freeze quantity. Skip if one lot cannot fit. Broker restrictions may still reject orders.

## Operations and verification

AUTO off prevents new live entries. SELL requests closure. Operator HOLD explicitly overrides normal protection until released or exited. A matching untriggered sell stop must be confirmed cancelled before strategy sale. Conflicting orders, GTTs, uncertain fills, failed state writes and exhausted exit retries require broker review. Square-off initiates an exit and cannot guarantee a fill during an outage.

Paper fills use observed quotes without modelling market depth, latency or slippage. Fees use the existing charge estimate. Live fills can differ from triggers. Premium peaks between feed updates, before fill confirmation or during outages can be missed. REST spot backup depends on the live polling loop. The browser dashboard displays paper state when live AUTO is off and no live position remains.

Run `node --test strategies/ch.test.js strategies/sessionTrades.test.js` offline. Replay tests inject ordered spot and premium events into the same engine with a simulated broker. Existing historical simulations remain separate. Daily OHLC alone cannot reconstruct intraday tick order.
