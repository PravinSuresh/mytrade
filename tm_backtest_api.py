"""
tm_backtest_api.py — Target Mode backtest for the UI simulation panel.
Outputs JSON to stdout. All data sourced from parquet files only.

Usage:
  python tm_backtest_api.py --start 2026-01-01 --end 2026-10-23 --sl-mode total

sl-mode: total | split22 | split21
"""

import os, sys, math, json, argparse
import pandas as pd

_BASE     = os.path.join(os.path.dirname(os.path.abspath(__file__)), "src", "historicalData")
DATA_DIR  = os.path.join(_BASE, "OptionsData_Order127_Part3_of_3_NIFTY_Options_2026", "NIFTY", "OPT_1min")

LOT_SIZE              = 75
STRIKE_INT            = 50
WEEKLY_TARGET_PER_LOT = 5_000

def round_atm(spot):
    return int(round(spot / STRIKE_INT) * STRIKE_INT)

def normalise_opts(df):
    if "datetime" in df.columns:
        df = df.rename(columns={"datetime": "timestamp", "strike_price": "strike"})
        df["option_type"] = df["right"].map({"Call": "CE", "Put": "PE"})
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    df["strike"] = df["strike"].astype(int)
    return df[["timestamp", "option_type", "strike", "close"]]

def build_day_file_map():
    day_map = {}
    for f in sorted(os.listdir(DATA_DIR)):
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

