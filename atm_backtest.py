"""
ATM Momentum Strategy Backtest — Jan 2026 to Sep 2026
"""
import pandas as pd
import numpy as np
import os
from collections import defaultdict

DATA_2025 = "E:/tradinghelp/src/historicalData/OptionsData_Order127_Part2_of_3_NIFTY_Options_2025/NIFTY/OPT_1min/"
DATA_2026 = "E:/tradinghelp/src/historicalData/OptionsData_Order127_Part3_of_3_NIFTY_Options_2026/NIFTY/OPT_1min/"

LOT_SIZE    = 65
BASE_CAP    = 100_000
SL_PCT      = 0.0018   # 0.18% of entry index
STRIKE_INT  = 50


def round_atm(spot):
    return int(round(spot / STRIKE_INT) * STRIKE_INT)


def build_day_file_map():
    """Map each trading date -> (folder, nearest-expiry filename)."""
    day_map = {}
    for folder in [DATA_2025, DATA_2026]:
        if not os.path.exists(folder):
            continue
        for f in os.listdir(folder):
            if not f.endswith(".parquet"):
                continue
            parts = f.replace(".parquet", "").split("_")
            td, exp = parts[3], parts[4][3:]
            if td not in day_map:
                day_map[td] = []
            day_map[td].append((exp, folder, f))

    result = {}
    for td, entries in day_map.items():
        entries.sort(key=lambda x: x[0])
        td_dt = pd.Timestamp(td)
        future = [(exp, fol, f) for exp, fol, f in entries if exp >= td]
        if future:
            exp, fol, f = future[0]
            result[td] = (fol, f, exp)
    return result


def load_spot_1min(folder, fname):
    df = pd.read_parquet(folder + fname)
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    df["strike"] = df["strike"].astype(int)
    ce = df[df.option_type == "CE"][["timestamp", "strike", "close"]].rename(columns={"close": "ce"})
    pe = df[df.option_type == "PE"][["timestamp", "strike", "close"]].rename(columns={"close": "pe"})
    merged = ce.merge(pe, on=["timestamp", "strike"])
    merged["syn"] = merged["strike"] + merged["ce"] - merged["pe"]
    spot = merged.groupby("timestamp")["syn"].median()
    return spot


def load_price_dict(folder, fname):
    df = pd.read_parquet(folder + fname)
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    df["strike"] = df["strike"].astype(int)
    d = {}
    for row in df.itertuples(index=False):
        d[(row.timestamp, row.option_type, int(row.strike))] = row.close
    return d


def get_opt_price(pd_dict, ts, ot, strike):
    p = pd_dict.get((ts, ot, strike))
    if p and p > 0:
        return p
    for d in [50, -50, 100, -100, 150, -150, 200, -200]:
        p = pd_dict.get((ts, ot, strike + d))
        if p and p > 0:
            return p
    return None


def candle_signal(candle, lev_name, lev_val):
    """Returns (direction, type) or (None, None). type='breakout'(30%) or 'reversal'(20%)."""
    hi, lo, cl = candle["high"], candle["low"], candle["close"]
    if lev_name in ("ORH", "PDH"):
        if cl > lev_val and lo <= lev_val:
            return "CE", "breakout"
        if hi >= lev_val and cl < lev_val:
            return "PE", "reversal"
    else:  # ORL, PDL
        if cl < lev_val and hi >= lev_val:
            return "PE", "breakout"
        if lo <= lev_val and cl > lev_val:
            return "CE", "reversal"
    return None, None


def compute_capital(sig_type):
    pct = 0.30 if sig_type in ("breakout", "sl_reversal") else 0.20
    raw = BASE_CAP * pct
    return max(5000, round(raw / 5000) * 5000)


