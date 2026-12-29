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
    <summary>C6-R3 – Intermediate Support &amp; Resistance</summary>
    <p>{info?.session??tm.pdhDate} · {info?.retrieved??0} retrieved · {info?.count??0} valid candles · {info?.groups??0} common groups · {count('Support')} supports · {count('Resistance')} resistances</p>
    <p>NIFTY {fmt(tm.spot)} · {tm.opening??'Awaiting open'} · {active?'Selected':status}</p>
    <label><input type="checkbox" checked={hide} onChange={e=>setHide(e.target.checked)}/> Hide inactive levels</label>
    <div style={{overflowX:'auto'}}><table>
      <thead><tr>{['Level type','Reference','Start IST','End IST','Confirmed IST','Reaction','Level − NIFTY','Lower','Upper','Status'].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{levels.map(ref=>{
        const selected=active && ref.level===tm.touchedLevel.level
        if (hide && !selected && status!=='Watching') return null
        const z=zone({...ref,strategy:tm.strategy},now)
        return ['Support','Resistance'].map(side=>{
          const source=ref.sources.find(s=>s.side===side)
          if (!source) return null
          return <tr key={ref.level+side} className={selected?'selected':''}>
            <td style={{color:side==='Support'?'#55e0ac':'#ff938d'}}>{side}</td>
            <td>{fmt(ref.level)}</td><td>{time(source.formationStart)}</td><td>{time(source.formationEnd)}</td>
            <td>{time(source.confirmationTime)}</td><td>{fmt(source.reactionPercent)}%</td>
            <td>{tm.spot==null?'—':fmt(ref.level-tm.spot)}</td><td>{fmt(z.lower)}</td><td>{fmt(z.upper)}</td>
            <td>{selected?'Selected':status}</td>
          </tr>
        })
      })}</tbody>
    </table></div>
    <small>Times mark candle starts. Each price trades once as a candidate. The first qualifying group per side is shown.</small>
  </details>
}
