"""
Target Mode Backtest v8 — Jan–Sep 2026
Based on best config (v5a: 2 SL total, dynamic lots, mid-week protection).

Changes vs v5a:
  1. Mid-week protection triggers at week P&L <= -(threshold / 2)
     i.e. half the weekly target, not the full target
  2. Expiry SL tightened: exit when premium drops 20% (was 25%)

Compares:
  Baseline : v5a rules  (protection at -100% threshold, expiry SL 25%)
  New      : v8 rules   (protection at  -50% threshold, expiry SL 20%)
"""

import os, math, json
import pandas as pd

DATA_2026             = "E:/tradinghelp/src/historicalData/OptionsData_Order127_Part3_of_3_NIFTY_Options_2026/NIFTY/OPT_1min/"
LOT_SIZE              = 75
STRIKE_INT            = 50
WEEKLY_TARGET_PER_LOT = 5_000


def round_atm(spot):
    return int(round(spot / STRIKE_INT) * STRIKE_INT)

def load_real_nifty_1min():
    with open("E:/tradinghelp/nifty_1min_jan_sep_2026.json") as f:
        raw = json.load(f)
    df = pd.DataFrame(raw, columns=["timestamp","open","high","low","close","volume"])
    df["timestamp"] = pd.to_datetime(df["timestamp"]).dt.tz_localize(None)
    return df.set_index("timestamp").sort_index()

def load_real_nifty_daily():
    with open("E:/tradinghelp/nifty_daily_dec25_sep26.json") as f:
        raw = json.load(f)
    daily = {}
    for c in raw:
        dt = c[0][:10]
        daily[dt] = {"open": c[1], "high": c[2], "low": c[3], "close": c[4]}
    return daily

def build_day_file_map():
    day_map = {}
    for f in sorted(os.listdir(DATA_2026)):
        if not f.endswith(".parquet"): continue
        p = f.replace(".parquet", "").split("_")
        td, exp = p[3], p[4][3:]
        day_map.setdefault(td, []).append((exp, f))
    for td in day_map:
        day_map[td].sort()
    result = {}
    for td, entries in day_map.items():
        upcoming = [(e, f) for e, f in entries if e >= td]
        if upcoming:
            result[td] = (upcoming[0][1], upcoming[0][0])
    return result

def compute_cpr(prev_h, prev_l, prev_c):
    pp = (prev_h + prev_l + prev_c) / 3
    bc = (prev_h + prev_l) / 2
    tc = 2 * pp - bc
    return {"pp": round(pp,2), "bc": round(bc,2), "tc": round(tc,2),
            "cpr_high": round(max(tc,bc),2), "cpr_low": round(min(tc,bc),2)}

def effective_zone(level, zone_pts, cpr):
    z_low, z_high = level - zone_pts, level + zone_pts
    c_low, c_high = cpr["cpr_low"], cpr["cpr_high"]
    overlaps = z_high >= c_low and z_low <= c_high
    if overlaps:
        return max(z_high, c_high), min(z_low, c_low), True
    return z_high, z_low, False

def normalise_opts(df):
    if "datetime" in df.columns:
        df = df.rename(columns={"datetime": "timestamp", "strike_price": "strike"})
        df["option_type"] = df["right"].map({"Call": "CE", "Put": "PE"})
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    df["strike"] = df["strike"].astype(int)
    return df[["timestamp", "option_type", "strike", "close"]]

def load_price_dict(folder, fname):
    df = normalise_opts(pd.read_parquet(folder + fname))
    d = {}
    for row in df.itertuples(index=False):
        if row.close > 0:
            d[(row.timestamp, row.option_type, int(row.strike))] = row.close
    return d

def get_opt_price(pd_dict, ts, ot, strike):
    p = pd_dict.get((ts, ot, strike))
    if p: return p
    for d in [50, -50, 100, -100]:
        p = pd_dict.get((ts, ot, strike + d))
        if p: return p
    return None

