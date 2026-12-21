/**
 * Early-FCE vs Candle-Close Analysis (Target Mode)
 *
 * Compares two entry approaches for PDH/PDL days in Target Mode:
 *
 *   Early FCE : If PDH/PDL is touched before 9:45 AM (1-min LTP + 10-pt
 *               confirmation), enter immediately with 25-pt spot SL.
 *               Reversals within budget are also immediate. Remaining SL
 *               budget carries over to normal candle-close phase after 9:45.
 *
 *   Standard  : Existing Target Mode — FCE window 9:15–9:20, then 5-min
 *               candle-close entry for the rest of the day.
 *
 * Runs for SL budgets of 1, 2, and 3 (non-expiry).
 * Uses real parquet option data via the server endpoint.
 *
 * Usage:
 *   node analyze_early_fce.js [start] [end]
 *   node analyze_early_fce.js 2026-06-01 2026-09-30
 *
 * Requires server running at http://localhost:3001 with Kite connected.
 */

import http from 'http'

const START  = process.argv[2] || '2026-06-01'
const END    = process.argv[3] || '2026-09-30'
const BASE   = 'http://localhost:3001'

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let data = ''
      res.on('data', d => { data += d })
      res.on('end', () => {
        try { resolve(JSON.parse(data)) }
        catch (e) { reject(new Error('Invalid JSON: ' + data.slice(0, 200))) }
      })
    }).on('error', reject)
  })
}

function hr(c = '─', n = 76) { return c.repeat(n) }

function pct(v)  { return v == null ? '  —   ' : (v >= 0 ? '+' : '') + v.toFixed(1) + '%' }
function avg(arr) {
  const f = arr.filter(v => v != null)
  return f.length ? f.reduce((a, b) => a + b, 0) / f.length : null
}

function summarise(rows, slKey) {
  const efce = rows.map(r => r[slKey]?.efce).filter(Boolean)
  const std  = rows.map(r => r[slKey]?.std).filter(Boolean)

  function stats(arr, label) {
    const n          = arr.length
    const totalPct   = arr.reduce((s, r) => s + (r.pct ?? 0), 0)
    const wins       = arr.filter(r => r.pct > 0).length
    const targetHits = arr.filter(r => r.targetHit).length
    const lockHits   = arr.filter(r => r.lockProfitHit).length
    const trailHits  = arr.filter(r => r.trailHit).length
    const slDays     = arr.filter(r => r.pct < 0).length
    return { label, n, totalPct, avgPct: n ? totalPct / n : 0, wins, targetHits, lockHits, trailHits, slDays }
  }

  return { efce: stats(efce, 'Early FCE'), std: stats(std, 'Standard') }
}

function printStats(s) {
  const f = (v, w = 7) => v.toFixed(1).padStart(w)
  const pf = v => ((v >= 0 ? '+' : '') + v.toFixed(1) + '%').padStart(8)
  console.log(`  Early FCE : total=${pf(s.efce.totalPct)}  avg=${pf(s.efce.avgPct)}  wins=${s.efce.wins}/${s.efce.n}  target=${s.efce.targetHits}  lock=${s.efce.lockHits}  trail=${s.efce.trailHits}  SL-days=${s.efce.slDays}`)
  console.log(`  Standard  : total=${pf(s.std.totalPct)}  avg=${pf(s.std.avgPct)}  wins=${s.std.wins}/${s.std.n}  target=${s.std.targetHits}  lock=${s.std.lockHits}  trail=${s.std.trailHits}  SL-days=${s.std.slDays}`)
  const diff = s.efce.totalPct - s.std.totalPct
  const sign = diff >= 0 ? '+' : ''
  console.log(`  Advantage : ${sign}${diff.toFixed(1)}% cumulative  (${sign}${(diff / Math.max(s.efce.n, 1)).toFixed(2)}%/day) in favour of ${diff >= 0 ? 'Early FCE' : 'Standard'}`)
}

