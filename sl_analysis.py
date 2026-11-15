import json

with open('backtest_results_2026.json', 'r') as f:
    data = json.load(f)

CAPITAL = 100_000
CAP     = 15_000

def tradeable(results):
    return [r for r in results if r['day_type'] not in ('no_data', 'no_prev', 'no_trade', 'none')]

def sl_trades_loss(results):
    """Average P&L of individual trades that exited via SL (across all days)."""
    sl_pnls = []
    for r in tradeable(results):
        for t in r.get('trade_details', []):
            if t['why'] == 'sl':
                sl_pnls.append(t['pnl'])
    return sl_pnls

def profit_day_sl_distribution(results):
    """On days that hit target, distribution of how many SLs were hit."""
    dist = {0: 0, 1: 0, 2: 0, 3: 0}
    for r in tradeable(results):
        if r.get('achieved_target'):
            dist[min(r['sl_hits'], 3)] += 1
    return dist

def summary_stats(results, label):
    td      = tradeable(results)
    hits    = [r for r in td if r.get('achieved_target')]
    losses  = [r for r in td if r['pnl'] < 0]
    pnl_all = [r['pnl'] for r in td]
    avg_loss = sum(r['pnl'] for r in losses) / len(losses) if losses else 0
    total    = sum(pnl_all)

    sl_pnls  = sl_trades_loss(results)
    avg_sl_loss = sum(sl_pnls) / len(sl_pnls) if sl_pnls else 0

    dist = profit_day_sl_distribution(results)
    return {
        'label': label, 'hits': len(hits), 'loss_days': len(losses),
        'avg_loss': avg_loss, 'total': total,
        'sl_count': len(sl_pnls), 'avg_sl_loss': avg_sl_loss,
        'dist': dist
    }

# ── SL distribution on profit days (25-pt SL, max 3 SLs) ──────────────────────
print("=" * 70)
print("  SL DISTRIBUTION ON PROFIT DAYS  |  25-pt SL  |  Max 3 SLs")
print("=" * 70)
for key, label in [('sl3_3pct','3%'), ('sl3_4pct','4%'), ('sl3_5pct','5%')]:
    if key not in data: continue
    s = summary_stats(data[key], label)
    d = s['dist']
    print(f"\n  {label} target — {s['hits']} profit days:")
    print(f"    0 SLs before target : {d[0]:>3} days")
    print(f"    1 SL  before target : {d[1]:>3} days")
    print(f"    2 SLs before target : {d[2]:>3} days")
    print(f"    3 SLs before target : {d.get(3,0):>3} days")
    print(f"  Avg loss per individual SL trade : Rs {s['avg_sl_loss']:,.0f}  "
          f"({s['avg_sl_loss']/CAP*100:.1f}% of Rs 15k)  [{s['sl_count']} SL trades total]")

# ── SL distribution on profit days (dual SL, max 3 SLs) ──────────────────────
print("\n")
print("=" * 70)
print("  SL DISTRIBUTION ON PROFIT DAYS  |  DUAL SL  |  Max 3 SLs")
print("=" * 70)
for key, label in [('dual_sl3_3pct','3%'), ('dual_sl3_4pct','4%'), ('dual_sl3_5pct','5%')]:
    if key not in data: continue
    s = summary_stats(data[key], label)
    d = s['dist']
    print(f"\n  {label} target — {s['hits']} profit days:")
    print(f"    0 SLs before target : {d[0]:>3} days")
    print(f"    1 SL  before target : {d[1]:>3} days")
    print(f"    2 SLs before target : {d[2]:>3} days")
    print(f"    3 SLs before target : {d.get(3,0):>3} days")
    print(f"  Avg loss per individual SL trade : Rs {s['avg_sl_loss']:,.0f}  "
          f"({s['avg_sl_loss']/CAP*100:.1f}% of Rs 15k)  [{s['sl_count']} SL trades total]")

# ── Max SL = 1 / 2 / 3 comparison  ───────────────────────────────────────────
print("\n\n")
for sl_mode, mode_label in [('sl', '25-pt SL'), ('dual_sl', 'Dual SL')]:
    print("=" * 70)
    print(f"  MAX SLs COMPARISON  |  {mode_label}")
    print("=" * 70)
    print(f"  {'Target':8}  {'MaxSL':6}  {'Hit':>5}  {'Loss':>5}  {'AvgLoss(day)':>14}  {'AvgLoss(SLtrade)':>17}  {'Overall P&L':>13}")
    print(f"  {'-'*8}  {'-'*6}  {'-'*5}  {'-'*5}  {'-'*14}  {'-'*17}  {'-'*13}")
    for pct, pct_label in [('3pct','3%'), ('4pct','4%'), ('5pct','5%')]:
        for max_sl in [1, 2, 3]:
            key = f"{sl_mode}{max_sl}_{pct}"
            if key not in data: continue
            s = summary_stats(data[key], pct_label)
            print(f"  {pct_label:8}  max={max_sl}   {s['hits']:>5}  {s['loss_days']:>5}  "
                  f"Rs {s['avg_loss']:>9,.0f}  Rs {s['avg_sl_loss']:>12,.0f}  "
                  f"Rs {s['total']:>9,.0f}")
        print()
