import test from 'node:test'
import assert from 'node:assert/strict'
import {controller} from './chExecution.js'
import {registry,targetDay,isC6,isF7} from './targetRegistry.js'
import {observe as scenario} from './ch.js'
import {observe as modern} from './f7.js'

const date='2026-12-21'
const at=time=>Date.parse(date+'T'+time+'+05:30')
const noop=()=>{}

for (const {strategy} of registry) {
  test(strategy+' AUTO ignores earlier PDL and selects current zone independently',()=>{
    const s=Object.assign(targetDay(date,null,strategy),{
      pdh:25200,pdl:24800,expiryDay:true,average:1,session:1,
      levels:[{name:'PDH',level:25200},{name:'PDL',level:24800}],
      c6:{available:true,levels:[{name:'C6',level:25000,sources:[1]}]}
    })
    const observe=isF7(s)?modern:scenario
    let now=at('10:00')
    const io={now:()=>now,save:noop,log:noop,connected:()=>true,occupied:()=>false}
    const live=controller(s,io)
    const level=isC6(s)?25000:25200
    observe(s,{at:at('09:15'),price:24800,open:24900},noop,false)
    observe(s,{at:now-1000,price:level+5},noop,false)
    assert.equal(s.touchedLevel.level,24800)
    const paper=structuredClone(s)
    controller(paper,{...io,paper:true}).activate()
    assert.deepEqual(paper,s)
    live.activate()
    assert.equal(s.touchedLevel.level,level)
    assert.equal(s.trade,null)
    assert.equal(observe(s,{at:now+1000,price:level+50},noop,true)?.type,'CE')
    now+=2000
    live.activate()
    assert.equal(s.touchedLevel,null)
    assert.equal(observe(s,{at:now+1000,price:level+55,high:25260,low:24800},noop,true),undefined)
    assert.equal(s.touchedLevel,null)
    s.trade={type:'CE'}
    const active=structuredClone(s)
    live.activate()
    assert.deepEqual(s,active)
  })
}
