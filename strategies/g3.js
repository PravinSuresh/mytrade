import {c6 as c,isC6} from './targetRegistry.js'
import {allocation,bucket,zone} from './f7Risk.js'

export const gapDay=s=>isC6(s) && c.gapDayFallback.enabled && ['Gap up','Gap down'].includes(s.opening)
const stamp=(date,time)=>Date.parse(date+'T'+time+':00+05:30')
const init=s=>s.g3??={bars:{},active:false}
const incomplete='Historical Data Incomplete'

export function g3Zones(range) {
  return ['High','Low'].map(side=>zone({
    name:'G3 '+side,type:'G3_FIRST_HOUR_'+side.toUpperCase(),strategy:c.strategy,
    level:side==='High'?range.high:range.low
  },c.noon))
}

// Only first-hour samples. A session high/low received later must never change the range.
export function trackG3(s,at,price,time) {
  if (!gapDay(s) || time>=c.reduce || s.g3?.frozenAt) return
  const g=init(s)
  if (s.gap || !Number.isFinite(price) || price<=0) {g.unverified=true;return}
  const key=bucket(at)
  const bar=g.bars[key]??={high:price,low:price,highAt:at,lowAt:at}
  if (price>bar.high) Object.assign(bar,{high:price,highAt:at})
  if (price<bar.low) Object.assign(bar,{low:price,lowAt:at})
}

function extremes(bars) {
  const h=bars.reduce((a,b)=>b.high>a.high?b:a)
  const l=bars.reduce((a,b)=>b.low<a.low?b:a)
  return {high:h.high,low:l.low,highAt:h.highAt,lowAt:l.lowAt}
}

export function historicalHour(date,rows,minutes=5) {
  if (![1,5].includes(minutes) || !Array.isArray(rows)) return
  const start=stamp(date,c.marketOpenTime),step=minutes*60000
  const bars=rows.slice(0,60/minutes)
  if (bars.length!==60/minutes || !bars.every((row,i)=>{
    if (!Array.isArray(row)) return false
    const [ts,o,h,l,v]=row
    return Date.parse(ts)===start+i*step && [o,h,l,v].every(Number.isFinite) &&
      l>0 && h>=Math.max(o,v) && l<=Math.min(o,v)
  })) return
  return extremes(bars.map(([ts,,high,low])=>({high,low,highAt:Date.parse(ts),lowAt:Date.parse(ts)})))
}

function freeze(s,values,log) {
  const g=init(s)
  Object.assign(g,values,{frozenAt:stamp(s.date,c.reduce),zones:g3Zones(values)})
  delete g.bars
  delete g.unverified
  log('G3 range frozen',{opening:s.opening,open:s.open,...values,frozenAt:g.frozenAt})
}

export function restoreHour(s,rows,log) {
  if (!gapDay(s) || s.g3?.frozenAt) return false
  const values=historicalHour(s.date,rows,1)
  if (!values || rows[0][1]!==s.open) return false
  freeze(s,values,log)
  return true
}

export function freezeHour(s,time,log) {
  if (!gapDay(s) || time<c.reduce || s.g3?.frozenAt) return
  const g=init(s)
  const start=stamp(s.date,c.marketOpenTime)
  const bars=Array.from({length:12},(_,i)=>g.bars[start+i*300000])
  if (!g.unverified && bars.every(Boolean)) freeze(s,extremes(bars),log)
}

function rejection(s,time,occupied) {
  if (!allocation(s,c.noon).remaining) return 'Blocked – SL Allowance Exhausted'
  if (occupied || s.pending) return 'Ineligible – Existing Position or Pending Order'
  if (s.trade || s.exit || s.tradeHistory?.length || s.profitBooked || s.slCount)
    return 'Ineligible – Trade Already Executed'
  if (s.touchedLevel || s.armed || s.zones.length || s.firstSignal) return 'Ineligible – Existing Reference Activated'
  if (s.dayDone || s.fault || s.status!=='idle') return 'Ineligible – Daily Trading Completed'
  if (!s.g3.frozenAt || s.average==null || s.session==null) return incomplete
  if (s.average<c.threshold) return 'Blocked – F7 Volatility Filter'
  if (time>=c.cutoff) return 'Entry Window Closed'
}

// During recovery the caller has validated all minutes before replaying noon.
export function evaluateG3(s,time,log,occupied=false) {
  if (!gapDay(s) || time<c.noon || s.g3?.evaluatedAt) return
  const g=init(s)
  const reason=rejection(s,time,occupied)
  g.evaluatedAt=stamp(s.date,c.noon)
  g.original=!!s.touchedLevel
  g.reason=reason??'No earlier reference or trade at noon'
  if (!reason) {
    g.active=true
    s.eligible=g.zones
    s.zones=g.zones
    s.armed=false
  }
  log('G3 noon decision',{opening:s.opening,open:s.open,original:g.original,active:g.active,reason:g.reason,at:g.evaluatedAt})
}

export function g3Status(s,time) {
  const g=s.g3
  if (!s.opening) return 'Waiting for opening index'
  if (!gapDay(s)) return 'Not Applicable – Non-Gap Day'
  if (g?.active && s.trade) return 'Position Active'
  if (time>=c.cutoff) return 'Entry Window Closed'
  if (g?.evaluatedAt && !g.active) return g.reason
  if (s.dayDone) return 'Ineligible – Daily Trading Completed'
  if (!g?.frozenAt) return time<c.reduce?'Calculating First-Hour Range':incomplete
  if (s.gap) return incomplete
  if (g.active) return s.touchedLevel?s.touchedLevel.name.slice(3)+' Zone Selected':'Active – Watching Both Zones'
  if (s.touchedLevel) return 'Ineligible – Existing Reference Activated'
  return 'Range Frozen – Waiting Until Noon'
}
