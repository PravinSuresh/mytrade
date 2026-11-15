import { useState } from 'react'
import LiveTradingInsights from './pages/LiveTradingInsights'
import Analysis from './pages/Analysis'
import OptionsPnLRules from './pages/OptionsPnLRules'
import ZerodhaStatus from './components/ZerodhaStatus'
import './App.css'

const TABS = [
  { id: 'live',     label: 'Live Trading Insights', component: <LiveTradingInsights /> },
  { id: 'analysis', label: 'Analysis',               component: <Analysis /> },
  { id: 'pnlrules', label: 'P&L Rules',              component: <OptionsPnLRules /> },
]

function App() {
  const [activeTab, setActiveTab] = useState('analysis')
  const current = TABS.find(t => t.id === activeTab)

  return (
    <div className="app">
      <nav className="tab-bar">
        {TABS.map(tab => (
          <button
            key={tab.id}
            className={`tab ${activeTab === tab.id ? 'tab--active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
        <ZerodhaStatus />
      </nav>
      <main className="content">
        {current.component}
      </main>
    </div>
  )
}

export default App
