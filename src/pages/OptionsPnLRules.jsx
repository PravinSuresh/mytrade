import { useState, useEffect } from 'react'
import './OptionsPnLRules.css'

/* ─── small helper components ───────────────────────────────────────────── */

function Sec({ id, title, children }) {
  return (
    <section className="opr__sec" id={id}>
      <h2 className="opr__sec-title">{title}</h2>
      {children}
    </section>
  )
}

function Grid({ children }) {
  return <div className="opr__grid">{children}</div>
}

function Card({ title, accent, children }) {
  return (
    <div className={`opr__card${accent ? ` opr__card--${accent}` : ''}`}>
      {title && <div className="opr__card-title">{title}</div>}
      <div className="opr__card-body">{children}</div>
    </div>
  )
}

function Tbl({ cols, rows }) {
  return (
    <div className="opr__tbl-wrap">
      <table className="opr__tbl">
        <thead><tr>{cols.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
        <tbody>{rows.map((r, ri) => (
          <tr key={ri}>{r.map((cell, ci) => <td key={ci}>{cell}</td>)}</tr>
        ))}</tbody>
      </table>
    </div>
  )
}

function Ex({ children }) {
  return <div className="opr__ex"><span className="opr__ex-lbl">Example</span><span>{children}</span></div>
}

function Note({ children }) {
  return <div className="opr__note">{children}</div>
}

function FaqItem({ q, children }) {
  return (
    <div className="opr__faq-item">
      <div className="opr__faq-q">{q}</div>
      <div className="opr__faq-a">{children}</div>
    </div>
  )
}

function Sub({ children }) {
  return <h3 className="opr__sub">{children}</h3>
}

/* ─── Paper Trading Section ──────────────────────────────────────────────── */

function PaperTradingSection() {
  const [data, setData]       = useState(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    async function poll() {
      try {
        const r = await fetch('/api/tm/paper')
        if (!alive) return
        if (r.ok) setData(await r.json())
      } catch (_) {}
      setLoading(false)
    }
    poll()
    const id = setInterval(poll, 2000)
    return () => { alive = false; clearInterval(id) }
  }, [])

  if (loading) return null
  if (!data || data.enabled === false) return null

  const pnlClass = data.cumulPnl > 0 ? 'pt__pnl--profit' : data.cumulPnl < 0 ? 'pt__pnl--loss' : ''
  const statusLabel = data.status === 'active' ? 'ACTIVE' : data.status === 'done' ? 'DONE' : data.dayDone ? 'DONE' : data.touchedLevel ? 'WATCHING' : 'IDLE'

  function fmtReason(r) {
    if (!r) return '—'
    return r.replace('↑', '(breakout up)').replace('↓', '(breakout down)')
  }

  function fmtExitReason(r) {
    if (r === 'sl') return 'SL hit'
    if (r === 'eod') return 'EOD exit'
    if (r === 'lock_profit') return 'Profit lock'
    if (r === 'manual') return 'Manual'
    return r ?? '—'
  }

  return (
    <section className="pt__wrap">
      <div className="pt__header">
        <span className="pt__badge">PAPER TRADING</span>
        <span className="pt__sub">Simulated — no actual orders placed</span>
        <span className={`pt__status pt__status--${statusLabel.toLowerCase()}`}>{statusLabel}</span>
        {data.touchedLevel && (
          <span className="pt__level">Level: {data.touchedLevel.name} @ {data.touchedLevel.level}</span>
        )}
        {data.waitForReentry && <span className="pt__wait">Waiting re-entry…</span>}
      </div>

      {data.activeTrade && (
        <div className="pt__active">
          <div className="pt__active-title">Open Paper Trade</div>
          <div className="pt__active-grid">
            <div><span className="pt__lbl">Type</span><span className={`pt__type pt__type--${data.activeTrade.type.toLowerCase()}`}>{data.activeTrade.type}</span></div>
            <div><span className="pt__lbl">Symbol</span><span>{data.activeTrade.symbol}</span></div>
            <div><span className="pt__lbl">Strike</span><span>{data.activeTrade.strike}</span></div>
            <div><span className="pt__lbl">Entry Time</span><span>{data.activeTrade.openedAt}</span></div>
            <div><span className="pt__lbl">Entry Spot</span><span>{data.activeTrade.entrySpot}</span></div>
            <div><span className="pt__lbl">Entry Premium</span><span>₹{data.activeTrade.entryPremium}</span></div>
            <div><span className="pt__lbl">SL Level</span><span>{data.activeTrade.slLevel}</span></div>
            <div><span className="pt__lbl">Reason</span><span>{fmtReason(data.activeTrade.entryReason)}</span></div>
          </div>
        </div>
      )}

      <div className="pt__summary">
        <span className="pt__lbl">Today P&amp;L</span>
        <span className={`pt__pnl ${pnlClass}`}>
          {data.cumulPnl >= 0 ? '+' : ''}₹{data.cumulPnl}
        </span>
        <span className="pt__lbl" style={{ marginLeft: 16 }}>SLs hit</span>
        <span>{data.slCount ?? 0}</span>
      </div>

      {data.tradeHistory.length > 0 && (
        <div className="pt__history">
          <div className="pt__history-title">Today's Paper Trades</div>
          <div className="opr__tbl-wrap">
            <table className="opr__tbl pt__tbl">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>CE/PE</th>
                  <th>Strike</th>
                  <th>Entry Spot</th>
                  <th>Entry ₹</th>
                  <th>Reason</th>
                  <th>Exit Time</th>
                  <th>Exit Spot</th>
                  <th>Exit ₹</th>
                  <th>Exit Reason</th>
                  <th>P&amp;L</th>
                </tr>
              </thead>
              <tbody>
                {data.tradeHistory.map((h, i) => (
                  <tr key={i}>
                    <td>{h.openedAt}</td>
                    <td className={`pt__type pt__type--${(h.type || '').toLowerCase()}`}>{h.type}</td>
                    <td>{h.strike}</td>
                    <td>{h.entrySpot}</td>
                    <td>{h.entryPremium != null ? `₹${h.entryPremium}` : '—'}</td>
                    <td className="pt__reason">{fmtReason(h.entryReason)}</td>
                    <td>{h.closedAt}</td>
                    <td>{h.exitSpot != null ? h.exitSpot : '—'}</td>
                    <td>{h.exitPrem != null ? `₹${h.exitPrem}` : '—'}</td>
                    <td>{fmtExitReason(h.reason)}</td>
                    <td className={h.pnl > 0 ? 'pt__pnl--profit' : h.pnl < 0 ? 'pt__pnl--loss' : ''}>
                      {h.pnl != null ? (h.pnl >= 0 ? '+' : '') + '₹' + h.pnl : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {data.tradeHistory.length === 0 && !data.activeTrade && (
        <div className="pt__empty">No paper trades today. Waiting for a level breakout signal.</div>
      )}
    </section>
  )
}

/* ─── page ───────────────────────────────────────────────────────────────── */

export default function OptionsPnLRules() {
  return (
    <div className="opr__page">
      <PaperTradingSection />

      <div className="opr__hdr">
        <h1>Options P&amp;L — Strategy Rules</h1>
        <p>Complete reference for the PDH / PDL options strategy used in the simulation and live auto-trading panel.</p>
      </div>

      {/* nav pills */}
      <nav className="opr__nav">
        {[
          ['#entry',    '1. Entry'],
          ['#strike',   '2. Strikes'],
          ['#lots',     '3. Lot Sizing'],
          ['#sl',       '4. Stop Loss'],
          ['#lock',     '5. Lock Profit (Idx / %)'],
          ['#trail',    '6. Trail SL'],
          ['#loss',     '7. Daily Limits'],
          ['#reducing', '8. Reducing Capital'],
          ['#dayhl',    '9. Day H/L / Range Day'],
          ['#pricing',  '10. Pricing Model'],
          ['#gapgo',    '11. Gap & Go'],
          ['#faq',        '12. FAQ'],
          ['#targetmode', '13. Target Mode'],
        ].map(([href, label]) => (
          <a key={href} href={href} className="opr__pill">{label}</a>
        ))}
      </nav>

      {/* ── 1. ENTRY ─────────────────────────────────────────────────────── */}
      <Sec id="entry" title="1. Entry — Touch Detection">
        <p className="opr__desc">
          A trade triggers when NIFTY touches the Previous Day High (PDH) or Previous Day Low (PDL).
          The mode controls how a "touch" is detected and which option direction (CE / PE) is taken.
        </p>
        <Grid>
          <Card title="Default Mode" accent="blue">
            <ul>
              <li>Uses <strong>5-minute candles</strong></li>
              <li>Touch = candle range <em>spans</em> the level: candle high ≥ PDH <em>and</em> candle low ≤ PDH (gap-opens that skip past the level are excluded)</li>
              <li>Entry spot = candle close price (not PDH / PDL)</li>
              <li>Direction set by candle <em>close</em> relative to PDH / PDL:
                <ul>
                  <li>Close ≥ PDH → CE (breakout)</li>
                  <li>Close &lt; PDH → PE (rejection)</li>
                  <li>Close ≤ PDL → PE (breakdown)</li>
                  <li>Close &gt; PDL → CE (bounce)</li>
                </ul>
              </li>
              <li>5-second confirmation popup then auto-places</li>
            </ul>
            <Ex>PDH = 24,500.  9:25 candle: high = 24,512, low = 24,488, close = 24,510 → candle spans PDH, close above PDH → <strong>BUY CE at 24,510 (SL anchor = PDH 24,500)</strong></Ex>
          </Card>

          <Card title="Instant Mode" accent="blue">
            <ul>
              <li>Uses <strong>1-minute candles (simulation / backtest only)</strong></li>
              <li>Touch = LTP within ±3 pts of PDH / PDL</li>
              <li>Direction confirmed after LTP moves 10 pts from the touched level:
                <ul>
                  <li>PDH touched → LTP +10 → CE &nbsp;|&nbsp; LTP −10 → PE</li>
                  <li>PDL touched → LTP −10 → PE &nbsp;|&nbsp; LTP +10 → CE</li>
                </ul>
              </li>
              <li>5-second countdown, then auto-places</li>
            </ul>
            <Ex>PDH = 24,500.  LTP hits 24,502, then reaches 24,512 (+10 pts) → <strong>BUY CE 24,500</strong></Ex>
            <Note>Instant Mode is a backtest simulation option (1-min candle data). The live auto-trading panel supports only Default Mode and Live Mode.</Note>
          </Card>

          <Card title="Live Mode" accent="green">
            <ul>
              <li>Uses <strong>5-minute candle close</strong> with wider ±21 pt buffer</li>
              <li>Touch = candle close within 21 pts of PDH / PDL</li>
              <li>Direction set by candle <em>colour</em>:
                <ul>
                  <li>Green candle near PDH → CE</li>
                  <li>Red candle near PDH → PE</li>
                  <li>Red candle near PDL → PE</li>
                  <li>Green candle near PDL → CE</li>
                </ul>
              </li>
            </ul>
            <Ex>PDH = 24,500.  Candle closes at 24,487 (13 pts below), candle is green → <strong>BUY CE</strong></Ex>
          </Card>

          <Card title="FCE (9:15 – 9:20 AM)" accent="amber">
            <ul>
              <li>Active <strong>first 5 minutes only</strong></li>
              <li>Touch = LTP reaches PDH or PDL exactly (with gap-open guard: must have seen LTP on the other side first)</li>
              <li>Direction confirmed by <strong>10-pt move</strong> from the touched level:
                <ul>
                  <li>PDH + 10 pts → CE (breakout) &nbsp;|&nbsp; PDH − 10 pts → PE (rejection)</li>
                  <li>PDL − 10 pts → PE (breakdown) &nbsp;|&nbsp; PDL + 10 pts → CE (bounce)</li>
                </ul>
              </li>
              <li>Entry spot = LTP at the moment direction is confirmed (level ± 10)</li>
              <li>Places <strong>immediately</strong> — no countdown popup</li>
              <li>Max 2 trades (initial + 1 SL reversal)</li>
            </ul>
            <Ex>PDH = 24,500.  At 9:17 LTP = 24,500, then moves to 24,510 (+10 pts) → <strong>BUY CE at 24,510</strong> instantly</Ex>
          </Card>
        </Grid>
      </Sec>

      {/* ── 2. STRIKE ───────────────────────────────────────────────────── */}
      <Sec id="strike" title="2. Strike Selection">
        <p className="opr__desc">Strike is chosen relative to the touch level (PDH or PDL). NIFTY strikes are spaced 50 pts apart.</p>
        <Tbl
          cols={['Setting', 'CE strike', 'PE strike', 'Example — spot 24,320']}
          rows={[
            ['ATM (0 OTM)',  'Nearest 50-pt round', 'Nearest 50-pt round', 'CE 24,300 / PE 24,300'],
            ['1 OTM',        'First strike above spot', 'First strike below spot', 'CE 24,350 / PE 24,300'],
            ['2 OTM',        'Second strike above spot', 'Second strike below spot', 'CE 24,400 / PE 24,250'],
            ['3 OTM',        'Third strike above spot', 'Third strike below spot', 'CE 24,450 / PE 24,200'],
          ]}
        />
        <Ex>Spot = 24,320.  ATM = 24,300 (nearest 50).  1 OTM CE = 24,350,  1 OTM PE = 24,300.</Ex>
      </Sec>

      {/* ── 3. LOT SIZING ───────────────────────────────────────────────── */}
      <Sec id="lots" title="3. Lot Sizing">
        <p className="opr__desc">1 lot = 65 NIFTY shares (current lot size). Lots are always whole numbers — fractional lots are floored.</p>
        <Grid>
          <Card title="Lot Size Mode">
            <p>You pick a fixed number of lots. Capital deployed varies with the option premium.</p>
            <Ex>3 lots, premium ₹80 → <strong>₹80 × 65 × 3 = ₹15,600</strong> deployed</Ex>
          </Card>
          <Card title="Amount Mode">
            <p><code>lots = floor( capital ÷ (premium × 65) )</code></p>
            <p>Lots adjust so the amount deployed stays close to your selected rupee amount.</p>
            <Ex>₹50,000 capital, premium ₹120 → floor(50,000 ÷ 7,800) = <strong>6 lots</strong> (₹46,800 deployed)</Ex>
            <Ex>₹50,000 capital, premium ₹60 → floor(50,000 ÷ 3,900) = <strong>12 lots</strong> (₹46,800 deployed)</Ex>
          </Card>
        </Grid>
        <Note>Amount mode: max selectable = floor(total margin × 25%), rounded down to the nearest ₹2,000 step. Default: 15% normal day · 10% gap day · 5% expiry day.</Note>

        <Sub>Exchange Freeze Limit &amp; Multi-Chunk Orders</Sub>
        <p className="opr__desc">
          Zerodha enforces a single-order freeze of <strong>1,755 shares (27 lots × 65)</strong> for NIFTY options.
          When the calculated lot count exceeds 27, the buy is automatically split into multiple back-to-back orders,
          each at most 1,755 shares, until the full quantity is placed.
        </p>
        <Tbl
          cols={['Total lots needed', 'Total shares', 'Orders placed']}
          rows={[
            ['1 – 27',  'Up to 1,755',    '1 order'],
            ['28 – 54', '1,756 – 3,510',  '2 orders (1,755 + remainder)'],
            ['55 – 81', '3,511 – 5,265',  '3 orders'],
            ['N lots',  'N × 65 shares',  'ceil(N ÷ 27) orders'],
          ]}
        />
        <Ex>Target mode. tmCap ₹1,50,000, premium ₹10 → round(1,50,000 ÷ 650) = <strong>231 lots</strong> (15,015 shares) → 9 orders: eight × 1,755 shares + one × 630 shares.</Ex>
        <p className="opr__desc">
          After all chunks are placed, the app waits briefly and reads the actual net position from Kite
          (<code>day_buy_quantity − day_sell_quantity</code>) to confirm how many shares were truly filled.
          This <strong>confirmed quantity</strong> is stored on the trade and used as the ceiling for all exits.
        </p>
        <Tbl
          cols={['Scenario', 'Confirmed qty', 'Exit sells']}
          rows={[
            ['All chunks filled', 'N × 65 (as intended)', 'Full position — no difference'],
            ['One chunk rejected (partial fill)', 'Less than N × 65', 'Only the confirmed filled quantity'],
            ['Kite position feed briefly stale (edge case)', 'Falls back to intended qty', 'Intended qty — same as before the fix'],
          ]}
        />
        <Note>Exit orders use <code>Math.min(live net position, confirmedQty)</code> so the bot never attempts to sell more shares than it actually purchased. If a partial fill occurs, the console log shows <code>placed (X lots [intended Y]…)</code>.</Note>
      </Sec>

      {/* ── 4. STOP LOSS ────────────────────────────────────────────────── */}
      <Sec id="sl" title="4. Stop Loss Types">
        <p className="opr__desc">
          The SL anchor depends on the entry mode: PDH / PDL for default and instant entries;
          candle-close spot for live-mode entries; and the <strong>LTP at the moment of entry</strong>
          for FCE trades (see card below).
        </p>
        <Tbl
          cols={['SL type', 'Trigger condition', 'CE at PDH 24,500', 'PE at PDL 24,200']}
          rows={[
            ['Index 25 (default)', 'NIFTY moves 25 pts against anchor', 'Exit if NIFTY ≤ 24,475', 'Exit if NIFTY ≥ 24,225'],
            ['idx30', 'NIFTY moves 30 pts against anchor', '≤ 24,470', '≥ 24,230'],
            ['idx35', 'NIFTY moves 35 pts against anchor', '≤ 24,465', '≥ 24,235'],
            ['pct15', 'Premium drops 15% from entry', 'Exit if prem ≤ ₹85 (entry ₹100)', 'Same (premium-based)'],
            ['pct20', 'Premium drops 20% from entry', '≤ ₹80', 'Same'],
            ['pct25', 'Premium drops 25% from entry', '≤ ₹75', 'Same'],
            ['pct30', 'Premium drops 30% from entry', '≤ ₹70', 'Same'],
            ['pct35', 'Premium drops 35% from entry', '≤ ₹65', 'Same'],
            ['pct40', 'Premium drops 40% from entry', '≤ ₹60', 'Same'],
          ]}
        />
        <Grid>
          <Card title="Default Mode — LTP-Based Dual SL" accent="blue">
            <p>In default mode the SL fires <strong>immediately on LTP</strong> (every poll cycle, ~1 s). The threshold uses a <em>dual formula</em> — it takes the <em>tighter</em> of an anchor-based level and an entry-spot-based level, so whichever is closer fires first.</p>
            <Tbl
              cols={['Trade', 'SL formula', 'Which fires first', 'Example: anchor 24,500, entry 24,510']}
              rows={[
                ['CE', 'max(anchor − 25, entrySpot − 45)', 'Higher of the two values', 'max(24,475, 24,465) = 24,475 → SL if NIFTY ≤ 24,475'],
                ['PE', 'min(anchor + 25, entrySpot + 45)', 'Lower of the two values', 'min(24,525, 24,555) = 24,525 → SL if NIFTY ≥ 24,525'],
              ]}
            />
            <p style={{marginTop:'10px'}}><strong>45-pt SL vs Anchor SL — different outcomes:</strong></p>
            <ul>
              <li><strong>Anchor SL fires</strong> (normal case): immediate reversal queued at current LTP.</li>
              <li><strong>45-pt entry SL fires first</strong> (entrySpot − 45 &gt; anchor − 25 for CE, or entrySpot + 45 &lt; anchor + 25 for PE): no immediate reversal. System enters <em>waitAnchorReturn</em> mode — waits for LTP to return within 10 pts of the anchor, then takes a fresh candle-close re-entry in the direction the new candle closes relative to the anchor.</li>
            </ul>
            <Ex>CE anchor = PDH 24,500, candle-close entry = 24,540. Anchor SL = 24,475. Entry SL = 24,495 (24,540 − 45). Entry SL (24,495) &gt; anchor SL (24,475) → 45-pt SL fires first → waitAnchorReturn. When LTP returns to 24,510 (within 10 pts of 24,500), next 5-min candle determines re-entry direction.</Ex>
            <Note>Anchor = PDH or PDL (the touch level, not the candle-close entry price). Manual synced trades without a stored anchor fall back to using entrySpot as the anchor.</Note>
          </Card>
          <Card title="Live / FCE / Reversal — LTP-Based SL" accent="green">
            <p>In live mode and FCE trades, the SL fires <strong>immediately on LTP</strong> (every poll cycle, ~1 s). No candle close is required.</p>
            <p>FCE trades use a <strong>fixed 25-pt SL from entry spot</strong> regardless of the SL type setting. The SL anchor is the <em>LTP at the moment of trade entry</em> (which is at least 5 pts away from PDH / PDL), not PDH / PDL exactly.</p>
            <Ex>FCE CE placed when NIFTY = 24,505 (5 pts above PDH 24,500) → SL anchor = 24,505 → SL at 24,480 (−25 pts from entry, not PDH).</Ex>
          </Card>
        </Grid>
      </Sec>

      {/* ── 5. LOCK PROFIT ──────────────────────────────────────────────── */}
      <Sec id="lock" title="5. Lock Profit">
        <p className="opr__desc">
          Two independent lock mechanisms protect open profits. When both are ON, <strong>Index Lock fires
          first</strong>; if it has already triggered the exit, the % lock is skipped for that trade.
          On expiry day, Index Lock is disabled and only the premium % ladder applies.
        </p>

        <Sub>Index Lock (non-expiry only)</Sub>
        <p className="opr__desc">
          Auto-enables once NIFTY moves 130 pts in your favour from the entry spot.
          Floor = 90 + floor((peakMove − 100) / 15) × 10 pts from entry spot.
        </p>
        <Tbl
          cols={['Peak NIFTY move from entry', 'Lock floor (pts from entry)', 'CE at PDH 24,500 → trail at']}
          rows={[
            ['< 130 pts',   'None — SL / % lock only', '—'],
            ['130 pts',     '110 pts', '24,610'],
            ['145 pts',     '120 pts', '24,620'],
            ['160 pts',     '130 pts', '24,630'],
            ['175 pts',     '140 pts', '24,640'],
          ]}
        />
        <Ex>CE at PDH 24,500. NIFTY peaks at 24,648 (+148 pts) → floor = 90 + floor(48/15)×10 = 120 pts → lock at <strong>24,620</strong>. If NIFTY falls to 24,620 → exit (index_lock).</Ex>
        <Note>Index Lock is disabled on expiry day. Toggle IDX LOCK in the live panel to enable / disable it.</Note>

        <Sub>% Lock — Regular Days</Sub>
        <p className="opr__desc">
          When Lock Profit is ON, crossing a premium % milestone sets a floor. The floor only moves <em>up</em>.
          On non-expiry days, this fires only if Index Lock has not already triggered the exit.
          At 20% gain, the SL tightens to the spot anchor (PDH ± 10) instead of a premium % floor — this is spot-based, not premium-based.
        </p>
        <Tbl
          cols={['Peak premium gain', 'Protection', 'Exit condition']}
          rows={[
            ['< 20%',      'No floor — only initial SL applies',                    '—'],
            ['20%',        'Spot SL tightens to anchor + 10 (PE) / anchor − 10 (CE)  (anchor = PDH or PDL)', 'NIFTY crosses anchor ± 10'],
            ['30% – 44%',  '% floor: 20% gain',                                     'Premium drops to entry × 1.20'],
            ['45% – 59%',  '% floor: 30% gain',                                     'Premium drops to entry × 1.30'],
            ['60% – 74%',  '% floor: 45% gain',                                     'Premium drops to entry × 1.45'],
            ['75% – 89%',  '% floor: 60% gain',                                     'Premium drops to entry × 1.60'],
            ['90% – 104%', '% floor: 75% gain',                                     'Premium drops to entry × 1.75'],
            ['105% +',     '% floor: 90% gain',                                     'Premium drops to entry × 1.90'],
          ]}
        />
        <Ex>
          CE at PDH 24,500, entry ₹100. Premium climbs to ₹125 (25% peak) → SL tightens from PDH−20 (24,480) to PDH−10 (24,490). If NIFTY then falls to 24,490 and last candle closed below PDH → exit (sl). If candle closed above PDH → no reversal to PE.
          <br />Premium climbs further to ₹135 (35% peak) → 30% milestone → % floor at ₹120. If premium drops to ₹119 → exit (lock_profit).
        </Ex>

        <Sub>% Lock — Expiry Day (doubling ladder)</Sub>
        <p className="opr__desc">
          On expiry, the standard ladder is replaced by a doubling schedule. Each milestone is double
          the previous, and the floor locks at the previous milestone. Index Lock is fully disabled on expiry.
        </p>
        <Tbl
          cols={['Peak premium gain', 'Floor locked at', 'Exit if premium drops to — entry ₹50', 'Entry ₹100 example']}
          rows={[
            ['< 50%',       'No floor — only SL applies',  '—',      '—'],
            ['50% – 99%',   'Breakeven (0%)',               '₹50',    '₹100'],
            ['100% – 199%', '50% gain',                     '₹75',    '₹150'],
            ['200% – 399%', '100% gain',                    '₹100',   '₹200'],
            ['400% – 799%', '200% gain',                    '₹150',   '₹300'],
            ['800% +',      '400% gain',                    '₹250',   '₹500'],
          ]}
        />
        <Ex>
          Expiry. Entry ₹50. Premium climbs to ₹112 (+124% peak) → 100% milestone → floor at 50% gain = ₹75.
          Premium then falls to ₹110, then ₹74 → <strong>exit at ₹75</strong> (lock_profit).
        </Ex>
        <Note>Lock Profit can be toggled ON / OFF per session. It <strong>auto-enables when the premium reaches a 20% gain</strong> from entry — at that point the SL tightens to <strong>anchor ± 10 pts</strong> (PDH ± 10 for PDH trades, PDL ± 10 for PDL trades — spot-based, not premium-based). This auto-enable is not overrideable. The reversal to the opposite direction at the tightened SL level only fires if the last candle also closes past the anchor (PDH or PDL), confirming the new direction. <strong>Cumulative daily P&amp;L ≥ 15% of initial capital stops all trading for the day</strong> — this applies to profits from any exit type including <code>lock_profit</code>, <code>index_lock</code>, <code>trail_sl</code>, and normal exits. Index Lock takes priority over % Lock on non-expiry days. Lock Profit does not apply during the FCE window (FCE has its own gain-based exits). The expiry ladder replaces the old premium trail SL — all expiry profit exits now go through this floor.</Note>
      </Sec>

      {/* ── 6. TRAIL SL ─────────────────────────────────────────────────── */}
      <Sec id="trail" title="6. Trailing SL">
        <Sub>Regular Days — spot-based</Sub>
        <p className="opr__desc">
          Once NIFTY moves far enough in your favour from PDH / PDL, a trailing SL locks in spot-level gains.
          Measured from the entry spot (PDH or PDL), not the current LTP.
        </p>
        <Grid>
          <Card title="Default Mode" accent="blue">
            <Tbl
              cols={['NIFTY move from entry', 'Trailing SL at']}
              rows={[
                ['< 160 pts', 'No trail — initial SL only'],
                ['≥ 160 pts', 'Entry spot + 150 pts (CE) or − 150 pts (PE)'],
              ]}
            />
            <Ex>CE at PDH 24,500.  NIFTY rises to 24,665 (+165 pts) → trail locks at <strong>24,500 + 150 = 24,650</strong>.  Exit if NIFTY ≤ 24,650.</Ex>
          </Card>
          <Card title="Live Mode" accent="green">
            <Tbl
              cols={['NIFTY move from PDH / PDL', 'Lock pts', 'CE at 24,500 → trail at']}
              rows={[
                ['< 100 pts',   'None',    'Initial SL only'],
                ['100 – 149 pts', '50 pts', '24,550'],
                ['150 – 199 pts', '75 pts', '24,575'],
                ['≥ 200 pts',   '120 pts', '24,620'],
              ]}
            />
            <Ex>CE at PDH 24,500.  NIFTY peaks at 24,660 (+160 pts) → 150-pt milestone → trail at <strong>24,575</strong>.  If NIFTY later falls to 24,575 → exit.</Ex>
          </Card>
        </Grid>

        <Sub>Expiry Day — profit exits</Sub>
        <p className="opr__desc">
          On expiry, spot-based trailing SL does not apply. All profit-protection exits are handled
          exclusively by the <strong>% Lock doubling ladder</strong> (see §5 above). The initial SL
          (index / premium %) still applies as the base loss exit.
        </p>
        <Note>Index Lock is also disabled on expiry. The only profit exit on expiry is the §5 doubling ladder (50% → 0%, 100% → 50%, 200% → 100%, …).</Note>
      </Sec>

      {/* ── 7. DAILY LOSS LIMIT ─────────────────────────────────────────── */}
      <Sec id="loss" title="7. Daily Loss Limit">
        <p className="opr__desc">Three loss modes control when auto-trading stops due to losses (live mode). Default mode has its own hard SL cap. Additionally, any mode stops trading once the day's cumulative P&amp;L reaches <strong>15% of the initial capital deployed</strong>.</p>

        <Sub>Profit Booking (all modes)</Sub>
        <p className="opr__desc">
          Auto-trading stops for the rest of the day once <strong>cumulative daily P&amp;L ≥ 15% of the initial capital</strong> (the capital used on the first trade of the day).
          This threshold counts profits from <em>all</em> exit types: regular exits, <code>lock_profit</code>, <code>index_lock</code>, <code>trail_sl</code>, and SL losses (which reduce the cumulative total).
          Until that threshold is reached, the system returns to idle after each trade and continues watching for re-entries — subject to the SL limit not being exhausted.
        </p>
        <Ex>Capital ₹10,000. Trade 1: −₹500 (SL). Trade 2: +₹800 (index_lock exit) → cumulative +₹300 (3%) → below 15% → idle. Trade 3: +₹1,200 (lock_profit exit) → cumulative +₹1,500 (15%) → day done.</Ex>
        <Note>Exception: FCE floor exits (<code>fce_floor</code>) do not trigger profit booking even if the trade is profitable.</Note>

        <Sub>Re-entry after a Profitable Exit (all modes)</Sub>
        <p className="opr__desc">
          When a trade closes with a profit but the cumulative P&amp;L is still below 15% of initial capital:
        </p>
        <ul className="opr__desc" style={{paddingLeft:'18px',marginBottom:'10px'}}>
          <li><strong>SL limit is checked first.</strong> If the daily SL limit is already exhausted (e.g. 5 auto SLs in default mode), no re-entry occurs regardless of profit.</li>
          <li>If the SL limit is not exhausted, the system returns to <em>idle</em> and waits for the next PDH / PDL touch using the same normal entry rules (candle-close in default mode, LTP in live mode).</li>
          <li>FCE trades follow the same rule — if the FCE exit profit keeps cumulative P&amp;L below 15% and FCE SL count is below the 2-SL FCE limit, re-entry is allowed; after the 9:15–9:20 FCE window, normal PDH / PDL detection resumes.</li>
          <li>Once cumulative P&amp;L crosses 15%, <code>disabled_profit</code> status is set and no further auto-trades occur that day.</li>
        </ul>

        <Sub>Default Mode — 3 SL / 5 SL Hard Cap</Sub>
        <p className="opr__desc">
          Default mode does not use loss modes 1–3. It has its own SL counter (hard SL exits only — trail_sl, lock_profit, and index_lock exits are not counted).
        </p>
        <Tbl
          cols={['Hard SL count', 'Effect']}
          rows={[
            ['0 – 2', 'Normal PDH / PDL detection'],
            ['3', 'Day H/L mode activates (see §10) — skipped on confirmed Range Days (see §10 Range Day)'],
            ['5', 'Auto trading stopped for the day (manual trades via Kite remain protected — see note below)'],
          ]}
        />
        <Note>Trail SL, lock_profit, and index_lock exits do not count toward the 3-SL or 5-SL limit in default mode.</Note>

        <Sub>Manual Trades After 5 Auto SLs (Default Mode)</Sub>
        <p className="opr__desc">
          After 5 auto SLs, automation stops placing new trades, but manual trades placed directly in Kite are still monitored and protected:
        </p>
        <ul className="opr__desc" style={{paddingLeft:'18px',marginBottom:'10px'}}>
          <li>Profit locking (Index Lock + % Lock ladder) remains fully active on any synced manual trade.</li>
          <li>SL defaults to <strong>pct15</strong> (15% premium loss) on regular days, <strong>pct50</strong> on expiry, unless a target or index SL field is set on the trade.</li>
          <li><strong>Exactly one automation reversal</strong> is allowed: when that manual trade's SL hits, automation fires one reverse trade. After that reversal (or if it SLs), no further auto activity.</li>
        </ul>
        <Ex>5 auto SLs hit. User manually buys CE via Kite. SL is tracked at pct15. If CE SLs: automation places one PE reversal. If that PE also SLs: done for the day.</Ex>

        <Sub>Live Mode — Loss Modes 1 / 2 / 3</Sub>
        <p className="opr__desc">Modes 2 and 3 count both hard SL (<code>sl</code>) and trailing SL (<code>trail_sl</code>) exits.</p>
        <Grid>
          <Card title="Mode 1 — Capital %" accent="red">
            <Tbl
              cols={['Day type', 'Max loss', '₹50,000 capital example', '₹20,000 capital example']}
              rows={[
                ['Regular', '25% of capital', '₹12,500', '₹5,000'],
                ['Expiry',  '100% of capital used', '₹50,000', '₹20,000'],
              ]}
            />
            <Ex>Capital ₹12,000 on expiry → max loss capped at <strong>₹12,000</strong> (the capital deployed).</Ex>
          </Card>

          <Card title="Mode 2 — 4 SL + 4 SL (split at 12:30 PM)" accent="red">
            <ul>
              <li><strong>Before 12:30 PM:</strong> 4 SL/trail exits → trading paused until 12:30</li>
              <li><strong>After 12:30 PM:</strong> 4 more SL/trail exits → stopped for the day</li>
              <li>The pre-12:30 pause is <em>temporary</em>; post-12:30 disable is permanent</li>
            </ul>
            <Ex>4th SL hits at 11:45 → paused.  Resumes at 12:30.  4 more SLs after 12:30 → stopped for the day.</Ex>
          </Card>

          <Card title="Mode 3 — 6 SL / day" accent="red">
            <ul>
              <li>Cumulative SL + trail_sl count reaches <strong>6</strong> → stopped</li>
              <li>No time split — counts all day</li>
            </ul>
            <Ex>2 SLs before noon + 4 SLs afternoon = 6 total → no more trades today.</Ex>
          </Card>
        </Grid>
        <Note>All live modes fall back to Mode 1 on expiry day when "Apply on expiry" is unchecked.</Note>
      </Sec>

      {/* ── 8. REDUCING CAPITAL ─────────────────────────────────────────── */}
      <Sec id="reducing" title="8. Reducing Capital Mode">
        <p className="opr__desc">When enabled, the trade size automatically shrinks after consecutive SL hits.</p>
        <Tbl
          cols={['Cumulative SL count', 'Capital multiplier', '₹1,00,000 base', '₹50,000 base']}
          rows={[
            ['0 – 2', '100%', '₹1,00,000', '₹50,000'],
            ['3 – 4', '80%',  '₹80,000',   '₹40,000'],
            ['5 +',   '50%',  '₹50,000',   '₹25,000'],
          ]}
        />
        <Ex>Base ₹50,000.  After 3rd SL → ₹40,000 per trade (fewer lots bought because premium unchanged).</Ex>
      </Sec>

      {/* ── 9. DAY H/L RULE ─────────────────────────────────────────────── */}
      <Sec id="dayhl" title="9. Day H/L Mode">
        <p className="opr__desc">
          After enough losses, normal PDH/PDL detection is suspended and replaced by Day High/Low touch detection.
          The activation rule differs between default mode and live mode.
        </p>
        <Grid>
          <Card title="Activation — Default Mode" accent="blue">
            <ul>
              <li>Triggers after <strong>3 hard SL exits</strong> (cumulative, any time of day)</li>
              <li>Trail SL, lock-profit, and index-lock exits are <em>not</em> counted</li>
              <li>Today's running High and Low are captured from all 5-min candles so far</li>
              <li>Any pending reverse trigger is cleared</li>
              <li>Entry is <strong>candle-close based</strong> (same as normal default mode — candle must span Day High/Low)</li>
              <li><strong>Not activated on Range Days</strong> — Range Day uses its own intraday H/L levels (see Range Day section below)</li>
            </ul>
            <Ex>3rd hard SL hit at any time → Day H/L activates. Next entry fires when a 5-min candle spans the Day High or Low.</Ex>
          </Card>
          <Card title="Activation — Live Mode" accent="green">
            <ul>
              <li>Triggers when <strong>4 or more loss exits happen within any rolling 60-min window before 12:30 PM</strong></li>
              <li>Counts all loss exits (SL, trail SL, lock-profit that exits at a loss)</li>
              <li>Window is rolling — e.g., 4 losses between 10:05–11:02 triggers at 11:02</li>
              <li>Today's running High and Low are captured at the moment of activation</li>
              <li>Any pending reverse trigger is cleared</li>
              <li>Entry is <strong>LTP-based</strong>: LTP within ±5 pts of Day High or Low</li>
            </ul>
            <Ex>Losses at 10:05, 10:28, 10:47, 11:02 — all within 60 min → Day H/L activates.  Day High = 24,650, Day Low = 24,100.</Ex>
          </Card>
        </Grid>
        <Card title="Entry in Day H/L Mode">
          <ul>
            <li><strong>Live mode:</strong> LTP within ±5 pts of Day High → BUY CE; Day Low → BUY PE (immediate)</li>
            <li><strong>Default mode:</strong> 5-min candle spans Day High → BUY CE / BUY PE by close direction, same as §1 default logic</li>
            <li>After one Day H/L trade, normal PDH/PDL detection resumes</li>
          </ul>
          <Ex>Day Low = 24,100.  NIFTY LTP falls to 24,104 (live mode, within 5 pts) → BUY PE.  Day H/L mode ends; normal detection resumes.</Ex>
        </Card>
        <Note>
          The live panel shows an early warning at 2/4 and 3/4 losses in the last hour (live mode only).
          At 4, the Day High and Low are displayed and PDH/PDL detection is suspended.
        </Note>

        <Sub>Range Day (Default Mode only)</Sub>
        <p className="opr__desc">
          A Range Day is confirmed when NIFTY LTP stays <em>entirely within</em> PDH / PDL for the whole first hour (9:15 – 10:15 AM).
          On such days, the normal PDH / PDL touch strategy is replaced by intraday Day H/L candle-close entries.
        </p>
        <Tbl
          cols={['Phase', 'Time', 'What happens']}
          rows={[
            ['Detection', '9:15 – 10:14 AM', 'Track whether LTP ever breaches PDH or PDL. If it does, Range Day is cancelled.'],
            ['Confirmation', '10:15 AM', 'If LTP never breached, Range Day is confirmed. Intraday Day High and Low are fixed from all 5-min candles up to 10:15.'],
            ['Trading', '10:15 AM onwards', 'Watch for 5-min candle spanning intraday Day High or Day Low → candle-close entry (same logic as §1 default mode).'],
            ['Paused', 'After 2nd SL', 'Trading pauses. PDH/PDL detection resumes with limited provisions (see below).'],
            ['Resume', 'Post-pause', 'PDH/PDL touch entries re-enabled — max 1 SL hit + 1 reversal, then day is done.'],
          ]}
        />
        <Grid>
          <Card title="Range Day — SL &amp; Reversal Rules" accent="amber">
            <ul>
              <li>Max <strong>2 SLs</strong> during the intraday Day H/L phase</li>
              <li>After 2nd SL: trading pauses; PDH/PDL detection resumes</li>
              <li>PDH/PDL resume provision: <strong>1 SL + 1 reversal</strong> maximum, then day is done</li>
              <li>Profit locking (Index Lock + % Lock) works the same as any other day</li>
              <li>Cumulative 15% profit from any exit type stops the day regardless of which phase is active</li>
            </ul>
            <Ex>Range Day confirmed at 10:15. Intraday High = 24,580, Low = 24,420. Candle at 10:25 spans 24,580 → CE entry. SL 1 hit. Candle at 11:10 → PE entry. SL 2 hit → paused. PDH/PDL resumes. Touch PDH at 1:40 PM → CE entry. If SL hits → reversal. Reversal SL hits → day done.</Ex>
          </Card>
          <Card title="Range Day vs Normal Day H/L" accent="amber">
            <ul>
              <li>Range Day is confirmed by <em>time + price containment</em>, not by SL count</li>
              <li>The normal "3 SLs → Day H/L" rule is <strong>skipped</strong> on a Range Day</li>
              <li>Range Day uses the intraday H/L captured at 10:15, not the running day high/low updated throughout the session</li>
              <li>Range Day detection runs in <strong>all modes including Target Mode</strong> — when Target Mode is on, range day trades use tmCap, the 2-SL/1-SL budget, and the 10%/20% profit target (see §14)</li>
            </ul>
          </Card>
        </Grid>
      </Sec>

      {/* ── 11. PRICING MODEL ───────────────────────────────────────────── */}
      <Sec id="pricing" title="10. Option Pricing (Simulation)">
        <p className="opr__desc">
          The backtest uses Black-Scholes to estimate option premiums for historical dates
          where actual traded data is unavailable.  Real parquet data is used when available.
        </p>
        <Tbl
          cols={['Parameter', 'Value', 'Notes']}
          rows={[
            ['Implied Volatility', '15% (fixed)', 'Applied uniformly across all strikes and dates'],
            ['Risk-Free Rate', '6.5% p.a.', 'Annualised Indian risk-free rate'],
            ['Lot Size', '65 units (current)', 'Historically: 25 (pre-Apr-2024), 25 (Apr-2024 – Dec-2024), 75 (Dec-2024 – Dec-2025), 25 (Dec-2025 – Dec-2025), 65 (Jan 2026+)'],
            ['Strike Interval', '50 pts', 'All NIFTY option strikes are multiples of 50'],
            ['Time to Expiry', 'Real calendar time', 'Uses actual weekly expiry dates (Thursday pre-Sep-2025, Tuesday after)'],
          ]}
        />
        <Note>When actual historical premium data (parquet files) is present for a date, real traded prices are used and Black-Scholes is skipped for that day.</Note>
      </Sec>

      {/* ── 12. GAP & GO ─────────────────────────────────────────────────── */}
      <Sec id="gapgo" title="11. Gap & Go Strategy">
        <p className="opr__desc">
          When NIFTY opens with a significant gap from the previous day's range, a separate Gap &amp; Go strategy
          activates alongside the PDH/PDL strategy. It trades breakouts or rejections from the Opening Range (OR)
          of the first three 5-min candles. While Gap &amp; Go has an active trade or its day is done, PDH/PDL
          auto-trading is blocked.
        </p>

        <Sub>Phase 1 — Gap Detection (9:15 – 9:30 AM)</Sub>
        <Tbl
          cols={['Condition', 'Result', 'Notes']}
          rows={[
            ['LTP > PDH × 1.0025 AND never below PDH', 'Gap Up confirmed', '> 0.25% above PDH'],
            ['LTP < PDL × 0.9975 AND never above PDL', 'Gap Down confirmed', '> 0.25% below PDL'],
            ['Price dips below PDH (gap up) or rises above PDL (gap down) before threshold', 'No gap — FCE day', 'PDH/PDL was crossed intraday → not a true gap open'],
            ['Gap confirmed, then LTP returns within 0.1% of PDH/PDL during 9:15–9:30', 'Gap invalidated', 'Gap filled before 9:30 — OR not activated'],
          ]}
        />
        <Ex>PDH = 24,500. NIFTY opens at 24,565 (never below 24,500) → gap up confirmed at 24,562 (&gt; PDH × 1.0025 = 24,561). If NIFTY then falls to 24,525 (≤ PDH × 1.001 = 24,524.5) before 9:30 → gap invalidated.</Ex>

        <Sub>Phase 2 — Opening Range (at 9:30)</Sub>
        <p className="opr__desc">
          If the gap is still holding at 9:30 (LTP &gt; PDH × 1.001 for gap up, or LTP &lt; PDL × 0.999 for gap down),
          the OR is set from the first three 5-min candles (9:15, 9:20, 9:25). Requires all 3 candles to be present.
        </p>
        <Tbl
          cols={['Value', 'Definition']}
          rows={[
            ['OR High', 'Maximum candle high of the 9:15, 9:20, and 9:25 candles'],
            ['OR Low',  'Minimum candle low of the 9:15, 9:20, and 9:25 candles'],
          ]}
        />

        <Sub>Phase 3 — Entry Signals (after 9:30, until 3:30 PM)</Sub>
        <p className="opr__desc">
          First trade triggers on a 5-min candle close outside or rejecting from the OR. Reversals after an SL are immediate (no candle close needed).
        </p>
        <Tbl
          cols={['Signal', 'Trade', 'SL level']}
          rows={[
            ['Candle closes above OR High', 'BUY CE', 'OR High − 20'],
            ['Candle closes below OR Low', 'BUY PE', 'OR Low + 20'],
            ['Candle touches OR High (high ≥ OR High) but closes below', 'BUY PE (rejection)', 'OR High + 20'],
            ['Candle touches OR Low (low ≤ OR Low) but closes above', 'BUY CE (bounce)', 'OR Low − 20'],
          ]}
        />
        <Note>SL fires immediately on LTP crossing the SL level — same poll cycle, no candle close required.</Note>
        <Ex>OR High = 24,600. Candle at 9:35 closes at 24,615 → BUY CE. SL at 24,580 (OR High − 20). If NIFTY falls to 24,580 → SL triggered, reverse to BUY PE.</Ex>

        <Sub>Lock Profit</Sub>
        <p className="opr__desc">
          Once NIFTY moves 50+ pts from the entry spot, a trailing floor is set. The floor advances every 25 pts of additional peak move.
        </p>
        <Tbl
          cols={['Peak move from entry spot', 'Lock floor (pts from entry)', 'CE at 24,565 → trail at']}
          rows={[
            ['< 50 pts', 'None — SL only', '—'],
            ['50 – 74 pts', '25 pts', '24,590'],
            ['75 – 99 pts', '50 pts', '24,615'],
            ['100 – 124 pts', '75 pts', '24,640'],
            ['125 – 149 pts', '100 pts', '24,665'],
          ]}
        />
        <Ex>CE entered at 24,565. NIFTY peaks at 24,642 (+77 pts) → 75-pt milestone → lock floor at 24,565 + 50 = 24,615. NIFTY falls to 24,614 → exit (lock_profit).</Ex>

        <Sub>Day End &amp; Reversal Rules</Sub>
        <Tbl
          cols={['Event', 'Result']}
          rows={[
            ['Lock profit exit', 'Day done — no more Gap & Go trades'],
            ['SL hit (count < 4)', 'Immediate reversal (CE → PE or PE → CE) at current LTP'],
            ['4th SL hit', 'Day done — no more Gap & Go trades'],
            ['Manual close detected via Kite', 'Day done'],
          ]}
        />

        <Sub>Capital &amp; PDH/PDL Interaction</Sub>
        <ul>
          <li>Gap &amp; Go uses <strong>10% of available margin</strong>, rounded to the nearest ₹5,000 (min ₹5,000)</li>
          <li>Strike selection: ATM (0 OTM) for all Gap &amp; Go trades</li>
          <li>PDH/PDL auto-trading is blocked while Gap &amp; Go is <code>placing</code>, <code>pending_fill</code>, or <code>active</code></li>
          <li>PDH/PDL is also blocked when Gap &amp; Go day is done AND the gap was confirmed AND was <em>not</em> invalidated — if the gap was invalidated, PDH/PDL detection resumes normally</li>
        </ul>
        <Note>Gap &amp; Go runs independently in its own state. The live panel shows Gap &amp; Go status separately (gap side, OR levels, trade status, history).</Note>
      </Sec>

      {/* ── 13. FAQ ──────────────────────────────────────────────────────── */}
      <Sec id="faq" title="12. Frequently Asked Questions">

        <FaqItem q="Which candle timeframe triggers entries — 1-minute or 5-minute?">
          <p>All live entry modes use <strong>5-minute candle closes</strong>. This applies to PDH/PDL default mode, PDH/PDL live mode, Range Day, and Gap &amp; Go first-trade entries.</p>
          <p>The only exceptions where a candle close is <em>not</em> required:</p>
          <ul>
            <li><strong>FCE (9:15–9:20 AM)</strong> — fires on every LTP tick the moment price moves 5 pts from PDH/PDL</li>
            <li><strong>Reversal trades after SL</strong> — placed immediately at current LTP on the next poll after the SL poll</li>
            <li><strong>Live mode Day H/L wait</strong> — fires on LTP when price comes within ±5 pts of the Day High/Low</li>
          </ul>
        </FaqItem>

        <FaqItem q="If premium reaches 30% gain but the index has not moved 130 points, does the profit lock at 15%?">
          <p>No. At 30% peak premium the floor locks at <strong>20%</strong> (entry × 1.20) — there is no 15% tier in the lock ladder.</p>
          <Tbl
            cols={['Peak premium gain', 'Floor locked at']}
            rows={[
              ['< 20%',     'No lock'],
              ['20 – 29%',  '0% (breakeven)'],
              ['30 – 44%',  '20%'],
              ['45 – 59%',  '30%'],
            ]}
          />
          <p style={{ marginTop: 8 }}>The 130-point condition is for <strong>Index Lock</strong>, which is entirely separate. Index Lock only activates when <em>both</em> conditions are met simultaneously: NIFTY moves 130+ pts from entry <em>and</em> premium has peaked above 30%. If the index has not moved 130 pts, the % ladder applies unmodified with its standard milestones.</p>
        </FaqItem>

        <FaqItem q="Can I disable Index Lock manually after it auto-enables?">
          <p>Yes. The <strong>IDX LOCK</strong> button in the live trading panel toggles it. When Index Lock auto-enables the button shows "IDX LOCK ON" — clicking it immediately sets <code>indexLockEnabled = false</code>.</p>
          <p>One thing to be aware of: when Index Lock activates, it also sets <code>lockProfit = false</code> (the % ladder is disabled so index lock has sole control). Disabling Index Lock via the button does <em>not</em> automatically restore the % ladder. However, as long as the current premium is still ≥ 20% above entry, the % ladder re-engages on the very next poll — within about 1 second — so in practice it resumes almost instantly.</p>
        </FaqItem>

        <FaqItem q="What happens when both a Target Index and a Target Exit are set?">
          <p>The behaviour depends on the direction each value is classified as at the time you set it (compared to current NIFTY LTP):</p>
          <Tbl
            cols={['Combination', 'Lock profit / Index lock', 'SL', 'Exit trigger']}
            rows={[
              ['Both profit targets',           'Active (lock ladder still floors the trade)',  'Tightened to 15% premium loss',  'First target hit'],
              ['One protective + one profit',   'Suppressed entirely',                          'Suppressed entirely',            'First target hit (bracket order)'],
              ['Both protective',               'Suppressed entirely',                          'Suppressed entirely',            'First target hit'],
            ]}
          />
          <p style={{ marginTop: 8 }}>The protective flag is <strong>contagious</strong>: if even one of the two values is classified as protective, the entire lock and SL system shuts off. Setting a protective target alongside a profit target hoping the lock ladder would still guard the downside — it won't. The practical use case for a mixed pair is a bracket: set Target Index as the protective stop (adverse direction) and Target Exit as the take-profit (winning direction) — the trade then stays open until NIFTY reaches either level with no other automatic exits in between.</p>
        </FaqItem>

        <FaqItem q="What happens when I set a single target exit — how does it interact with profit lock?">
          <p>A single target is classified as either <strong>profit</strong> (winning direction) or <strong>protective</strong> (adverse direction) based on where NIFTY is at the moment you set it.</p>
          <Tbl
            cols={['Target direction', 'Lock profit / Index lock', 'SL', 'Effect']}
            rows={[
              ['Profit target\n(e.g. CE trade, target above current LTP)',      'Active — lock ladder still floors the trade',  'Tightened to 15% premium loss (overrides your SL type setting)',  'Trade rides toward your target; lock profit catches it if it reverses before hitting the level'],
              ['Protective target\n(e.g. CE trade, target below current LTP)',  'Suppressed entirely',                          'Suppressed entirely',                                             'Your target level is the sole exit — no other automatic exit fires until NIFTY hits it'],
            ]}
          />
          <p style={{ marginTop: 8 }}><strong>Profit target example:</strong> CE trade open, NIFTY at 24,520. You set Target Index = 24,600 (above LTP → profit). Lock profit remains active. If NIFTY rises to 24,580, peaks, and falls back — lock profit can still exit the trade at its floor before the target is hit. The target only fires if NIFTY actually reaches 24,600.</p>
          <p><strong>Protective target example:</strong> CE trade open, NIFTY at 24,520. You set Target Index = 24,480 (below LTP → protective). Lock profit, index lock, and SL are all suppressed. The trade stays open no matter how much premium drops — only NIFTY falling to 24,480 will close it. Use this when you want to override the automatic SL and define your own exit level.</p>
        </FaqItem>

        <FaqItem q="What happens to an open trade if the server goes down (laptop switched off)?">
          <p>The <strong>position in Kite stays open</strong> — Kite holds it until it is explicitly sold or squared off at 3:20 PM. What stops is the app's automatic protection:</p>
          <ul>
            <li>The polling loop halts — SL, lock profit, and index lock all stop firing</li>
            <li>The open trade is <strong>not saved</strong> to the day state file (state is only saved when a trade closes, not when it opens)</li>
            <li>During the downtime the position floats with no automatic protection whatsoever</li>
          </ul>
          <p><strong>When the server restarts</strong>, the day's counters (SL count, day P&amp;L, trade history) are restored from the saved file. The open trade is then picked up within seconds by the idle-sync: the server sees an open NIFTY position in Kite, starts tracking it, and resumes protection — but with a default SL of <strong>15% premium loss</strong> (since the original SL anchor is not in the saved file). The gap between crash and restart is unprotected.</p>
          <Note>Since trades are placed as MIS (intraday), Kite will auto-square off any position left open at 3:20 PM even if the server never comes back up.</Note>
        </FaqItem>

        <FaqItem q="A trade is open on the laptop. I open the same app on my mobile and set a target — does it work?">
          <p>Yes, <strong>immediately and correctly</strong>. There is only one server (running on the laptop). Your mobile browser and laptop browser are both just clients talking to the same server over the network. Setting a target on mobile sends a request to the server which updates the shared state — the polling loop on the server picks it up on the very next tick (~1 second).</p>
          <p>Both devices also read the same live state, so within about a second the laptop's UI will reflect the target you set from mobile. There is no concept of a "primary" device — whichever client sends a request last wins, so avoid making conflicting changes on both devices simultaneously.</p>
        </FaqItem>

        <FaqItem q="When does a Range Day trade get entered, and what levels act as the trigger?">
          <p>Entries are only allowed <strong>after 10:15 AM</strong>. The trigger is whichever of these four levels the index touches first on a 5-minute candle close after that time:</p>
          <ul>
            <li><strong>PDH</strong> — previous day's high</li>
            <li><strong>PDL</strong> — previous day's low</li>
            <li><strong>ORH</strong> — opening range high (highest point of the first three 5-min candles: 9:15, 9:20, 9:25)</li>
            <li><strong>ORL</strong> — opening range low (lowest point of those same candles)</li>
          </ul>
          <p><strong>Priority:</strong> PDH and PDL take precedence. If a candle touches PDH or PDL, the trade is taken there even if ORH/ORL was also spanned by the same candle.</p>
          <p><strong>Level lock:</strong> Once the first trade fires, the approach is locked for the rest of the range-day session:</p>
          <ul>
            <li>If ORH or ORL triggered the first trade → PDH/PDL are ignored for subsequent range-day re-entries.</li>
            <li>If PDH or PDL triggered the first trade → ORH/ORL are ignored for subsequent range-day re-entries.</li>
          </ul>
          <p>The direction rule is the same for all four levels: if the candle closes <em>above</em> the level → <strong>CE</strong> (breakout); if it closes <em>below</em> → <strong>PE</strong> (reversal). The SL is anchored to the trigger level ± 20 pts.</p>
          <Note>A range day is confirmed only when NIFTY stays inside the PDH/PDL band for the entire 9:15–10:15 window. If NIFTY breaches PDH or PDL at any point before 10:15, the day is not classified as a range day and this logic does not activate.</Note>
        </FaqItem>

        <FaqItem q="What is the maximum number of stop losses allowed per day on each day type?">
          <p>Each day type has its own SL budget. Once the limit is reached the bot stops placing new trades for the rest of the day.</p>
          <p><strong>PDH/PDL — Default Mode</strong></p>
          <ul>
            <li>At <strong>3 SLs</strong> → Day H/L mode activates (entry levels switch from PDH/PDL to intraday Day High/Low).</li>
            <li>At <strong>5 SLs total</strong> (PDH/PDL + Day H/L combined) → hard stop, no more trades for the day.</li>
          </ul>
          <p><strong>PDH/PDL — Live Mode</strong></p>
          <ul>
            <li><strong>Mode 2</strong> (default): <strong>4 SLs before 12:30 PM</strong> blocks pre-noon trading; <strong>4 SLs after 12:30 PM</strong> blocks post-noon trading. The two budgets are independent — morning can exhaust all 4, then afternoon gets a fresh 4.</li>
            <li><strong>Mode 3</strong>: <strong>6 SLs total</strong> across the full day (pre + post combined).</li>
            <li><strong>Mode 1</strong>: no fixed SL count — blocked by a capital loss % threshold instead.</li>
          </ul>
          <p><strong>Range Day</strong></p>
          <ul>
            <li><strong>2 SLs</strong> in the ORH/ORL/PDH/PDL entry phase → paused; switches to PDH/PDL resume phase.</li>
            <li>Resume phase: <strong>1 SL</strong> → one reversal trade is allowed; when that trade exits for any reason → day done.</li>
            <li>Also subject to the overall 5-SL hard cap from default mode.</li>
          </ul>
          <p><strong>Gap &amp; Go</strong></p>
          <ul>
            <li><strong>4 SLs</strong> → day done, no further trades.</li>
            <li>Any profit exit (lock profit or target hit) also ends the day immediately, regardless of how many SLs remain.</li>
          </ul>
        </FaqItem>

      </Sec>

      {/* ── 14. TARGET MODE ──────────────────────────────────────────────── */}
      <Sec id="targetmode" title="13. Target Mode">
        <p className="opr__desc">
          Target Mode is a capital-conservative auto-trading variant. It allocates only 30% of available margin per day,
          enforces a hard 2-SL limit per day, and exits once a fixed cumulative profit target is reached.
          Loss modes 1–3 are bypassed entirely; risk is controlled exclusively by the SL budget.
        </p>

        <Sub>Capital Allocation &amp; Lot Sizing</Sub>
        <Grid>
          <Card title="Non-Expiry Days" accent="blue">
            <ul>
              <li><strong>Target capital (tmCap)</strong> = <code>max(₹5,000, floor(total_margin × 0.30 / 5,000) × 5,000)</code></li>
              <li>Rounded <em>down</em> to the nearest ₹5,000; minimum ₹5,000</li>
              <li><strong>Lots</strong> = <code>round(tmCap / (entryPremium × lotSize))</code>, min 1 lot</li>
              <li><strong>initialCapital</strong> (profit-target denominator) = <code>tmCap</code>, locked on first trade of the day</li>
            </ul>
            <Ex>Total margin ₹1,00,000 → tmCap = ₹30,000. Entry premium ₹120, lot size 65 → lots = round(30,000 / 7,800) = <strong>4 lots</strong> (₹31,200 deployed).</Ex>
            <Ex>Total margin ₹5,00,000 → tmCap = ₹1,50,000. Premium ₹10 → lots = round(1,50,000 / 650) = <strong>231 lots</strong> — exceeds the 27-lot freeze limit → placed as 9 separate orders (see §3).</Ex>
          </Card>
          <Card title="Expiry Day (Tuesday)" accent="amber">
            <ul>
              <li>Lot sizing uses the <strong>same formula as non-expiry</strong>: <code>round(tmCap / (entryPremium × lotSize))</code>, min 1 lot</li>
              <li><strong>initialCapital</strong> = <code>tmCap</code> — same as non-expiry (profit target and lock ladder both reference tmCap)</li>
            </ul>
            <Ex>Expiry. tmCap ₹30,000, entry premium ₹60, lot size 65 → lots = round(30,000 / 3,900) = <strong>8 lots</strong>, initialCapital = <strong>₹30,000</strong>.</Ex>
          </Card>
        </Grid>

        <Sub>Entry Rules</Sub>
        <Tbl
          cols={['Window', 'Level type', 'Trigger']}
          rows={[
            ['9:15 AM – 10:15 AM', 'PDH / PDL / extra high or low / nearest older level', 'NIFTY must physically touch the level first, then break the ±0.11% zone'],
            ['After 10:15 AM', 'Day High / Day Low', 'NIFTY enters the ±0.11% zone — no prior level touch required'],
          ]}
        />
        <Note>Direction is determined by the zone breakout side: break above zone → CE; break below zone → PE.</Note>

        <Sub>Stop Loss Rules</Sub>
        <Tbl
          cols={['Day type', 'SL type', 'Formula (CE)', 'Formula (PE)']}
          rows={[
            ['Expiry', 'Index SL', 'entrySpot − floor(entrySpot × 0.0012)', 'entrySpot + floor(entrySpot × 0.0012)'],
            ['Non-expiry', 'Index SL', 'max(anchor − 25, entrySpot − 45)', 'min(anchor + 25, entrySpot + 45)'],
          ]}
        />
        <Note>SL anchor = first PDH/PDL level touched on the day.</Note>

        <Sub>SL Budget (Hard Limits)</Sub>
        <p className="opr__desc">Maximum 2 SLs per day for both expiry and non-expiry. After 2 SL exits → day ends.</p>
        <Grid>
          <Card title="Non-Expiry Days (2-SL budget)" accent="blue">
            <ul>
              <li>After 1 SL → 2nd trade begins as the <strong>final trade</strong> with progressive loss-lock rules (see below)</li>
              <li>After 2 SLs → day ends</li>
              <li><strong>No DayHL provision</strong>: the Day H/L mechanism is fully disabled in target mode</li>
            </ul>
            <Ex>SL at 10:30 (SL 1) → 2nd trade (final trade). If that also SLs → day done.</Ex>
          </Card>
          <Card title="Expiry Day (2-SL budget)" accent="amber">
            <ul>
              <li>All SLs share a <strong>2-SL budget</strong> — same as non-expiry</li>
              <li>After 2 SLs → day ends</li>
            </ul>
            <Ex>Expiry. SL hit at 9:35 (SL 1) → reversal trade. If that also SLs (SL 2) → day done.</Ex>
          </Card>
        </Grid>

        <Sub>SL Rules by Day Type</Sub>
        <Grid>
          <Card title="Expiry Day — 15% Premium Drop, No Index SL" accent="red">
            <ul>
              <li>Applies to <strong>every trade</strong> on expiry (1-SL budget means all trades are final)</li>
              <li>Index SL is <strong>suppressed entirely</strong> — premium drop is the only loss-side exit on expiry</li>
              <li>Trigger: <code>(entryPremium − currentPremium) / entryPremium ≥ 0.15</code></li>
              <li>Closes at entry premium × 0.85; counts as the 1 SL → day ends</li>
              <li>Reason label: <code>emergency_sl_expiry</code></li>
            </ul>
            <Ex>Expiry. Entry ₹80 → SL fires when premium reaches ₹68 (15% drop). No NIFTY index level triggers an exit — only premium drop matters.</Ex>
          </Card>
          <Card title="Non-Expiry — All Trades (same rule, no premium cap)" accent="blue">
            <ul>
              <li>Both the first trade and the reversal trade use the <strong>same index SL formula</strong></li>
              <li>CE: <code>max(anchor − 25, entrySpot − 45)</code></li>
              <li>PE: <code>min(anchor + 25, entrySpot + 45)</code></li>
              <li>No premium percentage cap — only the index level matters</li>
              <li>After 2 SL exits → day ends (SL budget exhausted)</li>
            </ul>
            <Ex>CE entry at NIFTY 24,510, anchor PDH 24,500. SL = max(24,475, 24,465) = 24,475. If index falls to 24,475 → SL exits. Same formula applies if this is the 1st or 2nd trade.</Ex>
          </Card>
        </Grid>

        <Sub>Final-Trade Loss Lock (Non-Expiry, 3rd Normal Trade)</Sub>
        <p className="opr__desc">
          When the 3rd normal-phase trade begins (after 2 SLs), the standard index SL is active as usual.
          Once the trade goes in the desired direction and the cumulative loss starts recovering, a progressive
          floor mechanism replaces the SL entirely — the standard index SL is suppressed once the first
          milestone is crossed. Exit reason: <code>tm_loss_lock</code>; day ends as <code>disabled_loss</code>.
        </p>
        <Tbl
          cols={['Milestone', 'Condition', 'Floor locked at', 'Exit triggers when']}
          rows={[
            ['Half-loss recovery', 'Cumulative loss reduces to ½ of the 2nd SL loss %', '2nd SL cumulative loss % (index SL suppressed from here)', 'Cumulative P&L drops back to the 2nd SL loss level'],
            ['Zero recovery', 'Cumulative loss reaches 0%', '10% loss (tighter than half-lock)', 'Cumulative P&L drops to −10% of initialCapital'],
          ]}
        />
        <Ex>
          initialCapital ₹30,000. SL 1: −₹4,000 (cumulative −13%). SL 2: −₹3,500 (cumulative −25%).
          Final trade goes in desired direction. At cumulative −12.5% (half of 25%): <strong>index SL suppressed, floor locked at −25%</strong>.
          Trade continues improving. At cumulative 0%: <strong>floor upgrades to −10%</strong> (₹3,000 max loss from here).
          If cumulative P&L then falls to −₹3,000 (−10%) → exit with <code>tm_loss_lock</code>, day ends.
          If cumulative P&L reaches +₹3,000 (+10%) first → exit with <code>tm_target</code>, day ends.
        </Ex>
        <Note>
          The floor only upgrades (tightens) — it never loosens. Reaching 0% upgrades the floor to −10% only
          if −10% is tighter than the current floor (i.e., the 2nd SL loss was &gt; 10%); otherwise the existing
          floor is kept. The standard SL is replaced from the moment the half-lock arms; if the trade reverses
          before that milestone, the standard index SL still applies and a 3rd SL ends the day normally.
        </Note>

        <Sub>Profit Target (Day Exit)</Sub>
        <Tbl
          cols={['Day type', 'Target', 'Formula', '₹30,000 capital example']}
          rows={[
            ['Non-expiry', '10% of initialCapital', 'cumulative P&L ≥ initialCapital × 0.10', '₹3,000 profit → day done'],
            ['Expiry', '17% of initialCapital', 'cumulative P&L ≥ initialCapital × 0.17', '₹5,100 profit → day done'],
          ]}
        />
        <p className="opr__desc">
          Cumulative P&L = all closed trade P&L this day + live unrealised P&L of the current open trade.
          Once the threshold is crossed on any tick, the trade is exited with reason <code>tm_target</code> and status becomes <code>disabled_profit</code>.
        </p>
        <Ex>Non-expiry. initialCapital = ₹30,000. Trade 1 SL: −₹900. Trade 2 profits. When (−₹900 + live unrealised) ≥ ₹3,000 → ₹3,900 unrealised needed → exit at target.</Ex>

        <Sub>Lock Profit — Cumulative P&L Ladder</Sub>
        <p className="opr__desc">
          In target mode, lock profit is based on the <strong>cumulative daily P&L %</strong> relative to initialCapital —
          not on the individual trade's premium gain. The floor is a fraction of initialCapital:
          if cumulative P&L drops to the floor level, the current trade is closed.
        </p>
        <Tbl
          cols={['Peak cumulative P&L %', 'Protected floor', 'Cumulative P&L must stay above — ₹30,000 capital']}
          rows={[
            ['< 20%',      'None — SL / emergency SL only',  '—'],
            ['20% – 29%',  'Breakeven (0%)',                  'P&L ≥ ₹0'],
            ['30% – 44%',  '20% of initialCapital',           'P&L ≥ ₹6,000'],
            ['45% – 59%',  '30% of initialCapital',           'P&L ≥ ₹9,000'],
            ['60% – 74%',  '45% of initialCapital',           'P&L ≥ ₹13,500'],
            ['75% – 89%',  '60% of initialCapital',           'P&L ≥ ₹18,000'],
            ['90% – 104%', '75% of initialCapital',           'P&L ≥ ₹22,500'],
            ['105% +',     '90% of initialCapital',           'P&L ≥ ₹27,000'],
          ]}
        />
        <Ex>
          initialCapital ₹30,000. Trade 1 profit ₹5,000 (16.7% cumul). Trade 2 opens — cumulative peaks at ₹10,000 (33.3%) →
          floor arms at 20% = ₹6,000. If live P&L then causes cumulative to drop to ₹5,999 → exit (<code>lock_profit</code>).
        </Ex>
        <Note>The floor advances only upward — it never moves down when cumulative P&L falls.</Note>

        <Sub>Index Lock &amp; Trail SL</Sub>
        <p className="opr__desc">
          These work identically to standard mode on non-expiry days (§5 Index Lock, §6 Trail SL). Both are disabled on expiry day.
        </p>
        <Tbl
          cols={['Feature', 'Non-expiry', 'Expiry']}
          rows={[
            ['Index Lock', 'Active — peakMove ≥ 130 pts → floor = 90 + ⌊(peak−100)/15⌋ × 10 pts', 'Disabled'],
            ['Trail SL (live mode)', 'Active — 100/150/200 pt milestones → 50/75/120 pt locks', 'Disabled'],
          ]}
        />

        <Sub>Day End Conditions</Sub>
        <Tbl
          cols={['Condition', 'Status', 'What happened']}
          rows={[
            ['Cumulative P&L ≥ 10% of initialCapital (non-expiry)', 'disabled_profit', 'Profit target hit — no more trades'],
            ['Cumulative P&L ≥ 17% of initialCapital (expiry)', 'disabled_profit', 'Profit target hit — no more trades'],
            ['3rd index SL exits (non-expiry)', 'disabled_loss', 'SL budget exhausted'],
            ['tm_loss_lock fires (non-expiry final trade)', 'disabled_loss', 'Loss lock floor hit on final trade'],
            ['1st index or premium SL exits (expiry)', 'disabled_loss', 'SL budget exhausted'],
            ['emergency_sl_expiry fires (expiry)', 'disabled_loss', '15% premium drop — no index SL on expiry'],
          ]}
        />
        <Note>Target mode completely bypasses Loss Modes 1/2/3 — <code>pdhlLossModeHit</code> always returns false. The capital % cap and the 4/6-SL mode counts do not apply. Risk is governed entirely by the SL budget (2 non-expiry / 1 expiry) and the SL rules above.</Note>

        <Sub>Comparison: Target Mode vs Default Mode</Sub>
        <Tbl
          cols={['Rule', 'Default Mode', 'Target Mode']}
          rows={[
            ['Capital per trade', 'User-selected amount', '30% of margin (tmCap), ₹5k min'],
            ['Expiry lots', 'Calculated from capital', 'Same as non-expiry (round from tmCap)'],
            ['SL budget (non-expiry)', '5 SLs (3 → Day H/L, 5 → stop)', '2 SLs (no Day H/L provision; 2nd = final trade with loss-lock)'],
            ['SL budget (expiry)', '5 SLs shared', '2 SLs'],
            ['FCE', 'User toggle', 'Removed'],
            ['Profit target / day done', '15% of initialCapital', '10% (non-expiry) or 17% (expiry) of initialCapital'],
            ['Lock profit basis', 'Per-trade premium % gain', 'Cumulative daily P&L % of initialCapital'],
            ['Expiry SL', 'Index SL active', '15% premium drop from entry; index SL suppressed'],
            ['Non-expiry SL (all trades)', 'Index SL', 'Same index SL formula max(anchor−25, entry−45) — no premium cap'],
            ['Day H/L provision', 'At 3rd SL', 'Disabled'],
            ['Loss modes (1/2/3)', 'Active', 'Bypassed — not applicable'],
            ['Gap day entry levels', 'PDH / PDL (blocked by Gap & Go)', '15m High / 15m Low — after Gap & Go finishes'],
            ['Range day entry levels', 'PDH → PDL → ORH → ORL (priority chain)', 'All four watched simultaneously — closest to candle close wins if multiple are spanned'],
          ]}
        />

        <Sub>Gap Day Behaviour (Target Mode)</Sub>
        <p className="opr__desc">
          On a confirmed gap-up or gap-down day, Gap &amp; Go takes priority. Once Gap &amp; Go finishes its trading
          (<code>dayDone</code>), target mode activates using the <strong>first-15-minute High and Low</strong>
          as entry levels instead of PDH / PDL.
        </p>

        <Sub>Level Derivation</Sub>
        <Tbl
          cols={['Level', 'Definition', 'Example — gap up, 9:15 candle H=24,650, 9:20 H=24,680, 9:25 H=24,660']}
          rows={[
            ['15m High (orHigh)', 'Max of the highs of the 9:15, 9:20, and 9:25 five-minute candles', '24,680'],
            ['15m Low (orLow)',   'Min of the lows of the 9:15, 9:20, and 9:25 five-minute candles', '24,580'],
          ]}
        />
        <Note>These are the same Opening Range levels that Gap &amp; Go uses internally. They are finalised at 9:30 and cannot be revised once set.</Note>

        <Sub>Touch &amp; Entry Rules</Sub>
        <Tbl
          cols={['Condition', 'Trade', 'SL anchor']}
          rows={[
            ['5-min candle spans 15m High (high ≥ orHigh AND low ≤ orHigh), candle closes ≥ orHigh', 'BUY CE — breakout', 'orHigh'],
            ['5-min candle spans 15m High, candle closes < orHigh', 'BUY PE — rejection', 'orHigh'],
            ['5-min candle spans 15m Low (low ≤ orLow AND high ≥ orLow), candle closes ≤ orLow', 'BUY PE — breakdown', 'orLow'],
            ['5-min candle spans 15m Low, candle closes > orLow', 'BUY CE — bounce', 'orLow'],
            ['Candle spans both levels simultaneously', 'Pick the level the close is nearer to; apply that level\'s rule', 'The nearer level'],
          ]}
        />
        <Ex>Gap up. orHigh = 24,680. After Gap &amp; Go finishes, 11:05 candle: high = 24,692, low = 24,668, close = 24,688 → spans orHigh, close above → <strong>BUY CE at 24,688, SL anchor = 24,680</strong>.</Ex>
        <Note>FCE is silenced on gap days — price opens outside PDH/PDL so the approach-from-other-side guard is never satisfied during 9:15–9:20. The first eligible entry is a candle-close after Gap &amp; Go finishes.</Note>

        <Sub>Level Lock</Sub>
        <p className="opr__desc">
          Identical to the PDH/PDL rule: once the first trade fires from one level (15m High or 15m Low), all
          subsequent re-entries that day watch only that level. The other level is ignored.
        </p>
        <Ex>First trade triggered by 15m High → all reversals and re-entries anchor to 15m High for the rest of the day. 15m Low is not checked again.</Ex>

        <Sub>All Other Rules — Unchanged</Sub>
        <p className="opr__desc">
          Capital (30% tmCap), lot sizing, SL budget (2 non-expiry / 1 expiry), profit targets (10% / 20%),
          lock profit ladder, emergency SLs, and reversal logic are identical to a normal target mode day.
          The only difference is the base level used for touch detection.
        </p>

        <Sub>Gap Day Summary</Sub>
        <Tbl
          cols={['Phase', 'Time', 'What target mode does']}
          rows={[
            ['Gap detection', '9:15 – 9:30', 'Idle — FCE approach-guard prevents any trades'],
            ['Gap &amp; Go active', '9:30 until dayDone', 'Idle — waiting for Gap &amp; Go to finish'],
            ['Gap &amp; Go done', 'dayDone onwards', 'Watches 15m High / Low for candle-close entry'],
            ['Gap invalidated before 9:30', 'Resumes from invalidation', 'FCE and normal PDH/PDL detection restart as a regular day'],
          ]}
        />

        <Sub>Gap Day Simulation (Two-Phase)</Sub>
        <p className="opr__desc">
          When target mode is on and the day is classified as a gap day, the simulation runs
          <strong> two independent phases</strong> using <code>optSimDayGapGoTargetMode</code>:
        </p>
        <Tbl
          cols={['Phase', 'Function', 'Capital used', 'What it does']}
          rows={[
            ['1 — Gap & Go', 'optSimDayGapGo', '10% of user capital (unchanged)', 'Runs Gap & Go on OR levels (9:30 onwards) with a reduced SL budget — 2 SLs non-expiry, 1 SL expiry. Exits after the budget is used or lock-profit triggers, freeing time for TM.'],
            ['2 — Target mode ORH/ORL', 'optSimDayGapGoTargetMode', '30% of margin (tmCap)', 'Starts from the first candle after Gap & Go\'s last exit. Watches orHigh / orLow for candle-close entries using all target mode rules.'],
          ]}
        />
        <Note>The Gap &amp; Go in Phase 1 uses a reduced SL budget (2 non-expiry / 1 expiry — same as TM) to ensure it exits early enough for TM to run. The displayed GapGo column in the analysis always shows the full 4-SL standalone result; Phase 1 here is an internal capped version.</Note>

        <Sub>How Results Are Reported</Sub>
        <Tbl
          cols={['Field in results', 'What it contains', 'Notes']}
          rows={[
            ['gapGo.pnl', 'Gap & Go P&L only', 'Always reported separately regardless of target mode'],
            ['live.pnl', 'Target mode ORH/ORL P&L only', 'Only the TM contribution after Gap & Go finishes — does NOT include gapGo.pnl'],
            ['live.n', 'Number of TM trades fired', '0 if no ORH/ORL touch was found in the remaining candles'],
          ]}
        />
        <Ex>Gap day. Gap &amp; Go exits its last trade at 11:30. Target mode then watches ORH/ORL from 11:35 onwards. At 13:05 a candle spans orHigh → CE entry. Profit target hit at 13:40. <strong>gapGo.pnl</strong> = Gap &amp; Go result (e.g. +₹4,200). <strong>live.pnl</strong> = TM result (e.g. +₹3,000). Shown as separate columns in the analysis.</Ex>

        <Sub>Edge Cases</Sub>
        <Tbl
          cols={['Scenario', 'Result']}
          rows={[
            ['Gap & Go uses both SLs on a lock-profit exit before EOD', 'TM starts from next candle after lock-profit exit'],
            ['Gap & Go has no entry at all (ORH/ORL never touched during 9:30 phase)', 'TM starts from 9:30 — watches full post-OR session'],
            ['Gap & Go still running to EOD (lock-profit not hit, only 1 SL used + open reversal)', 'Rare with 2-SL cap. If the reversal trade stays open to EOD, live.n = 0'],
            ['Gap invalidated before 9:30', 'Treated as a normal PDH/PDL target mode day — optSimDayTargetMode used instead'],
          ]}
        />

        <Sub>Range Day Behaviour (Target Mode)</Sub>
        <p className="opr__desc">
          When a Range Day is confirmed at 10:15, target mode activates using <strong>four levels simultaneously</strong>:
          PDH, PDL, Opening Range High (ORH), and Opening Range Low (ORL).
          All entry, SL, and exit rules are identical to a normal target mode day — only the level set is different.
        </p>

        <Sub>Level Derivation</Sub>
        <Tbl
          cols={['Level', 'Definition', 'Notes']}
          rows={[
            ['PDH', 'Previous day\'s high', 'Fixed before market open'],
            ['PDL', 'Previous day\'s low', 'Fixed before market open'],
            ['ORH (Opening Range High)', 'Max of the highs of the 9:15, 9:20, and 9:25 five-minute candles', 'Same formula as Gap & Go — finalised at 9:30'],
            ['ORL (Opening Range Low)',  'Min of the lows of the 9:15, 9:20, and 9:25 five-minute candles', 'Same formula as Gap & Go — finalised at 9:30'],
          ]}
        />
        <Note>On a range day, ORH/ORL are always narrower than PDH/PDL because the index stayed inside PDH/PDL all morning. ORH ≤ PDH and ORL ≥ PDL.</Note>

        <Sub>Touch &amp; Entry Rules</Sub>
        <p className="opr__desc">
          After 10:15 AM, every incoming 5-min candle close is checked against all four levels. The candle must
          <em>span</em> a level (high ≥ level AND low ≤ level). If more than one level is spanned, the one
          whose price is <strong>closest to the candle close</strong> is used.
        </p>
        <Tbl
          cols={['Scenario', 'Trade taken', 'SL anchor']}
          rows={[
            ['Candle spans only PDH — close ≥ PDH', 'BUY CE (breakout)', 'PDH'],
            ['Candle spans only PDH — close < PDH', 'BUY PE (rejection)', 'PDH'],
            ['Candle spans only PDL — close ≤ PDL', 'BUY PE (breakdown)', 'PDL'],
            ['Candle spans only PDL — close > PDL', 'BUY CE (bounce)', 'PDL'],
            ['Candle spans only ORH — close ≥ ORH', 'BUY CE (breakout)', 'ORH'],
            ['Candle spans only ORH — close < ORH', 'BUY PE (rejection)', 'ORH'],
            ['Candle spans only ORL — close ≤ ORL', 'BUY PE (breakdown)', 'ORL'],
            ['Candle spans only ORL — close > ORL', 'BUY CE (bounce)', 'ORL'],
            ['Candle spans multiple levels', 'Pick the level closest to candle close; apply that level\'s CE/PE rule', 'The closest level'],
          ]}
        />
        <Ex>Range day confirmed. ORH = 24,480, PDH = 24,560. 10:30 candle: high = 24,575, low = 24,462, close = 24,490. Spans both ORH (24,480) and PDH (24,560). |close − ORH| = 10, |close − PDH| = 70 → <strong>ORH is closer → entry from ORH. Close 24,490 &gt; ORH 24,480 → BUY CE. SL anchor = 24,480.</strong></Ex>

        <Sub>Stop Loss</Sub>
        <p className="opr__desc">
          Identical to the target mode SL formula used on normal PDH/PDL days:
        </p>
        <Tbl
          cols={['Trade type', 'SL formula (CE)', 'SL formula (PE)']}
          rows={[
            ['First trade', 'max(anchor − 25, entrySpot − 45)', 'min(anchor + 25, entrySpot + 45)'],
            ['Reversal after SL', 'max(prevAnchor − 25, newEntry − 45)', 'min(prevAnchor + 25, newEntry + 45)'],
          ]}
        />

        <Sub>Level Lock</Sub>
        <p className="opr__desc">
          Once the first trade fires from any of the four levels, that level becomes the <strong>locked level</strong>
          for the rest of the day. Only candles spanning that specific level trigger subsequent entries or reversals.
          The other three levels are ignored after the first trade.
        </p>
        <Ex>First trade fires from ORH. All subsequent re-entries and reversals watch only ORH. PDH, PDL, and ORL are no longer checked.</Ex>

        <Sub>FCE on Range Days</Sub>
        <Note>FCE does not fire on range days. FCE requires the index to touch PDH or PDL during 9:15–9:20, but on a range day the index stays inside PDH/PDL all morning — so the approach-from-other-side guard is never satisfied. The first eligible entry is a candle-close after 10:15.</Note>

        <Sub>All Other Rules — Unchanged</Sub>
        <p className="opr__desc">
          Capital (30% tmCap), lot sizing (round not floor), SL budget (2 non-expiry / 1 expiry),
          profit targets (10% / 17% of tmCap), lock profit cumulative ladder, emergency SLs,
          and reversal logic are identical to any other target mode day.
        </p>

        <Sub>Range Day Phase Summary</Sub>
        <Tbl
          cols={['Phase', 'Time', 'What target mode does']}
          rows={[
            ['Detection', '9:15 – 10:14', 'Monitors LTP — if LTP breaches PDH or PDL, Range Day is cancelled and normal target mode takes over'],
            ['ORH/ORL fixed', '9:30', 'Opening Range High and Low locked in from the first three 5-min candles'],
            ['Confirmation', '10:15', 'Range Day confirmed — four-level watch begins immediately'],
            ['Trading', '10:15 onwards', 'Candle-close entries from PDH / PDL / ORH / ORL; closest-to-close wins if multiple spanned'],
            ['Level lock set', 'After first trade', 'Only the level that triggered the first trade is watched for the rest of the day'],
            ['Day done', 'Target or SL budget hit', 'Same as all other target mode day types'],
          ]}
        />
      </Sec>

    </div>
  )
}
