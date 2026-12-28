import {minimumMargin} from '../../strategies/lotSizing.js'
import OptionsPnLRules from './OptionsPnLRules'
import {registry,f7,isF7} from '../../strategies/targetRegistry.js'
const strategyName=id=>registry.find(r=>r.strategy===id)?.name??id
import { createPortal } from 'react-dom'
import { useState, useRef, useEffect, useMemo } from 'react'
import { createChart, ColorType, LineStyle } from 'lightweight-charts'
import './Analysis.css'
import {tradePnl,summary,formatResult} from '../tradePnl.js'

function getISTNow() { return new Date(Date.now() + 330 * 60000) }

function toChartTime(iso) {
  return Math.floor((new Date(iso).getTime() + 5.5 * 3600000) / 1000)
}

function fmtLevel(n) {
  return n != null ? Math.round(n).toLocaleString('en-IN') : '—'
}

const SHORT_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
function fmtShortDate(d) {
  if (!d) return ''
  const [, m, dy] = d.split('-')
  return `${parseInt(dy)} ${SHORT_MONTHS[parseInt(m) - 1]}`
}

function fmtRs(v) {
  if (v == null) return '—'
  const s = v >= 0 ? '+' : '-'
  return `${s}₹${Math.abs(v).toLocaleString('en-IN')}`
}

function PaperTrades({paper, readOnly}) {
  const active = paper?.trade
  const rows = [...(active ? [active] : []), ...[...(paper?.tradeHistory ?? [])].reverse()]
  const premium = v => v > 0 ? '₹' + v.toFixed(2) : '—'
  const message = !paper ? (readOnly ? 'Paper trades are available on the bot server.' : 'Waiting for a connected trading server.')
    : paper.rangeRecovery ? (paper.spotFresh
      ? 'Morning feed gap. Paper entries paused while verifying the morning range with Kite.'
      : 'Morning feed gap. Waiting for fresh NIFTY ticks to verify the morning range.')
    : paper.fault || paper.reason || paper.notice || (!active && paper.blocked)
  return <section className="an__live-history" aria-label="Paper trades">
    <div className="an__live-hist-title an__paper-title">
      <strong>Paper Trades · {strategyName(paper?.strategy)}</strong>
      {paper && <><span>ON · {paper.status.replaceAll('_',' ')}</span>
        {paper.spotFresh != null && <span>NIFTY feed {paper.spotFresh ? 'fresh' : 'stale'}</span>}
        <span>{active ? 'Open trade' : 'Last trade'} {formatResult(summary({paper}))}</span></>}
    </div>
    {message && <div className="an__trade-note">{message}</div>}
    {rows.length > 0 && <div className="an__trade-scroll">
      <table className="an__live-hist-tbl">
        <thead><tr>{['In','Symbol','Qty','Entry ₹','Exit ₹','Nifty in / out','Out','P&L','Status / reason'].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((t,i)=>{
          const open = t === active
          return <tr key={i} className={open ? 'an__live-hist-active' : t.pnl > 0 ? 'an__live-hist-win' : t.pnl < 0 ? 'an__live-hist-loss' : ''}>
            <td>{t.openedAt}</td><td>{t.symbol ?? t.type}</td><td>{open ? t.confirmedQty : t.bought}</td>
            <td>{premium(t.entryPremium)}</td><td>{premium(t.exitPrem)}</td>
            <td>{fmtLevel(t.entrySpot)} / {t.exitSpot == null ? '—' : fmtLevel(t.exitSpot)}</td>
            <td>{t.closedAt ?? '—'}</td><td>{formatResult(tradePnl(t,open))}</td>
            <td>{open ? paper.status.replaceAll('_',' ') : t.reason}</td>
          </tr>
        })}</tbody>
      </table>
    </div>}
  </section>
}

function PositionActions({data,saving,update}) {
  if (!data?.connected || data.readOnly) return null
  return data.controls?.map(p=>{
    const {source,symbol,product,at,qty} = p
    const act = action=>update('position-action',{action,source,symbol,product,at,qty})
    const active = p.status === 'active'
    const leave = p.held && p.eligible
    return <div className="position-actions" key={[source,symbol,product,at].join('-')}>
      <div><strong>{symbol} · {product}</strong> · {qty} qty · {source.toUpperCase()}
        <div className={p.pnl >= 0 ? 'gain' : 'loss'}>
          {p.percent == null ? 'Waiting for Kite price' : fmtRs(p.pnl)+' ('+p.percent.toFixed(2)+'%)'}
        </div>
        {p.held && <div>HOLD active · NIFTY exit {fmtLevel(p.entrySpot)}</div>}
        {p.cancelling && <div>Waiting for Kite stop cancellation</div>}
        {p.fault && <div role="alert">{p.fault}</div>}
      </div>
      {active ? <div className="position-buttons">
        <button disabled={saving} onClick={()=>act('sell')}>SELL</button>
        {(p.eligible || p.held) && <button disabled={saving || !p.eligible || p.cancelling}
          aria-pressed={p.held} onClick={()=>act(leave?'leave':'hold')}>{leave?'LEAVE':'HOLD'}</button>}
      </div> : <strong>{p.status}</strong>}
    </div>
  })
}