def build_weekly_schedule(target_dates, day_map):
    expiry_set = {exp for _, exp in day_map.values()
                  if "2026-01-01" <= exp <= "2026-09-30"}
    weeks, current = [], []
    for td in target_dates:
        current.append(td)
        if td in expiry_set:
            weeks.append({"dates": current, "expiry": td})
            current = []
    if current:
        weeks.append({"dates": current, "expiry": None})
    return weeks


def simulate_day(trade_date, prev_pdh, prev_pdl, cpr, real_1min,
                 day_map, current_lots, expiry_sl_pct):
    """
    expiry_sl_pct: fraction of entry premium that triggers SL on expiry day
                   0.75 = exit when premium drops to 75% of entry (25% drop)
                   0.80 = exit when premium drops to 80% of entry (20% drop)
    """
    td        = pd.Timestamp(trade_date)
    fname, exp_date = day_map[trade_date]
    is_expiry = (trade_date == exp_date)

    t915  = td.replace(hour=9,  minute=15)
    t1015 = td.replace(hour=10, minute=15)
    t1430 = td.replace(hour=14, minute=30)
    t1515 = td.replace(hour=15, minute=15)

    day_spot = real_1min[(real_1min.index >= t915) & (real_1min.index <= t1515)]["close"]
    if len(day_spot) < 20:
        return None
    try:
        price_dict = load_price_dict(DATA_2026, fname)
    except Exception:
        return None

    pdh_zone = math.floor(prev_pdh * 0.0012)
    pdl_zone = math.floor(prev_pdl * 0.0012)
    pdh_hi, pdh_lo, _ = effective_zone(prev_pdh, pdh_zone, cpr)
    pdl_hi, pdl_lo, _ = effective_zone(prev_pdl, pdl_zone, cpr)

    touched_level = None
    touched_zone  = None
    entry_high    = None
    entry_low     = None
    post1015_done = False
    post1015_hi   = post1015_lo = p_hi_z = p_lo_z = None

    active        = None
    sl_count      = 0
    profit_booked = False
    wait_reentry  = False
    day_done      = False
    closed_trades = []
    day_hi = float("-inf")
    day_lo = float("inf")

    for ts, ltp in day_spot.items():
        ltp = float(ltp)
        if day_done: break

        if ltp > day_hi: day_hi = ltp
        if ltp < day_lo: day_lo = ltp

        is_eod   = (ts >= t1515)
        is_am    = (ts.hour < 12)
        no_entry = (ts >= t1430)

        if not post1015_done and ts >= t1015:
            if touched_level is None:
                post1015_done = True
                post1015_hi, post1015_lo = day_hi, day_lo
                p_hi_z = math.floor(post1015_hi * 0.0012)
                p_lo_z = math.floor(post1015_lo * 0.0012)

        if touched_level is None:
            if not post1015_done:
                if abs(ltp - prev_pdh) <= pdh_zone:
                    touched_level, touched_zone = prev_pdh, pdh_zone
                    entry_high, entry_low = pdh_hi, pdh_lo
                elif abs(ltp - prev_pdl) <= pdl_zone:
                    touched_level, touched_zone = prev_pdl, pdl_zone
                    entry_high, entry_low = pdl_hi, pdl_lo
            elif post1015_hi is not None:
                if abs(ltp - post1015_hi) <= p_hi_z:
                    touched_level, touched_zone = post1015_hi, p_hi_z
                    entry_high, entry_low, _ = effective_zone(post1015_hi, p_hi_z, cpr)
                elif abs(ltp - post1015_lo) <= p_lo_z:
                    touched_level, touched_zone = post1015_lo, p_lo_z
                    entry_high, entry_low, _ = effective_zone(post1015_lo, p_lo_z, cpr)

        if active is not None:
            curr_prem = get_opt_price(price_dict, ts, active["type"], active["strike"])
            if curr_prem is None:
                curr_prem = active["entry_prem"]

            reason = None
            if not is_expiry:
                fav = (ltp - active["entry_spot"]) if active["type"] == "CE" else (active["entry_spot"] - ltp)
                if fav >= 100 and active["locked_pts"] == 0:
                    active["locked_pts"] = 50
                    active["sl_level"] = (active["entry_spot"] + 50
                                          if active["type"] == "CE"
                                          else active["entry_spot"] - 50)
                if active["type"] == "CE" and ltp <= active["sl_level"]:   reason = "sl"
                elif active["type"] == "PE" and ltp >= active["sl_level"]: reason = "sl"
            else:
                # Expiry: exit when premium drops by expiry_sl_pct
                if curr_prem <= active["entry_prem"] * expiry_sl_pct:
                    reason = "sl"

            if is_eod and reason is None:
                reason = "eod"

            if reason:
                pnl = (curr_prem - active["entry_prem"]) * active["lots"] * LOT_SIZE
                closed_trades.append({
                    "type": active["type"], "strike": active["strike"],
                    "entry_spot": active["entry_spot"], "entry_prem": active["entry_prem"],
                    "entry_time": str(active["entry_time"]), "sl_level": active["sl_level"],
                    "locked_pts": active["locked_pts"], "lots": active["lots"],
                    "exit_spot": round(ltp,2), "exit_prem": round(curr_prem,2),
                    "exit_time": str(ts), "reason": reason,
                    "pnl": round(pnl,2), "session": "AM" if is_am else "PM",
                })
                active = None

                if pnl > 0 and reason in ("sl", "eod"):
                    profit_booked = True
                    day_done = True
                elif reason == "sl":
                    sl_count += 1
                    if sl_count >= 2:
                        day_done = True
                    else:
                        wait_reentry = True
                elif reason == "eod":
                    day_done = True
                continue

        if day_done: break

        sl_ok = sl_count < 2
        if (active is None and touched_level is not None
                and not day_done and not profit_booked and not no_entry and sl_ok):

            if wait_reentry:
                if abs(ltp - touched_level) <= touched_zone:
                    wait_reentry = False
                continue

            opt_type = None
            if ltp > entry_high:  opt_type = "CE"
            elif ltp < entry_low: opt_type = "PE"

            if opt_type:
                strike = round_atm(ltp)
                ep = get_opt_price(price_dict, ts, opt_type, strike)
                if ep and ep > 0:
                    sl_pts   = math.floor(ltp * 0.0013)
                    sl_level = (ltp - sl_pts) if opt_type == "CE" else (ltp + sl_pts)
                    active   = {
                        "type": opt_type, "strike": strike,
                        "entry_prem": round(ep,2), "entry_spot": round(ltp,2),
                        "entry_time": ts, "sl_level": round(sl_level,2),
                        "locked_pts": 0, "lots": current_lots,
                        "session": "AM" if is_am else "PM",
                    }

    total_pnl = sum(t["pnl"] for t in closed_trades)
    return {
        "date": trade_date, "is_expiry": is_expiry,
        "pdh": round(prev_pdh,2), "pdl": round(prev_pdl,2),
        "cpr_high": cpr["cpr_high"], "cpr_low": cpr["cpr_low"],
        "touched_level": round(touched_level,2) if touched_level else None,
        "sl_count": sl_count, "profit_booked": profit_booked,
        "trade_count": len(closed_trades),
        "total_pnl": round(total_pnl,2),
        "lots": current_lots, "trades": closed_trades,
    }


