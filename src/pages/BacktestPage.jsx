import { useState } from 'react'
import './BacktestPage.css'

// ── Helpers ───────────────────────────────────────────────────────────
const todayIST = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)

const fmtRs = n =>
  `${n >= 0 ? '+' : '-'}₹${Math.abs(Math.round(n)).toLocaleString('en-IN')}`

const fmtPct = n => `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`

const fmtNum = n => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function exitMeta(reason) {
  if (reason === 'Stop Loss')    return { cls: 'sl',     label: 'Stop Loss',    icon: '✕' }
  if (reason === 'Target (10%)') return { cls: 'target', label: 'Target 10%',   icon: '✓' }
  if (reason === 'Market Close') return { cls: 'close',  label: 'Market Close', icon: '⏹' }
  if (reason?.startsWith('Level')) return { cls: 'sr',   label: reason,         icon: '◉' }
  return { cls: 'close', label: reason, icon: '—' }
}

// ── Main page ─────────────────────────────────────────────────────────
export default function BacktestPage() {
  const [date,    setDate]    = useState(todayIST)
  const [funds,   setFunds]   = useState('100000')
  const [levels,  setLevels]  = useState([
    { id: 1, value: '', type: 'support' },
    { id: 2, value: '', type: 'resistance' },
  ])
  const [result,  setResult]  = useState(null)
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState(null)

  const addLevel    = () => setLevels(l => [...l, { id: Date.now(), value: '', type: 'support' }])
  const removeLevel = id => setLevels(l => l.filter(x => x.id !== id))
  const updateLevel = (id, field, val) =>
    setLevels(l => l.map(x => x.id === id ? { ...x, [field]: val } : x))

  const analyze = async () => {
    const valid = levels.filter(l => l.value !== '' && !isNaN(parseFloat(l.value)) && parseFloat(l.value) > 0)
    if (!valid.length) { setError('Add at least one valid level'); return }
    if (!date)         { setError('Select a date'); return }

    setLoading(true); setError(null); setResult(null)
    try {
      const lp = valid.map(l => `${l.value}:${l.type}`).join(',')
      const r  = await fetch(`/api/backtest/nifty?date=${date}&levels=${lp}&funds=${funds || 100000}`)
      const d  = await r.json()
      if (d.error) { setError(d.error) } else { setResult(d) }
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const handleKey = e => { if (e.key === 'Enter') analyze() }

  return (
    <div className="bt">

      {/* ── Left: inputs ─────────────────────────────────────── */}
      <div className="bt__panel">
        <div className="bt__panel-title">S/R Backtest</div>

        <div className="bt__field">
          <label className="bt__label">Date</label>
          <input
            type="date"
            className="bt__input"
            value={date}
            max={todayIST()}
            onChange={e => setDate(e.target.value)}
          />
        </div>

        <div className="bt__field">
          <label className="bt__label">Fund (₹)</label>
          <input
            type="number"
            className="bt__input"
            placeholder="100000"
            value={funds}
            onChange={e => setFunds(e.target.value)}
            onKeyDown={handleKey}
          />
        </div>

        <div className="bt__field">
          <div className="bt__label-row">
            <label className="bt__label">S/R Levels</label>
            <button className="bt__add-btn" onClick={addLevel}>+ Add</button>
          </div>
          {levels.map(lvl => (
            <div key={lvl.id} className="bt__lvl-row">
              <input
                type="number"
                className="bt__input bt__input--lvl"
                placeholder="Level"
                value={lvl.value}
                onChange={e => updateLevel(lvl.id, 'value', e.target.value)}
                onKeyDown={handleKey}
              />
              <button
                className={`bt__type-btn bt__type-btn--${lvl.type}`}
                onClick={() => updateLevel(lvl.id, 'type', lvl.type === 'support' ? 'resistance' : 'support')}
              >
                {lvl.type === 'support' ? 'SUP' : 'RES'}
              </button>
              {levels.length > 1 && (
                <button className="bt__rm-btn" onClick={() => removeLevel(lvl.id)}>✕</button>
              )}
            </div>
          ))}
        </div>

        <button className="bt__analyze-btn" onClick={analyze} disabled={loading}>
          {loading ? <><span className="bt__spinner" /> Analyzing…</> : 'Analyze'}
        </button>

        {error && <div className="bt__error">{error}</div>}

        <div className="bt__assumptions">
          <div className="bt__assumptions-title">Assumptions</div>
          <div>Option price ≈ 0.6% of NIFTY</div>
          <div>SL = 96% of entry premium</div>
          <div>Target = 110% of entry premium</div>
          <div>Delta ≈ 0.35 · Lot size 25</div>
          <div>Max 3 trades/day · Max 3 SL hits/day</div>
          <div>Lots = fund ÷ (premium × 25)</div>
        </div>
      </div>

      {/* ── Right: results ───────────────────────────────────── */}
      <div className="bt__results">
        {!result && !loading && (
          <div className="bt__empty">
            Enter a date, fund, and S/R levels, then click Analyze.
          </div>
        )}

        {result && (
          <>
            <div className="bt__result-bar">
              <span className="bt__result-date">NIFTY · {result.date}</span>
              <span className="bt__result-meta">
                {result.candles.length} candles ·{' '}
                {result.levels.map(l => `${l.value} ${l.type.toUpperCase()}`).join(' · ')}
              </span>
            </div>

            <div className="bt__scenarios">
              <ScenarioCard
                title="Scenario A — Correct Direction"
                desc="Support touch → BUY CE · Resistance touch → BUY PE"
                data={result.scenarioA}
                funds={parseFloat(funds) || 100000}
              />
              <ScenarioCard
                title="Scenario B — Wrong Direction First"
                desc="Support touch → BUY PE first · SL hit → reverse to CE (vice-versa for resistance)"
                data={result.scenarioB}
                funds={parseFloat(funds) || 100000}
              />
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// ── Scenario card ─────────────────────────────────────────────────────
function ScenarioCard({ title, desc, data, funds }) {
  const pos = data.totalPnlRs >= 0
  const pct = funds > 0 ? (data.totalPnlRs / funds * 100).toFixed(1) : '0.0'

  return (
    <div className="bt__scenario">
      {/* Header */}
      <div className="bt__sc-hd">
        <div className="bt__sc-hd-left">
          <div className="bt__sc-title">{title}</div>
          <div className="bt__sc-desc">{desc}</div>
        </div>
        <div className="bt__sc-summary">
          <span className={`bt__sc-pnl ${pos ? 'bt__pos' : 'bt__neg'}`}>
            {fmtRs(data.totalPnlRs)}
          </span>
          <span className={`bt__sc-pct ${pos ? 'bt__pos' : 'bt__neg'}`}>
            {pos ? '+' : ''}{pct}% of fund
          </span>
          <span className={`bt__sc-sl ${data.totalTrades >= 3 ? 'bt__sc-sl--max' : ''}`}>
            {data.totalTrades} / 3 trades
          </span>
          <span className={`bt__sc-sl ${data.totalSlHits >= 3 ? 'bt__sc-sl--max' : ''}`}>
            {data.totalSlHits} / 3 SL
          </span>
        </div>
      </div>

      {/* No trades */}
      {data.trades.length === 0 && (
        <div className="bt__no-trades">
          No level touches detected on this date.
        </div>
      )}

      {/* Trade cards */}
      {data.trades.map((t, i) => <TradeCard key={i} trade={t} idx={i} />)}
    </div>
  )
}

// ── Trade card ────────────────────────────────────────────────────────
function TradeCard({ trade: t, idx }) {
  const meta   = exitMeta(t.exitReason)
  const pos    = t.pnlRs >= 0
  const isDirCe = t.dir === 'CE'

  return (
    <div className={`bt__trade bt__trade--${t.isSlHit ? 'sl' : pos ? 'win' : 'loss'} ${t.isReverse ? 'bt__trade--reverse' : ''}`}>

      {/* Trade header row */}
      <div className="bt__tr-hd">
        <span className="bt__tr-idx">
          {t.isReverse ? '↩ Reversed' : `#${idx + 1}`}
        </span>

        <span className={`bt__tr-dir bt__tr-dir--${t.dir.toLowerCase()}`}>
          {isDirCe ? '▲ CE' : '▼ PE'}
        </span>

        <span className={`bt__tr-strike bt__tr-strike--${t.dir.toLowerCase()}`}>
          {t.strike} {t.dir}
        </span>

        <span className={`bt__tr-exit bt__tr-exit--${meta.cls}`}>
          {meta.icon} {meta.label}
        </span>

        <span className={`bt__tr-pnl ${pos ? 'bt__pos' : 'bt__neg'}`}>
          {fmtRs(t.pnlRs)}
          <span className="bt__tr-pnl-pct"> ({fmtPct(t.pnlPct)})</span>
        </span>
      </div>

      {/* 4-cell detail grid */}
      <div className="bt__tr-grid">
        <Cell label="Touch" val={`${t.touchTime} · NIFTY ${t.touchNifty?.toFixed(0)}`}
              sub={`${t.levelType?.toUpperCase()} @ ${fmtNum(t.levelVal)}`} />
        <Cell label="Entry" val={`${t.entryTime} · NIFTY ${t.entryNifty?.toFixed(0)}`}
              sub={`Opt ≈ ₹${t.entryOpt?.toFixed(1)} · ${t.numLots} lot${t.numLots !== 1 ? 's' : ''}`} />
        <Cell label="SL / Target"
              val={<>SL ₹{t.slOpt?.toFixed(1)} <span className="bt__cell-sep">/</span> TP ₹{t.tpOpt?.toFixed(1)}</>}
              sub={`In NIFTY: SL ${Math.abs(t.entryNifty - (t.entryNifty + (t.slOpt - t.entryOpt) / 0.35)).toFixed(0)} pts · TP ${Math.abs((t.tpOpt - t.entryOpt) / 0.35).toFixed(0)} pts`} />
        <Cell label="Exit" val={`${t.exitTime} · NIFTY ${t.exitNifty?.toFixed(0)}`}
              sub={`Opt ≈ ₹${t.exitOpt?.toFixed(1)} · ${fmtRs(t.pnlRs)}`}
              valCls={pos ? 'bt__pos' : 'bt__neg'} />
      </div>
    </div>
  )
}

function Cell({ label, val, sub, valCls }) {
  return (
    <div className="bt__cell">
      <span className="bt__cell-lbl">{label}</span>
      <span className={`bt__cell-val ${valCls || ''}`}>{val}</span>
      {sub && <span className="bt__cell-sub">{sub}</span>}
    </div>
  )
}
