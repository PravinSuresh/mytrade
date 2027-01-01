export function expiredLevels(mode,date,time) {
  if (!mode || (mode.date===date && time<'15:30') || (!mode.levels.length && !mode.zone)) return null
  return {...mode,levels:[],zone:null}
}

export function chartLots(equity,available,price,lotSize,expiry,cap) {
  const cost=price*lotSize
  const funds=Math.min(available,equity?.net)
  if (equity?.enabled===false || ![available,funds,cost].every(Number.isFinite) || cost<=0 || funds<cost)
    throw Error('Insufficient available margin for one lot')
  const lots=Math.min(cap,Math.floor(funds/cost),Math.max(1,Math.round(available/(expiry?4:2)/cost)))
  return {lots,qty:lots*lotSize}
}

export function morningRange(date,bars) {
  const start=Date.parse(date+'T09:15:00+05:30')
  if (bars?.length!==105 || !bars.every(([ts,,h,l],i)=>
    Date.parse(ts)===start+i*60000 && h>=l && l>0)) return null
  return {high:Math.max(...bars.map(b=>b[2])),low:Math.min(...bars.map(b=>b[3]))}
}

// Only compare consecutive live prices. The armed zone survives a restart.
export function breakout(mode,previous,price,history=[],range=null,firstRangeTick=false) {
  const automatic=mode.enabled && mode.stops<2
  const from=previous??price
  if (!mode.zone || !automatic) {
    const level=[...mode.levels,...history].filter(x=>x>=Math.min(from,price) && x<=Math.max(from,price))
      .sort((a,b)=>Math.abs(a-from)-Math.abs(b-from)).at(automatic?0:-1)
    if (level && mode.zone?.level!==level) mode.zone={level,low:+(level-30).toFixed(2),high:+(level+30).toFixed(2)}
  }
  if (!automatic) return null
  const signals=[]
  for (const zone of [mode.zone,range]) {
    if (!zone) continue
    const initial=zone===range && firstRangeTick
    if ((initial || from<=zone.high) && price>zone.high) signals.push({...zone,type:'CE',boundary:zone.high})
    if ((initial || from>=zone.low) && price<zone.low) signals.push({...zone,type:'PE',boundary:zone.low})
  }
  return signals.sort((a,b)=>Math.abs(a.boundary-from)-Math.abs(b.boundary-from))[0]??null
}

export function manualZone(zone,type,spot) {
  if (!zone || !(type==='CE'?spot>zone.high:spot<zone.low)) return null
  return {...zone,boundary:type==='CE'?zone.high:zone.low}
}
