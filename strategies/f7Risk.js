import {f7 as c,c6,isC6,isSR9} from './targetRegistry.js'
import {marginLots,minimumMargin} from './lotSizing.js'
import {clock,ist} from './ch.js'

export const round = n=>Number(n.toFixed(8))
export const bucket = at=>Math.floor(at/300000)*300000
export const opposite = (z,type)=>type==='CE'?z.lower:z.upper
export function zone(ref,time,width) {
  const config=isC6(ref)?c6:c
  width??=time<config.reduce?config.early:config.late
  const d=ref.level*width/100
  return {...ref,width,lower:round(ref.level-d),upper:round(ref.level+d)}
}
export function allocation(s,time) {
  if (s.fourSL) {
    const remaining=Math.max(0,c.maxStops-s.slCount)
    return {morningLeft:remaining,carry:0,afternoonLeft:remaining,remaining}
  }
  const morningLeft=Math.max(0,c.morning-s.slCountPreNoon)
  const carry=Math.min(1,morningLeft)
  const afternoonLeft=Math.max(0,c.base+carry-s.slCountPostNoon)
  return {morningLeft,carry,afternoonLeft,remaining:Math.min(c.maxStops-s.slCount,time<c.noon?morningLeft:afternoonLeft)}
}
export const eligibleLots = marginLots
export const simulationLots = funds=>funds>=100000?Math.min(80,2+Math.floor((funds-100000)/30000)):1
export function size(capital,margin,price,lot,freeze,charges,simulation=false) {
  if (![capital,margin,price,lot,freeze].every(Number.isFinite) || price<=0 || !Number.isSafeInteger(lot) || lot<=0)
    throw Error('Missing capital or contract data')
  let affordable=Math.min(c.maxLots,Math.floor(freeze/lot))
  const funds=Math.min(capital,margin)
  while (affordable>0) {
    const qty=lot*affordable
    if (price*qty+charges(price,price,qty)<=funds) break
    affordable--
  }
  const eligible=simulation?simulationLots(margin):eligibleLots(margin), lots=Math.min(eligible,affordable)
  return {eligible,affordable,lots,qty:lots*lot,margin,capital,next:simulation && eligible===1?100000:eligible<c.maxLots?minimumMargin(eligible+1):null}
}

export function premium(t,price,log,disableLock=false) {
  if (!(t.entryPremium>0 && price>0 && Number.isFinite(price))) return
  t.currentPremium=price
  t.peakPremium=Math.max(t.peakPremium??t.entryPremium,price)
  t.profitPct=round((price/t.entryPremium-1)*100)
  t.highestPct=round((t.peakPremium/t.entryPremium-1)*100)
  const lock=!disableLock && !t.expiry && c.locks[t.session-1]
  if (!lock) return
  if (!t.premiumFloor && t.highestPct>=lock[0]) {
    t.lockedPct=lock[1]
    t.premiumFloor=round(t.entryPremium*(1+lock[1]/100))
    log('L11 activated',{floor:t.premiumFloor,price})
  }
  if (price<=t.premiumFloor) return 'lock_profit'
}

export function initial(s,type,spot,accelerated) {
  const z=s.zones[0], ce=type==='CE'
  const adverse=v=>ce?v<spot:v>spot
  let sl=opposite(z,type), source='Opposite boundary'
  if (accelerated) {
    const delta=(ce?s.low:s.high)-z.level
    const cap=round(Math.abs(delta)*100/z.level)>c.extreme
    sl=round(z.level+delta*(cap?c.fraction:1))
    source=cap?'Reduced opening extreme':'Opening extreme'
  }
  const temp=ce?s.special?.low:s.special?.high
  if (temp>0 && adverse(temp)) return {initialSL:temp,slLevel:temp,source:'Temporary candle',temporary:temp}
  if (adverse(sl)) return {initialSL:sl,slLevel:sl,source}
}

