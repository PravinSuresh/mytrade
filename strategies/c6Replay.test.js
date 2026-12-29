import test from 'node:test'
import assert from 'node:assert/strict'
import {replayContract,replayC6} from './c6Replay.js'

const date='2026-12-23'
const start=Date.parse(date+'T09:15:00+05:30')
const daily=[16,17,18,21,22].map(d=>['2026-12-'+d,25000,25300,24700,25000])
const bar=(i,o=25000,h=o,l=o,c=o)=>[new Date(start+60000*i).toISOString(),o,h,l,c]
const info={available:true,levels:[{name:'C6-R3 Support',level:25000,sources:[]}]}
const contract=replayContract(date,daily,new Set(['2026-12-22','2026-12-29']),()=> '2026-12-29')
function replay(minutes,extra={}) {
  return replayC6({date,daily,info,minutes,bars:[bar(0)],contract,lotSize:65,
    strikeFor:s=>Math.round(s/50)*50,charges:()=>50,now:start+minutes.length*60000,
    priceOption:(type,s,k)=>100+(type==='CE'?1:-1)*(s-k),...extra})
}
for(const sign of [1,-1]) test('models five lots on a fixed ATM strike through '+(sign>0?'CE':'PE')+' stop',()=>{
  const first=sign>0?bar(0,25000,25045,25000,25045):bar(0,25000,25000,24955,24955)
  const second=sign>0?bar(1,25045,25045,24960,24960):bar(1,24955,25040,24955,25040)
  const model=replay([first,second])
  const t=model.trades[0]
  assert.equal(model.qty,325)
  assert.equal(t.type,sign>0?'CE':'PE')
  assert.equal(t.strike,25000+sign*50)
  assert.equal(t.entry,'09:15')
  assert.equal(t.exit,'09:16')
  assert.match(t.exitReason,/Spot SL/)
  assert.equal(t.exitPremium,100+sign*(t.exitSpot-t.strike))
  assert.equal(model.net,Math.round((t.exitPremium-t.entryPremium)*325*100)/100-50)
  assert.equal(t.net,model.net)
})
test('L11 lock closes at profit and excludes subsequent entries',()=>{
  const r=replay([bar(0,25000,25120,25000,25120),bar(1,25120,25120,25020,25020),bar(2,25020,25050,24900,24900)])
  assert.equal(r.trades.length,1)
  assert.equal(r.trades[0].exitReason,'L11 premium floor')
  assert.ok(r.net>0)
})
test('expiry session ignores L11 and open P&L is excluded',()=>{
  const r=replay([bar(0,25000,25120,25000,25120),bar(1,25120,25120,25020,25020)],
    {contract:{expiry:date,dates:new Set([date])}})
  assert.equal(r.trades[0].exit,undefined)
  assert.equal(r.net,0)
})
test('five-minute fallback squares off at 15:15 without looking past the open',()=>{
  const bars=Array.from({length:73},(_,i)=>bar(i*5,25045))
  bars[0]=bar(0,25000,25045,25000,25045)
  bars[72]=bar(360,25046,25200,24800,24900)
  const r=replay([],{bars,now:start+360*60000})
  assert.equal(r.interval,5)
  assert.equal(r.trades[0].exit,'15:15')
  assert.equal(r.trades[0].exitSpot,25046)
})
test('no fabricated trades from a forming candle, missing bars or missing daily history',()=>{
  assert.equal(replay([bar(0,25000,25200,25000,25200)],{now:start+10000}).trades.length,0)
  assert.equal(replay([bar(0),bar(2,25000,25200,25000,25200)],{now:start+180000}).trades.length,0)
  assert.equal(replay([bar(0)],{daily:daily.slice(1)}).trades.length,0)
})
test('holiday-adjusted contract preferred, distant archive ignored',()=>{
  const weekly=()=> '2026-12-29'
  assert.equal(replayContract(date,daily,new Set(['2026-12-28']),weekly).expiry,'2026-12-28')
  assert.equal(replayContract(date,daily,new Set(['2027-01-19']),weekly).expiry,weekly())
})
test('a wide wick crosses the stop within a tenth of a point',()=>{
  const r=replay([bar(0,25000,25210,24900,25001)],{contract:{expiry:date,dates:new Set([date])}})
  const t=r.trades[0]
  assert.match(t.exitReason,/Spot SL/)
  assert.ok(Math.abs(t.exitSpot-t.sl)<=0.101)
})

