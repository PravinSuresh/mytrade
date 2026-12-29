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
 const {ScenarioPanel}=await app.ssrLoadModule('/src/pages/Analysis.jsx')
 const {StrategyRules}=await app.ssrLoadModule('/src/pages/OptionsPnLRules.jsx')
 const tm=targetDay('2026-12-21',null,c6.strategy)
 const level={level:25000,name:'C6-R3 Support',sources:[{side:'Support',formationStart:'2026-12-18T09:15',formationEnd:'2026-12-18T09:40',confirmationTime:'2026-12-18T09:45',reactionPercent:0.16}]}
 Object.assign(tm,{marketTime:'10:16',opening:'Normal',c6:{available:true,levels:[level]},touchedLevel:level})
 const html=renderToStaticMarkup(createElement(ScenarioPanel,{liveData:{tm,paper:tm,enabled:false}}))
 for(const r of registry) assert.ok(html.includes(r.strategy))
 for(const text of ['Selected','24,967.5','25,032.5','0.16%','09:45','Intermediate Support']) assert.ok(html.includes(text),text)
 for(const r of registry){
   const rules=renderToStaticMarkup(createElement(StrategyRules,{active:r}))
   for(const text of ['Worked example','25,127.2525','Capital management and live controls','L11 premium protection'])
     assert.equal(rules.includes(text),r.strategy===c6.strategy,text)
 }
 tm.touchedLevel=null
 tm.opening='Gap up'
 assert.match(renderToStaticMarkup(createElement(ScenarioPanel,{liveData:{tm}})),/Inactive – Gap Day/)
})
