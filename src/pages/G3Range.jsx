import {ist} from '../../strategies/ch.js'
import {g3Status,gapDay} from '../../strategies/g3.js'

const value=n=>Number.isFinite(n)?n.toLocaleString('en-IN',{maximumFractionDigits:4}):'—'
const time=at=>at?ist(at).slice(11,19):'—'

export default function G3Range({tm}) {
  const g=tm.g3
  const status=g3Status(tm,tm.marketTime??'')
  const width=g?.high-g?.low
  return <details className="an__live-settings c6-levels">
    <summary>G3 – Gap-Day First-Hour Range</summary>
    <p>{tm.opening??'Waiting'} · Open {value(tm.open)} · PDH {value(tm.pdh)} · PDL {value(tm.pdl)}</p>
    <strong>{status}</strong>
    {gapDay(tm) && <>
      <p>{g?.frozenAt?'Frozen at '+time(g.frozenAt)+' IST':'Not frozen'} · High {value(g?.high)} at {time(g?.highAt)} · Low {value(g?.low)} at {time(g?.lowAt)}</p>
      <p>Width {value(width)} points · {value(width*100/tm.open)}% of open · Eligibility {g?.evaluatedAt?(g.active?'Yes':'No'):'Pending'} · {g?.active?'Activated':'Inactive'}</p>
      {g?.reason && g.reason!==status && <p>{g.reason}</p>}
      {(tm.gap || status==='Historical Data Incomplete') && <p>Incomplete spot history. G3 entries require verified session data.</p>}
      <div style={{overflowX:'auto'}}><table>
        <thead><tr>{['Reference','Price','Lower zone','Upper zone','Status'].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{(g?.zones??[{name:'G3 High'},{name:'G3 Low'}]).map(z=>{
          const selected=g?.active && tm.touchedLevel?.type===z.type
          return <tr key={z.name} className={selected?'selected':''}>
            <td>{z.name}</td><td>{value(z.level)}</td><td>{value(z.lower)}</td><td>{value(z.upper)}</td>
            <td>{g?.active && tm.touchedLevel && !selected?'Other zone selected':status}</td>
          </tr>
        })}</tbody>
      </table></div>
    </>}
  </details>
}