def run_backtest(real_1min, real_daily, day_map, all_real_days, weeks,
                 label, protection_pct, expiry_sl_pct):
    """
    protection_pct:  fraction of weekly target at which protection triggers (negative side)
                     1.00 = trigger at -100% of target (v5a baseline)
                     0.75 = trigger at  -75% of target
                     0.50 = trigger at  -50% of target (v8 new rule)
    expiry_sl_pct:   0.75 = 25% drop (v5a), 0.80 = 20% drop (v8)
    """
    pct_label = f"{round((1 - expiry_sl_pct)*100)}% expiry SL"
    thr_label = f"-{round(protection_pct*100)}% threshold protection"
    print(f"\n{'='*78}")
    print(f"MODE: {label}  |  {pct_label}  |  {thr_label}")
    print(f"{'='*78}")
    print(f"\n{'Wk':>3} {'Expiry':<12} {'Lots':>4} {'Days':>5} {'Trd':>4} "
          f"{'WeekPnL':>12} {'Thresh':>8} {'TrigAt':>9} {'Prot':>4} {'Nxt':>4}")
    print("-" * 70)

    all_results  = []
    current_lots = 1

    for w_idx, week in enumerate(weeks):
        week_pnl = week_trades = week_days = 0
        threshold      = current_lots * WEEKLY_TARGET_PER_LOT
        prot_trigger   = -(threshold * protection_pct)
        active_lots    = current_lots
        protection_on  = False

        for td in week["dates"]:
            idx = all_real_days.index(td) if td in all_real_days else -1
            if idx <= 0: continue
            prev = real_daily[all_real_days[idx - 1]]
            cpr  = compute_cpr(prev["high"], prev["low"], prev["close"])
            try:
                r = simulate_day(td, prev["high"], prev["low"], cpr,
                                 real_1min, day_map, active_lots, expiry_sl_pct)
                if r:
                    all_results.append(r)
                    week_pnl    += r["total_pnl"]
                    week_trades += r["trade_count"]
                    week_days   += 1
                    if active_lots > 1 and week_pnl <= prot_trigger and not protection_on:
                        active_lots = 1
                        protection_on = True
            except Exception as e:
                print(f"  ERROR {td}: {e}")

        next_lots = current_lots
        if week_pnl > threshold:         next_lots = current_lots + 1
        elif week_pnl < 0:               next_lots = max(1, current_lots - 1)

        exp_str = week["expiry"] or "open"
        print(f"{w_idx+1:>3} {exp_str:<12} {current_lots:>4} {week_days:>5} "
              f"{week_trades:>4} {week_pnl:>12,.0f} {threshold:>8,.0f} "
              f"{prot_trigger:>9,.0f} {'Y' if protection_on else '':>4} {next_lots:>4}")
        current_lots = next_lots

    df = pd.DataFrame(all_results).sort_values("date").reset_index(drop=True)
    df["month"] = df["date"].str[:7]

    # Day detail
    print(f"\n{'Date':<12} {'E':1} {'Lots':>4} {'SL':>3} {'Prot':>4} {'PnL':>10} {'T':>2}  Detail")
    print("-" * 120)
    for _, r in df.iterrows():
        detail = "  ".join(
            f"{t['type']}@{t['entry_spot']:.0f}[{t['session']}]"
            f" {t['entry_prem']:.1f}->{t['exit_prem']:.1f} {t['reason']} {t['pnl']:+,.0f}"
            for t in r["trades"]
        )
        print(f"{r['date']:<12} {'Y' if r['is_expiry'] else 'N':1} {r['lots']:>4} "
              f"{r['sl_count']:>3} {'P' if r['profit_booked'] else '':>4} "
              f"{r['total_pnl']:>10,.0f} {r['trade_count']:>2}  {detail}")

    # Monthly
    monthly = (df.groupby("month")
                 .agg(days=("date","count"), trades=("trade_count","sum"),
                      pnl=("total_pnl","sum"),
                      wins=("total_pnl", lambda x:(x>0).sum()),
                      losses=("total_pnl", lambda x:(x<0).sum()),
                      best=("total_pnl","max"), worst=("total_pnl","min"))
                 .reset_index())
    print(f"\n{'Month':<10}{'Days':>5}{'Trades':>7}{'PnL':>13}{'W':>4}{'L':>4}"
          f"{'Best':>11}{'Worst':>11}")
    print("-" * 65)
    for _, m in monthly.iterrows():
        print(f"{m.month:<10}{m.days:>5}{m.trades:>7}{m.pnl:>13,.0f}"
              f"{m.wins:>4}{m.losses:>4}{m.best:>11,.0f}{m.worst:>11,.0f}")

    # Summary
    td_n   = int((df["trade_count"] > 0).sum())
    wins   = int((df["total_pnl"] > 0).sum())
    losses = int((df["total_pnl"] < 0).sum())
    total  = df["total_pnl"].sum()
    pf     = (df[df["total_pnl"] > 0]["total_pnl"].sum() /
              abs(df[df["total_pnl"] < 0]["total_pnl"].sum()) if losses else float("inf"))
    exp_pnl  = df[df["is_expiry"]]["total_pnl"].sum()
    nexp_pnl = df[~df["is_expiry"]]["total_pnl"].sum()
    exp_w    = int((df[df["is_expiry"]]["total_pnl"] > 0).sum())
    exp_n    = int(df["is_expiry"].sum())
    lots_dist = df["lots"].value_counts().sort_index()
    prot_days  = int((df["lots"] == 1).sum())

    print(f"\nTotal P&L      : Rs.{total:,.0f}")
    print(f"Win rate       : {wins/td_n*100:.1f}%  ({wins}W / {losses}L)")
    print(f"Profit factor  : {pf:.2f}")
    print(f"Avg win / loss : Rs.{df[df['total_pnl']>0]['total_pnl'].mean():,.0f}  /  "
          f"Rs.{df[df['total_pnl']<0]['total_pnl'].mean():,.0f}")
    print(f"Best / Worst   : Rs.{df['total_pnl'].max():,.0f}  /  Rs.{df['total_pnl'].min():,.0f}")
    print(f"Peak lots      : {int(df['lots'].max())}")
    print(f"Non-expiry P&L : Rs.{nexp_pnl:,.0f}")
    print(f"Expiry P&L     : Rs.{exp_pnl:,.0f}  ({exp_w}W/{exp_n-exp_w}L)")
    print(f"\nLot breakdown:")
    for lot, cnt in lots_dist.items():
        print(f"  {lot} lot(s): {cnt:>3} days | Rs.{df[df['lots']==lot]['total_pnl'].sum():>10,.0f}")

    return df


