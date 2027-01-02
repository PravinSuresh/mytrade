import test from 'node:test'
import assert from 'node:assert/strict'
import {newDay} from './ch.js'
import {controller} from './chExecution.js'

import {chartEntryOpen,chartBreakeven,chartReferences,breakout,chartLots,morningRange,manualZone,expiredLevels} from './chartSemi.js'

test('default PDH and PDL zones work without submitted prices for every opening',()=>{
  const daily={pdh:25100,pdl:24900,levels:[{level:25100},{level:24700}]}
  for (const open of [undefined,25000,25100,24900,25200,24800]) {
    const {gap,prices}=chartReferences(daily,open)
    assert.equal(gap,open===25200 || open===24800)
    assert.deepEqual(prices,gap?[25100,24900,24700]:[25100,24900])
    for (const enabled of [true,false]) for (const level of [25100,24900]) for (const sign of [1,-1]) {
      const mode={enabled,levels:[],stops:0}
      const edge=level+sign*30
      assert.equal(breakout(mode,null,edge,prices),null)
      assert.deepEqual(mode.zone,{level,low:level-30,high:level+30})
      const signal=breakout(mode,edge,edge+sign,prices)
      const type=sign===1?'CE':'PE'
      if (enabled) assert.equal(signal.type,type)
      else assert.equal(signal,null)
      assert.equal((signal??manualZone(mode.zone,type,edge+sign)).boundary,edge)
    }
  }
})

for (const type of ['CE','PE']) test(type+' requires three whole favourable candles after fill',async()=>{
  const date='2027-01-04', sign=type==='CE'?1:-1
  const start=Date.parse(date+'T10:00:00+05:30'), step=300000
  const trade={type,entrySpot:25000,filledAt:start+1000,confirmedQty:65,revision:0,
    slLevel:25000-sign*40,targetLevel:25000+sign*120,at:start}
  const bar=i=>{
    const p=25000+sign*10
    return [new Date(start+i*step).toISOString(),p,p+5,p-5,p]
  }
  const bars=[0,1,2,3,4,5].map(bar)
  assert.equal(chartBreakeven(trade,bars,start+4*step-1),false)
  assert.equal(chartBreakeven(trade,bars,start+4*step),true)
  assert.equal(chartBreakeven(trade,[bar(1),bar(3),bar(4)],start+5*step),false)
  bars[2][type==='CE'?3:2]=25000
  assert.equal(chartBreakeven(trade,bars,start+5*step),false)
  assert.equal(chartBreakeven(trade,bars,start+6*step),true)
  for (const semi of [false,true]) {
    let saved,now=start+5*step
    const t={...trade,breakout:semi?{level:24960}:null}
    if (semi) t.slLevel=25000+sign*5
    const state={...newDay(date),chartManual:true,trade:t,status:'active',lastTick:start}
    const io={now:()=>now,log:()=>{},connected:()=>true,chartBars:async()=>bars,save:s=>{saved=structuredClone(s)}}
    const engine=controller(state,io)
    await engine.tick({at:now,price:25000+sign*30})
    assert.ok(!t.breakeven)
    now+=step
    await engine.tick({at:now,price:25000+sign*30})
    assert.equal(saved.trade.slLevel,semi?25000+sign*5:25000)
    assert.equal(saved.trade.breakeven,true)
    assert.equal(t.revision,1)
    assert.equal(engine.changeLevel(t.at,1,'slLevel',25000-sign*10),false)
  }
})

test('chart entry window includes open and excludes 14:00',()=>{
  assert.equal(chartEntryOpen('09:14'),false)
  assert.equal(chartEntryOpen('09:15'),true)
  assert.equal(chartEntryOpen('13:59'),true)
  assert.equal(chartEntryOpen('14:00'),false)
})

test('14:00 cancels a pending chart buy and retains its filled lots',async()=>{
  const date='2027-01-04'
  let now=Date.parse(date+'T14:00:00+05:30'), cancellations=0
  const position={tradingsymbol:'NIFTYCE',product:'MIS',quantity:65}
  const order={...position,quantity:130,filled_quantity:65,average_price:100,
    order_id:'buy',transaction_type:'BUY',status:'OPEN'}
  const state={...newDay(date),chartManual:true,status:'pending_fill',
    trade:{symbol:position.tradingsymbol,product:position.product,qty:130,lotSize:65,confirmedQty:0},
    pending:{id:'buy',side:'BUY',qty:130,at:now-100}}
  const engine=controller(state,{now:()=>now,log:()=>{},save:()=>{},enabled:()=>true,
    snapshot:()=>({positions:[position],orders:[order]}),cancel:()=>{cancellations++}})
  await engine.heartbeat()
  assert.equal(cancellations,1)
  order.status='CANCELLED'
  now+=1100
  await engine.heartbeat()
  assert.equal(state.status,'active')
  assert.equal(state.trade.qty,65)
  assert.equal(state.trade.confirmedQty,65)
  assert.ok(!state.exit)
})