def derive_spot_series(day_df):
    """Derive per-minute NIFTY spot from put-call parity: spot ≈ K + CE(K) - PE(K)."""
    rows = []
    ref_K = None
    for ts in sorted(day_df["timestamp"].unique()):
        grp = day_df[day_df["timestamp"] == ts]
        ce = grp[grp["option_type"] == "CE"].set_index("strike")["close"].to_dict()
        pe = grp[grp["option_type"] == "PE"].set_index("strike")["close"].to_dict()
        common = sorted(set(ce) & set(pe))
        if not common:
            continue
        K = min(common, key=lambda k: abs(k - ref_K)) if ref_K else common[len(common) // 2]
        spot = K + ce[K] - pe[K]
        rows.append((ts, spot))
        ref_K = round_atm(spot)
    if not rows:
        return pd.Series(dtype=float, name="close")
    idx, vals = zip(*rows)
    return pd.Series(list(vals), index=pd.DatetimeIndex(idx), name="close")

def load_parquet_df(fname):
    return normalise_opts(pd.read_parquet(os.path.join(DATA_DIR, fname)))

def load_price_dict(fname):
    df = load_parquet_df(fname)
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

def compute_cpr(prev_h, prev_l, prev_c):
    pp = (prev_h + prev_l + prev_c) / 3
    bc = (prev_h + prev_l) / 2
    tc = 2 * pp - bc
    return {"cpr_high": round(max(tc, bc), 2), "cpr_low": round(min(tc, bc), 2)}

def effective_zone(level, zone_pts, cpr):
    z_low, z_high = level - zone_pts, level + zone_pts
    c_low, c_high = cpr["cpr_low"], cpr["cpr_high"]
    if z_high >= c_low and z_low <= c_high:
        return max(z_high, c_high), min(z_low, c_low)
    return z_high, z_low

def build_weekly_schedule(target_dates, day_map):
    expiry_set = {exp for _, exp in day_map.values()}
    weeks, current = [], []
    for td in target_dates:
        current.append(td)
        if td in expiry_set:
            weeks.append({"dates": current, "expiry": td})
            current = []
    if current:
        weeks.append({"dates": current, "expiry": None})
    return weeks

AM_LIMIT  = {"total": 99, "split22": 2, "split21": 2}
PM_LIMIT  = {"total": 99, "split22": 2, "split21": 1}
DAY_LIMIT = {"total": 2,  "split22": 99, "split21": 99}

def simulate_day(trade_date, prev_pdh, prev_pdl, cpr, real_1min, day_map, current_lots, sl_mode):
    td = pd.Timestamp(trade_date)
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
        price_dict = load_price_dict(fname)
    except Exception:
        return None

    pdh_zone = math.floor(prev_pdh * 0.0012)
    pdl_zone = math.floor(prev_pdl * 0.0012)
    pdh_hi, pdh_lo = effective_zone(prev_pdh, pdh_zone, cpr)
    pdl_hi, pdl_lo = effective_zone(prev_pdl, pdl_zone, cpr)

    touched_level = None
    touched_zone  = None
    entry_high    = None
    entry_low     = None
    post1015_done = False
    post1015_hi   = post1015_lo = p_hi_z = p_lo_z = None

    active        = None
    sl_count = sl_am = sl_pm = 0
    profit_booked = False
    wait_reentry  = False
    day_done      = False
    closed_trades = []
    day_hi = float("-inf")
    day_lo = float("inf")

    am_lim  = AM_LIMIT[sl_mode]
    pm_lim  = PM_LIMIT[sl_mode]
    day_lim = DAY_LIMIT[sl_mode]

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
                    entry_high, entry_low = effective_zone(post1015_hi, p_hi_z, cpr)
                elif abs(ltp - post1015_lo) <= p_lo_z:
                    touched_level, touched_zone = post1015_lo, p_lo_z
                    entry_high, entry_low = effective_zone(post1015_lo, p_lo_z, cpr)

        if active is not None:
            curr_prem = get_opt_price(price_dict, ts, active["type"], active["strike"])
            if curr_prem is None:
                curr_prem = active["entry_prem"]

            reason = None
            if not is_expiry:
                fav = (ltp - active["entry_spot"]) if active["type"] == "CE" else (active["entry_spot"] - ltp)
                if fav >= 100 and active["locked_pts"] == 0:
                    active["locked_pts"] = 50
                    active["sl_level"] = (active["entry_spot"] + 50 if active["type"] == "CE"
                                          else active["entry_spot"] - 50)
                if active["type"] == "CE" and ltp <= active["sl_level"]:   reason = "sl"
                elif active["type"] == "PE" and ltp >= active["sl_level"]: reason = "sl"
            else:
                if curr_prem <= active["entry_prem"] * 0.75:
                    reason = "sl"

            if is_eod and reason is None:
                reason = "eod"

            if reason:
                pnl = (curr_prem - active["entry_prem"]) * active["lots"] * LOT_SIZE
                closed_trades.append({
                    "type":      active["type"],
                    "strike":    active["strike"],
                    "entrySpot": round(active["entry_spot"], 2),
                    "entryPrem": round(active["entry_prem"], 2),
                    "exitSpot":  round(ltp, 2),
                    "exitPrem":  round(curr_prem, 2),
                    "entryTime": str(active["entry_time"]),
                    "exitTime":  str(ts),
                    "reason":    reason,
                    "pnl":       round(pnl, 2),
                    "lots":      active["lots"],
                    "session":   active["session"],
                })
                active = None

                if pnl > 0 and reason in ("sl", "eod"):
                    profit_booked = True
                    day_done = True
                elif reason == "sl":
                    sl_count += 1
                    if is_am: sl_am += 1
                    else:     sl_pm += 1
                    if sl_count >= day_lim or (sl_am >= am_lim and sl_pm >= pm_lim):
                        day_done = True
                    elif (is_am and sl_am >= am_lim) or (not is_am and sl_pm >= pm_lim):
                        wait_reentry = False
                    else:
                        wait_reentry = True
                elif reason == "eod":
                    day_done = True
                continue

        if day_done: break

        sl_ok = (sl_count < day_lim and
                 ((is_am and sl_am < am_lim) or (not is_am and sl_pm < pm_lim)))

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
                        "entry_prem": round(ep, 2), "entry_spot": round(ltp, 2),
                        "entry_time": ts, "sl_level": round(sl_level, 2),
                        "locked_pts": 0, "lots": current_lots,
                        "session": "AM" if is_am else "PM",
                    }

    total_pnl = sum(t["pnl"] for t in closed_trades)
    return {
        "date":         trade_date,
        "isExpiry":     is_expiry,
        "pdh":          round(prev_pdh, 2),
        "pdl":          round(prev_pdl, 2),
        "cprHigh":      cpr["cpr_high"],
        "cprLow":       cpr["cpr_low"],
        "slCount":      sl_count,
        "slAm":         sl_am,
        "slPm":         sl_pm,
        "profitBooked": profit_booked,
        "tradeCount":   len(closed_trades),
        "totalPnl":     round(total_pnl, 2),
        "lots":         current_lots,
        "trades":       closed_trades,
    }


