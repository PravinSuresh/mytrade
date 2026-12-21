/**
 * Variable vs Fixed Target Analysis
 *
 * Variable targets (on 30% capital basis):
 *   Monday:    16%
 *   Tuesday:   18%  (expiry — 1 SL limit)
 *   Wednesday: 10%
 *   Thursday:  12%
 *   Friday:    14%
 *
 * Fixed baseline: 10% every day
 *
 * SL rules, lot sizing, capital allocation unchanged from target mode.
 * Methodology: use c30_dual_sl2_5pct (non-expiry) and c30_dual_sl1_5pct
 * (expiry Tuesdays) as base. For target-achieved days, estimate the
 * natural c30 exit as max(5%, original pnl_pct). For SL days the result
 * is unchanged regardless of target.
 */

const fs   = require('fs')
const path = require('path')

const raw  = JSON.parse(fs.readFileSync(path.join(__dirname, 'backtest_results_2026.json'), 'utf8'))

const orig    = raw.original
const c30sl2  = raw['c30_dual_sl2_5pct']   // non-expiry: 2 SL max
const c30sl1  = raw['c30_dual_sl1_5pct']   // expiry Tue: 1 SL max

// Day-of-week → variable profit target %
const VAR_TARGET = { Monday: 16, Tuesday: 18, Wednesday: 10, Thursday: 12, Friday: 14 }
const FIXED_TARGET = 10

// Filter: Jun–Sep 2026 only
const MONTHS = ['2026-06', '2026-07', '2026-08', '2026-09']
function inScope(dateStr) {
  return MONTHS.some(m => dateStr.startsWith(m))
}

function dayOfWeek(dateStr) {
  return ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][new Date(dateStr + 'T00:00:00').getDay()]
}

// Build lookup maps
const origMap  = {}; orig.forEach(d => { origMap[d.date] = d })
const c30sl2Map = {}; c30sl2.forEach(d => { c30sl2Map[d.date] = d })
const c30sl1Map = {}; c30sl1.forEach(d => { c30sl1Map[d.date] = d })

// For a given day compute:
//   naturalPct: estimated natural c30 exit (without any target cap)
//   slResult:   actual c30 result when SL is hit (unchanged by target)
//   achievedBase: whether the 5% base target was achieved
function getDayData(date) {
  const dow  = dayOfWeek(date)
  const isTue = dow === 'Tuesday'
  const c30  = isTue ? c30sl1Map[date] : c30sl2Map[date]
  const o    = origMap[date]
  if (!c30 || !o) return null

  // For SL days: target cannot change the outcome (we ran out of SL budget before hitting target)
  if (!c30.achieved_target) {
    return { dow, isTue, achievedBase: false, pnl_pct: c30.pnl_pct, sl_hits: c30.sl_hits, pnl: c30.pnl, natural: c30.pnl_pct }
  }

  // For target-achieved days: estimate natural c30 exit
  // We know natural >= 5%. Use max(5%, original pnl_pct) as proxy.
  // This underestimates reversal-trade days (where original < 0 but c30 profited via reversal),
  // but is the best estimate available from this dataset.
  const natural = Math.max(c30.pnl_pct, o.pnl_pct)  // = max(5%, orig)

  return { dow, isTue, achievedBase: true, natural, sl_hits: c30.sl_hits, pnl: c30.pnl }
}

function applyTarget(dayData, targetPct) {
  if (!dayData.achievedBase) return dayData.pnl_pct  // SL day: unchanged
  return Math.min(dayData.natural, targetPct)         // cap gain at target
}

// ── Run analysis ──────────────────────────────────────────────────────────

const rows = []
for (const date of Object.keys(origMap).sort()) {
  if (!inScope(date)) continue
  const d = getDayData(date)
  if (!d) continue

  const varTarget  = VAR_TARGET[d.dow]
  const varResult  = applyTarget(d, varTarget)
  const fixResult  = applyTarget(d, FIXED_TARGET)

  rows.push({
    date, dow: d.dow, isTue: d.isTue,
    sl_hits:  d.sl_hits,
    natural:  d.achievedBase ? parseFloat(d.natural.toFixed(2)) : null,
    varTarget,
    varResult:  parseFloat(varResult.toFixed(2)),
    fixResult:  parseFloat(fixResult.toFixed(2)),
    achievedBase: d.achievedBase,
  })
}

