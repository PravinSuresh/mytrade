# Scenario H (C-H Hybrid Timing)

Target Mode uses the configuration in `ch.js`. The server runs paper trading with a connected market feed. Live AUTO requires explicit activation each IST session. Older AUTO preferences cannot enable Scenario H. Before upgrading, reconcile any open C-H trade or pending order in Kite. The new engine blocks automated handling of legacy positions.

## Schedule and levels

All times are Asia/Kolkata, with exclusive end times.

| Rule | Expiry | Non-expiry |
| --- | --- | --- |
| Entries | 09:15–13:30 | 09:15–09:20 and 12:00–13:30 |
| Profit locks | D-Hybrid | Intermediate |
| First positive net trade | Finished | At most one extra entry before 09:20 |
| Mandatory exit request | 15:15 | 15:15 |

Use the nearest listed NIFTY option expiry, including holiday shifts. The instrument file serves as the expiry calendar. There is no independent holiday feed or weekday guess. Select the nearest listed strike for each entry, preferring the higher strike on a tie. Buy CE on an upper break and PE on a lower break.

Use the previous completed session high and low. Gap opens also admit daily highs and lows from one calendar year untouched by later completed trading ranges. The first touch before 10:15 fixes the level. Otherwise freeze both pre-10:15 extremes and rebuild after an initial stop. Ambiguous missing morning data blocks entries. Restricted breakouts expire.

Before 09:20 the zone extends 0.045% each way and the fixed spot stop is 0.09% from entry. Both distances are 0.12% thereafter. Zone expansion leaves an existing stop unchanged. Entry spot and time come from the signal. The broker average determines entry premium.

## Exits and sizing

Use the highest confirmed-position premium observed. Apply the highest reached milestone and exit on retracement to or below its floor, an initial spot stop, or square-off.

| Peak gain | 50% | 75% | 100% | 150% | 200% | 300% | 400% and higher |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Intermediate lock | 5% | 20% | 50% | 75% | 100% | 200% | 200% |
| D-Hybrid lock | None | None | 50% | 50% | 100% | 200% | Add 50 percentage points per completed 100-point step above 300% |

Allow two initial stops before noon and two from noon. Use final exchange fill time when reported, otherwise paper submission time or live reconciliation time. A confirmed opening stop may reverse once before 09:20. Other re-entries require a zone return and fresh breakout. The extra post-profit trade consumes a morning allowance on confirmed purchase, even if it wins. Its stop cannot consume the same allowance twice.

Paper starts at ₹30,000 and carries realised capital forward. Live sizing uses the lower of broker cash and live balance, excluding collateral. Lots equal one plus whole ₹50,000 steps, capped at 27. Use contract lot size. Skip the full purchase if unaffordable with estimated round-trip costs or above the configured single-order freeze quantity. Check the broker's current freeze limit and tariff against the app's constants before deployment. Broker restrictions may still reject orders.

## Operations and verification

AUTO off prevents new live entries. SELL requests closure. Operator HOLD explicitly overrides normal protection until released or exited. A matching untriggered sell stop must be confirmed cancelled before strategy sale. Conflicting orders, GTTs, uncertain fills, failed state writes and exhausted exit retries require broker review. Square-off initiates an exit and cannot guarantee a fill during an outage.

Paper fills use observed quotes without modelling market depth, latency or slippage. Fees use the existing charge estimate. Live fills can differ from triggers. Premium peaks between feed updates, before fill confirmation or during outages can be missed. REST spot backup depends on the live polling loop. The browser dashboard displays paper state when live AUTO is off and no live position remains.

Run `node --test strategies/ch.test.js strategies/sessionTrades.test.js` offline. Replay tests inject ordered spot and premium events into the same engine with a simulated broker. Existing historical simulations remain separate. Daily OHLC alone cannot reconstruct intraday tick order.