test('daily cleanup clears saved levels and zone at 15:30 IST or overdue restart',()=>{
  const mode={date:'2027-01-01',levels:[25000],zone:{level:25000},enabled:true,stops:1}
  assert.equal(expiredLevels(mode,mode.date,'15:29'),null)
  const cleared=expiredLevels(mode,mode.date,'15:30')
  assert.deepEqual(cleared,{...mode,levels:[],zone:null})
  assert.deepEqual(expiredLevels(mode,'2027-01-02','08:00'),cleared)
  assert.equal(expiredLevels(cleared,mode.date,'15:31'),null)
})

test('zone entry without centre touch arms a breakout unless profit was booked',()=>{
  for (const sign of [1,-1]) {
    const m={enabled:true,levels:[25000],stops:0}
    assert.equal(breakout(m,25000+sign*45,25000+sign*20),null)
    assert.equal(m.zone.level,25000)
    assert.equal(breakout(m,25000+sign*20,25000+sign*31).type,sign===1?'CE':'PE')
    m.profitBooked=true
    assert.equal(breakout(m,25000+sign*20,25000+sign*31),null)
  }
})

test('first crossed level arms, strict breaks compete with gap range and stop at three',()=>{
  const m={enabled:true,levels:[25030,25000],stops:0}
  assert.equal(breakout(m,24995,25030),null)
  assert.deepEqual(m.zone,{level:25000,low:24970,high:25030})
  assert.equal(breakout(m,25030,25031).type,'CE')
  assert.equal(breakout(m,25000,24965,[],{high:25060,low:24980}).boundary,24980)
  m.zone=null
  assert.equal(breakout(m,24800,24840,[24805]).low,24775)
  m.stops=2
  assert.equal(breakout(m,24800,24840,[24805]).type,'CE')
  const range={low:24700,high:24820}
  assert.equal(breakout(m,24800,24840,[],range).boundary,24820)
  m.stops=3
  assert.equal(breakout(m,24800,24840,[],range),null)
  assert.equal(breakout(m,24800,24840,[24805]),null)
})

test('only freeze complete 09:15 through 10:59 candles',()=>{
  const m={enabled:true,levels:[],stops:0}
  const range={low:24900,high:25100}
  assert.equal(breakout(m,25101,25102,[],range,true).type,'CE')
  assert.equal(breakout(m,25101,25102,[],range),null)
  const date='2026-12-30'
  const bars=Array.from({length:105},(_,i)=>[new Date(Date.parse(date+'T03:45Z')+60000*i).toISOString(),0,25000+i,24900-i])
  assert.deepEqual(morningRange(date,bars),{high:25104,low:24796})
  assert.equal(morningRange(date,bars.slice(1)),null)
})

test('one chart lot requires enough available margin and net funds',()=>{
  const size=(available,net=available)=>chartLots({net},available,100,65,80)
  assert.deepEqual(size(8000),{lots:1,qty:65})
  assert.equal(size(6500).lots,1)
  assert.throws(()=>size(6499.99,8000),/Insufficient/)
  assert.throws(()=>size(8000,6499.99),/Insufficient/)
})

test('chart lots follow available margin up and down before each entry',()=>{
  for (const [available,lots] of [[60000,1],[75000,1],[75000.01,2],[75001,2],[85000,2],
    [85001,3],[105000,3],[105001,4],[135000,4],[135001,5],[175000,5],[175001,6],
    [225000,6],[225001,7],[105000,3],[85000,2],[75000,1]]) {
    assert.deepEqual(chartLots({net:300000},available,100,65,80),{lots,qty:lots*65})
  }
})

test('chart tiers respect net funds, protected price and lot cap',()=>{
  assert.equal(chartLots({net:13000},135000,100,65,80).lots,2)
  assert.equal(chartLots({net:135000},135000,800,65,80).lots,2)
  assert.equal(chartLots({net:40000000},40000000,100,65,80).lots,80)
})

