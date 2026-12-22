import { useState, useSyncExternalStore } from 'react'
import Analysis from './pages/Analysis'
import OptionsPnLRules from './pages/OptionsPnLRules'
import ZerodhaStatus from './components/ZerodhaStatus'
import './App.css'

const TABS = [
  { id: 'analysis', label: 'Analysis',               component: <Analysis /> },
  { id: 'pnlrules', label: 'P&L Rules',              component: <OptionsPnLRules /> },
]

const compact = window.matchMedia('(max-width: 760px)')
function watchWidth(update) {
  compact.addEventListener('change',update)
  return () => compact.removeEventListener('change',update)
}

function App() {
  const mobile = useSyncExternalStore(watchWidth, () => compact.matches)
  const [controls,setControls] = useState(null)
  const [activeTab, setActiveTab] = useState('analysis')
  const current = TABS.find(t => t.id === activeTab)

  return (
    <div className="app">
      <nav className="tab-bar">
        {mobile ? <><strong>Analysis</strong><div ref={setControls} /></> : TABS.map(tab => (
          <button
            key={tab.id}
            className={`tab ${activeTab === tab.id ? 'tab--active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
        <ZerodhaStatus mobile={mobile} />
      </nav>
      <main className="content">
        {mobile ? <Analysis mobile controls={controls} /> : current.component}
      </main>
    </div>
  )
}

export default App