function ScenarioPanel({liveData,closeTmTrade,tmCloseLoading,update}) {
  if (!liveData?.tm) return null
  const enabled=liveData.enabled
  const paper = !enabled && !liveData.tm.trade && !liveData.trade && !liveData.controls?.length && !!liveData.paper
  const tm = paper ? liveData.paper : liveData.tm
  const t = tm.trade
  const number = v => v == null ? '—' : v.toLocaleString('en-IN',{maximumFractionDigits:4})
  const historical = (tm.eligible ?? tm.levels ?? []).filter(l => l.historical)
  const pending=liveData.selection?.pending
  const lock=!tm.expiryDay && f7.locks[tm.session-1]
  return <div className="an__gg-panel">
    <div className="an__gg-row">
      <label>Trading Strategy <select className="target-select" value={pending??tm.strategy}
        disabled={!!(liveData.readOnly || liveData.tm.trade || liveData.paper?.trade || liveData.tm.pending || liveData.paper?.pending || liveData.controls?.length)}
        onChange={e=>update('target-strategy',{strategy:e.target.value})}>
        {registry.map(r=><option key={r.strategy} value={r.strategy}>{r.name}</option>)}
      </select></label>
      {pending && <strong>Next session · {strategyName(pending)}</strong>}
      <span className="an__gg-title">Target Mode · {strategyName(tm.strategy)} · {paper ? "Paper" : "Live"} · Live AUTO {enabled?'on':'off'}</span>
      <strong>{tm.status.toUpperCase()}</strong>
      {tm.spotFresh != null && <span>NIFTY feed {tm.spotFresh ? 'fresh' : 'stale'} &middot; Last tick {tm.spotAgeSeconds == null ? 'unavailable' : tm.spotAgeSeconds+'s ago'}</span>}
      {tm.rangeRecovery && <span>{tm.spotFresh ? 'Verifying morning candles' : 'Recovery waiting for live NIFTY'}</span>}
      <span>{tm.phase ?? 'Pre-market'} · {tm.opening ?? 'Awaiting open'}</span>
      {t && paper && !liveData.readOnly && <button className="an__live-close-btn" disabled={tm.status==='closing'}
        onClick={()=>update('scenario-paper-close',{tradeId:t.tradeId})}>Close paper trade</button>}
      {t && !paper && !liveData.controls && <button className="an__live-close-btn" disabled={tmCloseLoading} onClick={closeTmTrade}>
        {tmCloseLoading ? 'Checking…' : 'Close'}
      </button>}
    </div>
    <div className="an__live-market">
      {[
        ['NIFTY',number(tm.spot)],['Open',number(tm.open)],['PDH',number(tm.pdh)],['PDL',number(tm.pdl)],
        ['Expiry',tm.expiryDate ? (tm.expiryDay?'Expiry day':'Non-expiry')+' · '+tm.expiryDate : 'Waiting'],
        ['Window IST',tm.window ?? 'Closed'],['Next window IST',tm.next ?? '—'],
        ['Day high',number(tm.high)],['Day low',number(tm.low)],['Zone armed',tm.armed?'Yes':'No'],
        ...(isF7(tm)?[
          ['Session after expiry',tm.expiryDay?'Expiry':number(tm.session)],
          ['Realised capital',fmtRs(tm.availableCapital)],
          ['R2',tm.slCount && !t && !tm.dayDone?(tm.armed?'Armed':'Waiting for inside tick'):'Inactive'],
          ['F7 average / threshold',tm.average==null?'Missing data':number(tm.average)+'% / '+f7.threshold+'% · '+(tm.average<f7.threshold?'Active':'Inactive')],
          ['First signal IST',tm.firstSignal?tm.firstSignal.time+(tm.firstSignal.rejected?' rejected':' accepted'):'Waiting'],
          ['Zone width',tm.zones?.length?'±'+tm.zones[0].width+'%':'Waiting'],
          ['CE / PE triggers',number(tm.triggers?.upper)+' / '+number(tm.triggers?.lower)],
          ['Daily SL',tm.slCount+' / '+f7.maxStops+' · '+tm.remaining+' available now'],
          ['Afternoon base + carry',f7.base+' + '+tm.carry+(tm.carried==null?' projected':'')],
          ['L11 trigger',lock?'+'+lock[0]+'%':'None'],
          ['Affordable / final lots (last check)',number(tm.sizing?.affordable)+' / '+number(tm.sizing?.lots)],
          ['Next milestone',tm.lots && tm.lots<f7.maxLots?(tm.lots===1?'> ₹50,000':fmtRs(minimumMargin(tm.lots+1))):'—'],
          ...(t?[
            ['Entry IST',t.openedAt],['Strike / lots',number(t.strike)+' / '+number(t.lots)],
            ['SL source',t.source],['Distance to SL',number(Math.abs(tm.spot-t.slLevel))],
            ['V2 / O1',t.v2.length+'/'+f7.candles+' · '+t.o1.length+'/'+f7.candles+' ('+t.outside+' outside)'],
            ['Temporary SL until',t.temporary?new Date(t.expires).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata'}):'—']
          ]:[])
        ]:[['Additional trade',tm.additionalUsed?'Used':tm.extra?'Eligible':'No']]),
        ['Available margin',fmtRs(isF7(tm) && !paper?liveData.funds?.total:tm.availableCapital)],
        ['Eligible lots',number(tm.lots)],['Eligible qty',number(tm.quantity)],
        [t ? 'Open trade P&L' : 'Last trade P&L',formatResult(t && !paper ? summary(liveData) : tradePnl(t ?? tm.tradeHistory.at(-1),!!t))],
        ['Active level',tm.touchedLevel ? tm.touchedLevel.name + ' ' + number(tm.touchedLevel.level) : 'Waiting'],
        ...(tm.zones ?? []).map(z=>[z.name + ' zone',number(z.lower)+' – '+number(z.upper)]),
        ['Morning SL',tm.slCountPreNoon+' used · '+tm.morningLeft+' left'],
        ['Afternoon SL',tm.slCountPostNoon+' used · '+tm.afternoonLeft+' left'],
        ['Entry',tm.blocked || 'Ready for breakout'],['Session',tm.dayDone ? 'Done' : 'Monitoring'],
        ...(t ? [['Position',t.symbol || t.type],['Quantity',t.confirmedQty],['Entry spot',number(t.entrySpot)],
          ['Entry premium',number(t.entryPremium)],['Initial SL',number(t.initialSL)],['Current SL',number(t.slLevel)],
          ['Premium',number(t.currentPremium)],['Peak %',number(t.highestPct)],
          ['Peak premium',number(t.peakPremium)],['Profit lock',t.lockedPct ? '+'+t.lockedPct+'%' : '—'],
            ['Premium floor',number(t.premiumFloor)],
          ['Reason',t.entryReason],['Exit',tm.exit?.reason ?? '—']] : [])
      ].map(([name,v])=><div className="an__live-mitem" key={name}>
        <span className="an__live-mlbl">{name}</span><span>{v}</span>
      </div>)}
    </div>
    {(tm.fault || tm.notice || tm.reason) && <div role="status" className="an__live-note">{tm.fault || tm.reason || tm.notice}</div>}
    {!!t?.changes?.length && <details className="an__live-settings">
      <summary>Stop changes ({t.changes.length})</summary>
      {t.changes.map((event,i)=><div key={i}>{event.time.slice(11,19)} IST · {event.reason} · {number(event.previous)} → {number(event.revised)}{event.widened?' (widened)':''}</div>)}
    </details>}
    <details className="an__live-settings">
      <summary>Historical untouched levels ({historical.length})</summary>
      {historical.map(l=><div key={l.level}>{l.date} · {l.side} · {number(l.level)}</div>)}
    </details>
    {tm.tradeHistory.slice().reverse().map((h,i)=><div className="an__gg-row" key={i}>
      {h.openedAt} · {h.symbol} · {h.entryReason} · {number(h.entrySpot)} → {number(h.exitSpot)}
      {' · '}{h.closedAt} · {h.reason} · {formatResult(tradePnl(h))}
    </div>)}
  </div>
}

function MobileOptions({data, saving, toggle, update, error, controls}) {
  const bot = data?.tm?.trade
  const active = bot ?? data?.trade
  const status = bot ? data.tm.status : data?.status
  const enabled = data?.enabled === true
  const locked = !data?.connected || data.readOnly || saving
  const {label,pnl,percent} = summary(data)
  const rows = [...(data?.tradeHistory ?? [])].reverse()
  if (active) rows.unshift({...active, current:true})
  function sell() {
    if (locked || !active || status !== 'active') return
    const {symbol,at,orderId,openedAt} = active
    update(bot ? 'tm-close' : 'pdhl-close',{expected:{symbol,at,orderId,openedAt}})
  }
  return <>
    {controls && createPortal(<button className={'mob-auto'+(enabled?' is-on':'')}
      disabled={locked} onClick={toggle} aria-pressed={enabled}>AUTO {enabled?'ON':'OFF'}</button>,controls)}
    <section className="mob-options">
      <div className="mob-levels">
        <span>PDH <b>{fmtLevel(data?.pdh)}</b></span><span>PDL <b>{fmtLevel(data?.pdl)}</b></span>
        <span>D High <b>{fmtLevel(data?.dayHigh)}</b></span><span>D Low <b>{fmtLevel(data?.dayLow)}</b></span>
      </div>
      {(error || data?.autoError || data?.tm?.fault) && <div role="alert" className="an__error">
        {error || data.tm?.fault || 'AUTO disabled. Check server storage.'}</div>}
      <PositionActions data={data} saving={saving} update={update}/>
      {data?.connected && !enabled && !active && !data.controls?.length
        ? <PaperTrades paper={data.paper} readOnly={data.readOnly}/>
        : <div className="mob-result">
          <span>{data?.connected ? label : 'Connect Zerodha to view trade P&L'}</span>
          <div className={pnl > 0 ? 'gain' : pnl < 0 ? 'loss' : ''}>
            <strong>{percent == null ? '—' : (percent > 0 ? '+' : '') + percent.toFixed(2)+'%'}</strong>
            <strong>{fmtRs(pnl)}</strong>
          </div>
          {active && <><span>{active.symbol ?? active.type} · {status?.replaceAll('_',' ')}</span>
            {status === 'active' && !data.readOnly && (!bot || !data.controls) && <button className="mob-sell" disabled={locked} onClick={sell}>SELL</button>}
          </>}
        </div>}
      <ScenarioPanel liveData={data} closeTmTrade={sell} tmCloseLoading={locked} update={update}/>
      <h2>Session Trades</h2>
      <div className="mob-trades" role="region" aria-label="Session trades" tabIndex={0}>
        {rows.map((t,i)=><div className="mob-row" key={i}>
          <div><b>{t.symbol ?? t.type}</b><small>{t.openedAt} → {t.current ? status : t.closedAt}</small></div>
          <div>{t.quantity ?? t.confirmedQty ?? t.lots*(t.lotSize??65)} qty<small>{t.entryPremium == null ? '—' : '₹'+t.entryPremium.toFixed(2)} → {t.exitPremium == null ? '—' : '₹'+t.exitPremium.toFixed(2)}</small></div>
          <b className={(t.current?pnl:t.closedPnl) > 0 ? 'gain' : (t.current?pnl:t.closedPnl) < 0 ? 'loss' : ''}>{formatResult(t.current ? {pnl,percent} : tradePnl(t))}</b>
        </div>)}
        {data?.ordersAvailable === false ? <p>Waiting for Kite orders</p> : !rows.length && <p>No session trades yet</p>}
      </div>
    </section>
  </>
}

function OptionsPnL({mobile,controls,hidden}) {
  const [liveData, setLiveData] = useState(null)
  const [liveErr, setLiveErr] = useState(null)
  const [saving, setSaving] = useState(false)
  const [tmCloseLoading, setTmCloseLoading] = useState(false)
  const revision = useRef(0)
  const enabled = liveData?.enabled === true
  const status = !liveData?.connected ? 'Disconnected' : liveData.readOnly ? 'Read only' : liveData.tm?.status ?? 'idle'
  const trade = liveData?.trade
  const isActive = liveData?.status === 'active'
  const result = summary(liveData)
  const displayPnl = result.pnl
  const autoLots = liveData?.tm?.lots

  useEffect(() => {
    let active = true, timer
    async function poll() {
      const version = revision.current
      try {
        const r = await fetch('/api/live/pdhl-state')
        const d = await r.json()
        if (!r.ok || d.error) throw Error(d.error || 'Status unavailable')
        if (active && version === revision.current) setLiveData(d)
      } catch (e) {
        if (active) setLiveErr(e.message)
      } finally {
        const now = getISTNow()
        const m = now.getUTCHours() * 60 + now.getUTCMinutes()
        if (active) timer = setTimeout(poll, m >= 555 && m < 930 ? 1000 : 3000)
      }
    }
    poll()
    return () => { active = false; clearTimeout(timer) }
  }, [])

  async function update(path, body) {
    setSaving(true)
    setLiveErr(null)
    revision.current++
    try {
      const r = await fetch('/api/live/' + path, {
        method: 'POST', headers: { 'Content-Type':'application/json' }, body: JSON.stringify(body)
      })
      const d = await r.json()
      if (!r.ok || d.error) throw Error(d.error || 'Request failed')
      if (path === 'position-action' || path === 'target-strategy') {
        const refresh = await fetch('/api/live/pdhl-state')
        if (!refresh.ok) throw Error('Refresh failed. Check Kite.')
        setLiveData(await refresh.json())
      }
      if (path === 'pdhl-enable' || path === 'lots') setLiveData(prev => ({...prev, ...d}))
    } catch(e) { setLiveErr(e.message) }
    finally { revision.current++; setSaving(false) }
  }
  const toggleEnabled = () => update('pdhl-enable',{enabled:!enabled})
  const closeTrade = () => update('pdhl-close',{})
  async function closeTmTrade() {
    setTmCloseLoading(true)
    try { await update('tm-close',{}) }
    finally { setTmCloseLoading(false) }
  }
  if (mobile) return <div hidden={hidden}><MobileOptions data={liveData} saving={saving}
    toggle={toggleEnabled} update={update} error={liveErr} controls={controls}/></div>
  const STATUS_LABEL = {
    idle:            'Watching',
    placing:         'Placing order…',
    pending_fill:    'Awaiting fill',
    active:          'Trade Active',
    closing:         'Closing trade…',
    closed:          'Trade Closed',
    disabled_profit: 'Disabled — profit booked',
    disabled_loss:   'Disabled — daily loss limit',
  }

  return (
    <div className="an__optpnl">
      <div className="an__live">
      {/* ─ Header ─ */}
      <div className="an__live-hdr">
        <span className="an__live-title">LIVE TRADING · {strategyName(liveData?.tm?.strategy)}</span>
        {liveData && (
          <span className={`an__live-status an__live-status--${status}`}>
            {STATUS_LABEL[status] ?? status}
          </span>
        )}
        <button
          className={`an__live-toggle ${enabled ? 'an__live-toggle--on' : ''}`}
          disabled={saving || liveData?.readOnly || (!enabled && !liveData?.connected)} onClick={toggleEnabled}
          title={enabled ? 'Click to disable — no new auto-trades after this' : 'Click to enable auto trade detection'}
        >
          {enabled ? 'AUTO ON' : 'AUTO OFF'}
        </button>
      </div>
      {liveData?.unavailable?.length > 0 && liveData.connected && (
        <div className="an__error">Unavailable: {liveData.unavailable.join(', ')}</div>
      )}
      {liveErr && <div className="an__error">{liveErr}</div>}
      <PositionActions data={liveData} saving={saving} update={update}/>
      {liveData && (
        <>
          {/* ─ Market overview ─ */}
          <div className="an__live-market">
            <div className="an__live-mitem">
              <span className="an__live-mlbl">NIFTY</span>
              <span className="an__live-mval">{liveData.niftyLtp?.toLocaleString('en-IN') ?? '—'}</span>
            </div>
            <div className="an__live-mitem">
              <span className="an__live-mlbl">PDH</span>
              <span className="an__live-mval an__live-mval--pdh">{fmtLevel(liveData.pdh)}</span>
              {liveData.pdh != null && (
                <span className="an__live-mbuf">{liveData.pdhDate ? fmtShortDate(liveData.pdhDate) + ' · ' : ''}candle-close</span>
              )}
            </div>
            <div className="an__live-mitem">
              <span className="an__live-mlbl">PDL</span>
              <span className="an__live-mval an__live-mval--pdl">{fmtLevel(liveData.pdl)}</span>
              {liveData.pdl != null && (
                <span className="an__live-mbuf">{liveData.pdhDate ? fmtShortDate(liveData.pdhDate) + ' · ' : ''}candle-close</span>
              )}
            </div>
            {liveData.nextDayPdh != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#94a3b8' }}>Next PDH</span>
                <span className="an__live-mval an__live-mval--pdh">{fmtLevel(liveData.nextDayPdh)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayDate)} · session H</span>
              </div>
            )}
            {liveData.nextDayExtraHigh != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#fbbf24' }}>Next High+</span>
                <span className="an__live-mval an__live-mval--pdh" style={{ color: '#fbbf24' }}>{fmtLevel(liveData.nextDayExtraHigh)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayDate)} · above PDH</span>
              </div>
            )}
            {liveData.nextDayPdl != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#94a3b8' }}>Next PDL</span>
                <span className="an__live-mval an__live-mval--pdl">{fmtLevel(liveData.nextDayPdl)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayDate)} · session L</span>
              </div>
            )}
            {liveData.nextDayExtraLow != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#fbbf24' }}>Next Low−</span>
                <span className="an__live-mval an__live-mval--pdl" style={{ color: '#fbbf24' }}>{fmtLevel(liveData.nextDayExtraLow)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayDate)} · below PDL</span>
              </div>
            )}
            {liveData.nextDayHistAbove != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#a78bfa' }}>Next Hist H</span>
                <span className="an__live-mval an__live-mval--pdh" style={{ color: '#a78bfa' }}>{fmtLevel(liveData.nextDayHistAbove)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayHistAboveDate)} · old level above range</span>
              </div>
            )}
            {liveData.nextDayHistBelow != null && (
              <div className="an__live-mitem" style={{ opacity: 0.75 }}>
                <span className="an__live-mlbl" style={{ color: '#a78bfa' }}>Next Hist L</span>
                <span className="an__live-mval an__live-mval--pdl" style={{ color: '#a78bfa' }}>{fmtLevel(liveData.nextDayHistBelow)}</span>
                <span className="an__live-mbuf">{fmtShortDate(liveData.nextDayHistBelowDate)} · old level below range</span>
              </div>
            )}
            {liveData.isExpiry && <span className="an__expiry-badge">EXPIRY DAY</span>}
          </div>

          {/* ─ Funds ─ */}
          <div className="an__live-funds">
            <span className="an__live-flbl">Available</span>
            <span className="an__live-fval">
              {liveData.funds?.available == null ? '—' : '₹' + liveData.funds.available.toLocaleString('en-IN', { maximumFractionDigits: 0 })}
            </span>
            <span className="an__live-fsep">·</span>
            <span className="an__live-flbl">Total Margin</span>
            <span className="an__live-fval">
              {liveData.funds?.total == null ? '—' : '₹' + liveData.funds.total.toLocaleString('en-IN', { maximumFractionDigits: 0 })}
            </span>
            <span className="an__live-fsep">·</span>
            <span className="an__live-flbl">{result.label}</span>
            <span className={`an__live-fval ${displayPnl == null ? '' : displayPnl >= 0 ? 'an__pnl--up' : 'an__pnl--dn'}`}>
              {formatResult(result)}
            </span>
            <span className="an__live-fsep">·</span>
            <span className="an__live-flbl" title={liveData.readOnly ? "Executed NIFTY buy orders today" : "Closed Target Mode trades"}>Trades</span>
            <span className="an__live-fval">{liveData.tradeCount ?? liveData.tm?.tradeHistory?.length ?? '—'}</span>
          </div>
          <div className="an__live-cap-row">
            <span className="an__live-cap-lbl">AUTO · ATM</span>
            <strong>{liveData.tm?.trade
              ? (liveData.tm.trade.confirmedQty > 0 ? liveData.tm.trade.lots : 'Pending')
              : (autoLots ?? '—')}</strong>
            <span className="an__live-cap-info">{liveData.tm?.trade ? 'Live lots' : 'Lots by available margin · limits checked at entry'}</span>
          </div>
          <div className="an__live-cap-row">
            <span className="an__live-cap-lbl">Paper ATM lots</span>
            <strong>{liveData.paper?.trade?.lots ?? liveData.paper?.lots ?? '—'}</strong>
            <span className="an__live-cap-info">1 lot through ₹50,000 · 2 above · +1 every ₹30,000 from ₹80,000 · 80 max</span>
          </div>
          {liveData.ordersAvailable === false && <p>Session Trades unavailable. Waiting for Kite orders.</p>}
          {(() => {
            const hist   = liveData.tradeHistory ?? []
            const active = isActive && trade ? [{ ...trade, _isActive: true }] : []
            const rows   = [...active, ...[...hist].reverse()]
            const bot = liveData.tm?.trade
            return (
              <div className="an__live-history">
                <div className="an__live-hist-title">Session Trades</div>
                <div className="an__trade-scroll" role="region" aria-label="Session trades" tabIndex={0}>
                <table className="an__live-hist-tbl">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>In</th>
                      <th>Type</th>
                      <th>Symbol</th>
                      <th>Lots / Qty</th>
                      <th>Money Used</th>
                      <th className="an__r">Entry / Exit ₹</th>
                      <th className="an__r">Nifty In / Out</th>
                      <th>Out</th>
                      <th className="an__r">P&amp;L</th>
                      <th>Entry Tag</th>
                      <th>Exit Tag</th>
                      <th>Reason / Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bot && <tr className="an__live-hist-active">
                      <td>1</td><td>{bot.openedAt}</td><td>{bot.type}</td><td>{bot.symbol ?? 'Selecting ATM'}</td>
                      <td>{bot.lots ?? '—'} / {bot.confirmedQty}</td>
                      <td>{bot.entryPremium > 0 ? '₹'+(bot.entryPremium*bot.confirmedQty).toFixed(2) : '—'}</td>
                      <td>{bot.entryPremium > 0 ? '₹'+bot.entryPremium.toFixed(2) : '—'}</td>
                      <td>{fmtLevel(bot.entrySpot)}</td><td>{liveData.tm.status.replaceAll('_',' ')}</td><td>{formatResult(result)}</td>
                      <td>AUTO</td><td>—</td><td>{strategyName(liveData.tm?.strategy)}</td>
                    </tr>}
                    {!bot && !rows.length && <tr><td colSpan={13}>No session trades yet</td></tr>}
                    {(() => {
                      const AUTO_EXIT_REASONS = new Set(['sl','trail_sl','lock_profit','index_lock','fce_trail','fce_floor','target_exit','tm_target','tm_loss_lock','auto_sl','auto_target','gg_auto','emergency_sl_expiry','emergency_sl_final','eod','target'])
                      return rows.map((t, i) => {
                      const qty = t.quantity ?? (t.lots ?? 0) * (t.lotSize ?? 65)
                      const moneyUsed = t.entryPremium == null ? null : Math.round(qty * t.entryPremium)
                      const rowResult = tradePnl({...t,quantity:qty},t._isActive)
                      const pnlVal = rowResult.pnl
                      const rowCls   = t._isActive
                        ? 'an__live-hist-active'
                        : pnlVal > 0 ? 'an__live-hist-win' : pnlVal < 0 ? 'an__live-hist-loss' : ''
                      const entryTag = t.source === 'auto' ? 'AUTO' : t.source === 'manual' ? 'MANUAL' : null
                      const exitTag  = t._isActive ? null
                        : AUTO_EXIT_REASONS.has(t.closeReason) ? 'AUTO'
                        : t.closeReason === 'sync' ? 'KITE'
                        : t.closeReason === 'manual' ? 'MANUAL'
                        : null
                      return (
                        <tr key={i} className={rowCls}>
                          <td className="an__live-hist-num">{i + 1 + Number(!!bot)}</td>
                          <td className="an__live-hist-time">{t.openedAt ?? '—'}</td>
                          <td>
                            <span className={`an__ft-type an__ft-type--${(t.type ?? '').toLowerCase()}`}>{t.type}</span>
                          </td>
                          <td className="an__live-hist-sym">{t.symbol ?? '—'}</td>
                          <td>{t.lots} / {qty}</td>
                          <td className="an__live-hist-money">{moneyUsed == null ? '—' : '₹' + moneyUsed.toLocaleString('en-IN')}</td>
                          <td className="an__r an__mono" style={{ fontSize: 12 }}>{t.entryPremium == null ? '—' : '₹' + t.entryPremium.toFixed(2)}<br />{t.exitPremium == null ? '—' : '₹' + t.exitPremium.toFixed(2)}</td>
                          <td className="an__r an__live-hist-spot">
                            <div>{t.entrySpot != null ? fmtLevel(t.entrySpot) : '—'}</div>
                            {t._isActive && liveData.niftyLtp != null && t.entrySpot != null && (() => {
                              const pts     = liveData.niftyLtp - t.entrySpot
                              const abs     = Math.abs(pts)
                              const inFavor = t.type === 'CE' ? pts > 0 : pts < 0
                              const fs      = abs > 150 ? '18px' : abs > 99 ? '15px' : abs >= 50 ? '13px' : '11px'
                              const fw      = abs >= 50 ? 700 : 400
                              const col     = inFavor ? '#4ade80' : '#94a3b8'
                              return (
                                <div style={{ fontSize: fs, fontWeight: fw, color: col, lineHeight: 1.2 }}>
                                  {pts >= 0 ? '+' : ''}{Math.round(pts)}pts
                                </div>
                              )
                            })()}
                            {!t._isActive && <div className="an__live-hist-spot-exit">{t.exitSpot != null ? fmtLevel(t.exitSpot) : '—'}</div>}
                          </td>
                          <td className="an__live-hist-time">{t._isActive ? <span className="an__live-open-badge">OPEN</span> : (t.closedAt ?? '—')}</td>
                          <td className={`an__r ${pnlVal > 0 ? 'an__pnl--up' : pnlVal < 0 ? 'an__pnl--dn' : ''}`} style={{ fontWeight: 700 }}>
                            {formatResult(rowResult)}
                          </td>
                          <td>
                            {entryTag
                              ? <span className={`an__trade-tag an__trade-tag--${entryTag.toLowerCase()}`}>{entryTag}</span>
                              : <span className="an__live-hist-reason">—</span>}
                          </td>
                          <td>
                            {exitTag
                              ? <span className={`an__trade-tag an__trade-tag--${exitTag.toLowerCase()}`}>{exitTag}</span>
                              : <span className="an__live-hist-reason">—</span>}
                          </td>
                          <td>
                            {t._isActive
                              ? <button className="an__live-hist-sell" onClick={closeTrade} disabled={saving}>
                                  {saving ? '…' : 'SELL'}
                                </button>
                              : <span className="an__live-hist-reason">{t.closeReasonLabel ?? t.closeReason ?? '—'}</span>}
                          </td>
                        </tr>
                      )
                    })
                    })()}
                  </tbody>
                </table>
                </div>
              </div>
            )
          })()}
          <PaperTrades paper={liveData.paper} readOnly={liveData.readOnly} />
        </>
      )}
      <ScenarioPanel liveData={liveData} closeTmTrade={closeTmTrade} tmCloseLoading={tmCloseLoading} update={update}/>

    </div>
    </div>
  )
}