# ── Run ───────────────────────────────────────────────────────────────────────

print("Loading data...")
real_1min  = load_real_nifty_1min()
real_daily = load_real_nifty_daily()
day_map    = build_day_file_map()

target_dates  = sorted(d for d in day_map if "2026-01-01" <= d <= "2026-09-30")
all_real_days = sorted(real_daily.keys())
weeks         = build_weekly_schedule(target_dates, day_map)
print(f"Trading days: {len(target_dates)} | Weeks: {len(weeks)}")

# Baseline: v5a rules (protection at -100%, expiry SL 25%)
df_baseline = run_backtest(real_1min, real_daily, day_map, all_real_days, weeks,
                           "BASELINE (v5a)", protection_pct=1.00, expiry_sl_pct=0.75)

# 75% threshold + 20% expiry SL
df_v8b = run_backtest(real_1min, real_daily, day_map, all_real_days, weeks,
                      "75% protection + 20% expiry SL", protection_pct=0.75, expiry_sl_pct=0.80)

# 50% threshold + 20% expiry SL (v8 from before)
df_v8 = run_backtest(real_1min, real_daily, day_map, all_real_days, weeks,
                     "50% protection + 20% expiry SL", protection_pct=0.50, expiry_sl_pct=0.80)


# ── Comparison ────────────────────────────────────────────────────────────────

