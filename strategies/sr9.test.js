import test from 'node:test'
import assert from 'node:assert/strict'
import {identifyC6R3Levels} from './c6.js'
import {targetDay,c6,registry} from './targetRegistry.js'
import {chartReferences} from './c6Chart.js'
import {monthlyReplay} from './c6Monthly.js'
import {bsPremium,roundToStrike,scenarioCharges} from './optionPricing.js'
import {finish} from './ch.js'
import {observe,blocked} from './f7.js'
import {controller} from './chExecution.js'
import {replayC6} from './c6Replay.js'
import {initial,manage,closed,premium,simulationLots,size,zone} from './f7Risk.js'

const date='2026-12-21',pdhDate='2026-12-18',step=300000
const at=t=>Date.parse(date+'T'+t+'+05:30')
const start=Date.parse(pdhDate+'T09:15:00+05:30')
const noop=()=>{}
const range={pdhDate,pdh:25300,pdl:24700}
const rows=()=>Array.from({length:75},(_,i)=>[new Date(start+i*step).toISOString(),25000,25010,24990,25000])
const scan=bars=>identifyC6R3Levels(bars,range,date)
test('AUTO-off alert, chart, daily and monthly estimates share an SR2-only resistance',()=>{
  const previous=rows()
  previous[30][2]=25100
  const daily=[14,15,16,17,18,21].map(d=>['2026-12-'+d,25000,25300,24700,25000])
  const bars=[[date+'T09:15:00+05:30',25100,25150,25100,25150],
    [date+'T09:20:00+05:30',25150,25150,25050,25050]]
  const chart=chartReferences(date,daily,previous,bars,{...day(),legacyC6:true,c6:{levels:[]}})
  const swing=chart.refs.find(r=>r.level===25100)
  assert.equal(swing.type,'SR2_SWING_RESISTANCE')
  const s={...day(),c6:chart.info}
  let now=at('09:15')
  const e=controller(s,{now:()=>now,enabled:()=>false,connected:()=>true,occupied:()=>false,log:noop,save:noop})
  for (const price of [25100,25150,25101]) {
    now+=1000
    e.tick({at:now,open:25100,price})
    assert.equal(e.previewZone()?.level,price===25150?undefined:25100)
  }
  const session={date,lotSize:65,contract:{expiry:date,dates:new Set([date])}}
  now=at('09:25')
  const replay=replayC6({...session,daily,bars,info:chart.info,now,
    priceOption:bsPremium,charges:scenarioCharges,strikeFor:roundToStrike})
  assert.equal(replay.trades[0].reference,25100)
  assert.ok(replay.trades[0].exit)
  const month=monthlyReplay({sessions:[session],daily,bars:[...previous,...bars],minutes:[],now})
  assert.equal(month.trades,1)
  assert.equal(month.net,replay.net)
})

for (const {strategy} of registry) for (const mode of ['pending','position','same symbol','fill before position','other instrument','unavailable']) {
  test(strategy+' cancels automatic buy when manual activity appears during pricing: '+mode,async()=>{
    const s={...day(),strategy}
    let now=at('09:15'),priced=false,sent=0
    const e=controller(s,{now:()=>now,enabled:()=>true,connected:()=>true,occupied:()=>false,save:noop,log:noop,
      prepare:()=>({symbol:'NIFTY1CE',product:'MIS',qty:65}),price:()=>{priced=true;return 100},
      snapshot:()=>{
        if (!priced) return {positions:[],orders:[]}
        if (mode==='unavailable') throw Error('broker unavailable')
        if (mode==='other instrument') return {positions:[],orders:[],otherActivity:true}
        const key={tradingsymbol:mode==='same symbol'?'NIFTY1CE':'NIFTY1PE',product:'MIS'}
        if (mode==='position' || mode==='same symbol') return {positions:[{...key,quantity:65}],orders:[]}
        return {positions:[],orders:[{...key,order_id:'manual',transaction_type:'BUY',
          status:mode==='pending'?'OPEN':'COMPLETE',filled_quantity:mode==='pending'?0:65}]}
      },send:()=>{sent++},tag:()=> 'AUTO',freeze:65})
    await e.tick({at:now,price:25300,open:25300,high:25300,low:25300})
    now+=1000
    await e.tick({at:now,price:25400,high:25400,low:25300})
    assert.ok(priced)
    assert.equal(sent,0)
    assert.equal(s.trade,null)
    assert.equal(s.slCount,0)
    assert.equal(s.armed,false)
  })
}
const swings=bars=>scan(bars).levels.flatMap(r=>r.sources.filter(s=>s.origin==='SR2'))
for (const [side,index,level] of [['Resistance',2,25060],['Support',3,24940]]) {
  test('SR2 '+side+' survives through close without rejection requirement',()=>{
    const b=rows()
    b[72][index]=level
    const [ref]=swings(b)
    assert.equal(ref.side,side)
    assert.equal(ref.level,level)
    assert.ok(ref.untouchedRequired && ref.untouchedPassed)
    assert.match(ref.confirmationTime,/15:30/)
    assert.equal(swings(b.slice(0,-1)).length,0)
  })
  for (const offset of [-2,-1,1,2,20]) test('SR2 '+side+' equal wick '+offset,()=>{
    const b=rows()
    b[24][index]=b[24+offset][index]=level
    assert.ok(!swings(b).some(s=>s.formationStart.includes('11:15')))
  })
  test('SR2 '+side+' later crossing or missing bar invalidates evidence',()=>{
    const b=rows()
    b[24][index]=level
    b[74][index]=level+(index===2?1:-1)
    assert.equal(scan(b).invalidated.length,1)
    b.pop()
    assert.equal(swings(b).length,0)
  })
}
test('C6-R3 and SR2 at one price preserve both classifications and neighbouring levels',()=>{
  const b=rows()
  for(let i=0;i<6;i++) b[i][2]=25060
  b[20][2]=25060.05
  b[25][2]=25060
  const levels=scan(b).levels
  const matched=levels.filter(r=>r.level===25060)
  assert.equal(matched.length,1)
  assert.deepEqual(new Set(matched[0].sources.map(s=>s.origin)),new Set(['C6-R3','SR2']))
  assert.ok(levels.some(r=>r.level===25060.05))
})

