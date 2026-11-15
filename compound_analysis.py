"""
Compounding backtest: Jan 2026 – Sep 2026
Strategy : Dual SL | Max 3 SLs/day | ATM
Capital  : Start Rs 30,000. Profit month -> add 50% of profit to capital.
           Loss month -> capital unchanged.
Expiry   : Use 10% of monthly capital; target 20% of that (= 2% of monthly cap).
"""

import analyze_2026 as bt
from collections import defaultdict

# ── Load data once ────────────────────────────────────────────────────────────
day_candles, day_ohlc, day_optlkp, trading_days = bt.load_data_range(
    trade_start = '2026-01-01',
    trade_end   = '2026-09-30',
    seed_start  = '2025-12-01',
)

months = defaultdict(list)
for dt in trading_days:
    months[dt[:7]].append(dt)
month_keys = sorted(months.keys())

MAX_SL             = 3
DUAL_SL            = True
EXPIRY_CAP_PCT     = 0.10   # 10% of monthly cap on expiry days
EXPIRY_TARGET_PCT  = 0.20   # 20% of that 10% = 2% of monthly cap
START_CAP          = 30_000
TARGETS            = [0.05, 0.06, 0.07, 0.08]

# ── Simulate all targets ──────────────────────────────────────────────────────
all_results = {}

for TARGET_PCT in TARGETS:
    cap       = START_CAP
    total_pnl = 0
    monthly   = []

    for ym in month_keys:
        m_days = months[ym]
        res = bt.run_backtest_target(
            day_candles, day_ohlc, day_optlkp, m_days,
            target_pct        = TARGET_PCT,
            max_sl            = MAX_SL,
            dual_sl           = DUAL_SL,
            cap_per_trade     = cap,
            expiry_cap_pct    = EXPIRY_CAP_PCT,
            expiry_target_pct = EXPIRY_TARGET_PCT,
        )
        tradeable  = [r for r in res if r['day_type'] not in ('no_data','no_prev','no_trade','none')]
        hit_days   = sum(1 for r in tradeable if r.get('achieved_target'))
        loss_days  = sum(1 for r in tradeable if r['pnl'] < 0)
        exp_days   = sum(1 for r in tradeable if r.get('is_expiry'))
        exp_losses = sum(1 for r in tradeable if r.get('is_expiry') and r['pnl'] < 0)
        month_pnl  = sum(r['pnl'] for r in res)
        total_pnl += month_pnl
        cap_before = cap
        if month_pnl > 0:
            cap = round(cap + month_pnl * 0.50)

        monthly.append({
            'ym': ym, 'cap_before': cap_before, 'cap_after': cap,
            'tradeable': len(tradeable), 'hit': hit_days, 'loss': loss_days,
            'exp_days': exp_days, 'exp_losses': exp_losses,
            'month_pnl': month_pnl, 'cumul_pnl': total_pnl,
            'res': res,
        })

    all_results[TARGET_PCT] = {'monthly': monthly, 'final_cap': cap, 'total_pnl': total_pnl}

# ── Monthly summary per target ────────────────────────────────────────────────
for TARGET_PCT in TARGETS:
    tgt_label = f"{int(TARGET_PCT*100)}%"
    info      = all_results[TARGET_PCT]
    monthly   = info['monthly']
    exp_cap_rs = round(START_CAP * EXPIRY_CAP_PCT)
    exp_tgt_rs = round(exp_cap_rs * EXPIRY_TARGET_PCT)

    print()
    print("=" * 80)
    print(f"  DUAL SL | {tgt_label} target (non-expiry) | Expiry: 10% cap, 20% target")
    print(f"  Max 3 SLs | Start Rs {START_CAP:,} | Jan–Sep 2026")
    print("=" * 80)
    print(f"  {'Month':8} {'Cap':>9} {'ExpCap':>8} {'Days':>5} {'Hit':>4} {'Loss':>4} "
          f"{'Exp':>5} {'Month P&L':>11} {'Cumul P&L':>11} {'New Cap':>10}")
    print(f"  {'-'*8} {'-'*9} {'-'*8} {'-'*5} {'-'*4} {'-'*4} {'-'*5} {'-'*11} {'-'*11} {'-'*10}")
    for m in monthly:
        exp_cap = round(m['cap_before'] * EXPIRY_CAP_PCT)
        print(f"  {m['ym']}  Rs {m['cap_before']:>7,}  Rs {exp_cap:>5,}  {m['tradeable']:>5}"
              f"  {m['hit']:>4}  {m['loss']:>4}  {m['exp_days']:>2}({m['exp_losses']}L)"
              f"  Rs {m['month_pnl']:>8,}  Rs {m['cumul_pnl']:>8,}  Rs {m['cap_after']:>8,}")
    print(f"\n  Final capital : Rs {info['final_cap']:,}")
    print(f"  Net P&L       : Rs {info['total_pnl']:,}")

# ── Side-by-side comparison ───────────────────────────────────────────────────
print()
print("=" * 86)
print("  SIDE-BY-SIDE  |  Dual SL | Max 3 SLs | Expiry 10% cap / 20% target | Start Rs 30,000")
print("=" * 86)
header = f"  {'Month':8}"
for pct in TARGETS:
    lbl = f"{int(pct*100)}%"
    header += f"  {lbl+' P&L':>10}  {'Cap':>9}"
print(header)
print(f"  {'-'*8}" + (f"  {'-'*10}  {'-'*9}" * len(TARGETS)))

for i, ym in enumerate(month_keys):
    row = f"  {ym}"
    for pct in TARGETS:
        m = all_results[pct]['monthly'][i]
        sign = '+' if m['month_pnl'] >= 0 else ''
        row += f"  {sign}Rs {m['month_pnl']:>7,}  Rs {m['cap_after']:>7,}"
    print(row)

print(f"\n  {'NET P&L':8}", end='')
for pct in TARGETS:
    info = all_results[pct]
    print(f"  Rs {info['total_pnl']:>7,}  Rs {info['final_cap']:>7,}", end='')
print()

# ── Per-day detail for each target ───────────────────────────────────────────
for TARGET_PCT in TARGETS:
    tgt_label = f"{int(TARGET_PCT*100)}%"
    info      = all_results[TARGET_PCT]
    print()
    print("=" * 80)
    print(f"  PER-DAY DETAIL  |  {tgt_label} target (non-expiry) | Expiry: 10% cap, 20% target")
    print("=" * 80)
    for m in info['monthly']:
        exp_cap = round(m['cap_before'] * EXPIRY_CAP_PCT)
        exp_tgt = round(exp_cap * EXPIRY_TARGET_PCT)
        print(f"\n  -- {m['ym']}  cap Rs {m['cap_before']:,} | expiry cap Rs {exp_cap:,} (target Rs {exp_tgt:,}) --")
        for r in m['res']:
            if r['day_type'] in ('no_data', 'no_prev'):
                continue
            sign    = '+' if r['pnl'] >= 0 else ''
            flag    = ' TARGET' if r.get('achieved_target') else (' loss' if r['pnl'] < 0 else '')
            exp_tag = ' [EXPIRY]' if r.get('is_expiry') else ''
            print(f"    {r['date']}  {r['day_type']:6}  {r.get('sl_hits',0)}SL  "
                  f"{sign}Rs {r['pnl']:>8,}  ({sign}{r['pnl_pct']:.1f}%){flag}{exp_tag}")
        print(f"  Month total: Rs {m['month_pnl']:,}")
