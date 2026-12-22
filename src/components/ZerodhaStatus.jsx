import { useState, useEffect, useRef } from 'react'
import './ZerodhaStatus.css'

function ZerodhaStatus() {
  const [status, setStatus] = useState(null)   // null = loading
  const [connecting, setConnecting] = useState(false)

  const [error, setError] = useState('')
  const popup = useRef(null)

  const fetchStatus = async () => {
    try {
      const res  = await fetch('/api/zerodha/status')
      const data = await res.json()
      setStatus(data)
      if (data.connected) {
        setConnecting(false)
        setError('')
      }
      return data
    } catch {
      setStatus({ connected: false })
    }
  }

  useEffect(() => {
    fetchStatus()

    const onMessage = (event) => {
      if (event.origin !== window.location.origin || !popup.current ||
          event.source !== popup.current || event.data?.type !== 'ZERODHA_CONNECTED') return
      setConnecting(false)
      fetchStatus()
    }
    window.addEventListener('message', onMessage)
    const refresh = setInterval(fetchStatus, 5000)
    return () => {
      clearInterval(refresh)
      window.removeEventListener('message', onMessage)
    }
  }, [])

  useEffect(() => {
    if (!connecting) return
    const timer = setInterval(() => {
      if (!popup.current?.closed) return
      popup.current = null
      setConnecting(false)
      fetchStatus().then(data => {
        if (!data?.connected) setError(data?.loginError || 'Zerodha sign-in returns to production. This local preview stays disconnected.')
      })
    }, 800)
    return () => clearInterval(timer)
  }, [connecting])

  const handleConnect = async () => {
    setError('')
    setConnecting(true)
    try {
      const res = await fetch('/api/zerodha/login-url', { signal: AbortSignal.timeout(10000) })
      if (!res.ok) throw Error()
      const data = await res.json()
      if (data.connected === false && data.enabled === false && !data.loginUrl) {
        setError('Offline preview. Zerodha login is disabled.')
        setConnecting(false)
        return
      }
      const url = new URL(data.loginUrl)
      if (url.origin !== 'https://kite.trade' || url.pathname !== '/connect/login' ||
          !url.searchParams.get('api_key')) throw Error()
      if (!window.confirm('Continue to Zerodha? Signing in may affect your existing Kite session.')) {
        setConnecting(false)
        return
      }
      popup.current = window.open(url.href, 'zerodha_login',
        'width=520,height=680,top=100,left=200,resizable=yes,scrollbars=yes')
      if (!popup.current) {
        setError('Allow pop-ups for this site and try again.')
        setConnecting(false)
      }
    } catch {
      setError('Zerodha login unavailable. Check the API server and login configuration.')
      setConnecting(false)
    }
  }

  const handleLogout = async () => {
    await fetch('/api/zerodha/logout', { method: 'POST' })
    setStatus({ connected: false })
  }

  if (status === null) return <div className="zerodha-status zerodha-status--loading" />

  if (status.connected) {
    return (
      <div className="zerodha-status">
        <span className="z-dot z-dot--on" />
        <button className="z-connect z-connected" disabled title={status.userName}>Connected</button>
        <button className="z-logout" onClick={handleLogout} title="Disconnect">✕</button>
      </div>
    )
  }

  return (
    <div className="zerodha-status">
      {error && <span role="alert" className="z-error">{error}</span>}
      <span className="z-dot z-dot--off" />
      <button
        className="z-connect"
        onClick={handleConnect}
        disabled={connecting}
      >
        {connecting ? 'Connecting…' : 'Connect Zerodha'}
      </button>
    </div>
  )
}

export default ZerodhaStatus
