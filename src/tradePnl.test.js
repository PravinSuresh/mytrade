import test from 'node:test'
import assert from 'node:assert/strict'
import {summary,tradePnl,formatResult} from './tradePnl.js'

const closed = {entryPremium:100,bought:50,confirmedQty:0,pnl:500}
const trade = {entryPremium:200,currentPremium:190,confirmedQty:25,qty:50,symbol:'NIFTYCE',at:123}
const state = {trade,cumulPnl:500,dayCapital:18000,tradeHistory:[closed]}
test('live second trade uses only its own filled quantity and entry cost',()=>{
  const result=summary({tm:state,enabled:true,kiteDayPnl:250,dayPnl:250})
  assert.equal(formatResult(result),'-₹250 (-5.00%)')
})
test('paper uses its own trade and switches to the latest realised result when flat',()=>{
  assert.equal(summary({paper:state,tm:{},kiteDayPnl:800}).pnl,-250)
  const paper={...state,trade:null,tradeHistory:[closed,{...closed,pnl:-125}]}
  assert.equal(formatResult(summary({paper})),'-₹125 (-2.50%)')
})
test('pending entry never shows a previous profit or a day total',()=>{
  assert.equal(summary({tm:{...state,trade:{confirmedQty:0}},kiteDayPnl:900}).pnl,null)
  assert.equal(summary({kiteDayPnl:900}).pnl,null)
})
test('held trade uses the matching position result',()=>{
  const controls=[{at:999,symbol:trade.symbol,pnl:600},{...trade,held:true,pnl:750,percent:15}]
  assert.equal(formatResult(summary({tm:state,controls})),'+₹750 (+15.00%)')
})
test('session history uses each matched fill and preserves break-even',()=>{
  assert.deepEqual(tradePnl({entryPremium:40,quantity:10,closedPnl:20}),{pnl:20,percent:5})
  assert.equal(formatResult(tradePnl({...closed,pnl:0})),'+₹0 (0.00%)')
})