for (const kind of ['semi','manual zone','chart','range']) for (const type of ['CE','PE']) for (const reason of ['sl','target','spot lock','premium lock','eod','default target']) {
  test(kind+' '+type+' restores '+reason+' and exits once',async()=>{
    const expiry=reason.endsWith('lock')
    const semi=kind==='semi' || kind==='range'
    const date='2026-12-30', sign=type==='CE'?1:-1
    let now=Date.parse(date+'T13:59:50+05:30'), saved, quantity=0
    const symbol='NIFTY123'+type
    const orders=[]
    const io={
      now:()=>now,enabled:()=>true,occupied:()=>false,connected:()=>true,
      log:()=>{},save:s=>{saved=structuredClone(s)},closed:()=>{},
      currentATM:()=>true,prepare:()=>({symbol,expiry,qty:65,lotSize:65,product:'MIS'}),
      freeze:1800,price:(_,side)=>side==='SELL' && (expiry || reason==='target')?150:100,tag:()=>String(orders.length+1),
      snapshot:()=>({positions:[{tradingsymbol:symbol,product:'MIS',quantity,last_price:100}],orders}),
      send(t,side,qty,tagPrice,tag) {
        quantity+=side==='BUY'?qty:-qty
        orders.push({transaction_type:side,order_id:tag,tradingsymbol:symbol,product:'MIS',
          status:'COMPLETE',filled_quantity:qty,quantity:qty,average_price:tagPrice})
        return tag
      }
    }
    const state={...newDay(date),chartManual:true,status:'placing',lastTick:now,spot:25000,
      trade:{type,manualPosition:true,entrySpot:25000,confirmedQty:0,at:now,revision:0}}
    const level=25000-sign*37
    state.semi={enabled:semi,stops:1,levels:[level]}
    if (kind==='range') state.trade.breakout=sign===1 ? {low:24939,high:24999,boundary:24999} : {low:25001,high:25061,boundary:25001}
    if (kind==='semi' || kind==='manual zone') {
      const signal=breakout(state.semi,level,25000)
      if (semi) state.trade.breakout=signal
      else {
        assert.equal(signal,null)
        assert.equal(manualZone(state.semi.zone,type,level+sign*30),null)
        state.trade.manualZone=manualZone(state.semi.zone,type,25000)
      }
    }
    const engine=controller(state,io)
    await engine.heartbeat()
    now+=1100
    await engine.heartbeat()
    assert.equal(state.status,'active')
    const t=state.trade
    assert.equal(t.slLevel,25000-sign*(kind==='range' || kind==='chart'?40:47))
    assert.equal(t.targetLevel,25000+sign*120)
    now=Date.parse(date+'T15:15:00+05:30')
    await engine.heartbeat()
    assert.ok(!state.exit)
    if (reason==='eod' || reason==='default target') {
      now=Date.parse(date+'T15:24:59+05:30')
      await engine.tick({at:now,price:25000+sign*119})
      assert.ok(!state.exit)
      if (reason==='eod') {
        now+=1000
        await engine.heartbeat()
        assert.equal(state.exit.reason,'eod')
      } else {
        await engine.tick({at:now,price:25000+sign*120})
        assert.equal(state.exit.reason,'target')
      }
      assert.deepEqual(orders.map(o=>o.transaction_type),['BUY','SELL'])
      return
    }
    if (expiry) {
      engine.tick({at:now,price:25000+sign*119})
      assert.ok(!t.spotLocked)
      engine.tick({at:now,price:25000+sign*120})
      assert.equal(t.slLevel,25000+sign*50)
      assert.ok(!state.exit)
      assert.equal(engine.changeLevel(t.at,t.revision,'slLevel',25000+sign*49),false)
      assert.equal(engine.changeLevel(t.at,t.revision,'targetLevel',25000+sign*140),false)
      if (reason==='premium lock') {
        engine.premium(299.95)
        assert.ok(!t.premiumFloor)
        for (const [price,floor] of [[300,175],[400,300],[500,400],[600,500],[520,500]]) {
          engine.premium(price)
          assert.equal(t.premiumFloor,floor)
        }
      }
      const restored=structuredClone(saved)
      const worker=controller(restored,io)
      now+=1100
      if (reason==='premium lock') await worker.premium(500)
      else await worker.tick({at:now,price:25000+sign*50})
      assert.equal(restored.exit.reason,'lock_profit')
      now+=1100
      await worker.heartbeat()
      assert.equal(restored.semi.profitBooked,true)
      assert.equal(restored.semi.stops,1)
      assert.deepEqual(orders.map(o=>o.transaction_type),['BUY','SELL'])
      return
    }
    engine.tick({at:now,price:25000+sign*30})
    assert.equal(engine.changeLevel(t.at,0,'slLevel',25000+sign*21),false)
    assert.equal(engine.changeLevel(t.at,0,'slLevel',25000+sign*20),true)
    assert.equal(engine.changeLevel(t.at,0,'targetLevel',25000+sign*70),false)
    assert.equal(engine.changeLevel(t.at,1,'targetLevel',25000+sign*70),true)
    const restored=structuredClone(saved)
    const worker=controller(restored,io)
    now+=1100
    await worker.tick({at:now,price:25000+sign*(reason==='sl'?20:70)})
    assert.equal(restored.exit.reason,reason)
    now+=1100
    await worker.heartbeat()
    assert.equal(restored.trade,null)
    assert.equal(!!restored.semi.profitBooked,reason==='target')
    assert.equal(restored.semi.stops,semi && reason==='sl'?2:1)
    assert.deepEqual(orders.map(o=>o.transaction_type),['BUY','SELL'])
  })
}