export function manage(t,bar,spot,at,log) {
  const ce=t.type==='CE', sign=ce?1:-1
  const ref=t.reference, reduced=opposite(zone(ref,c.reduce),t.type)
  function revise(value,reason,expiry=false) {
    // A tighter temporary stop can mask a permanent adjustment until expiry.
    if (!expiry && (t.permanent==null || sign*(value-t.permanent)>0)) t.permanent=value
    if (!expiry && sign*(value-t.slLevel)<=0) return
    const event={previous:t.slLevel,revised:value,level:ref.level,spot,time:ist(at),reason,bar,widened:sign*(value-t.slLevel)<0}
    t.changes.push(event)
    t.slLevel=value
    t.source=reason
    t.activatedAt=at
    log(isSR9(t) && !expiry ? reason.split(' ')[0]+'_SL_UPDATED':'SL modification',event)
  }
  if (bar && bar.at>=(t.filledAt??t.at) && bar.at>(t.lastBar??0)) {
    const z=zone(ref,clock(bar.at))
    t.lastBar=bar.at
    if ([z.upper,z.lower].some(v=>bar.low<=v && bar.high>=v)) t.intersection=bar
    const outside=ce?bar.close>z.upper:bar.close<z.lower
    if (t.o1.length<c.candles && !t.o1Incomplete) {
      t.o1.push(bar)
      if (outside) t.outside++
      if (t.o1.length===c.candles) {
        log('O1 evaluation',{outside:t.outside})
        if (t.outside===c.candles) revise(ref.level,'O1 reference')
        else if (t.o1.some(b=>{
          const bounds=zone(ref,clock(b.at))
          return b.close>=bounds.lower && b.close<=bounds.upper
        })) revise(isSR9(t)?opposite(z,t.type):reduced,'O1 inside')
      }
    }
    if (t.favourable && (!isSR9(t) || t.favourableAt==null || bar.at>t.favourableAt) &&
        Math.max(bar.open,bar.close)>=z.lower && Math.min(bar.open,bar.close)<=z.upper) {
      if (t.v2.at(-1)?.at!==bar.at-300000) t.v2=[]
      t.v2.push(bar)
      if (t.v2.length>c.candles) t.v2.shift()
      if (t.v2.length===c.candles) {
        if (!t.v2Activated) log('V2 activation',{bar,reduced})
        t.v2Activated=true
        revise(reduced,'V2 overlap')
      }
    } else t.v2=[]
  }
  // Older saved trades may have recorded six qualifying closes but lost the
  // reference stop. Restore it once, without replaying candles or past exits.
  if (t.expires && t.o1.length===c.candles && t.outside===c.candles &&
      (t.permanent==null || sign*(ref.level-t.permanent)>0)) {
    revise(ref.level,'O1 reference')
  }
  if (t.temporary && at>=t.expires) {
    delete t.temporary
    const normal=opposite(zone(ref,clock(at)),t.type)
    const next=t.permanent!=null && sign*(t.permanent-normal)>0?t.permanent:normal
    if (isSR9(t) && sign*(next-t.slLevel)<0) {
      t.source='Retained tighter stop'
      log('TEMPORARY_WIDENING_BLOCKED',{at,spot,current:t.slLevel,candidate:next})
    } else revise(next,'Temporary SL expired',true)
  }
  const move=sign*(spot-t.entrySpot)
  if (move>0 && !t.favourable) {
    t.favourable=true
    if (isSR9(t)) t.favourableAt=at
  }
  if (isSR9(t)) {
    t.mfe=Math.max(t.mfe??0,move)
    t.mae=Math.max(t.mae??0,-move)
  }
  if (sign*(spot-t.slLevel)<=0) return t.changes.length?'dynamic_sl':'sl'
}

export function closed(s,t,x,exitPrem,now,log) {
  const fill=x.filledAt??now, time=clock(fill)
  const manual=['manual','external close'].includes(x.reason)
  const direction=t.type==='CE'?1:t.type==='PE'?-1:0
  const risk=round(direction*(t.entrySpot-t.initialSL))
  const adverse=round(direction*(t.entrySpot-x.price))
  const retry=manual && exitPrem>0 && exitPrem<=t.entryPremium &&
    [t.entrySpot,t.initialSL,x.price].every(v=>Number.isFinite(v)&&v>0) && risk>0
  const stop=['sl','dynamic_sl'].includes(x.reason) || (retry && 2*adverse>=risk)
  if (retry) {
    s.manualReentry=true
    if (isSR9(s)) s.reentryAt=Math.max(now,fill,s.lastTick||0)+1
    log('Manual exit allowance',{risk,adverse,consumed:stop})
  }
  s.special=null
  if (stop) {
    s.reentryAt=isSR9(s)?Math.max(now,fill,s.lastTick||0)+1:bucket(fill)+300000
    s.armed=false
    s.slCount++
    if (time<c.noon) s.slCountPreNoon++
    else s.slCountPostNoon++
    if (!manual && x.at-(t.filledAt??t.at)<=c.duration && t.intersection?.at<bucket(x.at)) s.special=t.intersection
    log(isSR9(s)?'SL_EXIT_CONFIRMED':'SL execution',{time,count:s.slCount,special:s.special})
  }
  s.profitBooked=exitPrem!=null && exitPrem>t.entryPremium
  log('capital adjustment',{capital:s.availableCapital})
  if (s.profitBooked || (!stop && !retry) || !allocation(s,c.noon).afternoonLeft || s.slCount>=c.maxStops || clock(now)>=c.cutoff) {
    s.dayDone=true
    s.status='done'
    s.reason=s.profitBooked?'Profit booked':!stop?x.reason:clock(now)>=c.cutoff?'Entry cutoff':'SL allowance exhausted'
    log(s.profitBooked?'PROFIT_EXIT_DAY_COMPLETE':s.slCount>=4?'DAILY_SL_EXHAUSTED':'trading stopped',{reason:s.reason})
  }
}
