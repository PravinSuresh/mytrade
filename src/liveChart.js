import {clock,dateIST} from '../strategies/ch.js'
import {zone} from '../strategies/f7Risk.js'

export function levelSession(at) {
  return dateIST(at)+(clock(at)>='15:30'?'-local':'-server')
}

export function submitChartLevels(session,levels,preview,update,now=Date.now()) {
  if (session!==levelSession(now)) return
  if (session.endsWith('-local')) return preview({session,levels:[...new Set(levels)]})
  return update('chart-order',{action:'levels',levels})
}

export const chartTime=at=>Math.floor((at+19800000)/1000)
export const candleTime=at=>chartTime(Math.floor(at/300000)*300000)
export const asCandle=([stamp,open,high,low,close])=>({time:chartTime(Date.parse(stamp)),open,high,low,close})

export function nextCandle(old,{at,price}) {
  const time=candleTime(at)
  if (!old || time>old.time) return {time,open:price,high:price,low:price,close:price}
  if (time<old.time) return old
  return {...old,high:Math.max(old.high,price),low:Math.min(old.low,price),close:price}
}

export function levelColor(r) {
  if (r.name==='PDH') return '#ff617e'
  if (r.name==='PDL') return '#28ce93'
  if (r.historical) return '#bc8cff'
  if (r.name.startsWith('G3')) return r.name.endsWith('High')?'#ffd445':'#f5af28'
  if (r.name.startsWith('Day ')) return r.name.endsWith('high')?'#ff73c9':'#e89af5'
  const resistance=r.type?.endsWith('RESISTANCE') || r.name.includes('Resistance')
  if (r.type?.startsWith('SR2')) return resistance?'#ff903b':'#a4ed55'
  return resistance?'#5598ff':'#34e1f6'
}

// Recalculate membership from spot, never from a candle's retained wick.
export function highlight(refs,active,price,at,previous=price) {
  const time=clock(at)
  const hits=refs.filter(r=>!r.from || r.from<=time).map(r=>zone(r,time))
    .filter(z=>price>=z.lower && price<=z.upper)
  const retained=hits.find(z=>z.level===active?.level && z.name===active.name)
  if (retained) return retained
  const daily=z=>Number(z.name==='PDH'||z.name==='PDL')
  return hits.sort((a,b)=>daily(b)-daily(a) ||
    Math.abs(a.level-previous)-Math.abs(b.level-previous) || a.level-b.level)[0]??null
}

export function chartSession(snapshot) {
  const candles=snapshot.selectedDayCandles.map(asCandle)
  let active=null,lastAt=0
  const refs=snapshot.c6Overlay.refs
  return {candles,refs,
    push(tick,extra=[]) {
      const {price,at}=tick
      if (!Number.isFinite(at) || !Number.isFinite(price) || price<=0 || at<lastAt ||
          dateIST(at)!==snapshot.date || clock(at)<'09:15' || clock(at)>='15:30') return
      const old=candles.at(-1)
      const candle=nextCandle(old,tick)
      if (old && candle===old) return
      lastAt=at
      active=highlight([...refs,...extra],active,price,at,old?.close)
      if (!old || candle.time>old.time) candles.push(candle)
      else candles[candles.length-1]=candle
      return {candle,active}
    }}
}
