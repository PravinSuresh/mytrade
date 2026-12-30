import {dailyLevels,clock} from './ch.js'
import {zone} from './f7Risk.js'
import {c6} from './targetRegistry.js'
import {identifyC6R3Levels} from './c6.js'
import {observe} from './f7.js'
import {historicalHour,g3Zones} from './g3.js'

export function c6Calendar(daily,rows,start,end) {
  const sessions=[...new Map(daily.map(b=>[b[0].slice(0,10),b]))].sort(([a],[b])=>a.localeCompare(b))
  const days=[]
  for (const [i,[date,bar]] of sessions.entries()) {
    if (!i || date<start || date>end) continue
    const [pdhDate,prior]=sessions[i-1]
    const pdh=prior[2],pdl=prior[3],open=bar[1]
    let dayType='none'
    if (open>0 && pdh>=pdl && pdl>0) {
      if (open>pdh || open<pdl) dayType='gap'
      else {
        const info=identifyC6R3Levels(rows.filter(b=>b[0].startsWith(pdhDate)),{pdh,pdl,pdhDate},date)
        if (info.available) dayType=info.levels.length?'c6':'pdhl'
      }
    }
    days.push({date,dayType,pdh,pdl})
  }
  return days
}

// Chart references are read-only. Intraday OHLC cannot reconstruct tick order or broker fills.
export function chartReferences(date,daily,previous,bars,state) {
  const {pdh,pdl,pdhDate,levels}=dailyLevels(date,daily)
  const saved=state?.date===date && state.strategy===c6.strategy && state.pdhDate===pdhDate &&
    state.pdh===pdh && state.pdl===pdl ? state : null
  const calculated=identifyC6R3Levels(previous,{pdh,pdl,pdhDate},date)
  const info=!calculated.swingCoverage && saved?.sr9Version===c6.version && saved.c6?.swingCoverage
    ?saved.c6:calculated
  const open=saved?.open || (bars.length && clock(Date.parse(bars[0][0]))===c6.marketOpenTime && bars[0][1])
  if (!(open>0)) throw Error('Missing opening candle')
  const at=Date.parse(date+'T'+c6.marketOpenTime+':00+05:30')
  const preview={date,pdh,pdl,levels,strategy:c6.strategy,c6:info,zones:[],slCount:0}
  observe(preview,{at,open,price:open},()=>{},false)
  const normal=preview.opening==='Normal'
  const refs=preview.eligible.slice()
  const selected=saved?.legacyC6?null:saved?.touchedLevel
  const range=!normal && (saved?.g3?.frozenAt?saved.g3:
    bars.some(b=>clock(Date.parse(b[0]))>=c6.reduce) && historicalHour(date,bars))
  const g3=range?g3Zones(range):[]
  const selectedG3=g3.find(z=>z.type===selected?.type)
  let fallback=saved?.fallback?saved.zones:[]
  if (!saved?.opening && normal && !preview.touchedLevel) {
    // Only infer the noon range from complete morning coverage with no earlier touch.
    const morning=bars.filter(b=>clock(Date.parse(b[0]))<c6.noon)
    const before=morning.filter(b=>clock(Date.parse(b[0]))<c6.fallback)
    if (morning.length===33 && morning.every((b,i)=>Date.parse(b[0])===at+i*300000) &&
        !before.some(b=>refs.some(r=>b[3]<=r.level && r.level<=b[2])) &&
        bars.some(b=>clock(Date.parse(b[0]))>=c6.noon)) {
      fallback=[{name:'Day high',level:Math.max(...morning.map(b=>b[2]))},
        {name:'Day low',level:Math.min(...morning.map(b=>b[3]))}]
    }
  }
  for (const r of fallback??[]) if (!refs.some(x=>x.level===r.level)) refs.push(r)
  const preferred=(selectedG3?null:selected)??preview.touchedLevel??fallback?.[0]??
    refs.slice().sort((a,b)=>Math.abs(a.level-open)-Math.abs(b.level-open))[0]
  return {info,g3,selectedG3:selectedG3?.type,opening:preview.opening,open,session:pdhDate,available:info.available,
    selected:selected?.level,selectedAt:selected?.activatedAt,focus:preferred.level,stop:selected?saved?.trade?.slLevel:undefined,
    refs:refs.sort((a,b)=>a.level-b.level).map(r=>{
      const ref={name:r.name,level:r.level,strategy:c6.strategy}
      return {...ref,type:r.type,side:r.side,date:r.date,sources:r.sources,historical:r.historical,from:r.name.startsWith('Day ')?c6.noon:c6.marketOpenTime,
        early:zone(ref,c6.marketOpenTime),late:zone(ref,c6.reduce)}
    })}
}
