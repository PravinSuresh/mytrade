export const SEMI_STOP_LIMIT=3
export const chartEntryOpen=time=>time>='09:15' && time<'14:00'
export const chartSquareOff='15:25'

export function expiredLevels(mode,date,time) {
  if (!mode || (mode.date===date && time<'15:30') || (!mode.levels.length && !mode.zone)) return null
  return {...mode,levels:[],zone:null}
}

export function chartLots(equity,available,price,lotSize,cap) {
  const cost=Number((price*lotSize).toFixed(2))
  const funds=Math.min(available,equity?.net)
  if (equity?.enabled===false || ![available,funds,cost].every(Number.isFinite) || cost<=0 || funds<cost)
    throw Error('Insufficient available margin for one lot')
  const limit=Math.min(cap,Math.floor(funds/cost))
  let lots=1
  // Inclusive upper bounds rise by 10k, then 20k, then 30k, and so on.
  let upper=75000
  while (lots<limit && available>upper) {
    upper+=lots*10000
    lots++
  }
  return {lots,qty:lots*lotSize}
}

export const chartInterval=5*60*1000

// Use exchange candle starts and require uninterrupted, completed five-minute bars.
export function chartBreakeven(trade,bars,end) {
  const first=Math.ceil(trade.filledAt/chartInterval)*chartInterval
  let previous=null, count=0
  for (const [stamp,open,high,low,close] of bars) {
    const start=Date.parse(stamp)
    if (!(start>=first && start%chartInterval===0 && start+chartInterval<=end)) continue
    const valid=[open,high,low,close].every(x=>Number.isFinite(x) && x>0) &&
      low<=Math.min(open,close) && high>=Math.max(open,close)
    const clear=trade.type==='CE'?low>trade.entrySpot:high<trade.entrySpot
    if (!valid || !clear || start!==previous+chartInterval) count=0
    previous=start
    if (valid && clear && ++count===3) return true
  }
  return false
}

export function morningRange(date,bars) {
  const start=Date.parse(date+'T09:15:00+05:30')
  if (bars?.length!==105 || !bars.every(([ts,,h,l],i)=>
    Date.parse(ts)===start+i*60000 && h>=l && l>0)) return null
  return {high:Math.max(...bars.map(b=>b[2])),low:Math.min(...bars.map(b=>b[3]))}
}

export function chartReferences({pdh,pdl,levels=[]},open) {
  const gap=pdh>0 && pdl>0 && open>0 && (open>pdh || open<pdl)
  const prices=[pdh,pdl]
  if (gap) for (const ref of levels) prices.push(ref.level)
  return {gap,prices:[...new Set(prices.filter(x=>Number.isFinite(x) && x>0))]}
}

// Only compare consecutive live prices. The armed zone survives a restart.
export function breakout(mode,previous,price,history=[],range=null,firstRangeTick=false) {
  if (mode.profitBooked) return null
  const automatic=mode.enabled && mode.stops<SEMI_STOP_LIMIT
  const from=previous??price
  if (!mode.zone || !automatic) {
    const anchor=automatic?from:price
    const level=[...mode.levels,...history].filter(x=>x+30>=Math.min(from,price) && x-30<=Math.max(from,price))
      .sort((a,b)=>Math.abs(a-anchor)-Math.abs(b-anchor))[0]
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

// A gain of 200% means the option is worth three times its entry premium.
export function chartPremium(t,price) {
  if (!t.expiry || !(t.entryPremium>0 && Number.isFinite(price) && price>0)) return
  const steps=Math.floor(price/t.entryPremium+1e-10)-1
  if (steps>=2) {
    const pct=steps===2?75:(steps-1)*100
    t.lockedPct=Math.max(t.lockedPct??0,pct)
    t.premiumFloor=Math.max(t.premiumFloor??0,+(t.entryPremium*(1+t.lockedPct/100)).toFixed(8))
  }
  if (price<=t.premiumFloor) return 'lock_profit'
}

export function manualZone(zone,type,spot) {
  if (!zone || !(type==='CE'?spot>zone.high:spot<zone.low)) return null
  return {...zone,boundary:type==='CE'?zone.high:zone.low}
}
