"""
Target Mode Backtest v6 — Jan–Sep 2026
Expiry days now use the same index-level SL and profit lock as non-expiry days.
(Removes the 25%-premium-drop SL and the no-lock rule for expiry.)

Retained from v5:
  - Dynamic lot sizing (weekly threshold = lots × 5000)
  - Mid-week drawdown protection (drop to 1 lot if week P&L ≤ -threshold)
  - CPR zone widening
  - No entry at or after 14:30

Runs both SL modes and prints side-by-side comparison:
  Mode A: 2 SLs total per day
  Mode B: 2 SLs before 12 PM + 2 SLs after 12 PM (independent)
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
    pp  = (prev_h + prev_l + prev_c) / 3
    bc  = (prev_h + prev_l) / 2
    tc  = 2 * pp - bc
    return {
        "pp": round(pp, 2), "bc": round(bc, 2), "tc": round(tc, 2),
        "cpr_high": round(max(tc, bc), 2),
        "cpr_low":  round(min(tc, bc), 2),
    }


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
                 day_map, current_lots, sl_mode):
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
    pdh_entry_high, pdh_entry_low, pdh_cpr_overlap = effective_zone(prev_pdh, pdh_zone, cpr)
    pdl_entry_high, pdl_entry_low, pdl_cpr_overlap = effective_zone(prev_pdl, pdl_zone, cpr)

    touched_level = None
    touched_zone  = None
    entry_high    = None
    entry_low     = None
    post1015_done = False
    post1015_hi   = None
    post1015_lo   = None
    p_hi_z = p_lo_z = None

    active        = None
    sl_count      = 0
    sl_am         = 0
    sl_pm         = 0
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
                    entry_high, entry_low = pdh_entry_high, pdh_entry_low
                elif abs(ltp - prev_pdl) <= pdl_zone:
                    touched_level, touched_zone = prev_pdl, pdl_zone
                    entry_high, entry_low = pdl_entry_high, pdl_entry_low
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

            # ── Identical SL logic for BOTH expiry and non-expiry ──────────
            fav = (ltp - active["entry_spot"]) if active["type"] == "CE" else (active["entry_spot"] - ltp)
            if fav >= 100 and active["locked_pts"] == 0:
                active["locked_pts"] = 50
                active["sl_level"] = (active["entry_spot"] + 50
                                      if active["type"] == "CE"
                                      else active["entry_spot"] - 50)
            if active["type"] == "CE" and ltp <= active["sl_level"]:
                reason = "sl"
            elif active["type"] == "PE" and ltp >= active["sl_level"]:
                reason = "sl"
            # ──────────────────────────────────────────────────────────────

            if is_eod and reason is None:
                reason = "eod"

            if reason:
                pnl = (curr_prem - active["entry_prem"]) * active["lots"] * LOT_SIZE
                closed_trades.append({
                    "type":       active["type"],
                    "strike":     active["strike"],
                    "entry_spot": active["entry_spot"],
                    "entry_prem": active["entry_prem"],
                    "entry_time": str(active["entry_time"]),
                    "sl_level":   active["sl_level"],
                    "locked_pts": active["locked_pts"],
                    "lots":       active["lots"],
                    "exit_spot":  round(ltp, 2),
                    "exit_prem":  round(curr_prem, 2),
                    "exit_time":  str(ts),
                    "reason":     reason,
                    "pnl":        round(pnl, 2),
                    "session":    active["session"],
                })
                active = None

                if pnl > 0 and reason in ("sl", "eod"):
                    profit_booked = True
                    day_done = True
                elif reason == "sl":
                    sl_count += 1
                    if is_am: sl_am += 1
                    else:     sl_pm += 1

                    if sl_mode == "total":
                        if sl_count >= 2:
                            day_done = True
                        else:
                            wait_reentry = True
                    else:
                        if sl_am >= 2 and sl_pm >= 2:
                            day_done = True
                        elif (is_am and sl_am >= 2) or (not is_am and sl_pm >= 2):
                            wait_reentry = False
                        else:
                            wait_reentry = True
                elif reason == "eod":
                    day_done = True
                continue

        if day_done: break

        if sl_mode == "total":
            sl_ok = sl_count < 2
        else:
            sl_ok = (is_am and sl_am < 2) or (not is_am and sl_pm < 2)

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
                        "type":        opt_type,
                        "strike":      strike,
                        "entry_prem":  round(ep, 2),
                        "entry_spot":  round(ltp, 2),
                        "entry_time":  ts,
                        "sl_level":    round(sl_level, 2),
                        "locked_pts":  0,
                        "lots":        current_lots,
                        "session":     "AM" if is_am else "PM",
                    }

    total_pnl = sum(t["pnl"] for t in closed_trades)
    return {
        "date":          trade_date,
        "is_expiry":     is_expiry,
        "pdh":           round(prev_pdh, 2),
        "pdl":           round(prev_pdl, 2),
        "cpr_high":      cpr["cpr_high"],
        "cpr_low":       cpr["cpr_low"],
        "pdh_cpr_ovlp":  pdh_cpr_overlap,
        "pdl_cpr_ovlp":  pdl_cpr_overlap,
        "touched_level": round(touched_level, 2) if touched_level else None,
        "sl_count":      sl_count,
        "sl_am":         sl_am,
        "sl_pm":         sl_pm,
        "profit_booked": profit_booked,
        "trade_count":   len(closed_trades),
        "total_pnl":     round(total_pnl, 2),
        "lots":          current_lots,
        "trades":        closed_trades,
    }


def run_backtest(real_1min, real_daily, day_map, all_real_days, weeks,
                 sl_mode, label):
    print(f"\n{'='*80}")
    print(f"MODE: {label}")
    print(f"{'='*80}")
    print(f"\n{'Week':>4} {'Expiry':<12} {'BaseLots':>8} {'Days':>5} {'Trades':>7} "
          f"{'WeekPnL':>12} {'Threshold':>10} {'Protected':>9} {'Next':>5}")
    print("-" * 85)

    all_results  = []
    errors       = []
    current_lots = 1

    for w_idx, week in enumerate(weeks):
        week_pnl      = 0
        week_trades   = 0
        week_days     = 0
        threshold     = current_lots * WEEKLY_TARGET_PER_LOT
        active_lots   = current_lots
        protection_on = False

        for td in week["dates"]:
            idx = all_real_days.index(td) if td in all_real_days else -1
            if idx <= 0:
                errors.append((td, "no prev day")); continue
            prev = real_daily[all_real_days[idx - 1]]
            cpr  = compute_cpr(prev["high"], prev["low"], prev["close"])
            try:
                r = simulate_day(td, prev["high"], prev["low"], cpr,
                                 real_1min, day_map, active_lots, sl_mode)
                if r:
                    all_results.append(r)
                    week_pnl    += r["total_pnl"]
                    week_trades += r["trade_count"]
                    week_days   += 1

                    if active_lots > 1 and week_pnl <= -threshold and not protection_on:
                        active_lots   = 1
                        protection_on = True
            except Exception as e:
                errors.append((td, str(e)))

        threshold_used = current_lots * WEEKLY_TARGET_PER_LOT
        next_lots = current_lots
        if week_pnl > threshold_used:
            next_lots = current_lots + 1
        elif week_pnl < 0:
            next_lots = max(1, current_lots - 1)

        exp_str = week["expiry"] or "ongoing"
        print(f"{w_idx+1:>4} {exp_str:<12} {current_lots:>8} {week_days:>5} "
              f"{week_trades:>7} {week_pnl:>12,.0f} {threshold_used:>10,.0f} "
              f"{'YES' if protection_on else '':>9} {next_lots:>5}")

        current_lots = next_lots

    df = pd.DataFrame(all_results).sort_values("date").reset_index(drop=True)

    # Day-by-day detail
    print(f"\n{'Date':<12} {'E':1} {'Lots':>4} {'SL':>5} {'PnL':>10} {'T':>2}  Detail")
    print("-" * 120)
    for _, r in df.iterrows():
        sl_col = f"{r['sl_am']}+{r['sl_pm']}" if sl_mode == "split" else str(r["sl_count"])
        detail = "  ".join(
            f"{t['type']}@{t['entry_spot']:.0f}[{t['session']}]"
            f" {t['entry_prem']:.1f}->{t['exit_prem']:.1f}({t['locked_pts']:.0f}lock)"
            f" {t['reason']} {t['pnl']:+,.0f}"
            for t in r["trades"]
        )
        print(f"{r['date']:<12} {'Y' if r['is_expiry'] else 'N':1} {r['lots']:>4} "
              f"{sl_col:>5} {r['total_pnl']:>10,.0f} {r['trade_count']:>2}  {detail}")

    # Monthly summary
    df["month"] = df["date"].str[:7]
    monthly = (df.groupby("month")
                 .agg(days=("date","count"), trades=("trade_count","sum"),
                      pnl=("total_pnl","sum"),
                      wins=("total_pnl", lambda x: (x>0).sum()),
                      losses=("total_pnl", lambda x: (x<0).sum()),
                      best=("total_pnl","max"), worst=("total_pnl","min"))
                 .reset_index())

    print(f"\n{'Month':<10} {'Days':>5} {'Trades':>7} {'PnL':>12} {'W':>4} {'L':>4} {'Best':>10} {'Worst':>10}")
    print("-" * 70)
    for _, m in monthly.iterrows():
        print(f"{m.month:<10} {m.days:>5} {m.trades:>7} {m.pnl:>12,.0f} "
              f"{m.wins:>4} {m.losses:>4} {m.best:>10,.0f} {m.worst:>10,.0f}")

    total_days  = len(df)
    trade_days  = int((df["trade_count"] > 0).sum())
    win_days    = int((df["total_pnl"] > 0).sum())
    loss_days_n = int((df["total_pnl"] < 0).sum())
    total_pnl   = df["total_pnl"].sum()
    avg_win     = df[df["total_pnl"] > 0]["total_pnl"].mean() if win_days else 0
    avg_loss    = df[df["total_pnl"] < 0]["total_pnl"].mean() if loss_days_n else 0
    pf          = (df[df["total_pnl"] > 0]["total_pnl"].sum() /
                   abs(df[df["total_pnl"] < 0]["total_pnl"].sum())
                   if loss_days_n else float("inf"))
    win_rate    = win_days / trade_days * 100 if trade_days else 0
    lots_dist   = df["lots"].value_counts().sort_index()

    # Expiry vs non-expiry breakdown
    exp_df  = df[df["is_expiry"]]
    nexp_df = df[~df["is_expiry"]]
    exp_pnl  = exp_df["total_pnl"].sum()
    nexp_pnl = nexp_df["total_pnl"].sum()
    exp_wins  = int((exp_df["total_pnl"] > 0).sum())
    nexp_wins = int((nexp_df["total_pnl"] > 0).sum())

    print(f"\nTotal P&L         : Rs.{total_pnl:,.0f}")
    print(f"Win rate          : {win_rate:.1f}%  ({win_days}W / {loss_days_n}L)")
    print(f"Profit factor     : {pf:.2f}")
    print(f"Avg win / loss    : Rs.{avg_win:,.0f}  /  Rs.{avg_loss:,.0f}")
    print(f"Best / Worst day  : Rs.{df['total_pnl'].max():,.0f}  /  Rs.{df['total_pnl'].min():,.0f}")
    print(f"Peak lots         : {int(df['lots'].max())}")
    print(f"Non-expiry P&L    : Rs.{nexp_pnl:,.0f}  ({nexp_wins}W / {len(nexp_df)-nexp_wins}L, {len(nexp_df)} days)")
    print(f"Expiry P&L        : Rs.{exp_pnl:,.0f}  ({exp_wins}W / {len(exp_df)-exp_wins}L, {len(exp_df)} days)")
    print(f"\nLot breakdown:")
    for lot, count in lots_dist.items():
        lot_pnl = df[df["lots"] == lot]["total_pnl"].sum()
        print(f"  {lot} lot(s): {count:>3} days | P&L: Rs.{lot_pnl:>10,.0f}")

    if errors:
        print(f"\nSkipped: {len(errors)}")

    return df


# ── Load & run ────────────────────────────────────────────────────────────────

print("Loading data...")
real_1min  = load_real_nifty_1min()
real_daily = load_real_nifty_daily()
day_map    = build_day_file_map()

target_dates  = sorted(d for d in day_map if "2026-01-01" <= d <= "2026-09-30")
all_real_days = sorted(real_daily.keys())
weeks = build_weekly_schedule(target_dates, day_map)
print(f"Trading days: {len(target_dates)} | Weeks: {len(weeks)}")

df_total = run_backtest(real_1min, real_daily, day_map, all_real_days, weeks,
                        sl_mode="total",
                        label="2 SL TOTAL  |  index SL on expiry  |  mid-week protection")

df_split = run_backtest(real_1min, real_daily, day_map, all_real_days, weeks,
                        sl_mode="split",
                        label="2 SL AM + 2 SL PM  |  index SL on expiry  |  mid-week protection")


# ── Side-by-side ──────────────────────────────────────────────────────────────

print("\n\n" + "=" * 80)
print("SIDE-BY-SIDE COMPARISON  (index SL on expiry + mid-week protection)")
print("=" * 80)

def stats(df):
    td   = int((df["trade_count"] > 0).sum())
    wins = int((df["total_pnl"] > 0).sum())
    loss = int((df["total_pnl"] < 0).sum())
    pnl  = df["total_pnl"].sum()
    pf   = (df[df["total_pnl"] > 0]["total_pnl"].sum() /
            abs(df[df["total_pnl"] < 0]["total_pnl"].sum())
            if loss else float("inf"))
    exp_df  = df[df["is_expiry"]]
    nexp_df = df[~df["is_expiry"]]
    return {
        "total_pnl": pnl,
        "win_rate":  wins / td * 100 if td else 0,
        "pf":        pf,
        "avg_win":   df[df["total_pnl"] > 0]["total_pnl"].mean() if wins else 0,
        "avg_loss":  df[df["total_pnl"] < 0]["total_pnl"].mean() if loss else 0,
        "best":      df["total_pnl"].max(),
        "worst":     df["total_pnl"].min(),
        "peak_lots": int(df["lots"].max()),
        "non_exp":   nexp_df["total_pnl"].sum(),
        "exp":       exp_df["total_pnl"].sum(),
        "exp_wr":    int((exp_df["total_pnl"] > 0).sum()),
        "exp_days":  len(exp_df),
    }

a = stats(df_total)
b = stats(df_split)

rows = [
    ("Total P&L",        f"Rs.{a['total_pnl']:>12,.0f}", f"Rs.{b['total_pnl']:>12,.0f}"),
    ("Win rate",         f"{a['win_rate']:.1f}%",         f"{b['win_rate']:.1f}%"),
    ("Profit factor",    f"{a['pf']:.2f}",                f"{b['pf']:.2f}"),
    ("Avg win day",      f"Rs.{a['avg_win']:>10,.0f}",    f"Rs.{b['avg_win']:>10,.0f}"),
    ("Avg loss day",     f"Rs.{a['avg_loss']:>10,.0f}",   f"Rs.{b['avg_loss']:>10,.0f}"),
    ("Best day",         f"Rs.{a['best']:>10,.0f}",       f"Rs.{b['best']:>10,.0f}"),
    ("Worst day",        f"Rs.{a['worst']:>10,.0f}",      f"Rs.{b['worst']:>10,.0f}"),
    ("Peak lots",        str(a['peak_lots']),              str(b['peak_lots'])),
    ("Non-expiry P&L",   f"Rs.{a['non_exp']:>10,.0f}",    f"Rs.{b['non_exp']:>10,.0f}"),
    ("Expiry P&L",       f"Rs.{a['exp']:>10,.0f}",        f"Rs.{b['exp']:>10,.0f}"),
    ("Expiry win days",  f"{a['exp_wr']}/{a['exp_days']}",f"{b['exp_wr']}/{b['exp_days']}"),
]

print(f"\n{'Metric':<20} {'2 SL total':>22} {'2+2 SL split':>22}")
print("-" * 66)
for lbl, va, vb in rows:
    print(f"{lbl:<20} {va:>22} {vb:>22}")

print(f"\n\n{'Month':<10} {'2 SL total':>12} {'2+2 SL split':>14}  {'Change':>10}")
print("-" * 50)
for month in sorted(df_total["month"].unique()):
    pa = df_total[df_total["month"] == month]["total_pnl"].sum()
    pb = df_split[df_split["month"] == month]["total_pnl"].sum()
    print(f"{month:<10} {pa:>12,.0f} {pb:>14,.0f}  {pa-pb:>+10,.0f}")

# Full history comparison vs v5 (previous best)
v5a_total = 43388   # v5 2-SL-total + protection result
v6a_total = df_total["total_pnl"].sum()
print(f"\nv5 (25% expiry SL)  : Rs.{v5a_total:,.0f}")
print(f"v6 (index expiry SL): Rs.{v6a_total:,.0f}")
print(f"Change              : Rs.{v6a_total - v5a_total:+,.0f}")