const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']

// ── Sub-tab 4: Chart View ─────────────────────────────────────────────
function ChartView() {
  const containerRef = useRef(null)
  const chartRef     = useRef(null)

  const [date,       setDate]       = useState(getISTNow().toISOString().slice(0, 10))
  const [loading,    setLoading]    = useState(false)
  const [error,      setError]      = useState(null)
  const [data,       setData]       = useState(null)

  const nowIST   = getISTNow()
  const curYear  = nowIST.getFullYear()
  const [calYear,    setCalYear]    = useState('')
  const [calMonth,   setCalMonth]   = useState('')
  const [calData,    setCalData]    = useState(null)
  const [calLoading, setCalLoading] = useState(false)
  const [calError,   setCalError]   = useState(null)

  useEffect(() => {
    if (!calYear || !calMonth) { setCalData(null); return }
    setCalLoading(true); setCalError(null)
    fetch(`/api/analysis/calendar?year=${calYear}&month=${calMonth}`)
      .then(r => r.json())
      .then(d => {
        if (!d.connected) throw new Error('Zerodha not connected. Please log in first.')
        if (d.error)      throw new Error(d.error)
        setCalData(d.days)
      })
      .catch(e => setCalError(e.message))
      .finally(() => setCalLoading(false))
  }, [calYear, calMonth])

  const calGrid = (() => {
    if (!calData || !calYear || !calMonth) return null
    const y = parseInt(calYear), m = parseInt(calMonth)
    const daysInMonth = new Date(y, m, 0).getDate()
    const firstDow    = new Date(y, m - 1, 1).getDay() // 0=Sun
    // Mon-based: shift so Mon=0 ... Sun=6
    const startOffset = (firstDow + 6) % 7
    const tradingDayMap = {}
    for (const d of calData) tradingDayMap[d.date] = d
    const cells = []
    for (let i = 0; i < startOffset; i++) cells.push({ type: 'empty' })
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${calYear}-${String(m).padStart(2,'0')}-${String(day).padStart(2,'0')}`
      const dow     = (new Date(dateStr + 'T00:00:00').getDay() + 6) % 7 // Mon=0
      const info = tradingDayMap[dateStr]
      if (dow >= 5 && !info) { cells.push({ type: 'weekend', day, dateStr }); continue }
      cells.push({ type: 'trading', day, dateStr, dayType: info?.dayType ?? 'holiday', info })
    }
    return cells
  })()

  const DAY_TYPE_CLASS = { pdhl: 'an__cal-cell--pdhl', gap: 'an__cal-cell--gap', range: 'an__cal-cell--range', none: 'an__cal-cell--none', holiday: 'an__cal-cell--holiday' }
  const DAY_TYPE_LABEL = { pdhl: 'PDH/PDL', gap: 'Gap', range: 'Range', none: 'No trade', holiday: '' }

  // Compute TM zone data from API response — used by both chart effect and legend
  const zoneData = useMemo(() => {
    if (!data) return null

    // Returns IST minutes-since-midnight for a candle timestamp
    const istMin = iso => {
      const d = new Date(new Date(iso).getTime() + 5.5 * 3600000)
      return d.getUTCHours() * 60 + d.getUTCMinutes()
    }
    const pre1015 = data.selectedDayCandles.filter(c => istMin(c[0]) < 10 * 60 + 15)

    let pdhZone = null, pdlZone = null, dayHLZone = null

    if (data.prevDayHigh != null) {
      const pts     = Math.floor(data.prevDayHigh * 0.0012)
      const upper   = parseFloat((data.prevDayHigh + pts).toFixed(2))
      const lower   = parseFloat((data.prevDayHigh - pts).toFixed(2))
      // "touched" = candle straddled PDH from below (low <= PDH <= high); a gap-up open above PDH is NOT a touch
      const touched = pre1015.some(c => c[3] <= data.prevDayHigh && c[2] >= data.prevDayHigh)
      pdhZone = { level: data.prevDayHigh, pts, upper, lower, touched }
    }
    if (data.prevDayLow != null) {
      const pts     = Math.floor(data.prevDayLow * 0.0012)
      const upper   = parseFloat((data.prevDayLow + pts).toFixed(2))
      const lower   = parseFloat((data.prevDayLow - pts).toFixed(2))
      // "touched" = candle straddled PDL from above (low <= PDL <= high); a gap-down open below PDL is NOT a touch
      const touched = pre1015.some(c => c[3] <= data.prevDayLow && c[2] >= data.prevDayLow)
      pdlZone = { level: data.prevDayLow, pts, upper, lower, touched }
    }

    const neitherTouched = !pdhZone?.touched && !pdlZone?.touched
    if (neitherTouched && pre1015.length > 0) {
      const h    = parseFloat(Math.max(...pre1015.map(c => c[2])).toFixed(2))
      const l    = parseFloat(Math.min(...pre1015.map(c => c[3])).toFixed(2))
      const hPts = Math.floor(h * 0.0012)
      const lPts = Math.floor(l * 0.0012)
      dayHLZone = {
        high: h, hPts, hUpper: parseFloat((h + hPts).toFixed(2)), hLower: parseFloat((h - hPts).toFixed(2)),
        low:  l, lPts, lUpper: parseFloat((l + lPts).toFixed(2)), lLower: parseFloat((l - lPts).toFixed(2)),
      }
    }

    // Hist levels: nearest unvisited old H/L above PDH and below PDL
    const histZones = (data.histLevels ?? []).map(h => {
      const pts   = Math.ceil(h.level * 0.0012)
      const side  = h.level > (data.prevDayHigh ?? 0) ? 'high' : 'low'
      return {
        level: h.level,
        date:  h.date,
        side,
        pts,
        upper: parseFloat((h.level + pts).toFixed(2)),
        lower: parseFloat((h.level - pts).toFixed(2)),
      }
    })

    return { pdhZone, pdlZone, dayHLZone, histZones }
  }, [data])

  const run = async () => {
    if (!date) { setError('Please select a date.'); return }
    setLoading(true); setError(null); setData(null)
    try {
      const chartRes = await fetch(`/api/analysis/chart?date=${date}`).then(r => r.json())
      if (!chartRes.connected) throw new Error('Zerodha not connected. Please log in first.')
      if (chartRes.error)      throw new Error(chartRes.error)
      setData(chartRes)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!data || !containerRef.current) return
    if (chartRef.current) { chartRef.current.remove(); chartRef.current = null }

    const chart = createChart(containerRef.current, {
      width:  containerRef.current.clientWidth,
      height: 560,
      layout: {
        background: { type: ColorType.Solid, color: '#0f1117' },
        textColor:  '#c9d1d9',
      },
      grid: {
        vertLines: { color: '#1c2130' },
        horzLines: { color: '#1c2130' },
      },
      crosshair:       { mode: 1 },
      rightPriceScale: { borderColor: '#2a2e39' },
      timeScale: {
        borderColor: '#2a2e39', timeVisible: true, secondsVisible: false,
        rightOffset: 8, fixLeftEdge: true,
      },
    })
    chartRef.current = chart

    if (data.prevDayCandles?.length) {
      const prevSeries = chart.addCandlestickSeries({
        upColor: '#0e6b5e', downColor: '#7b2226',
        borderUpColor: '#14b8a6', borderDownColor: '#f87171',
        wickUpColor: '#14b8a6', wickDownColor: '#f87171',
      })
      prevSeries.setData(
        data.prevDayCandles.map(c => ({
          time: toChartTime(c[0]), open: c[1], high: c[2], low: c[3], close: c[4],
        }))
      )
      if (data.prevDayCandles[0]) {
        prevSeries.setMarkers([{
          time: toChartTime(data.prevDayCandles[0][0]),
          position: 'aboveBar', color: '#94a3b8', shape: 'arrowDown',
          text: `Prev Day  ${data.prevDate}`,
        }])
      }
    }

    const selSeries = chart.addCandlestickSeries({
      upColor: '#26a69a', downColor: '#ef5350',
      borderUpColor: '#26a69a', borderDownColor: '#ef5350',
      wickUpColor: '#26a69a', wickDownColor: '#ef5350',
    })
    selSeries.setData(
      data.selectedDayCandles.map(c => ({
        time: toChartTime(c[0]), open: c[1], high: c[2], low: c[3], close: c[4],
      }))
    )
    // Build markers: day label + TM trade entries/exits
    const markers = []
    if (data.selectedDayCandles[0]) {
      markers.push({
        time: toChartTime(data.selectedDayCandles[0][0]),
        position: 'aboveBar', color: '#4f8ef7', shape: 'arrowDown',
        text: `Selected  ${data.date}`,
      })
    }
    markers.sort((a, b) => a.time - b.time)
    if (markers.length) selSeries.setMarkers(markers)

    if (zoneData?.pdhZone) {
      const { level, pts, upper, lower } = zoneData.pdhZone
      selSeries.createPriceLine({ price: level, color: '#ef4444', lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `PDH  ${fmtLevel(level)}` })
      selSeries.createPriceLine({ price: upper, color: '#f97316', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `CE ≥${fmtLevel(upper)}  (+${pts}pts)` })
      selSeries.createPriceLine({ price: lower, color: '#fbbf24', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `PDH zone −${pts}pts` })
    }
    if (zoneData?.pdlZone) {
      const { level, pts, upper, lower } = zoneData.pdlZone
      selSeries.createPriceLine({ price: level, color: '#22c55e', lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `PDL  ${fmtLevel(level)}` })
      selSeries.createPriceLine({ price: upper, color: '#34d399', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `PDL zone +${pts}pts` })
      selSeries.createPriceLine({ price: lower, color: '#06b6d4', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `PE ≤${fmtLevel(lower)}  (−${pts}pts)` })
    }
    if (zoneData?.dayHLZone) {
      const { high, hPts, hUpper, hLower, low, lPts, lUpper, lLower } = zoneData.dayHLZone
      selSeries.createPriceLine({ price: high,   color: '#8b5cf6', lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `10:15 H  ${fmtLevel(high)}` })
      selSeries.createPriceLine({ price: hUpper, color: '#a78bfa', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `CE ≥${fmtLevel(hUpper)}  (+${hPts}pts)` })
      selSeries.createPriceLine({ price: hLower, color: '#c4b5fd', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `H zone −${hPts}pts` })
      selSeries.createPriceLine({ price: low,    color: '#f43f5e', lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `10:15 L  ${fmtLevel(low)}` })
      selSeries.createPriceLine({ price: lUpper, color: '#fb7185', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `L zone +${lPts}pts` })
      selSeries.createPriceLine({ price: lLower, color: '#fda4af', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: `PE ≤${fmtLevel(lLower)}  (−${lPts}pts)` })
    }
    for (const h of (zoneData?.histZones ?? [])) {
      const isAbove  = h.side === 'high'
      const [cLine, cUpper, cLower] = isAbove
        ? ['#d97706', '#f59e0b', '#92400e']   // amber family — resistance above PDH
        : ['#4f46e5', '#818cf8', '#3730a3']   // indigo family — support below PDL
      const label = isAbove ? 'HistH' : 'HistL'
      selSeries.createPriceLine({ price: h.level, color: cLine,  lineWidth: 2, lineStyle: LineStyle.Solid,  axisLabelVisible: true, title: `${label} ${fmtLevel(h.level)}  (${h.date})` })
      selSeries.createPriceLine({ price: h.upper, color: cUpper, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: `${label} +${h.pts}pts` })
      selSeries.createPriceLine({ price: h.lower, color: cLower, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: `${label} −${h.pts}pts` })
    }

    chart.timeScale().fitContent()

    const onResize = () => {
      if (containerRef.current && chartRef.current)
        chartRef.current.applyOptions({ width: containerRef.current.clientWidth })
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      if (chartRef.current) { chartRef.current.remove(); chartRef.current = null }
    }
  }, [data, zoneData])

  return (
    <div className="an__chartview">
      <div className="an__controls">
        <span className="an__label">Year</span>
        <select className="an__select" value={calYear} onChange={e => setCalYear(e.target.value)}>
          <option value="">— Year —</option>
          {Array.from({ length: curYear - 2015 + 1 }, (_, i) => curYear - i).map(y => (
            <option key={y} value={y}>{y}</option>
          ))}
        </select>
        <span className="an__label">Month</span>
        <select className="an__select" value={calMonth} onChange={e => setCalMonth(e.target.value)}>
          <option value="">— Month —</option>
          {MONTH_NAMES.map((mn, mi) => (
            <option key={mi + 1} value={mi + 1}>{mn}</option>
          ))}
        </select>
        <span className="an__label an__label--sep">|</span>
        <span className="an__label">Date</span>
        <input type="date" className="an__dateinput" value={date}
          max={getISTNow().toISOString().slice(0, 10)}
          onChange={e => setDate(e.target.value)} />
        <button className="an__btn" onClick={run} disabled={loading || !date}>
          {loading ? <><span className="an__spinner" /> Loading…</> : 'RUN'}
        </button>
      </div>

      {/* ── Calendar ── */}
      {(calYear && calMonth) && (
        <div className="an__cal-wrap">
          <div className="an__cal-header">
            <span className="an__cal-title">{MONTH_NAMES[parseInt(calMonth) - 1]} {calYear}</span>
            <div className="an__cal-legend">
              {[['pdhl','PDH/PDL'],['gap','Gap Up/Down'],['range','Range Day'],['none','No Trade']].map(([k,l]) => (
                <span key={k} className={`an__cal-leg an__cal-leg--${k}`}>{l}</span>
              ))}
            </div>
          </div>
          {calLoading && <div className="an__empty">Loading calendar…</div>}
          {calError   && <div className="an__error">{calError}</div>}
          {!calLoading && !calError && calGrid && (
            <div className="an__cal-grid">
              {['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(d => (
                <div key={d} className="an__cal-dow">{d}</div>
              ))}
              {calGrid.map((cell, ci) => {
                if (cell.type === 'empty') return <div key={ci} className="an__cal-cell an__cal-cell--empty" />
                if (cell.type === 'weekend') return <div key={ci} className="an__cal-cell an__cal-cell--weekend"><span className="an__cal-day">{cell.day}</span></div>
                const cls = DAY_TYPE_CLASS[cell.dayType] ?? ''
                const lbl = DAY_TYPE_LABEL[cell.dayType] ?? ''
                const isSelected = cell.dateStr === date
                return (
                  <div
                    key={ci}
                    className={`an__cal-cell ${cls}${isSelected ? ' an__cal-cell--selected' : ''}${cell.dayType !== 'holiday' ? ' an__cal-cell--clickable' : ''}`}
                    onClick={() => { if (cell.dayType !== 'holiday') setDate(cell.dateStr) }}
                    title={cell.dateStr}
                  >
                    <span className="an__cal-day">{cell.day}</span>
                    {lbl && <span className="an__cal-type">{lbl}</span>}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {error && <div className="an__error">{error}</div>}

      {!data && !loading && !error && (
        <div className="an__empty">Select a trading date and click RUN to view the chart.</div>
      )}

      {data && zoneData && (
        <div className="an__chart-legend">
          <div className="an__leg-row">
            {data.prevDate && <span className="an__leg an__leg--prev">▪ {data.prevDate} (prev day)</span>}
            {data.date     && <span className="an__leg an__leg--sel">▪ {data.date} (selected)</span>}
          </div>
          <div className="an__leg-zones">
            <span className="an__leg-zone-label">TM ZONES</span>
            {zoneData.pdhZone && (
              <span className="an__leg-zone-group">
                <span className="an__leg an__leg--pdh">━ PDH {fmtLevel(zoneData.pdhZone.level)}</span>
                <span className="an__leg an__leg--pdh-upper">┄ CE ≥{fmtLevel(zoneData.pdhZone.upper)} (+{zoneData.pdhZone.pts})</span>
                <span className="an__leg an__leg--pdh-lower">┄ Lower {fmtLevel(zoneData.pdhZone.lower)} (−{zoneData.pdhZone.pts})</span>
              </span>
            )}
            {zoneData.pdlZone && (
              <span className="an__leg-zone-group">
                <span className="an__leg an__leg--pdl">━ PDL {fmtLevel(zoneData.pdlZone.level)}</span>
                <span className="an__leg an__leg--pdl-upper">┄ Upper {fmtLevel(zoneData.pdlZone.upper)} (+{zoneData.pdlZone.pts})</span>
                <span className="an__leg an__leg--pdl-lower">┄ PE ≤{fmtLevel(zoneData.pdlZone.lower)} (−{zoneData.pdlZone.pts})</span>
              </span>
            )}
            {zoneData.dayHLZone && (
              <span className="an__leg-zone-group an__leg-zone-group--dayhl">
                <span className="an__leg-zone-group-title">10:15 H/L (PDH/PDL not touched)</span>
                <span className="an__leg an__leg--dh">━ Day H {fmtLevel(zoneData.dayHLZone.high)}</span>
                <span className="an__leg an__leg--dh-upper">┄ CE ≥{fmtLevel(zoneData.dayHLZone.hUpper)} (+{zoneData.dayHLZone.hPts})</span>
                <span className="an__leg an__leg--dh-lower">┄ H lower {fmtLevel(zoneData.dayHLZone.hLower)} (−{zoneData.dayHLZone.hPts})</span>
                <span className="an__leg an__leg--dl">━ Day L {fmtLevel(zoneData.dayHLZone.low)}</span>
                <span className="an__leg an__leg--dl-upper">┄ L upper {fmtLevel(zoneData.dayHLZone.lUpper)} (+{zoneData.dayHLZone.lPts})</span>
                <span className="an__leg an__leg--dl-lower">┄ PE ≤{fmtLevel(zoneData.dayHLZone.lLower)} (−{zoneData.dayHLZone.lPts})</span>
              </span>
            )}
            {zoneData.histZones?.length > 0 && (
              <span className="an__leg-zone-group an__leg-zone-group--hist">
                <span className="an__leg-zone-group-title">Hist Levels</span>
                {zoneData.histZones.map((h, i) => (
                  <span key={i} className={`an__leg-hist-item an__leg-hist-item--${h.side}`}>
                    <span className={`an__leg ${h.side === 'high' ? 'an__leg--histh' : 'an__leg--histl'}`}>
                      ━ {h.side === 'high' ? 'H' : 'L'} {fmtLevel(h.level)}
                    </span>
                    <span className={`an__leg ${h.side === 'high' ? 'an__leg--histh-z' : 'an__leg--histl-z'}`}>
                      ±{h.pts}pts
                    </span>
                    <span className="an__leg-hist-date">{h.date}</span>
                  </span>
                ))}
              </span>
            )}
          </div>
        </div>
      )}

      <div ref={containerRef} className="an__chart" />
    </div>
  )
}

// ── Main component ────────────────────────────────────────────────────
// ── Sub-tab 4: Weekly Target Tracker ─────────────────────────────────
function WeeklyTracker() {
  const [data,    setData]    = useState(null)
  const [error,   setError]   = useState(null)
  const intervalRef = useRef(null)

  const load = async () => {
    try {
      const r = await fetch('/api/live/weekly-state')
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      setData(await r.json())
      setError(null)
    } catch (e) {
      setError(e.message)
    }
  }

  useEffect(() => {
    load()
    intervalRef.current = setInterval(load, 5000)
    return () => clearInterval(intervalRef.current)
  }, [])

  const fmtRs = (n) => {
    if (n == null) return '—'
    const abs = Math.abs(Math.round(n))
    return (n < 0 ? '−' : '') + '₹' + abs.toLocaleString('en-IN')
  }

  const fmtDate = (iso) => {
    if (!iso) return '—'
    const [, m, d] = iso.split('-')
    return `${parseInt(d)} ${SHORT_MONTHS[parseInt(m) - 1]}`
  }

  // Week ends on Tuesday expiry = Wednesday start + 6 days
  const weekEnd = (wednesdayISO) => {
    if (!wednesdayISO) return null
    const d = new Date(wednesdayISO + 'T00:00:00Z')
    d.setDate(d.getDate() + 6)
    return d.toISOString().slice(0, 10)
  }

  if (error) return <div className="an__error">{error}</div>
  if (!data)  return <div className="an__spinner" style={{ margin: '48px auto' }} />

  const grossPnl   = data.weekCumulPnl ?? 0
  const pnl        = data.weekNetPnl ?? grossPnl  // net P&L after charges
  const charges    = data.weekCharges ?? 0
  const target     = data.weekTarget   ?? 5000
  const remaining  = data.remaining    ?? target
  const pct        = target > 0 ? Math.min(100, Math.max(0, Math.round(pnl / target * 100))) : 0
  const pnlClass   = pnl > 0 ? 'wt__val--pos' : pnl < 0 ? 'wt__val--neg' : ''
  const remClass   = remaining <= 0 ? 'wt__val--pos' : ''

  const lots     = data.lots ?? 1
  const nextLots = data.nextWeekLots ?? lots

  let statusText, statusClass
  if (data.expiryEvalDone) {
    if (data.inauguralEvalDone) {
      statusText = `Inaugural week — ${lots} lot${lots > 1 ? 's' : ''} continues next week`
      statusClass = 'wt__status--ok'
    } else if (nextLots > lots) {
      statusText = `Target achieved — adding 1 lot next week (${nextLots} lots)`
      statusClass = 'wt__status--hit'
    } else if (pnl < 0) {
      statusText = `Week ended in loss — dropping to ${nextLots} lot${nextLots > 1 ? 's' : ''} next week`
      statusClass = 'wt__status--loss'
    } else {
      statusText = `Target missed — continuing with ${lots} lot${lots > 1 ? 's' : ''} next week`
      statusClass = 'wt__status--miss'
    }
  } else {
    if (pnl >= target)      { statusText = 'Target reached'; statusClass = 'wt__status--hit' }
    else if (pnl < 0)       { statusText = 'Week in loss'; statusClass = 'wt__status--loss' }
    else if (pct >= 50)     { statusText = 'On track'; statusClass = 'wt__status--ok' }
    else                    { statusText = 'Below pace'; statusClass = 'wt__status--miss' }
  }

  const friday = weekEnd(data.weekStartDate)

  return (
    <div className="wt">
      <div className="wt__toprow">
        <div className="wt__weekinfo">
          Week of {fmtDate(data.weekStartDate)} – {fmtDate(friday)}, {data.weekStartDate?.slice(0, 4) ?? '—'}
        </div>
        <div className="wt__level">{lots} Lot{lots > 1 ? 's' : ''} ATM</div>
      </div>

      <p className="an__live-cap-info">Weekly targets are benchmarks. Options P&amp;L controls live lot size.</p>
      <div className="wt__lot-plan">
        <div className="wt__lot-plan-row">
          <span className="wt__lot-plan-label">This week</span>
          <span className="wt__lot-plan-lots">{lots} lot{lots > 1 ? 's' : ''} ATM</span>
          <span className="wt__lot-plan-daily">₹{(data.dailyTarget ?? 1000).toLocaleString('en-IN')}/day</span>
        </div>
        <div className="wt__lot-plan-row">
          <span className="wt__lot-plan-label">Next week</span>
          <span className={`wt__lot-plan-lots${nextLots > lots ? ' wt__lot-plan-lots--up' : nextLots < lots ? ' wt__lot-plan-lots--down' : ''}`}>
            {nextLots} lot{nextLots > 1 ? 's' : ''} ATM
          </span>
          <span className="wt__lot-plan-daily">₹{(data.nextWeekDailyTarget ?? data.dailyTarget ?? 1000).toLocaleString('en-IN')}/day</span>
          {data.expiryEvalDone
            ? <span className="wt__lot-plan-badge wt__lot-plan-badge--set">confirmed</span>
            : <span className="wt__lot-plan-badge">pending eval</span>
          }
        </div>
      </div>

      <div className="wt__cards">
        <div className="wt__card">
          <div className="wt__card-label">Daily Target</div>
          <div className="wt__card-val">₹{(data.dailyTarget ?? 1000).toLocaleString('en-IN')}</div>
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Weekly Target</div>
          <div className="wt__card-val">₹{(target).toLocaleString('en-IN')}</div>
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Lot Size</div>
          <div className="wt__card-val">{lots} Lot{lots > 1 ? 's' : ''}</div>
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Week P&amp;L (net)</div>
          <div className={`wt__card-val ${pnlClass}`}>{fmtRs(pnl)}</div>
          {charges > 0 && <div className="wt__card-sub">gross {fmtRs(grossPnl)} · charges {fmtRs(charges)}</div>}
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Still Needed</div>
          <div className={`wt__card-val ${remClass}`}>{remaining <= 0 ? 'Target met' : fmtRs(remaining)}</div>
        </div>
        <div className="wt__card">
          <div className="wt__card-label">Current Margin</div>
          <div className="wt__card-val">{fmtRs(data.lastKiteMargin)}</div>
        </div>
      </div>

      <div className="wt__progress-wrap">
        <div className="wt__progress-bar">
          <div
            className={`wt__progress-fill ${pnl < 0 ? 'wt__progress-fill--neg' : ''}`}
            style={{ width: `${pnl < 0 ? Math.min(100, Math.round(Math.abs(pnl) / target * 100)) : pct}%` }}
          />
        </div>
        <span className="wt__progress-pct">{pnl < 0 ? `-${Math.round(Math.abs(pnl) / target * 100)}%` : `${pct}%`}</span>
      </div>

      <div className="wt__footer">
        <span className={`wt__status ${statusClass}`}>{statusText}</span>
      </div>

      {data.lastKiteMarginTime && (
        <div className="wt__updated">
          Last synced: {new Date(data.lastKiteMarginTime).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit' })} IST
        </div>
      )}
    </div>
  )
}

export default function Analysis({mobile=false,controls}) {
  const [subTab, setSubTab] = useState('options')

  return (
    <div className="an">
      <div className="an__header">
        <span className="an__title">NIFTY Analysis</span>
        <div className="an__subtabs">
          <button
            className={`an__subtab${subTab === 'options' ? ' an__subtab--active' : ''}`}
            onClick={() => setSubTab('options')}
          >
            Options P&amp;L
          </button>
          <button
            className={`an__subtab${subTab === 'chart' ? ' an__subtab--active' : ''}`}
            onClick={() => setSubTab('chart')}
          >
            Chart View
          </button>
          <button
            className={`an__subtab${subTab === 'weekly' ? ' an__subtab--active' : ''}`}
            onClick={() => setSubTab('weekly')}
          >
            {mobile ? 'Weekly' : 'Weekly Target'}
          </button>
          {mobile && <button className={'an__subtab' + (subTab === 'rules' ? ' an__subtab--active' : '')}
            onClick={() => setSubTab('rules')}>P&amp;L Rules</button>}
        </div>
      </div>

      {subTab === 'rules' && <OptionsPnLRules />}
      {(mobile || subTab === 'options') && <OptionsPnL mobile={mobile} controls={controls} hidden={subTab !== 'options'} />}
      {subTab === 'chart'   && <ChartView />}
      {subTab === 'weekly'  && <WeeklyTracker />}
    </div>
  )
}
