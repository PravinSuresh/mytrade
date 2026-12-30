import { targetModeConfig as ch } from '../../strategies/ch.js'
import './OptionsPnLRules.css'
import {useState,useEffect} from 'react'
import {registry,f7,isF7,isC6,defaultStrategy} from '../../strategies/targetRegistry.js'
import {c6Rules,sr9Sections} from '../../strategies/c6Rules.js'
import {lotRule} from '../../strategies/lotSizing.js'
import {comparison,tables} from '../../strategies/targetRules.js'

function Comparison({ title, columns, rows }) {
  return <table>
    <caption>{title}</caption>
    <thead><tr>{columns.map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
    <tbody>{rows.map(([label, ...values]) => <tr key={label}>
      <th scope="row">{label}</th>
      {values.map((value,i) => <td key={columns[i+1]}>{value}</td>)}
    </tr>)}</tbody>
  </table>
}

function expiryLock(peak) {
  const steps = Math.floor(peak / ch.expiryStep)
  if (!steps) return 'None'
  const lock = steps < 3 ? steps * ch.expiryLockStep : ch.expiryThirdLock + (steps-3) * ch.expiryLockStep
  return '+' + lock + '%'
}

export default function OptionsPnLRules() {
  const [active,setActive]=useState(null)
  useEffect(()=>{
    const abort=new AbortController()
    fetch('/api/live/target-strategy',{signal:abort.signal}).then(r=>r.json())
      .then(data=>setActive(registry.find(r=>r.strategy===data.active))).catch(()=>{})
    return ()=>abort.abort()
  },[])
  return <StrategyRules active={active}/>
}

export function StrategyRules({active}) {
  const [preview,setPreview]=useState(null)
  const selected=preview??active??defaultStrategy
  return <article className="ch-rules">
    <header>
      <span>Active strategy · {active?.name??'Unavailable'}</span>
      <h1>P&amp;L rules</h1>
      <p>All times are IST. Entry windows exclude the end time. The engine requests square-off at <strong>{ch.squareOffTime}</strong>.</p>
    </header>
    <label>Strategy preview <select className="target-select" value={selected.strategy}
      onChange={e=>setPreview(registry.find(r=>r.strategy===e.target.value))}>
      {registry.map(r=><option key={r.strategy} value={r.strategy}>{r.name}</option>)}
    </select></label>
    {isC6(selected) && <>
      <h2>{selected.name}</h2>
      <p>With “disable profit lock | 4SL B2B” checked</p>
      <strong>Maximum four stop-losses throughout the session. No premium profit locking.
        Immediate index-based stop-loss. No mandatory five-minute wait after an SL. Mandatory square-off at 15:15 IST.</strong>
    </>}
    <p>{selected.description}</p>
    <details open className="target-compare"><summary>Compare strategies</summary>
      <Comparison title="Key differences" columns={['Parameter',...registry.map(r=>r.name)]} rows={comparison}/>
    </details>
    {isC6(selected) && <div className="ch-rules__grid">{sr9Sections.map(([title,text])=>
      <section key={title}><h2>{title}</h2><p>{text}</p></section>)}</div>}
    {isC6(selected)?c6Rules.map(([title,columns,rows,note])=>
      <section key={title} className="target-compare">
        <Comparison {...{title,columns,rows}}/>
        {note && <p>{note}</p>}
      </section>):isF7(selected)?<>
      <p>Use the nearest expiry NIFTY ATM option. Monitor PDH and PDL, adding untouched levels on gap opens. Select the nearest zone containing the open, otherwise wait for a level touch. Before {f7.openingStrategyEndTime}, an outside open followed by a touch uses ±{f7.accelerated}% triggers. If still strictly inside yesterday’s range without a selection at {f7.fallback}, freeze the pre-noon extremes at noon and wait for either zone.</p>
      <p>From {f7.reduce}, wait for a completed green close above the zone for CE or red close below for PE. After a stop, R2 requires a new inside tick after the five-minute candle closes, then a full breakout. For a quick stop, use the latest completed boundary-intersecting candle before the stop candle if its extreme is adverse. The temporary stop expires after {f7.duration/60000} minutes.</p>
      <p>V2 starts after favourable movement. O1 checks the first {f7.candles} full candles independently. Permanent changes only tighten protection. Exit on a spot stop, premium floor, manual sale or square-off. Positive gross realised profit ends trading. Lots are capped by funds, charges, price buffer and quantity limits.</p>
      <div className="ch-rules__grid">{tables.map(([title,columns,rows])=>
        <section key={title}><Comparison {...{title,columns,rows}}/></section>)}</div>
    </>:<div className="ch-rules__grid">
      <section>
        <Comparison title="Trading windows" columns={['Day','Morning','Afternoon']} rows={[
          ['Non-expiry',<>{ch.marketOpenTime} to {ch.openingStrategyEndTime}<br/>{ch.openingStrategyEndTime} to {ch.levelSelectionCutoff}</>,ch.afternoonSessionStart+' to '+ch.afternoonEntryEnd],
          ['Expiry',ch.marketOpenTime+' to '+ch.afternoonSessionStart,ch.afternoonSessionStart+' to '+ch.expiryEntryEnd],
        ]}/>
        <p>On non-expiry days the two morning windows share {ch.maxSLBeforeNoon} stops. Monitor only from {ch.levelSelectionCutoff} until noon. Expiry trading runs continuously through noon. Breakouts outside a window expire. Open positions keep their protection.</p>
        <h2>Entry levels</h2>
        <p>Watch the previous session high and low. If NIFTY opens outside that range, include untouched daily highs and lows from the past year. The first level touched before {ch.levelSelectionCutoff} sets the zone. A wick counts, an overnight gap does not.</p>
        <p>If no level qualifies by {ch.levelSelectionCutoff}, freeze the morning high and low. On expiry days, use both zones immediately and rebuild them after a stop.</p>
        <p>On non-expiry days, keep watching the previous high and low. The first one touched takes priority unless a frozen zone was already entered after noon. Finish that setup first. After a stop, use the selected previous level or keep the original frozen zones. Require an afternoon zone entry and a fresh breakout before {ch.afternoonEntryEnd}.</p>
        <p>After a zone touch, an upward breakout buys an ATM call (CE). A downward breakout buys an ATM put (PE).</p>
      </section>
      <section>
        <Comparison title="Stop losses" columns={['Entry time','Zone width per side','Spot SL']} rows={[
          ['Before '+ch.openingStrategyEndTime,ch.openingZonePercentage+'%',ch.openingSLPercentage+'%'],
          ['From '+ch.openingStrategyEndTime,ch.regularZonePercentage+'%',ch.regularSLPercentage+'%'],
        ]}/>
        <p>The stop stays fixed below the entry index for calls and above it for puts. A wider zone does not move an existing stop.</p>
        <h2>SL counts and re-entry</h2>
        <p>Allow <strong>{ch.maxSLBeforeNoon} stops before {ch.afternoonSessionStart}</strong> and <strong>{ch.maxSLAfterNoon} from {ch.afternoonSessionStart}</strong>. The exit fill time determines which allowance applies.</p>
        <p>After a stop, wait for the five-minute candle to close, then for a fresh zone visit and breakout.</p>
        <p>Booking a profit ends expiry trading. On other days, one extra breakout before {ch.openingStrategyEndTime} can use a remaining morning allowance. It counts once on purchase, even if it wins. Trading ends when it closes.</p>
      </section>
      <section>
        <Comparison title="Non-expiry premium gains · Hybrid 2" columns={['Day','Peak → floor','Book profit']}
          rows={Object.values(ch.weekdays).map(r=>[r.day,r.locks.map(([p,f])=>p+'% → '+f+'%').join(', '),'At or above '+r.target+'%'])}/>
        <p>Monday, Thursday and non-expiry Tuesday retain the +100% floor at +250% with no fixed booking target.</p>
        <Comparison title="Other premium locks" columns={['Peak gain','Non-expiry Mon, Tue, Thu floor','Expiry floor']}
          rows={ch.intermediate.map(([peak,lock])=>['+'+peak+'%','+'+lock+'%',expiryLock(peak)])}/>
        <p>Gains are relative to the entry premium. The highest milestone reached sets the floor. An exit triggers when the premium falls to or below it. The fill price can differ.</p>
        <p>Above +{ch.expiryStep*3}%, the expiry floor rises by {ch.expiryLockStep} percentage points per full {ch.expiryStep}-point gain. Expiry rules take priority on any weekday.</p>
      </section>
      <section>
        <h2>Live controls and sizing</h2>
        <p>Turning AUTO on while flat starts a fresh search from the current index price. Paper trading starts at market open. Turning AUTO off blocks new entries and keeps monitoring open positions.</p>
        <p><strong>HOLD</strong> replaces the usual stop and premium locks with an exit on a return to the entry index. Square-off still applies. <strong>SELL</strong> requests an exit.</p>
        <p>Paper trading starts with &#8377;{ch.startingCapital.toLocaleString('en-IN')} and carries realised results forward. Live sizing uses Kite’s net available margin.</p>
        <p>{lotRule} Live orders are reduced to fit the protected price and split at the order quantity limit. Broker approval still applies.</p>
      </section>
    </div>}
  </article>
}