def run_backtest(real_1min, real_daily, day_map, all_real_days, weeks, sl_mode, start, end):
    all_results   = []
    week_rows     = []
    current_lots  = 1

    for w_idx, week in enumerate(weeks):
        week_pnl      = 0
        week_trades   = 0
        threshold     = current_lots * WEEKLY_TARGET_PER_LOT
        active_lots   = current_lots
        protection_on = False

        for td in week["dates"]:
            if td < start or td > end:
                continue
            idx = all_real_days.index(td) if td in all_real_days else -1
            if idx <= 0: continue
            prev = real_daily[all_real_days[idx - 1]]
            cpr  = compute_cpr(prev["high"], prev["low"], prev["close"])
            try:
                r = simulate_day(td, prev["high"], prev["low"], cpr,
                                 real_1min, day_map, active_lots, sl_mode)
                if r:
                    all_results.append(r)
                    week_pnl    += r["totalPnl"]
                    week_trades += r["tradeCount"]
                    if active_lots > 1 and week_pnl <= -threshold and not protection_on:
                        active_lots   = 1
                        protection_on = True
            except Exception:
                pass

        next_lots = current_lots
        if week_pnl > threshold:   next_lots = current_lots + 1
        elif week_pnl < 0:         next_lots = max(1, current_lots - 1)

        exp_str = week["expiry"] or ""
        if any(td >= start and td <= end for td in week["dates"]):
            week_rows.append({
                "week":      w_idx + 1,
                "expiry":    exp_str,
                "lots":      current_lots,
                "weekPnl":   round(week_pnl, 2),
                "threshold": threshold,
                "protected": protection_on,
                "nextLots":  next_lots,
            })
        current_lots = next_lots

    return all_results, week_rows


