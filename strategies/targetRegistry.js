import {targetModeConfig as h, newDay} from './ch.js'

import {MAX_LOTS, STEP} from './lotSizing.js'
export const f7 = {
  strategy:'F7_L11_O1_V2_R2_S4', name:'F7 L11 O1 – Moderate SL Allocation (3+1 Carry)', version:1,
  marketOpenTime:h.marketOpenTime, openingStrategyEndTime:h.openingStrategyEndTime,
  reduce:'10:15', fallback:'11:30', noon:h.afternoonSessionStart, cutoff:'14:00', squareOffTime:h.squareOffTime,
  early:0.15, late:0.13, accelerated:0.045, threshold:0.85, extreme:0.35, fraction:0.65,
  morning:3, base:1, maxStops:4, candles:6, duration:3600000,
  locks:[[50,10],[70,20],[100,30],[150,50]],
  startingCapital:40000, milestone:STEP, maxLots:MAX_LOTS,
  description:'A NIFTY ATM option-buying strategy that trades breakouts of previous-day and untouched historical levels. It filters selected low-volatility entries, dynamically adjusts index-based stop-losses using five-minute candle behaviour, applies moderate premium profit locks on non-expiry days and permits a maximum of four daily stop-losses with restricted afternoon carry-forward.'
}
export const registry = [f7,{...h,name:h.strategy,version:1,description:'Buys immediate spot breakouts with a fixed entry-based stop, one possible opening reversal and stepped premium locks.'}]
export const isF7 = s => s?.strategy === f7.strategy
export const started = s => !!(s.firstSignal || s.tradeHistory?.length || s.slCount || s.profitBooked)
export function chooseStrategy(active,id,date,states) {
  if (!registry.some(r=>r.strategy===id) || states.some(s=>s.invalid || s.trade || s.pending || s.fault)) return null
  return states.some(started) && id!==active?{active,pending:id,date}:{active:id}
}
export function targetDay(date,saved,id=f7.strategy) {
  if (registry.some(r=>r.strategy===saved?.strategy) &&
      (saved.trade || saved.pending || saved.date===date && (started(saved) || saved.strategy===id || saved.fault))) return saved
  if (saved && !registry.some(r=>r.strategy===saved.strategy) &&
      (saved.openTrade || saved.trade || saved.pending || saved.date===date && (saved.dayDone || saved.status!=='idle' || started(saved))))
    return {...newDay(date,saved),invalid:true,fault:'Legacy trading state requires review'}
  const s=newDay(date,saved?.strategy===h.strategy && id===h.strategy ? saved : undefined)
  if (saved?.trade || saved?.pending || saved?.openTrade) return newDay(date,saved)
  s.strategy=id
  s.availableCapital=saved?.availableCapital ?? (isF7(s)?f7:h).startingCapital
  return s
}