def stats(df):
    td   = int((df["trade_count"] > 0).sum())
    wins = int((df["total_pnl"] > 0).sum())
    loss = int((df["total_pnl"] < 0).sum())
    pnl  = df["total_pnl"].sum()
    pf   = (df[df["total_pnl"]>0]["total_pnl"].sum() /
            abs(df[df["total_pnl"]<0]["total_pnl"].sum()) if loss else float("inf"))
    return {
        "pnl":  pnl, "wr": wins/td*100 if td else 0,
        "pf":   pf,
        "aw":   df[df["total_pnl"]>0]["total_pnl"].mean() if wins else 0,
        "al":   df[df["total_pnl"]<0]["total_pnl"].mean() if loss else 0,
        "best": df["total_pnl"].max(), "worst": df["total_pnl"].min(),
        "peak": int(df["lots"].max()),
        "ne":   df[~df["is_expiry"]]["total_pnl"].sum(),
        "ex":   df[df["is_expiry"]]["total_pnl"].sum(),
        "exw":  int((df[df["is_expiry"]]["total_pnl"]>0).sum()),
        "exn":  int(df["is_expiry"].sum()),
        "td":   td, "wins": wins, "loss": loss,
    }

a  = stats(df_baseline)
b  = stats(df_v8b)
c  = stats(df_v8)