// ── Summary helpers ───────────────────────────────────────────────────────

function summarise(subset, label) {
  const n        = subset.length
  const varTotal = subset.reduce((s, r) => s + r.varResult, 0)
  const fixTotal = subset.reduce((s, r) => s + r.fixResult, 0)
  const varWins  = subset.filter(r => r.varResult > 0).length
  const fixWins  = subset.filter(r => r.fixResult > 0).length
  const slDays   = subset.filter(r => !r.achievedBase).length
  const varHitTarget = subset.filter(r => r.achievedBase && r.varResult >= r.varTarget).length
  const fixHitTarget = subset.filter(r => r.achievedBase && r.fixResult >= FIXED_TARGET).length
  const tradingDays  = subset.filter(r => r.sl_hits > 0 || r.achievedBase).length

  return {
    label, n, tradingDays, slDays,
    varTotal: parseFloat(varTotal.toFixed(2)),
    fixTotal: parseFloat(fixTotal.toFixed(2)),
    varAvg:   parseFloat((varTotal / n).toFixed(2)),
    fixAvg:   parseFloat((fixTotal / n).toFixed(2)),
    varWinRate: parseFloat((varWins  / n * 100).toFixed(1)),
    fixWinRate: parseFloat((fixWins  / n * 100).toFixed(1)),
    varTargetHitRate: parseFloat((varHitTarget / n * 100).toFixed(1)),
    fixTargetHitRate: parseFloat((fixHitTarget / n * 100).toFixed(1)),
    diff: parseFloat((varTotal - fixTotal).toFixed(2)),
  }
}

// ── Print report ──────────────────────────────────────────────────────────

function hr(c = '─', n = 72) { return c.repeat(n) }

function printSummary(s) {
  console.log(`  Variable:  total=${s.varTotal.toFixed(1)}%  avg/day=${s.varAvg.toFixed(2)}%  win=${s.varWinRate}%  target-hit=${s.varTargetHitRate}%`)
  console.log(`  Fixed 10%: total=${s.fixTotal.toFixed(1)}%  avg/day=${s.fixAvg.toFixed(2)}%  win=${s.fixWinRate}%  target-hit=${s.fixTargetHitRate}%`)
  const sign = s.diff >= 0 ? '+' : ''
  console.log(`  Advantage: ${sign}${s.diff.toFixed(1)}% cumulative  (${sign}${(s.diff / s.n).toFixed(2)}%/day) in favour of ${s.diff >= 0 ? 'Variable' : 'Fixed'}`)
}

console.log()
console.log(hr('═'))
console.log('  VARIABLE TARGET vs FIXED 10% — Jun–Sep 2026 Backtest')
console.log('  Targets: Mon=16% Thu=12% Fri=14% Wed=10% Tue(expiry)=18%')
console.log(hr('═'))

// Overall
const overall = summarise(rows, 'Overall Jun–Sep')
console.log(`\n${'── OVERALL '.padEnd(70,'─')}`)
console.log(`  Trading days: ${overall.n}  (SL days: ${overall.slDays}  no-trade: ${overall.n - overall.tradingDays})`)
printSummary(overall)

// By month
const months = ['2026-06', '2026-07', '2026-08', '2026-09']
const monthNames = { '2026-06': 'June', '2026-07': 'July', '2026-08': 'August', '2026-09': 'September' }
console.log(`\n${'── BY MONTH '.padEnd(70,'─')}`)
for (const m of months) {
  const sub = rows.filter(r => r.date.startsWith(m))
  const s   = summarise(sub, monthNames[m])
  console.log(`\n  ${s.label} (${s.n} days, ${s.slDays} SL days):`)
  printSummary(s)
}