def simulate_day(trade_date, prev_pdh, prev_pdl, folder, fname, exp_date):
    td        = pd.Timestamp(trade_date)
    is_expiry = (trade_date == exp_date)
    pdh, pdl  = prev_pdh, prev_pdl

    spot_1min  = load_spot_1min(folder, fname)
    price_dict = load_price_dict(folder, fname)

    t915  = td.replace(hour=9,  minute=15)
    t925  = td.replace(hour=9,  minute=25)
    t930  = td.replace(hour=9,  minute=30)
    t1015 = td.replace(hour=10, minute=15)
    t1529 = td.replace(hour=15, minute=29)

    day_1min = spot_1min[(spot_1min.index >= t915) & (spot_1min.index <= t1529)]
    if len(day_1min) < 20:
        return None

    # ── 5-min candle aggregation ──────────────────────────────────────────
    candles = day_1min.resample("5min", closed="left", label="left").agg(
        open="first", high="max", low="min", close="last"
    ).dropna()

    # ── ORH/ORL from first 3 five-min candles (9:15, 9:20, 9:25) ─────────
    or_times   = [t915, td.replace(hour=9, minute=20), t925]
    or_candles = candles[candles.index.isin(or_times)]
    if len(or_candles) < 3:
        return None
    orh = round(float(or_candles["high"].max()), 2)
    orl = round(float(or_candles["low"].min()), 2)

    # ── ATM gap detection (0.15%) ─────────────────────────────────────────
    gap_side           = None
    gap_seen_below_pdh = False
    gap_seen_above_pdl = False
    or_1min = day_1min[(day_1min.index >= t915) & (day_1min.index < t930)]
    for ltp in or_1min:
        if ltp < pdh: gap_seen_below_pdh = True
        if ltp > pdl: gap_seen_above_pdl = True
        if gap_side is None:
            if ltp > pdh * 1.0015 and not gap_seen_below_pdh:
                gap_side = "up"
            elif ltp < pdl * 0.9985 and not gap_seen_above_pdl:
                gap_side = "down"

    gap_confirmed = False
    if gap_side and t930 in day_1min.index:
        s930 = float(day_1min[t930])
        if (gap_side == "up" and s930 > pdh * 1.0015) or \
           (gap_side == "down" and s930 < pdl * 0.9985):
            gap_confirmed = True
        else:
            gap_side = None

    # ── Range day detection (did 5-min candle go outside PDH/PDL before 10:15?) ──
    pre_candles = candles[(candles.index >= t915) & (candles.index < t1015)]
    range_day   = not any((c.high > pdh or c.low < pdl) for _, c in pre_candles.iterrows())

    # Entry start
    entry_min_ts = t1015 if range_day else t930

    # ── Simulation state ─────────────────────────────────────────────────
    active         = None
    trade_count    = 0
    closed_pnl     = 0.0
    day_capital    = None
    floor_trig     = False
    peak_cumul_pct = 0.0
    day_done       = False
    closed_trades  = []

    # ── Main 1-min loop ───────────────────────────────────────────────────
    for ts, ltp in day_1min.items():
        ltp = float(ltp)
        if day_done:
            break

        is_eod = (ts >= t1529)

        # ── A. Active position: check SL + floor ──────────────────────────
        if active is not None:
            curr_prem = get_opt_price(price_dict, ts, active["type"], active["strike"])
            if curr_prem is None:
                curr_prem = active["entry_prem"]
            curr_pnl   = (curr_prem - active["entry_prem"]) * active["lots"] * LOT_SIZE
            total_cum  = closed_pnl + curr_pnl
            dc         = day_capital or active["capital"]
            cumul_pct  = total_cum / dc if dc > 0 else 0

            if cumul_pct > peak_cumul_pct:
                peak_cumul_pct = cumul_pct

            if not floor_trig and peak_cumul_pct >= 0.20:
                floor_trig = True

            cur_floor = None
            if not is_expiry and floor_trig:
                steps     = int(peak_cumul_pct / 0.20)
                cur_floor = max(0.0, (steps - 1) * 0.20) * dc
            if is_expiry and peak_cumul_pct >= 0.90:
                cur_floor = 0.60 * dc

            expiry_safe = is_expiry and peak_cumul_pct >= 0.90 and cumul_pct >= 0.60
            floor_hit   = cur_floor is not None and total_cum < cur_floor and not expiry_safe
            idx_sl_hit  = (not floor_trig and
                           ((active["type"] == "CE" and ltp <= active["sl_level"]) or
                            (active["type"] == "PE" and ltp >= active["sl_level"])))

            reason = None
            if floor_hit:
                reason = "sl_floor"
            elif idx_sl_hit:
                reason = "sl"
            elif is_eod:
                reason = "eod"

            if reason:
                pnl = (curr_prem - active["entry_prem"]) * active["lots"] * LOT_SIZE
                closed_pnl += pnl
                closed_trades.append({
                    **active, "pnl": round(pnl, 2), "reason": reason,
                    "exit_spot": ltp, "exit_prem": curr_prem,
                })

                # Reversal: only after index SL with loss, and < 2 trades
                if reason == "sl" and pnl < 0 and trade_count < 2:
                    rev_type   = "PE" if active["type"] == "CE" else "CE"
                    rev_strike = round_atm(ltp)
                    rev_ep     = get_opt_price(price_dict, ts, rev_type, rev_strike)
                    if rev_ep and rev_ep > 0:
                        rev_cap  = compute_capital("sl_reversal")
                        if day_capital is None:
                            day_capital = rev_cap
                        rev_lots = max(1, int(rev_cap // (rev_ep * LOT_SIZE)))
                        sl_pts   = ltp * SL_PCT
                        sl_lev   = (ltp - sl_pts) if rev_type == "CE" else (ltp + sl_pts)
                        active   = {
                            "type": rev_type, "strike": rev_strike,
                            "entry_prem": rev_ep, "entry_spot": ltp,
                            "sl_level": round(sl_lev, 2),
                            "lots": rev_lots, "capital": rev_cap, "signal": "sl_reversal",
                        }
                        trade_count += 1
                        continue
                    else:
                        active = None
                        day_done = True
                else:
                    active   = None
                    day_done = True
                continue

        if day_done:
            break

        # ── B. Entry detection at 5-min candle boundaries ────────────────
        if active is None and trade_count < 2 and ts >= entry_min_ts and ts <= t1529:
            if ts.minute % 5 == 0:
                prev_c_ts = ts - pd.Timedelta(minutes=5)
                if prev_c_ts not in candles.index:
                    continue

                candle    = candles.loc[prev_c_ts]
                sig, styp = None, None

                if range_day or gap_confirmed:
                    # Candle-close breakout/rejection at nearest level
                    levels = [("ORH", orh), ("ORL", orl)]
                    if range_day:
                        levels += [("PDH", pdh), ("PDL", pdl)]
                    closest_lev = min(levels, key=lambda x: abs(candle["close"] - x[1]))
                    sig, styp = candle_signal(candle, closest_lev[0], closest_lev[1])

                else:
                    # Normal day: candle closes 10+ pts beyond closest of PDH/PDL and ORH/ORL
                    cl = float(candle["close"])
                    closer_pdhpdl = ("PDH", pdh) if abs(cl - pdh) <= abs(cl - pdl) else ("PDL", pdl)
                    closer_orhorl = ("ORH", orh) if abs(cl - orh) <= abs(cl - orl) else ("ORL", orl)
                    for lev_name, lev_val in [closer_pdhpdl, closer_orhorl]:
                        if lev_val is None:
                            continue
                        if lev_name in ("PDH", "ORH") and cl >= lev_val + 10:
                            sig, styp = "CE", "breakout"
                            break
                        if lev_name in ("PDL", "ORL") and cl <= lev_val - 10:
                            sig, styp = "PE", "breakout"
                            break

                if sig:
                    strike = round_atm(ltp)
                    ep     = get_opt_price(price_dict, ts, sig, strike)
                    if ep and ep > 0:
                        cap  = compute_capital(styp)
                        if day_capital is None:
                            day_capital = cap
                        lots = max(1, int(cap // (ep * LOT_SIZE)))
                        sl_pts = ltp * SL_PCT
                        sl_lev = (ltp - sl_pts) if sig == "CE" else (ltp + sl_pts)
                        active = {
                            "type": sig, "strike": strike,
                            "entry_prem": ep, "entry_spot": ltp,
                            "sl_level": round(sl_lev, 2),
                            "lots": lots, "capital": cap, "signal": styp,
                        }
                        trade_count += 1

    return {
        "date":        trade_date,
        "is_expiry":   is_expiry,
        "day_type":    "gap" if gap_confirmed else ("range" if range_day else "normal"),
        "pdh": round(pdh, 2), "pdl": round(pdl, 2),
        "orh": orh, "orl": orl,
        "day_capital": round(day_capital or BASE_CAP * 0.30, 2),
        "cumul_pnl":   round(closed_pnl, 2),
        "trade_count": trade_count,
        "trades":      closed_trades,
    }


# ── Build file map ────────────────────────────────────────────────────────────
print("Building file index...")
day_map = build_day_file_map()
all_dates = sorted(day_map.keys())
print(f"Total dates in index: {len(all_dates)}")

# ── Pre-compute spot series for PDH/PDL (all dates) ──────────────────────────
print("Computing daily PDH/PDL from spot data...")
pdh_pdl = {}   # date -> (pdh, pdl)
for td in all_dates:
    folder, fname, _ = day_map[td]
    try:
        s = load_spot_1min(folder, fname)
        td_ts   = pd.Timestamp(td)
        t915    = td_ts.replace(hour=9, minute=15)
        t1529   = td_ts.replace(hour=15, minute=29)
        day_s   = s[(s.index >= t915) & (s.index <= t1529)]
        if len(day_s) >= 10:
            pdh_pdl[td] = (round(float(day_s.max()), 2), round(float(day_s.min()), 2))
    except Exception:
        pass
print(f"PDH/PDL computed for {len(pdh_pdl)} days")

# ── Main simulation loop (Jan 2026 – Sep 2026) ────────────────────────────────
target_dates = [d for d in all_dates if "2026-01-01" <= d <= "2026-09-30"]
print(f"\nSimulating {len(target_dates)} trading days (Jan-Sep 2026)...\n")

results = []
errors  = []

sorted_all = sorted(pdh_pdl.keys())

skip_counts = {"no_pdh_prev": 0, "prev_missing": 0}
for td in target_dates:
    # Find previous trading day's PDH/PDL
    idx = sorted_all.index(td) if td in sorted_all else -1
    if idx <= 0:
        skip_counts["no_pdh_prev"] += 1
        continue
    prev_td = sorted_all[idx - 1]
    if prev_td not in pdh_pdl:
        skip_counts["prev_missing"] += 1
        if td >= "2026-08-01":
            print(f"  Skip {td}: prev_td={prev_td} not in pdh_pdl")
        continue
    prev_pdh, prev_pdl = pdh_pdl[prev_td]

    folder, fname, exp_date = day_map[td]
    try:
        r = simulate_day(td, prev_pdh, prev_pdl, folder, fname, exp_date)
        if r:
            results.append(r)
    except Exception as e:
        errors.append((td, str(e)))

# ── Results ───────────────────────────────────────────────────────────────────
df = pd.DataFrame(results).sort_values("date").reset_index(drop=True)
df["pnl_pct"] = df["cumul_pnl"] / df["day_capital"] * 100

print(f"{'Date':<12} {'Type':<7} {'Exp':>4} {'Cap':>8} {'P&L':>9} {'Pct':>7} {'Trades':>7} {'Signals':<30}")
print("-" * 90)
for _, r in df.iterrows():
    sigs = " | ".join(
        f"{t['type']}@{t['entry_spot']:.0f}({t.get('signal','?')[:3]}) {t['reason']}"
        for t in r["trades"]
    )
    print(f"{r['date']:<12} {r['day_type']:<7} {'Y' if r['is_expiry'] else 'N':>4} "
          f"{r['day_capital']:>8,.0f} {r['cumul_pnl']:>9,.0f} {r['pnl_pct']:>6.1f}% "
          f"{r['trade_count']:>7}  {sigs}")

# ── Summary ───────────────────────────────────────────────────────────────────
total         = len(df)
no_trade_days = int((df["trade_count"] == 0).sum())
trade_days    = total - no_trade_days

profit_20     = int((df["pnl_pct"] >= 20).sum())
profit_10     = int(((df["pnl_pct"] >= 10) & (df["pnl_pct"] < 20)).sum())
profit_any    = int((df["pnl_pct"] > 0).sum())
break_even    = int((df["pnl_pct"] == 0).sum())
loss_days     = int((df["pnl_pct"] < 0).sum())

total_pnl     = df["cumul_pnl"].sum()
avg_pnl       = df["cumul_pnl"].mean()
avg_loss      = df[df["cumul_pnl"] < 0]["cumul_pnl"].mean() if loss_days else 0
max_loss      = df["cumul_pnl"].min()
max_gain      = df["cumul_pnl"].max()

by_type = df.groupby("day_type").agg(
    days=("date", "count"),
    trades=("trade_count", "sum"),
    total_pnl=("cumul_pnl", "sum"),
    win_days=("cumul_pnl", lambda x: (x > 0).sum()),
    loss_days_=("cumul_pnl", lambda x: (x < 0).sum()),
).reset_index()

print("\n" + "=" * 70)
print("SUMMARY")
print("=" * 70)
print(f"Total trading days analysed : {total}")
print(f"Days with at least 1 trade  : {trade_days}")
print(f"Days with no trade signal   : {no_trade_days}")
print()
print(f"Profit >= 20%               : {profit_20} days")
print(f"Profit 10-20%               : {profit_10} days")
print(f"Profit (any, < 10%)         : {profit_any - profit_10 - profit_20} days")
print(f"Loss days                   : {loss_days}")
print(f"  Avg loss day P&L          : Rs.{avg_loss:,.0f}")
print(f"  Worst single day          : Rs.{max_loss:,.0f}")
print(f"  Best single day           : Rs.{max_gain:,.0f}")
print()
print(f"Total P&L (all days)        : Rs.{total_pnl:,.0f}")
print(f"Avg P&L per trading day     : Rs.{avg_pnl:,.0f}")
print()
print("By day type:")
print(f"  {'Type':<8} {'Days':>5} {'Trades':>7} {'Total P&L':>12} {'Wins':>5} {'Losses':>7}")
for _, r in by_type.iterrows():
    print(f"  {r.day_type:<8} {r.days:>5} {r.trades:>7} {r.total_pnl:>12,.0f} {r.win_days:>5} {r.loss_days_:>7}")

if errors:
    print(f"\nErrors on {len(errors)} days:")
    for td, e in errors[:10]:
        print(f"  {td}: {e}")
