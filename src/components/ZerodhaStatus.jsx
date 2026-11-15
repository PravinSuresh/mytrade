import { useState, useEffect } from 'react'
import './ZerodhaStatus.css'

function ZerodhaStatus() {
  const [status, setStatus] = useState(null)   // null = loading
  const [connecting, setConnecting] = useState(false)

  const fetchStatus = async () => {
    try {
      const res  = await fetch('/api/zerodha/status')
      const data = await res.json()
      setStatus(data)
    } catch {
      setStatus({ connected: false })
    }
  }

  useEffect(() => {
    fetchStatus()

    // Receive the postMessage from the OAuth popup window
    const onMessage = (e) => {
      if (e.data?.type === 'ZERODHA_CONNECTED') {
        setStatus({ connected: true, userName: e.data.userName })
        setConnecting(false)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  const handleConnect = async () => {
    const ok = window.confirm(
      'Connecting the app will log you out of kite.zerodha.com (Zerodha shares one session across the website and API).\n\nContinue?'
    )
    if (!ok) return
    try {
      setConnecting(true)
      const res        = await fetch('/api/zerodha/login-url')
      const { loginUrl } = await res.json()
      const popup = window.open(
        loginUrl,
        'zerodha_login',
        'width=520,height=680,top=100,left=200,resizable=yes,scrollbars=yes',
      )
      // If popup is closed without completing auth, reset connecting state
      const timer = setInterval(() => {
        if (popup?.closed) { clearInterval(timer); setConnecting(false) }
      }, 800)
    } catch {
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
        <span className="z-label">
          {status.userName ?? 'Zerodha'}
        </span>
        <button className="z-logout" onClick={handleLogout} title="Disconnect">✕</button>
      </div>
    )
  }

  return (
    <div className="zerodha-status">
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
