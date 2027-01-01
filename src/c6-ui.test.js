import {createServer} from 'vite'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import assert from 'node:assert/strict'
import {registry,targetDay,c6} from '../strategies/targetRegistry.js'
import test from 'node:test'

test('Target Mode renders C6 diagnostics and selected rules without broker access',async t=>{
 const app=await createServer({configFile:false,server:{middlewareMode:true,hmr:false,watch:null},
   appType:'custom',optimizeDeps:{noDiscovery:true}})
 t.after(()=>app.close())
 const {ScenarioPanel,ChartOrders}=await app.ssrLoadModule('/src/pages/Analysis.jsx')
 const dock=changes=>renderToStaticMarkup(createElement(ChartOrders,{account:{
   connected:true,enabled:false,chartReady:true,...changes
 }}))
 for (const type of ['PE','CE']) assert.ok(dock({}).includes('BUY '+type))
 assert.ok(!dock({enabled:true}).includes('BUY'))
 assert.ok(!dock({chartReady:false}).includes('BUY'))
 const manual=dock({chartPosition:{type:'PE',confirmedQty:65,status:'active'}})
 assert.ok(manual.includes('SELL') && !manual.includes('BUY'))
 const trade={symbol:'NIFTY123CE',product:'MIS',at:1234,confirmedQty:65,qty:65,orderId:'order-1'}
 const position={...trade,source:'auto',status:'active'}
 const chart=(changes={},control=position)=>renderToStaticMarkup(createElement(ChartOrders,{account:{
   connected:true,enabled:true,controls:[control],tm:{trade,status:'active',...changes}
 }}))
 for(const label of ['AUTO ON','NIFTY123CE','order-1','SELL']) assert.ok(chart().includes(label))
 assert.ok(!chart({pending:{id:'order-2'}}).includes('SELL'))
 assert.ok(!chart({},{...position,at:2345}).includes('SELL'))
 assert.ok(!chart({},{...position,source:'manual'}).includes('SELL'))
 const {StrategyRules}=await app.ssrLoadModule('/src/pages/OptionsPnLRules.jsx')
 const {MonthlyEstimate}=await app.ssrLoadModule('/src/pages/C6Trades.jsx')
 const month=renderToStaticMarkup(createElement(MonthlyEstimate,{month:'December 2026',current:true,
   summary:{days:2,net:1234.5,gross:1300,charges:65.5,partial:[],skipped:['2026-12-02'],trades:3,wins:2,losses:1}}))
 for(const label of ['Month-to-date','₹1,234.50','1 skipped','3 closed trades']) assert.ok(month.includes(label),label)
 const tm=targetDay('2026-12-21',null,c6.strategy)
 const level={level:25000,name:'C6-R3 Support',sources:[{side:'Support',formationStart:'2026-12-18T09:15',formationEnd:'2026-12-18T09:40',confirmationTime:'2026-12-18T09:45',reactionPercent:0.16}]}
 Object.assign(tm,{marketTime:'10:16',opening:'Normal',c6:{available:true,levels:[level]},touchedLevel:level})
 const html=renderToStaticMarkup(createElement(ScenarioPanel,{liveData:{tm,paper:tm,enabled:false}}))
 for(const r of registry) assert.ok(html.includes(r.strategy))
 assert.ok(html.includes('SR9 + G3'))
 assert.ok(html.includes('Not Applicable – Non-Gap Day'))
 for(const text of ['Selected','24,967.5','25,032.5','0.16%','09:45','Intermediate Support']) assert.ok(html.includes(text),text)
 for(const r of registry){
   const rules=renderToStaticMarkup(createElement(StrategyRules,{active:r}))
   for(const text of ['SR2 untouched swings','24,962.50','25,032.50','No mandatory five-minute wait','G3 gap-day logic','Temporary re-entry SL'])
     assert.equal(rules.includes(text),r.strategy===c6.strategy,text)
 }
 tm.touchedLevel=null
 tm.opening='Gap up'
 assert.match(renderToStaticMarkup(createElement(ScenarioPanel,{liveData:{tm}})),/Inactive – Gap Day/)
 tm.marketTime='12:01'
 tm.g3={active:true,frozenAt:1,evaluatedAt:2,high:25250,low:25070,zones:[
   {name:'G3 High',level:25250,upper:25282.825,lower:25217.175,type:'G3_FIRST_HOUR_HIGH'}]}
 tm.touchedLevel=tm.g3.zones[0]
 const panel=renderToStaticMarkup(createElement(ScenarioPanel,{liveData:{tm}}))
 for(const text of ['High Zone Selected','25,282.825','G3 – Gap-Day First-Hour Range']) assert.ok(panel.includes(text))
})