async function main() {
  console.log()
  console.log(hr('═'))
  console.log('  Early FCE vs Candle-Close — Target Mode Analysis')
  console.log(`  Date range : ${START} to ${END}`)
  console.log(hr('═'))
  console.log()
  console.log('  Fetching data from server (may take 30–120 s for real parquet + 1-min candles)...')
  console.log()

  let raw
  try {
    raw = await fetchJson(`${BASE}/api/analysis/early-fce-compare?start=${START}&end=${END}`)
  } catch (e) {
    console.error('  ERROR: Could not reach server —', e.message)
    console.error('  Make sure the server is running: npm start (in E:\\tradinghelp)')
    process.exit(1)
  }

  if (!raw.connected) {
    console.error('  Server is not connected to Kite. Log in first.')
    process.exit(1)
  }
  if (raw.error) {
    console.error('  Server error:', raw.error)
    process.exit(1)
  }

  console.log(`  Data source : ${raw.dataSource}`)
  const all    = raw.results.filter(r => !r.noTrade)
  const early  = all.filter(r => r.touchBefore945)
  const late   = all.filter(r => !r.touchBefore945)
  const expiry = all.filter(r => r.isExpiryDay)
  const nonExp = all.filter(r => !r.isExpiryDay)

  console.log(`  Total PDH/PDL days : ${all.length}  (early-touch: ${early.length}  late-touch: ${late.length}  expiry: ${expiry.length})`)
  console.log()

  // ── Per SL-budget comparison ─────────────────────────────────────────
  for (const slBudget of [1, 2, 3]) {
    const slKey = `sl${slBudget}`
    console.log(`${hr('─')}`)
    console.log(`  SL Budget = ${slBudget}  (non-expiry PDH/PDL days)`)
    console.log(`${hr('─')}`)

    const ne = nonExp.filter(r => r[slKey])
    console.log(`\n  ALL non-expiry PDH/PDL days (${ne.length} days):`)
    printStats(summarise(ne, slKey))

    const ne_early = ne.filter(r => r.touchBefore945)
    if (ne_early.length > 0) {
      console.log(`\n  Early-touch days only (${ne_early.length} days, PDH/PDL touched before 9:45):`)
      printStats(summarise(ne_early, slKey))
    }

    const ne_late = ne.filter(r => !r.touchBefore945)
    if (ne_late.length > 0) {
      console.log(`\n  Late-touch days only (${ne_late.length} days, touch at or after 9:45):`)
      console.log('  (Both approaches are identical on these days — Early FCE falls back to candle-close)')
      const s = summarise(ne_late, slKey)
      console.log(`  Standard  : total=${((s.std.totalPct >= 0 ? '+' : '') + s.std.totalPct.toFixed(1) + '%').padStart(8)}  avg=${((s.std.avgPct >= 0 ? '+' : '') + s.std.avgPct.toFixed(1) + '%').padStart(8)}  wins=${s.std.wins}/${s.std.n}  target=${s.std.targetHits}  SL-days=${s.std.slDays}`)
    }
    console.log()
  }

  // ── Day-by-day detail for early-touch days ───────────────────────────
  console.log(`${hr('─')}`)
  console.log('  DAY-BY-DAY: Early-touch PDH/PDL days (SL Budget = 2)')
  console.log(`${hr('─')}`)
  console.log('  Date        Day   Exp  PDH     PDL    │  Early FCE (SL2) │  Standard (SL2)')
  console.log('  ' + hr('-', 73))

  const dows = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
  for (const r of nonExp.filter(d => d.touchBefore945).sort((a, b) => a.date.localeCompare(b.date))) {
    const dow  = dows[new Date(r.date + 'T00:00:00').getDay()].slice(0, 3)
    const efce = r.sl2?.efce
    const std  = r.sl2?.std
    const ep   = efce ? pct(efce.pct) : '  —   '
    const sp   = std  ? pct(std.pct)  : '  —   '
    const eflag = efce?.earlyFceUsed ? '✓' : ' '
    const diff = (efce && std) ? efce.pct - std.pct : null
    const ds   = diff == null ? '' : ((diff > 0 ? '+' : '') + diff.toFixed(1))
    console.log(`  ${r.date}  ${dow}   ${r.isExpiryDay ? 'E' : ' '}  ${String(r.pdh).padStart(6)}  ${String(r.pdl).padStart(6)}  │  ${eflag} ${ep.padStart(7)}    │  ${sp.padStart(7)}  [Δ${ds}%]`)
  }
  console.log()

  // ── Monthly breakdown ────────────────────────────────────────────────
  const months = [...new Set(all.map(r => r.date.slice(0, 7)))].sort()
  if (months.length > 1) {
    console.log(`${hr('─')}`)
    console.log('  MONTHLY BREAKDOWN  (SL Budget = 2, non-expiry)')
    console.log(`${hr('─')}`)
    const mNames = { '2026-01': 'Jan', '2026-02': 'Feb', '2026-03': 'Mar', '2026-04': 'Apr',
                     '2026-05': 'May', '2026-06': 'Jun', '2026-07': 'Jul', '2026-08': 'Aug',
                     '2026-09': 'Sep', '2026-10': 'Oct', '2026-11': 'Nov', '2026-12': 'Dec' }
    for (const m of months) {
      const sub = nonExp.filter(r => r.date.startsWith(m) && r.sl2)
      if (!sub.length) continue
      const s = summarise(sub, 'sl2')
      const ne2 = sub.filter(r => r.touchBefore945).length
      console.log(`\n  ${mNames[m] ?? m}  (${sub.length} days, ${ne2} early-touch):`)
      printStats(s)
    }
    console.log()
  }

  // ── Success/loss rate summary table ──────────────────────────────────
  console.log(`${hr('─')}`)
  console.log('  SUCCESS & LOSS RATE COMPARISON  (non-expiry PDH/PDL days, early-touch only)')
  console.log(`${hr('─')}`)
  console.log('  Budget │  Early FCE                           │  Standard')
  console.log('         │  target%  lock%  trail%  SL%  avg%  │  target%  lock%  trail%  SL%  avg%')
  console.log('  ' + hr('-', 73))
  for (const slBudget of [1, 2, 3]) {
    const slKey = `sl${slBudget}`
    const rows = nonExp.filter(r => r.touchBefore945 && r[slKey])
    if (!rows.length) continue
    const s = summarise(rows, slKey)
    function row(x) {
      const n    = x.n
      const tpct = n ? (x.targetHits / n * 100).toFixed(0) : '—'
      const lpct = n ? (x.lockHits   / n * 100).toFixed(0) : '—'
      const trpct = n ? (x.trailHits  / n * 100).toFixed(0) : '—'
      const spct = n ? (x.slDays     / n * 100).toFixed(0) : '—'
      const ap   = n ? (x.avgPct >= 0 ? '+' : '') + x.avgPct.toFixed(1) + '%' : '—'
      return `${String(tpct).padStart(6)}%  ${String(lpct).padStart(4)}%  ${String(trpct).padStart(5)}%  ${String(spct).padStart(3)}%  ${ap.padStart(6)}`
    }
    console.log(`  SL=${slBudget}   │  ${row(s.efce)}  │  ${row(s.std)}`)
  }
  console.log()
  console.log(hr('═'))
  console.log()
}

main().catch(e => { console.error(e); process.exit(1) })
