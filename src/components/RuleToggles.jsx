import './RuleToggles.css'

export const DEFAULT_RULES = { r1: true, r2: true, r3: false, r4: false, r5: true, r6: true, r7: false, r8: false, r9: false, r10: false }

const RULE_LABELS = [
  { key: 'r1',  label: 'MA trend (MA20 vs MA55)' },
  { key: 'r2',  label: 'Last-2 candles + recovery' },
  { key: 'r3',  label: 'Body violation ban' },
  { key: 'r4',  label: 'Last-4 close ban' },
  { key: 'r5',  label: 'Opening body breakout' },
  { key: 'r6',  label: 'Price movement %' },
  { key: 'r7',  label: 'CPR breakout' },
  { key: 'r8',  label: '2 consec green candles (rising closes)' },
  { key: 'r9',  label: '2 consec red candles (falling closes)' },
  { key: 'r10', label: '>1% from prev day close' },
]

export function rulesFromStorage() {
  try {
    const s = localStorage.getItem('lti_rule_toggles')
    if (!s) return { ...DEFAULT_RULES }
    return { ...DEFAULT_RULES, ...JSON.parse(s) }
  } catch { return { ...DEFAULT_RULES } }
}

export function rulesToQuery(rules) {
  return Object.entries(rules).map(([k, v]) => `${k}=${v ? '1' : '0'}`).join('&')
}

export default function RuleToggles({ rules, onChange }) {
  const toggle = key => {
    const next = { ...rules, [key]: !rules[key] }
    try { localStorage.setItem('lti_rule_toggles', JSON.stringify(next)) } catch {}
    onChange(next)
  }

  return (
    <div className="rt">
      <span className="rt__label">Rules:</span>
      {RULE_LABELS.map(({ key, label }) => (
        <label key={key} className={`rt__item ${rules[key] ? 'rt__item--on' : 'rt__item--off'}`}>
          <input
            type="checkbox"
            checked={!!rules[key]}
            onChange={() => toggle(key)}
          />
          {label}
        </label>
      ))}
    </div>
  )
}