print("\n\n" + "=" * 80)
print("COMPARISON  (all with 2 SL total/day + dynamic lots)")
print("=" * 80)
print(f"\n{'Metric':<20} {'Baseline (v5a)':>18} {'75% prot+20%SL':>18} {'50% prot+20%SL':>18}")
print("-" * 76)
rows = [
    ("Total P&L",      f"Rs.{a['pnl']:>10,.0f}", f"Rs.{b['pnl']:>10,.0f}", f"Rs.{c['pnl']:>10,.0f}"),
    ("Win rate",       f"{a['wr']:.1f}% ({a['wins']}W/{a['loss']}L)",
                       f"{b['wr']:.1f}% ({b['wins']}W/{b['loss']}L)",
                       f"{c['wr']:.1f}% ({c['wins']}W/{c['loss']}L)"),
    ("Profit factor",  f"{a['pf']:.2f}",           f"{b['pf']:.2f}",           f"{c['pf']:.2f}"),
    ("Avg win",        f"Rs.{a['aw']:>10,.0f}",   f"Rs.{b['aw']:>10,.0f}",   f"Rs.{c['aw']:>10,.0f}"),
    ("Avg loss",       f"Rs.{a['al']:>10,.0f}",   f"Rs.{b['al']:>10,.0f}",   f"Rs.{c['al']:>10,.0f}"),
    ("Best day",       f"Rs.{a['best']:>10,.0f}", f"Rs.{b['best']:>10,.0f}", f"Rs.{c['best']:>10,.0f}"),
    ("Worst day",      f"Rs.{a['worst']:>10,.0f}",f"Rs.{b['worst']:>10,.0f}",f"Rs.{c['worst']:>10,.0f}"),
    ("Peak lots",      str(a['peak']),              str(b['peak']),             str(c['peak'])),
    ("Non-expiry P&L", f"Rs.{a['ne']:>10,.0f}",   f"Rs.{b['ne']:>10,.0f}",   f"Rs.{c['ne']:>10,.0f}"),
    ("Expiry P&L",     f"Rs.{a['ex']:>10,.0f}",   f"Rs.{b['ex']:>10,.0f}",   f"Rs.{c['ex']:>10,.0f}"),
    ("Expiry W/L",     f"{a['exw']}/{a['exn']-a['exw']}",
                       f"{b['exw']}/{b['exn']-b['exw']}",
                       f"{c['exw']}/{c['exn']-c['exw']}"),
]
for lbl, va, vb, vc in rows:
    print(f"{lbl:<20} {va:>18} {vb:>18} {vc:>18}")

print(f"\n\n{'Month':<10} {'Baseline':>12} {'75% prot':>12} {'50% prot':>12}  {'D(75%)':>8}  {'D(50%)':>8}")
print("-" * 64)
for month in sorted(df_baseline["month"].unique()):
    pa = df_baseline[df_baseline["month"]==month]["total_pnl"].sum()
    pb = df_v8b[df_v8b["month"]==month]["total_pnl"].sum() if month in df_v8b["month"].values else 0
    pc = df_v8[df_v8["month"]==month]["total_pnl"].sum() if month in df_v8["month"].values else 0
    print(f"{month:<10} {pa:>12,.0f} {pb:>12,.0f} {pc:>12,.0f}  {pb-pa:>+8,.0f}  {pc-pa:>+8,.0f}")