const ref={name:'SR2 Support',type:'SR2_SWING_SUPPORT',level:25000,sources:[]}
const day=()=>({...targetDay(date),...range,average:1,expiryDay:false,session:1,fourSL:true,
  levels:[{name:'PDH',level:25300},{name:'PDL',level:24700}],
  c6:{available:true,levels:[ref,{...ref,level:25010}]}})
const tick=(s,time,price,open=25000)=>observe(s,{at:at(time),price,open},noop,true)
const position=()=>({strategy:c6.strategy,reference:ref,type:'CE',entrySpot:25040,entryPremium:100,
  at:at('09:16'),slLevel:24962.5,initialSL:24962.5,changes:[],v2:[],o1:[],outside:0})
test('SR9 opening selection, nearest tie, gap exclusion and activation at PDH',()=>{
  for(const [open,want] of [[25005,25000],[25009,25010],[25299,25300],[25301,25300]]) {
    const s=day()
    s.c6.levels.push({...ref,level:25299})
    tick(s,'09:15',open,open)
    assert.equal(s.touchedLevel.level,want)
    assert.equal(s.eligible.some(r=>r.sources),open<=25300)
  }
})
test('outside opening uses observed extreme and strict 0.35 percent cap',()=>{
  const s=day()
  s.c6.levels=[{...ref,level:24910}]
  tick(s,'09:15',25000)
  tick(s,'09:16',24910)
  const t=tick(s,'09:16:01',24898)
  assert.equal(t.type,'PE')
  assert.equal(t.initialSL,24968.5)
  assert.equal(initial({zones:[zone(ref,'09:15')],low:24912.5},'CE',25012,true).initialSL,24912.5)
})
for(const type of ['CE','PE']) test('confirmed SL permits fresh same-minute '+type+' at retained SR2 level',()=>{
  const s=day()
  tick(s,'09:15',25000)
  s.trade=position()
  s.exit={reason:'sl',at:at('11:01:01'),filledAt:at('11:01:03')}
  finish(s,at('11:01:04'),-650,90,noop,closed)
  finish(s,at('11:01:04'),-650,90,noop,closed)
  assert.equal(s.slCount,1)
  tick(s,'11:01:04',25000)
  assert.equal(tick(s,'11:01:05',24950),undefined)
  assert.equal(s.armed,false)
  tick(s,'11:01:06',25010)
  const t=tick(s,'11:01:07',type==='PE'?24960:25040)
  assert.equal(t.type,type)
  assert.equal(t.reference.level,25000)
  assert.equal(t.initialSL,type==='CE'?24967.5:25032.5)
})
test('AUTO reactivation after a stop cannot switch to another nearby level',()=>{
  const s=day()
  tick(s,'09:15',25000)
  s.slCount=1
  s.spot=25010
  controller(s,{now:()=>at('09:16'),save:noop}).activate()
  assert.equal(s.touchedLevel.level,25000)
  assert.equal(s.armed,false)
})
test('V2 excludes favourable candle and resets on a wick-only overlap',()=>{
  const t=position()
  const first=at('09:20')
  manage(t,null,25041,first+1,noop)
  for(let i=0;i<9;i++) {
    const stamp=first+i*step
    manage(t,{at:stamp,open:i===2?25040:25030,low:25025,high:25060,close:i===1?25025:25050},25045,stamp+step,noop)
    if (i===0 || i===2) assert.equal(t.v2.length,0)
    if (i===5) assert.equal(t.slLevel,24962.5)
  }
  assert.equal(t.v2.length,6)
  assert.equal(t.slLevel,24967.5)
  assert.equal(t.o1.length,6)
  assert.equal(t.mfe,5)
})
test('temporary expiry preserves stronger protection and reports prevented widening',()=>{
  const t={...position(),temporary:24990,slLevel:24990,expires:at('10:16')}
  const messages=[]
  assert.equal(manage(t,null,24990,t.expires,e=>messages.push(e)),'sl')
  assert.equal(t.slLevel,24990)
  assert.ok(messages.includes('TEMPORARY_WIDENING_BLOCKED'))
})
test('temporary expiry tightens immediately if new boundary already breached',()=>{
  const t={...position(),temporary:24920,slLevel:24920,expires:at('10:16')}
  assert.equal(manage(t,null,24965,t.expires,noop),'dynamic_sl')
  assert.equal(t.slLevel,24967.5)
})
for (const expiry of [true,false]) test('SR9 premium observations and cutoff, expiry '+expiry,()=>{
  const t={...position(),session:1,expiry}
  for (const p of [150,200,300,400,105]) assert.equal(premium(t,p,noop,true),undefined)
  assert.equal(t.highestPct,300)
  assert.equal(t.premiumFloor,undefined)
  const s=day()
  s.expiryDay=expiry
  tick(s,'09:15',25000)
  assert.equal(blocked(s,'14:00'),'Entry cutoff')
})
test('simulation reduces lots with losses and refuses insufficient funds',()=>{
  assert.deepEqual([30000,100000,130000,160000,129999,99999,1e7].map(simulationLots),[1,2,3,4,2,1,80])
  assert.equal(size(6500,6500,100,65,130,()=>1,true).lots,0)
})