// By day of week
const dows = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']
console.log(`\n${'── BY DAY OF WEEK '.padEnd(70,'─')}`)
for (const dow of dows) {
  const sub = rows.filter(r => r.dow === dow)
  const s   = summarise(sub, dow)
  const tgt = VAR_TARGET[dow]
  console.log(`\n  ${dow} (target=${tgt}%)  — ${s.n} days, ${s.slDays} SL days`)
  printSummary(s)
}

// Day-by-day detail table (Jun–Sep)
console.log(`\n${'── DAY-BY-DAY DETAIL (Jun–Sep 2026) '.padEnd(70,'─')}`)
console.log('  Date        Day       Tgt  VarResult  Fix10%  SL?   Natural')
console.log('  ' + hr('-', 65))
for (const r of rows) {
  const slMark   = r.achievedBase ? '    ' : ' SL '
  const nat      = r.achievedBase ? r.natural.toFixed(1) + '%' : 'SL'
  const diff     = r.varResult - r.fixResult
  const diffStr  = diff > 0 ? `+${diff.toFixed(1)}` : diff < 0 ? diff.toFixed(1) : ' 0.0'
  const varStr   = r.varResult.toFixed(1) + '%'
  const fixStr   = r.fixResult.toFixed(1) + '%'
  const dowPad   = r.dow.padEnd(9)
  console.log(`  ${r.date}  ${dowPad} ${String(r.varTarget).padStart(2)}%  ${varStr.padStart(8)}  ${fixStr.padStart(6)}  ${slMark}  ${nat}  [Δ${diffStr}%]`)
}

// Extreme days comparison
console.log(`\n${'── DAYS WHERE VARIABLE > FIXED '.padEnd(70,'─')}`)
const better = rows.filter(r => r.varResult > r.fixResult).sort((a, b) => (b.varResult - b.fixResult) - (a.varResult - a.fixResult))
console.log(`  ${better.length} days where variable target captured more:`)
for (const r of better) {
  console.log(`  ${r.date} ${r.dow.padEnd(9)} tgt=${r.varTarget}%  var=${r.varResult.toFixed(1)}%  fix=${r.fixResult.toFixed(1)}%  natural=${r.natural?.toFixed(1)}%`)
}

console.log(`\n${'── DAYS WHERE VARIABLE < FIXED '.padEnd(70,'─')}`)
const worse = rows.filter(r => r.varResult < r.fixResult).sort((a, b) => (a.varResult - a.fixResult) - (b.varResult - b.fixResult))
console.log(`  ${worse.length} days where variable target captured less:`)
for (const r of worse) {
  console.log(`  ${r.date} ${r.dow.padEnd(9)} tgt=${r.varTarget}%  var=${r.varResult.toFixed(1)}%  fix=${r.fixResult.toFixed(1)}%  natural=${r.natural?.toFixed(1)}%`)
}

// SL loss distribution
console.log(`\n${'── SL LOSS DISTRIBUTION '.padEnd(70,'─')}`)
const slRows = rows.filter(r => !r.achievedBase && r.fixResult < 0)
console.log(`  ${slRows.length} loss days (same for both strategies):`)
for (const r of slRows) {
  console.log(`  ${r.date} ${r.dow.padEnd(9)} result=${r.fixResult.toFixed(1)}%  sl_hits=${r.sl_hits}`)
}

// Methodology note
console.log(`\n${'── METHODOLOGY NOTE '.padEnd(70,'─')}`)
console.log(`  Base data : c30_dual_sl2_5pct (non-expiry, 2 SL max, 30% capital)`)
console.log(`              c30_dual_sl1_5pct (Tuesday expiry, 1 SL max, 30% capital)`)
console.log(`  Natural exit estimate = max(5%, original_pnl_pct)`)
console.log(`  Limitation: reversal-trade days where c30 profited but original was negative`)
console.log(`              will show natural=5% — the variable target impact on those days`)
console.log(`              may be underestimated if the natural c30 exit was well above 5%.`)
console.log()
