import test from 'node:test'
import assert from 'node:assert/strict'
import {chartSession,highlight,levelColor,candleTime,levelSession,submitChartLevels} from './liveChart.js'

const date='2026-12-30'
const at=t=>Date.parse(date+'T'+t+'+05:30')

test('Submit and CLEAR switch to chart only at 15:30 IST and cannot leak into tomorrow',()=>{
  const before=at('15:29:59'),close=at('15:30:00')
  const requests=[],marks=[]
  const submit=(session,levels,time)=>submitChartLevels(session,levels,m=>marks.push(m.levels),
    (path,body)=>requests.push([path,body]),time)
  submit(levelSession(before),[25000],before)
  submit(levelSession(before),[],before)
  submit(levelSession(close),[25100],close)
  submit(levelSession(close),[],at('23:59:59'))
  submit(levelSession(close),[25200],Date.parse('2026-12-31T00:00:00+05:30'))
  assert.deepEqual(marks,[[25100],[]])
  assert.deepEqual(requests,[[25000],[]].map(levels=>['chart-order',{action:'levels',levels}]))
})
const refs=[
  {name:'SR2 Resistance',type:'SR2_SWING_RESISTANCE',level:25000},
  {name:'C6-R3 Support',type:'C6_R3_SUPPORT',level:25040}
]
const create=()=>chartSession({date,c6Overlay:{refs},selectedDayCandles:[
  [date+'T09:15:00+05:30',24950,24960,24940,24955]
]})
test('live zone remains selected through overlap, transfers immediately, then disappears',()=>{
  const s=create()
  const prices=[24950,24970,25010,25030,25037.5,25040,25060,25020,25000,24950]
  assert.deepEqual(prices.map((price,i)=>s.push({price,at:at('09:16')+i*1000}).active?.level??null),
    [null,25000,25000,25000,25000,25040,25040,25040,25000,null])
  assert.notEqual(levelColor(refs[0]),levelColor(refs[1]))
})
test('candles preserve snapshot extremes and roll at five-minute IST boundaries',()=>{
  const s=create()
  s.push({at:at('09:19:58'),price:24980})
  s.push({at:at('09:19:59'),price:24943})
  s.push({at:at('09:20:00'),price:24971})
  assert.deepEqual(s.candles,[
    {time:candleTime(at('09:15')),open:24950,high:24980,low:24940,close:24943},
    {time:candleTime(at('09:20')),open:24971,high:24971,low:24971,close:24971}
  ])
  for (const stamp of [at('09:19'),at('15:30'),at('09:21')+86400000,NaN])
    assert.equal(s.push({at:stamp,price:9999}),undefined)
  assert.equal(s.candles.at(-1).close,24971)
})
test('width contracts at 10:15 and fallback references wait for noon',()=>{
  const early=highlight(refs,null,25035,at('10:14:59'),25000)
  assert.equal(early.level,25000)
  const late=highlight(refs,early,25035,at('10:15'))
  assert.equal(late.level,25040)
  assert.equal(late.width,0.13)
  const fallback=[{name:'Day high',from:'12:00',level:25200}]
  assert.equal(highlight(fallback,null,25200,at('11:59')),null)
  assert.equal(highlight(fallback,null,25200,at('12:00')).level,25200)
})