test('sufficient tick coverage and observed premiums take priority over candle estimates',()=>{
  const start=at('09:15')
  const result=replayC6({date,info:day().c6,
    daily:[14,15,16,17,18].map(d=>['2026-12-'+d,25000,25300,24700,25000]),
    ticks:[25000,25050,24960].map((price,i)=>({price,at:start+i*1000})),
    now:start+2000,contract:{expiry:date,dates:new Set([date])},lotSize:65,
    strikeFor:()=>25050,premiumAt:({at})=>at===start+1000?100:65,
    priceOption:()=>assert.fail('unexpected estimate'),charges:()=>0})
  assert.equal(result.interval,0)
  assert.equal(result.net,-35*65)
  assert.equal(result.trades[0].exitSpot,24960)
})

test('restart and duplicate spot callbacks cannot duplicate a stopped position or allowance',async()=>{
  let s=day(),now=at('09:15'),net=0
  const orders=[],key={tradingsymbol:'mock',product:'MIS'}
  const io={now:()=>now,log:noop,save:noop,enabled:()=>true,connected:()=>true,occupied:()=>false,
    price:()=>100,freeze:65,tag:()=>String(orders.length+1),closed:noop,
    prepare:()=>({...key,symbol:'mock',qty:65,lotSize:65}),
    snapshot:()=>({positions:[{...key,quantity:net}],orders}),
    send(t,side,qty,price,tag) {
      net+=side==='BUY'?qty:-qty
      orders.push({...key,order_id:tag,transaction_type:side,quantity:qty,filled_quantity:qty,
        status:'COMPLETE',average_price:side==='BUY'?price:80,
        exchange_update_timestamp:new Date(now+330*60000).toISOString().slice(0,19)})
      return tag
    }}
  let engine=controller(s,io)
  await engine.tick({at:now,open:25000,price:25000})
  now+=1000
  await engine.tick({at:now,price:25050})
  now+=2000
  await engine.heartbeat()
  assert.equal(s.trade.confirmedQty,65)
  s.trade.slLevel=25000
  s=JSON.parse(JSON.stringify(s))
  engine=controller(s,io)
  now+=1000
  await Promise.all([engine.tick({at:now,price:25000}),engine.tick({at:now,price:25000})])
  now+=2000
  await engine.heartbeat()
  now+=2000
  await engine.heartbeat()
  assert.equal(net,0)
  assert.equal(s.slCount,1)
  assert.equal(s.tradeHistory.length,1)
  assert.deepEqual(orders.map(o=>o.transaction_type),['BUY','SELL'])
  assert.equal(s.armed,false)
})

test('changed ATM blocks a stale intent without consuming a stop',async()=>{
  let now=at('09:15')
  const s=day()
  const e=controller(s,{now:()=>now,enabled:()=>true,connected:()=>true,occupied:()=>false,
    log:noop,save:noop,price:()=>100,currentATM:()=>false,
    prepare:()=>({symbol:'mock',qty:65,product:'MIS'}),snapshot:()=>({orders:[],positions:[]}),
    send:()=>assert.fail('stale intent')})
  await e.tick({at:now,open:25000,price:25000})
  now+=1000
  await e.tick({at:now,price:25050})
  assert.match(s.notice,/ATM changed/)
  assert.equal(s.slCount,0)
  assert.equal(s.trade,null)
  assert.equal(s.firstSignal,undefined)
})
