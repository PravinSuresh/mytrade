import {dashboard, reader} from './local-dashboard.mjs'
// Local sign-in preview. No trading server, order routes or shared session file.
import express from 'express'
import { randomBytes, createHash } from 'node:crypto'
import { build } from 'vite'
import react from '@vitejs/plugin-react'

const port = 5173
const app = express()
const apiKey = process.env.ZERODHA_API_KEY
const secret = process.env.ZERODHA_API_SECRET
if (!apiKey || !secret) throw Error('Missing Zerodha login configuration')
const assets = await build({
  plugins:[react()], configFile:false, envFile:false, logLevel:'error',
  build:{write:false}
})
const sessions = new Map()
const id = () => randomBytes(32).toString('hex')
app.use((req,res,next)=>{
  if (!['localhost:'+port,'127.0.0.1:'+port].includes(req.headers.host)) return res.sendStatus(403)
  if (req.headers.origin && req.headers.origin !== 'http://'+req.headers.host) return res.sendStatus(403)
  res.set('Referrer-Policy','no-referrer')
  res.set('Cache-Control','no-store')
  next()
})
app.use('/api',(req,res,next)=>{
  const sid = req.headers.cookie?.match(/(?:^|; *)localKite=([a-f0-9]{64})/)?.[1]
  req.session = sessions.get(sid)
  if (!req.session || req.session.expires < Date.now()) {
    if (req.path !== '/zerodha/login-url') {
      req.session = {}
      return next()
    }
    const key = id()
    req.session = {expires:Date.now()+12*3600000}
    sessions.set(key,req.session)
    res.cookie('localKite',key,{httpOnly:true,sameSite:'lax',path:'/'})
  }
  next()
})
app.get('/api/zerodha/login-url',(req,res)=>{
  const session = req.session
  delete session.loginError
  session.state = id()
  session.deadline = Date.now()+600000
  const params = new URLSearchParams({v:'3',api_key:apiKey,redirect_params:'state='+session.state})
  res.json({loginUrl:'https://kite.trade/connect/login?'+params})
})
app.get('/api/zerodha/callback',async(req,res)=>{
  const session = req.session
  const {state,request_token:token,status} = req.query
  if (!session.state || state !== session.state || Date.now()>session.deadline ||
      status !== 'success' || typeof token !== 'string' || !token)
  {
    session.loginError = !session.state ? 'No matching sign-in cookie. Use the same hostname for the dashboard and callback.'
      : status !== 'success' ? 'Zerodha login cancelled or denied.'
      : 'Login verification expired or did not match. Retry in one tab.'
    return res.status(400).send(session.loginError)
  }
  delete session.state
  try {
    const checksum = createHash('sha256').update(apiKey+token+secret).digest('hex')
    const response = await fetch('https://api.kite.trade/session/token',{
      method:'POST',headers:{'X-Kite-Version':'3'},
      body:new URLSearchParams({api_key:apiKey,request_token:token,checksum}),
      signal:AbortSignal.timeout(15000)
    })
    const {data} = await response.json()
    if (!response.ok || !data?.access_token) throw Error()
    delete session.loginError
    session.read = reader(apiKey,data.access_token)
    session.userName = data.user_name || data.user_id
    res.send('<title>Connected</title><p>Zerodha connected locally. Trading is disabled.</p><script>window.opener?.postMessage({type:"ZERODHA_CONNECTED"},location.origin);setTimeout(()=>window.close(),1200)</script>')
  } catch {
    session.loginError = 'The callback arrived, but Zerodha could not complete the session exchange.'
    res.status(502).send('Zerodha could not complete login. Close this window and retry.')
  }
})
app.get('/api/zerodha/status',(req,res)=>{
  res.json({connected:!!req.session.read,userName:req.session.userName,loginError:req.session.loginError})
})
app.post('/api/zerodha/logout',(req,res)=>{
  req.session.expires = 0
  delete req.session.read
  res.json({ok:true})
})
app.get('/api/live/pdhl-state',async(req,res)=>{
  const session = req.session
  const base = {readOnly:true,enabled:false,connected:false,lotNotice:'Read-only local dashboard. Trading disabled.'}
  if (!session.read) return res.json(base)
  try {
    const snapshot = await dashboard(session.read)
    if (!session.read) return res.json(base)
    res.json({...base,...snapshot,connected:true})
  } catch (error) {
    if (error.expired) delete session.read
    res.json({...base,connected:!!session.read,unavailable:['Zerodha data']})
  }
})
app.use('/api',(_req,res)=>res.status(403).json({error:'Read-only dashboard. Trading disabled.'}))
for (const file of assets.output) {
  const path = file.fileName === 'index.html' ? '/' : '/'+file.fileName
  app.get(path,(_req,res)=>res.type(file.fileName.split('.').pop()).send(file.type==='chunk'?file.code:file.source))
}
app.get('/favicon.svg',(_req,res)=>res.sendFile('public/favicon.svg',{root:process.cwd()}))
app.listen(port,'127.0.0.1',()=>console.log('Read-only dashboard: http://localhost:5173'))
