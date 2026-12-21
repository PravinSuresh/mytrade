"""
Candle A Strategy Backtest  —  Target Mode simulation
======================================================
Implements the live strategy from server.js _tmState / runLiveTick TM section.

Rules:
  • Reference levels: PDH, PDL, ORH, ORL
  • Opening Range: 9:15–9:29 (first 3 five-min candles)
  • Candle A: first 5-min candle after OR whose wick touches any ref level
      Case 1 — body crosses level, Case 2 — wick only
  • Candle A update: if a later candle's body crosses the same ref level
      before entry fires, that candle becomes the new Candle A
  • Entry trigger (identical for Case 1 and 2):
      CE — candle low > candleA.high AND close > open
      PE — candle high < candleA.low AND open > close
  • Index SL: 3 refs [refLevel, candleA_low/high, entryCandle_low/high]
      pick largest distance ≤ MAX_SL_PTS; if all > MAX_SL_PTS → ±MAX_SL_PTS
  • Profit floors monitored every 1-min bar:
      peak >= 20% → floor at 0%;  peak >= 40% → floor at 20%
  • Max 3 SLs / day; after 2nd SL → escalate ref to day running low/high
  • No new trade after a profitable (non-SL) exit
  • Capital: 30% non-expiry, 10% expiry

Black-Scholes fallback: used automatically whenever a specific option price
is absent from the parquet data (get_opt_price returns None).
"""

import math
import os
from collections import defaultdict

import numpy as np
import pandas as pd

# ── Paths ─────────────────────────────────────────────────────────────────────
DATA_2025 = "E:/tradinghelp/src/historicalData/OptionsData_Order127_Part2_of_3_NIFTY_Options_2025/NIFTY/OPT_1min/"
DATA_2026 = "E:/tradinghelp/src/historicalData/OptionsData_Order127_Part3_of_3_NIFTY_Options_2026/NIFTY/OPT_1min/"

# ── Strategy parameters ───────────────────────────────────────────────────────
LOT_SIZE       = 65
BASE_CAP       = 100_000
CAP_PCT_NORMAL = 0.30
CAP_PCT_EXPIRY = 0.10
MAX_SLS        = 3
MAX_SL_PTS     = 50        # max index distance for SL refs
STRIKE_INT     = 50
RISK_FREE      = 0.065     # annualised risk-free rate
DEFAULT_IV     = 0.13      # Black-Scholes fallback implied vol

# Date range to simulate (edit as needed)
SIM_START = "2026-01-01"
SIM_END   = "2026-09-30"


# ── Maths helpers ─────────────────────────────────────────────────────────────

def round_atm(spot):
    return int(round(spot / STRIKE_INT) * STRIKE_INT)


def _ncdf(x):
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def bs_price(S, K, T, r, sigma, opt_type):
    """European Black-Scholes price. Returns intrinsic floor when T ≈ 0."""
    if T <= 0 or S <= 0 or K <= 0 or sigma <= 0:
        intrinsic = max(0.0, S - K) if opt_type == "CE" else max(0.0, K - S)
        return max(0.05, intrinsic)
    d1 = (math.log(S / K) + (r + 0.5 * sigma ** 2) * T) / (sigma * math.sqrt(T))
    d2 = d1 - sigma * math.sqrt(T)
    if opt_type == "CE":
        return max(0.05, S * _ncdf(d1) - K * math.exp(-r * T) * _ncdf(d2))
    return max(0.05, K * math.exp(-r * T) * _ncdf(-d2) - S * _ncdf(-d1))


# ── Data loading ──────────────────────────────────────────────────────────────

def build_day_file_map():
    day_map = {}
    for folder in [DATA_2025, DATA_2026]:
        if not os.path.exists(folder):
            continue
        for f in os.listdir(folder):
            if not f.endswith(".parquet"):
                continue
            parts = f.replace(".parquet", "").split("_")
            td, exp = parts[3], parts[4][3:]
            day_map.setdefault(td, []).append((exp, folder, f))
    result = {}
    for td, entries in day_map.items():
        entries.sort(key=lambda x: x[0])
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
    return merged.groupby("timestamp")["syn"].median()


