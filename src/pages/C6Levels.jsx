import {useState} from 'react'
import {zone} from '../../strategies/f7Risk.js'
import {c6} from '../../strategies/targetRegistry.js'

const fmt=n=>Number.isFinite(n)?n.toLocaleString('en-IN',{maximumFractionDigits:4}):'—'
const time=stamp=>stamp.slice(11,16)

export default function C6Levels({tm}) {
  const [hide,setHide]=useState(false)
  const info=tm.c6, levels=info?.levels??[]
  const count=side=>levels.filter(r=>r.sources.some(s=>s.side===side)).length
  const now=tm.marketTime??c6.marketOpenTime
  const status=!info?.available?'Historical Data Unavailable':
    !tm.opening?'Awaiting open':tm.opening!=='Normal'?'Inactive – Gap Day':
    tm.dayDone || now>=c6.cutoff || now<c6.marketOpenTime?'Inactive – Trading Window Closed':
    tm.touchedLevel || tm.fallback?'Inactive – Another Level Selected':'Watching'
  const active=tm.touchedLevel?.sources
  return <details className="an__live-settings c6-levels">
    <summary>SR9 · C6-R3 and SR2 · Intermediate Support &amp; Resistance</summary>
    {info?.swingCoverage===false && <p>Incomplete previous session. Only swings with continuous coverage through 15:30 qualify.</p>}
    <p>{info?.session??tm.pdhDate} · {info?.retrieved??0} retrieved · {info?.count??0} valid candles · {info?.groups??0} common groups · {count('Support')} supports · {count('Resistance')} resistances</p>
    <p>NIFTY {fmt(tm.spot)} · {tm.opening??'Awaiting open'} · {active?'Selected':status}</p>
    <label><input type="checkbox" checked={hide} onChange={e=>setHide(e.target.checked)}/> Hide inactive levels</label>
    <div style={{overflowX:'auto'}}><table>
      <thead><tr>{['Level type','Reference','Start IST','End IST','Confirmed IST','Reaction','Level − NIFTY','Lower','Upper','Status'].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{levels.map(ref=>{
        const selected=active && ref.level===tm.touchedLevel.level
        if (hide && !selected && status!=='Watching') return null
        const z=zone({...ref,strategy:tm.strategy},now)
        return ref.sources.map((source,i)=>{
          const {side,origin}=source
          return <tr key={ref.level+'-'+i} className={selected?'selected':''}>
            <td style={{color:origin!=='SR2'?'#75baff':side==='Support'?'#55e0ac':'#ffad52'}}>{origin??'C6-R3'} {side}</td>
            <td>{fmt(ref.level)}</td><td>{time(source.formationStart)}</td><td>{time(source.formationEnd)}</td>
            <td>{time(source.confirmationTime)}</td><td>{source.untouchedPassed?'Untouched':fmt(source.reactionPercent)+'%'}</td>
            <td>{tm.spot==null?'—':fmt(ref.level-tm.spot)}</td><td>{fmt(z.lower)}</td><td>{fmt(z.upper)}</td>
            <td>{selected?'Selected':status}</td>
          </tr>
        })
      })}</tbody>
    </table></div>
    <small>C6-R3 times mark candle starts. SR2 is verified at the previous close. Multiple sources at one price share a single signal.</small>
  </details>
}