def compute_summary(results):
    if not results:
        return {}
    pnls     = [r["totalPnl"] for r in results]
    total    = sum(pnls)
    wins     = sum(1 for p in pnls if p > 0)
    losses   = sum(1 for p in pnls if p < 0)
    td       = sum(1 for r in results if r["tradeCount"] > 0)
    win_sum  = sum(p for p in pnls if p > 0)
    loss_sum = sum(p for p in pnls if p < 0)
    pf       = (win_sum / abs(loss_sum)) if loss_sum else None
    exp_pnls  = [r["totalPnl"] for r in results if r["isExpiry"]]
    nexp_pnls = [r["totalPnl"] for r in results if not r["isExpiry"]]
    exp_w     = sum(1 for p in exp_pnls if p > 0)
    lots_dist = {}
    for r in results:
        l = r["lots"]
        lots_dist[l] = lots_dist.get(l, {"days": 0, "pnl": 0})
        lots_dist[l]["days"] += 1
        lots_dist[l]["pnl"]  += r["totalPnl"]
    return {
        "totalPnl":     round(total, 2),
        "winRate":      round(wins / td * 100, 1) if td else 0,
        "wins":         wins,
        "losses":       losses,
        "profitFactor": round(pf, 2) if pf else None,
        "avgWin":       round(win_sum / wins, 0) if wins else None,
        "avgLoss":      round(loss_sum / losses, 0) if losses else None,
        "bestDay":      round(max(pnls), 2),
        "worstDay":     round(min(pnls), 2),
        "peakLots":     max(r["lots"] for r in results),
        "nonExpiryPnl": round(sum(nexp_pnls), 2),
        "expiryPnl":    round(sum(exp_pnls), 2),
        "expiryW":      exp_w,
        "expiryL":      len(exp_pnls) - exp_w,
        "lotDist":      {str(k): {"days": v["days"], "pnl": round(v["pnl"], 2)}
                         for k, v in sorted(lots_dist.items())},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--start",   required=True)
    parser.add_argument("--end",     required=True)
    parser.add_argument("--sl-mode", default="total", choices=["total", "split22", "split21"])
    args = parser.parse_args()

    try:
        day_map      = build_day_file_map()
        all_map_days = sorted(day_map.keys())
        coverage_start = all_map_days[0]  if all_map_days else args.start
        coverage_end   = all_map_days[-1] if all_map_days else args.end

        target_dates = [d for d in all_map_days if args.start <= d <= args.end]
        if not target_dates:
            print(json.dumps({
                "slMode": args.sl_mode, "start": args.start, "end": args.end,
                "coverageStart": coverage_start, "coverageEnd": coverage_end,
                "days": [], "weeks": [], "monthly": [], "summary": {},
                "dataSource": "parquet",
            }), flush=True)
            sys.exit(0)

        # Collect all dates we need spot data for (trade dates + their previous trading day)
        needed = set(target_dates)
        for td in target_dates:
            idx = all_map_days.index(td)
            if idx > 0:
                needed.add(all_map_days[idx - 1])

        # Load spot series for each needed date from its parquet file
        spot_cache = {}
        for td in sorted(needed):
            if td not in day_map:
                continue
            fname, _ = day_map[td]
            df = load_parquet_df(fname)
            day_df = df[df["timestamp"].dt.strftime("%Y-%m-%d") == td]
            s = derive_spot_series(day_df)
            if not s.empty:
                spot_cache[td] = s

        # Build real_1min DataFrame (same interface expected by simulate_day)
        frames = [s.to_frame("close") for s in spot_cache.values()]
        real_1min = pd.concat(frames).sort_index() if frames else pd.DataFrame(columns=["close"])

        # Build real_daily dict for PDH/PDL/CPR
        real_daily = {
            td: {"high": float(s.max()), "low": float(s.min()), "close": float(s.iloc[-1])}
            for td, s in spot_cache.items()
        }

        all_real_days = sorted(real_daily.keys())
        weeks = build_weekly_schedule(target_dates, day_map)

        results, week_rows = run_backtest(
            real_1min, real_daily, day_map, all_real_days, weeks,
            args.sl_mode, args.start, args.end
        )

        monthly = {}
        for r in results:
            m = r["date"][:7]
            if m not in monthly:
                monthly[m] = {"month": m, "days": 0, "trades": 0, "pnl": 0, "wins": 0, "losses": 0}
            monthly[m]["days"]   += 1
            monthly[m]["trades"] += r["tradeCount"]
            monthly[m]["pnl"]    += r["totalPnl"]
            if r["totalPnl"] > 0: monthly[m]["wins"]   += 1
            else:                 monthly[m]["losses"]  += 1
        for m in monthly:
            monthly[m]["pnl"] = round(monthly[m]["pnl"], 2)

        output = {
            "slMode":        args.sl_mode,
            "start":         args.start,
            "end":           args.end,
            "coverageStart": coverage_start,
            "coverageEnd":   coverage_end,
            "days":          results,
            "weeks":         week_rows,
            "monthly":       list(monthly.values()),
            "summary":       compute_summary(results),
            "dataSource":    "parquet",
        }
        print(json.dumps(output), flush=True)
    except Exception as e:
        import traceback
        print(json.dumps({"error": str(e), "trace": traceback.format_exc()[-500:]}), flush=True)
        sys.exit(1)