def load_price_dict(folder, fname):
    df = pd.read_parquet(folder + fname)
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    df["strike"] = df["strike"].astype(int)
    d = {}
    for row in df.itertuples(index=False):
        d[(row.timestamp, row.option_type, int(row.strike))] = row.close
    return d


def get_opt_price(price_dict, ts, ot, strike):
    """Market price with strike fallback ±200 in steps of 50."""
    p = price_dict.get((ts, ot, strike))
    if p and p > 0:
        return p
    for delta in [50, -50, 100, -100, 150, -150, 200, -200]:
        p = price_dict.get((ts, ot, strike + delta))
        if p and p > 0:
            return p
    return None


def get_price_or_bs(price_dict, ts, ot, strike, spot, exp_ts, iv=DEFAULT_IV):
    """Return (price, bs_used). Falls back to Black-Scholes when market price absent."""
    p = get_opt_price(price_dict, ts, ot, strike)
    if p:
        return p, False
    T = max(0.0, (exp_ts - ts).total_seconds() / (365.25 * 24 * 3600))
    return bs_price(spot, strike, T, RISK_FREE, iv, ot), True


# ── SL computation ────────────────────────────────────────────────────────────

def compute_sl(trade_type, entry_spot, ref_level, ca_high, ca_low, ec_high, ec_low):
    """
    CE: 3 refs below entry — [refLevel, candleALow, entryCandleLow]
        largest distance ≤ MAX_SL_PTS → SL level (= smallest of valid levels)
    PE: 3 refs above entry — [refLevel, candleAHigh, entryCandleHigh]
        largest distance ≤ MAX_SL_PTS → SL level (= largest of valid levels)
    If all distances > MAX_SL_PTS → ±MAX_SL_PTS from entry.
    """
    if trade_type == "CE":
        candidates = [r for r in [ref_level, ca_low, ec_low] if r is not None]
        valid = [r for r in candidates if 0 < (entry_spot - r) <= MAX_SL_PTS]
        return round(min(valid), 2) if valid else round(entry_spot - MAX_SL_PTS, 2)
    else:
        candidates = [r for r in [ref_level, ca_high, ec_high] if r is not None]
        valid = [r for r in candidates if 0 < (r - entry_spot) <= MAX_SL_PTS]
        return round(max(valid), 2) if valid else round(entry_spot + MAX_SL_PTS, 2)


# ── Day simulation ────────────────────────────────────────────────────────────

