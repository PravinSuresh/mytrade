import {parentPort,workerData} from 'node:worker_threads'
import {replayC6} from './c6Replay.js'
import {identifyC6R3Levels} from './c6.js'
import {bsPremium,scenarioCharges,roundToStrike} from './optionPricing.js'
import {dailyLevels,dateIST} from './ch.js'

function groupByDay(rows) {
  const map=new Map()
  for (const row of rows) {
    const date=row[0].slice(0,10)
    if (!map.has(date)) map.set(date,[])
    map.get(date).push(row)
  }
  for (const bars of map.values()) bars.sort((a,b)=>Date.parse(a[0])-Date.parse(b[0]))
  return map
}

export function monthlyReplay({sessions,daily,bars,minutes,now,fourSL=true}) {
  const five=groupByDay(bars),one=groupByDay(minutes)
  const result={net:0,gross:0,charges:0,trades:0,wins:0,losses:0,days:0,skipped:[],partial:[],
    fallback:0,estimatedContracts:0,open:0,asOf:dateIST(now)}
  for (const {date,contract,lotSize,estimatedLot} of [...sessions].sort((a,b)=>a.date.localeCompare(b.date))) {
    if (date>result.asOf) continue
    try {
      const levels=dailyLevels(date,daily)
      const info=identifyC6R3Levels(five.get(levels.pdhDate)??[],levels,date)
      const selected=five.get(date)
      if (!selected?.length || Date.parse(selected[0][0])!==Date.parse(date+'T09:15:00+05:30'))
        throw Error('No opening candle')
      const replay=replayC6({date,daily,info,minutes:one.get(date)??[],bars:selected,fourSL,capital:30000+result.net/100,
        contract,lotSize,estimatedLot,priceOption:bsPremium,charges:scenarioCharges,strikeFor:roundToStrike,now})
      if (!replay.through) throw Error('Missing input')
      if (!info.available || replay.incomplete) result.partial.push(date)
      if (replay.interval===5) result.fallback++
      if (estimatedLot || contract.estimatedExpiry) result.estimatedContracts++
      result.days++
      for (const t of replay.trades) {
        if (!t.exit) {result.open++;continue}
        result.trades++
        if (t.net>0) result.wins++
        if (t.net<0) result.losses++
        for (const key of ['net','gross','charges']) result[key]+=Math.round(t[key]*100)
      }
    } catch { result.skipped.push(date) }
  }
  for (const key of ['net','gross','charges']) result[key]=result.days?result[key]/100:null
  return result
}

if (parentPort && workerData?.monthly) parentPort.postMessage(monthlyReplay(workerData.monthly))