def simulate_day(trade_date, prev_pdh, prev_pdl, folder, fname, exp_date):
    td        = pd.Timestamp(trade_date)
    is_expiry = (trade_date == exp_date)
    exp_ts    = pd.Timestamp(exp_date + " 15:30:00")
    cap_pct   = CAP_PCT_EXPIRY if is_expiry else CAP_PCT_NORMAL
    day_cap   = round(BASE_CAP * cap_pct / 1000) * 1000  # round to 1k

    spot_1min  = load_spot_1min(folder, fname)
    price_dict = load_price_dict(folder, fname)

    t915  = td.replace(hour=9,  minute=15)
    t930  = td.replace(hour=9,  minute=30)
    t1529 = td.replace(hour=15, minute=29)

    day_1min = spot_1min[(spot_1min.index >= t915) & (spot_1min.index <= t1529)]
    if len(day_1min) < 20:
        return None

    # 5-min OHLC candles (left-closed, left-labelled)
    candles_5m = day_1min.resample("5min", closed="left", label="left").agg(
        open="first", high="max", low="min", close="last"
    ).dropna()

    # Opening Range: 9:15, 9:20, 9:25 candles
    or_times   = [t915, td.replace(hour=9, minute=20), td.replace(hour=9, minute=25)]
    or_candles = candles_5m[candles_5m.index.isin(or_times)]
    if len(or_candles) < 2:
        return None
    orh = round(float(or_candles["high"].max()), 2)
    orl = round(float(or_candles["low"].min()),  2)

    # Reference levels checked in priority order
    ref_levels = [("PDH", prev_pdh), ("PDL", prev_pdl), ("ORH", orh), ("ORL", orl)]

    # Day running H/L (updated each 5-min candle close)
    day_run_high = orh
    day_run_low  = orl

    # ── State ──────────────────────────────────────────────────────────────────
    candle_a    = None   # {level, level_name, high, low, open, close, case}
    post2sl_ref = None   # {level, name} — escalated after 2nd SL
    sl_count    = 0
    active      = None   # open trade dict
    closed_pnl  = 0.0
    peak_pct    = 0.0    # peak cumulative % of day_cap
    floor_pct   = None   # None / 0.0 / 0.20
    profitable_exit_done = False
    day_done    = False
    bs_used     = False
    closed_trades = []

    all_ts = [ts for ts in day_1min.index if ts >= t930]

    for ts in all_ts:
        if day_done:
            break
        ltp    = float(day_1min[ts])
        is_eod = (ts >= t1529)

        # ── A. Active trade: floor + index SL (every 1-min bar) ───────────────
        if active is not None:
            opt_p, used_bs = get_price_or_bs(price_dict, ts, active["type"],
                                             active["strike"], ltp, exp_ts)
            if used_bs:
                bs_used = True

            curr_pnl  = (opt_p - active["entry_prem"]) * active["lots"] * LOT_SIZE
            total_cum = closed_pnl + curr_pnl
            cum_pct   = total_cum / day_cap if day_cap > 0 else 0

            if cum_pct > peak_pct:
                peak_pct = cum_pct

            # Raise floor thresholds
            if peak_pct >= 0.40:
                floor_pct = 0.20
            elif peak_pct >= 0.20 and floor_pct is None:
                floor_pct = 0.0

            # Floor exit uses cumulative P&L against floor of day_cap
            floor_hit = floor_pct is not None and total_cum < (floor_pct * day_cap)

            # Index SL: use escalated post2sl ref after 2nd SL
            sl_ref = post2sl_ref["level"] if post2sl_ref else active["sl_level"]
            idx_sl = (
                (active["type"] == "CE" and ltp <= sl_ref) or
                (active["type"] == "PE" and ltp >= sl_ref)
            )

            reason = None
            if floor_hit:
                reason = "floor"
            elif idx_sl:
                reason = "sl"
            elif is_eod:
                reason = "eod"

            if reason:
                pnl = (opt_p - active["entry_prem"]) * active["lots"] * LOT_SIZE
                closed_pnl += pnl
                closed_trades.append({
                    **active,
                    "exit_spot": round(ltp, 2), "exit_prem": round(opt_p, 2),
                    "pnl": round(pnl, 2), "reason": reason,
                })
                if reason == "sl":
                    sl_count += 1
                    candle_a = None  # fresh Candle A hunt after SL
                    if sl_count == 2:
                        # Escalate reference to day's running H/L
                        if active["type"] == "CE":
                            post2sl_ref = {"level": day_run_low,  "name": "DayRunLow"}
                        else:
                            post2sl_ref = {"level": day_run_high, "name": "DayRunHigh"}
                    if sl_count >= MAX_SLS:
                        day_done = True
                else:
                    if pnl > 0:
                        profitable_exit_done = True
                    day_done = True
                active = None
                continue

        if day_done:
            break

        # ── B. 5-min candle boundary: Candle A logic + entry detection ─────────
        if ts.minute % 5 != 0 or ts <= t930:
            continue
        prev_c_ts = ts - pd.Timedelta(minutes=5)
        if prev_c_ts not in candles_5m.index:
            continue

        c = candles_5m.loc[prev_c_ts]
        c_high  = float(c["high"])
        c_low   = float(c["low"])
        c_open  = float(c["open"])
        c_close = float(c["close"])

        # Update day running H/L
        day_run_high = max(day_run_high, c_high)
        day_run_low  = min(day_run_low,  c_low)

        if profitable_exit_done or sl_count >= MAX_SLS:
            day_done = True
            break

        if active is not None:
            # In trade: only update Candle A on body-cross (no entry)
            if candle_a is not None:
                bmin = min(c_open, c_close)
                bmax = max(c_open, c_close)
                if bmin < candle_a["level"] < bmax:
                    candle_a = {**candle_a, "high": c_high, "low": c_low,
                                "open": c_open, "close": c_close,
                                "time": str(prev_c_ts), "case": 1}
            continue

        if candle_a is not None:
            # ── Candle A already found: check body-cross update first ──────────
            bmin = min(c_open, c_close)
            bmax = max(c_open, c_close)
            if bmin < candle_a["level"] < bmax:
                candle_a = {**candle_a, "high": c_high, "low": c_low,
                            "open": c_open, "close": c_close,
                            "time": str(prev_c_ts), "case": 1}
                continue  # don't trigger entry on the same candle that becomes Candle A

            # ── Entry trigger ─────────────────────────────────────────────────
            ca_high = candle_a["high"]
            ca_low  = candle_a["low"]
            signal  = None

            if c_low > ca_high and c_close > c_open:
                signal = "CE"
            elif c_high < ca_low and c_open > c_close:
                signal = "PE"

            if signal is not None:
                # Ref level for SL — use post2sl escalated ref if set
                ref_lev = post2sl_ref["level"] if post2sl_ref else candle_a["level"]

                sl_level = compute_sl(signal, ltp, ref_lev,
                                      ca_high, ca_low, c_high, c_low)
                strike   = round_atm(ltp)
                opt_p, used_bs_e = get_price_or_bs(price_dict, ts, signal,
                                                   strike, ltp, exp_ts)
                if used_bs_e:
                    bs_used = True

                lots = max(1, int(day_cap // (opt_p * LOT_SIZE)))
                active = {
                    "type":        signal,
                    "strike":      strike,
                    "entry_prem":  round(opt_p,   2),
                    "entry_spot":  round(ltp,     2),
                    "sl_level":    sl_level,
                    "lots":        lots,
                    "ca_level":    candle_a["level_name"],
                    "ca_case":     candle_a["case"],
                    "entry_time":  str(ts),
                }

        else:
            # ── No Candle A yet: look for wick touch ──────────────────────────
            # After 2nd SL watch only the escalated reference
            watch = [(post2sl_ref["name"], post2sl_ref["level"])] if post2sl_ref else ref_levels
            for lev_name, lev_val in watch:
                if lev_val is None:
                    continue
                if c_low <= lev_val <= c_high:  # wick touches
                    bmin = min(c_open, c_close)
                    bmax = max(c_open, c_close)
                    case = 1 if bmin < lev_val < bmax else 2
                    candle_a = {
                        "level": lev_val, "level_name": lev_name,
                        "high": c_high, "low": c_low,
                        "open": c_open, "close": c_close,
                        "time": str(prev_c_ts), "case": case,
                    }
                    break  # first level touched wins

    return {
        "date":            trade_date,
        "is_expiry":       is_expiry,
        "pdh":             round(prev_pdh, 2),
        "pdl":             round(prev_pdl, 2),
        "orh":             round(orh, 2),
        "orl":             round(orl, 2),
        "day_capital":     day_cap,
        "cumul_pnl":       round(closed_pnl, 2),
        "sl_count":        sl_count,
        "trade_count":     len(closed_trades),
        "profitable_exit": profitable_exit_done,
        "peak_pct":        round(peak_pct * 100, 1),
        "bs_used":         bs_used,
        "trades":          closed_trades,
    }


# ── File map + PDH/PDL pre-computation ───────────────────────────────────────
print("Building file index...")
day_map   = build_day_file_map()
all_dates = sorted(day_map.keys())
print(f"Total dates in index: {len(all_dates)}")

print("Computing PDH/PDL from spot data...")
pdh_pdl = {}
for td in all_dates:
    folder, fname, _ = day_map[td]
    try:
        s     = load_spot_1min(folder, fname)
        td_ts = pd.Timestamp(td)
        day_s = s[(s.index >= td_ts.replace(hour=9, minute=15)) &
                  (s.index <= td_ts.replace(hour=15, minute=29))]
        if len(day_s) >= 10:
            pdh_pdl[td] = (round(float(day_s.max()), 2),
                           round(float(day_s.min()), 2))
    except Exception:
        pass
print(f"PDH/PDL computed for {len(pdh_pdl)} days")

# ── Main simulation loop ──────────────────────────────────────────────────────
target_dates = [d for d in all_dates if SIM_START <= d <= SIM_END]
print(f"\nSimulating {len(target_dates)} trading days ({SIM_START} to {SIM_END})...\n")

results = []
errors  = []
sorted_all = sorted(pdh_pdl.keys())

for td in target_dates:
    idx = sorted_all.index(td) if td in sorted_all else -1
    if idx <= 0:
        continue
    prev_td = sorted_all[idx - 1]
    if prev_td not in pdh_pdl:
        continue
    prev_pdh, prev_pdl = pdh_pdl[prev_td]
    folder, fname, exp_date = day_map[td]
    try:
        r = simulate_day(td, prev_pdh, prev_pdl, folder, fname, exp_date)
        if r:
            results.append(r)
    except Exception as e:
        errors.append((td, str(e)))

# ── Day-by-day output ─────────────────────────────────────────────────────────
df = pd.DataFrame(results).sort_values("date").reset_index(drop=True)
df["pnl_pct"] = df["cumul_pnl"] / df["day_capital"] * 100

HDR = f"{'Date':<12} {'E':>1} {'Capital':>8} {'P&L':>9} {'Pct':>7} {'Tr':>3} {'SL':>3} {'Peak':>6} {'BS':>3}  Trades"
print(HDR)
print("-" * len(HDR))

for _, r in df.iterrows():
    tstr = "  ".join(
        f"{t['type']}@{t['entry_spot']:.0f} {t['ca_level']}C{t['ca_case']} "
        f"sl={t['sl_level']:.0f} {t['reason']} "
        f"{'%+.0f' % (t['pnl']/r['day_capital']*100)}%"
        for t in r["trades"]
    )
    flag = ""
    if r["pnl_pct"] >= 40:
        flag = " ****"
    elif r["pnl_pct"] >= 30:
        flag = " ***"
    elif r["pnl_pct"] >= 20:
        flag = " **"
    elif r["pnl_pct"] >= 10:
        flag = " *"
    print(f"{r['date']:<12} {'Y' if r['is_expiry'] else 'N':>1} {r['day_capital']:>8,.0f} "
          f"{r['cumul_pnl']:>9,.0f} {r['pnl_pct']:>6.1f}%{flag:<5} {r['trade_count']:>3} "
          f"{r['sl_count']:>3} {r['peak_pct']:>5.1f}% {'Y' if r['bs_used'] else 'N':>3}  {tstr}")

# ── Summary ───────────────────────────────────────────────────────────────────
total         = len(df)
trade_days    = int((df["trade_count"] > 0).sum())
no_trade_days = total - trade_days
profit_days   = int((df["cumul_pnl"] > 0).sum())
loss_days_n   = int((df["cumul_pnl"] < 0).sum())
break_even    = int((df["cumul_pnl"] == 0).sum())
p40           = int((df["pnl_pct"] >= 40).sum())
p30           = int((df["pnl_pct"] >= 30).sum())
p20           = int((df["pnl_pct"] >= 20).sum())
p10           = int((df["pnl_pct"] >= 10).sum())
total_pnl     = df["cumul_pnl"].sum()
avg_all       = df["cumul_pnl"].mean()
avg_trade     = df[df["trade_count"] > 0]["cumul_pnl"].mean() if trade_days else 0
avg_loss      = df[df["cumul_pnl"] < 0]["cumul_pnl"].mean() if loss_days_n else 0
best_i        = df["cumul_pnl"].idxmax()
worst_i       = df["cumul_pnl"].idxmin()

# SL distribution
sl_dist = df["sl_count"].value_counts().sort_index()

print(f"\n{'='*72}")
print(f"SUMMARY  |  Candle A Target Mode  |  {SIM_START} to {SIM_END}")
print(f"Capital {CAP_PCT_NORMAL*100:.0f}% normal / {CAP_PCT_EXPIRY*100:.0f}% expiry  "
      f"|  Lot {LOT_SIZE}  |  Max SL {MAX_SL_PTS} idx pts  |  3 SLs/day")
print("="*72)
print(f"Total trading days:            {total}")
print(f"Days with >=1 trade:           {trade_days}")
print(f"Days with no Candle A signal:  {no_trade_days}")
print()
print(f"Profit >= 40% (>=Rs.{BASE_CAP*CAP_PCT_NORMAL*0.4:,.0f}):    {p40}")
print(f"Profit >= 30%:                 {p30}")
print(f"Profit >= 20%:                 {p20}")
print(f"Profit >= 10%:                 {p10}")
print(f"Profit (any):                  {profit_days}")
print(f"Loss days:                     {loss_days_n}")
print(f"Break-even (no trade):         {break_even}")
print()
print(f"Total P&L:                     Rs.{total_pnl:,.0f}")
print(f"Avg P&L (all days):            Rs.{avg_all:,.0f}")
print(f"Avg P&L (trade days):          Rs.{avg_trade:,.0f}")
print(f"Avg P&L (loss days):           Rs.{avg_loss:,.0f}")
print(f"Best day:                      Rs.{df.loc[best_i,'cumul_pnl']:,.0f}  ({df.loc[best_i,'date']})")
print(f"Worst day:                     Rs.{df.loc[worst_i,'cumul_pnl']:,.0f}  ({df.loc[worst_i,'date']})")
print()
print("SL count distribution (days):")
for n_sl, cnt in sl_dist.items():
    pct = cnt / total * 100
    print(f"  {n_sl} SL(s): {cnt:3d} days  ({pct:.1f}%)")
print()
print(f"Days with Black-Scholes used:  {int(df['bs_used'].sum())}")
print(f"Win rate (trade days):         {profit_days/trade_days*100:.1f}%" if trade_days else "")

# Profit-floor vs index-SL breakdown
all_trades = [t for row in results for t in row["trades"]]
reason_counts = defaultdict(int)
for t in all_trades:
    reason_counts[t["reason"]] += 1
print()
print("Exit reason breakdown:")
for reason, cnt in sorted(reason_counts.items()):
    print(f"  {reason:<12} {cnt:4d} trades")

# By-expiry vs non-expiry
for lbl, mask in [("Expiry days", df["is_expiry"]), ("Non-expiry", ~df["is_expiry"])]:
    sub = df[mask]
    if len(sub) == 0:
        continue
    sub_tr = sub[sub["trade_count"] > 0]
    print(f"\n{lbl} ({len(sub)} days, {len(sub_tr)} traded):")
    print(f"  Total P&L:  Rs.{sub['cumul_pnl'].sum():,.0f}")
    print(f"  Win days:   {int((sub['cumul_pnl'] > 0).sum())}")
    print(f"  Loss days:  {int((sub['cumul_pnl'] < 0).sum())}")

if errors:
    print(f"\nErrors on {len(errors)} days:")
    for td, e in errors[:10]:
        print(f"  {td}: {e}")

print(f"\nNote: DEFAULT_IV={DEFAULT_IV} used for Black-Scholes fallback pricing.")
