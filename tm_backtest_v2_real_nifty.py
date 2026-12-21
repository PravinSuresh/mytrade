"""
Target Mode (TM) Strategy Backtest v2 — Jan 2026 to Sep 2026

Changes from v1:
  - Spot price: real NIFTY 1-min data from Zerodha (not synthetic put-call parity)
  - PDH/PDL: real NIFTY daily high/low
  - CPR (TC/BC/PP): computed from previous day's real NIFTY H/L/C
  - If PDH/PDL zone overlaps CPR range → entry zone widened to union of both
  - SL budget: 2 SLs before 12:00 PM + 2 SLs after 12:00 PM (independent)
  - No new entries at or after 14:30 (active position still managed to 15:15)

Strategy (unchanged):
  - Zone: level ± floor(level × 0.0012)
  - SL non-expiry: floor(entrySpot × 0.0013) pts from entrySpot
  - Lock: 100pt move → SL to entry ± 50pt (non-expiry only)
  - Expiry SL: livePnl / capital <= -25%
  - After profitable exit → day done
  - Re-entry after SL: wait for zone re-entry first
  - After 10:15 AM if no zone touched → use day H/L as levels

Capital: 5,00,000 | Non-expiry 30% | Expiry 10% | Lot size 75
"""

import os, math, json
import pandas as pd

DATA_2026 = "E:/tradinghelp/src/historicalData/OptionsData_Order127_Part3_of_3_NIFTY_Options_2026/NIFTY/OPT_1min/"
LOT_SIZE     = 75
BASE_CAPITAL = 500_000
STRIKE_INT   = 50


def round_atm(spot):
    return int(round(spot / STRIKE_INT) * STRIKE_INT)


# ── Load real NIFTY data ──────────────────────────────────────────────────────

def load_real_nifty_1min():
    with open("E:/tradinghelp/nifty_1min_jan_sep_2026.json") as f:
        raw = json.load(f)
    df = pd.DataFrame(raw, columns=["timestamp","open","high","low","close","volume"])
    df["timestamp"] = pd.to_datetime(df["timestamp"]).dt.tz_localize(None)
    return df.set_index("timestamp").sort_index()


def load_real_nifty_daily():
    """Daily OHLC from Zerodha: {date_str -> (open,high,low,close)}"""
    with open("E:/tradinghelp/nifty_daily_dec25_sep26.json") as f:
        raw = json.load(f)
    daily = {}
    for c in raw:
        dt = c[0][:10]
        daily[dt] = {"open": c[1], "high": c[2], "low": c[3], "close": c[4]}
    return daily


# ── CPR helpers ───────────────────────────────────────────────────────────────

def compute_cpr(prev_h, prev_l, prev_c):
    pp  = (prev_h + prev_l + prev_c) / 3
    bc  = (prev_h + prev_l) / 2
    tc  = 2 * pp - bc
    return {
        "pp":       round(pp, 2),
        "bc":       round(bc, 2),
        "tc":       round(tc, 2),
        "cpr_high": round(max(tc, bc), 2),
        "cpr_low":  round(min(tc, bc), 2),
    }


def effective_zone(level, zone_pts, cpr):
    """
    If the PDH/PDL zone [level-zone, level+zone] overlaps the CPR range
    [cpr_low, cpr_high], return the union as the effective entry zone.
    Returns (entry_high, entry_low, overlaps_bool).
    """
    z_low  = level - zone_pts
    z_high = level + zone_pts
    c_low  = cpr["cpr_low"]
    c_high = cpr["cpr_high"]

    overlaps = z_high >= c_low and z_low <= c_high
    if overlaps:
        return max(z_high, c_high), min(z_low, c_low), True
    return z_high, z_low, False


# ── Option price loader ───────────────────────────────────────────────────────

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


# ── File index ────────────────────────────────────────────────────────────────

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
            result[td] = (upcoming[0][1], upcoming[0][0])   # (fname, exp_date)
    return result


# ── Day simulation ────────────────────────────────────────────────────────────

def simulate_day(trade_date, prev_pdh, prev_pdl, cpr, real_1min, day_map):
    td        = pd.Timestamp(trade_date)
    fname, exp_date = day_map[trade_date]
    is_expiry = (trade_date == exp_date)

    t915  = td.replace(hour=9,  minute=15)
    t1015 = td.replace(hour=10, minute=15)
    t1200 = td.replace(hour=12, minute=0)
    t1430 = td.replace(hour=14, minute=30)
    t1515 = td.replace(hour=15, minute=15)

    day_spot = real_1min[(real_1min.index >= t915) & (real_1min.index <= t1515)]["close"]
    if len(day_spot) < 20:
        return None

    try:
        price_dict = load_price_dict(DATA_2026, fname)
    except Exception as e:
        return None

    pdh_zone = math.floor(prev_pdh * 0.0012)
    pdl_zone = math.floor(prev_pdl * 0.0012)

    # Pre-compute effective entry boundaries for PDH/PDL considering CPR
    pdh_entry_high, pdh_entry_low, pdh_cpr_overlap = effective_zone(prev_pdh, pdh_zone, cpr)
    pdl_entry_high, pdl_entry_low, pdl_cpr_overlap = effective_zone(prev_pdl, pdl_zone, cpr)

    # Phase 5A state
    touched_level  = None
    touched_zone   = None
    entry_high     = None   # effective entry boundary for breakout
    entry_low      = None
    post1015_done  = False
    post1015_hi    = None
    post1015_lo    = None
    p_hi_z         = None
    p_lo_z         = None

    # Trade state — split SL budget into AM and PM sessions
    active         = None
    sl_am          = 0      # SLs before 12:00
    sl_pm          = 0      # SLs at/after 12:00
    profit_booked  = False
    wait_reentry   = False
    day_done       = False
    closed_trades  = []

    day_hi = float("-inf")
    day_lo = float("inf")

    for ts, ltp in day_spot.items():
        ltp = float(ltp)
        if day_done:
            break

        if ltp > day_hi: day_hi = ltp
        if ltp < day_lo: day_lo = ltp

        is_eod    = (ts >= t1515)
        is_am     = (ts < t1200)
        no_entry  = (ts >= t1430)   # no new entries at/after 14:30

        # ── Phase 5A: snapshot post-10:15 levels ─────────────────────────
        if not post1015_done and ts >= t1015:
            if touched_level is None:
                post1015_done = True
                post1015_hi   = day_hi
                post1015_lo   = day_lo
                p_hi_z        = math.floor(post1015_hi * 0.0012)
                p_lo_z        = math.floor(post1015_lo * 0.0012)

        # ── Phase 5A: first zone touch ────────────────────────────────────
        if touched_level is None:
            if not post1015_done:
                if abs(ltp - prev_pdh) <= pdh_zone:
                    touched_level = prev_pdh
                    touched_zone  = pdh_zone
                    entry_high    = pdh_entry_high
                    entry_low     = pdh_entry_low
                elif abs(ltp - prev_pdl) <= pdl_zone:
                    touched_level = prev_pdl
                    touched_zone  = pdl_zone
                    entry_high    = pdl_entry_high
                    entry_low     = pdl_entry_low
            elif post1015_hi is not None:
                if abs(ltp - post1015_hi) <= p_hi_z:
                    touched_level = post1015_hi
                    touched_zone  = p_hi_z
                    hi_eh, hi_el, _ = effective_zone(post1015_hi, p_hi_z, cpr)
                    entry_high, entry_low = hi_eh, hi_el
                elif abs(ltp - post1015_lo) <= p_lo_z:
                    touched_level = post1015_lo
                    touched_zone  = p_lo_z
                    lo_eh, lo_el, _ = effective_zone(post1015_lo, p_lo_z, cpr)
                    entry_high, entry_low = lo_eh, lo_el

        # ── Manage active position ────────────────────────────────────────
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
                if active["type"] == "CE" and ltp <= active["sl_level"]:
                    reason = "sl"
                elif active["type"] == "PE" and ltp >= active["sl_level"]:
                    reason = "sl"
            else:
                live_pnl = (curr_prem - active["entry_prem"]) * active["lots"] * LOT_SIZE
                if live_pnl / active["capital"] <= -0.25:
                    reason = "sl"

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
                    "capital":    active["capital"],
                    "exit_spot":  round(ltp, 2),
                    "exit_prem":  round(curr_prem, 2),
                    "exit_time":  str(ts),
                    "reason":     reason,
                    "pnl":        round(pnl, 2),
                    "session":    active["session"],
                })
                active = None

                if pnl > 0 and reason != "eod":
                    profit_booked = True
                    day_done = True
                elif pnl > 0 and reason == "eod":
                    profit_booked = True
                    day_done = True
                elif reason == "sl":
                    if is_am:
                        sl_am += 1
                    else:
                        sl_pm += 1
                    # Check if either session budget is exhausted
                    am_done = (sl_am >= 2)
                    pm_done = (sl_pm >= 2)
                    if am_done and pm_done:
                        day_done = True
                    elif (is_am and am_done) or (not is_am and pm_done):
                        wait_reentry = False   # session done, clean state for next session
                    else:
                        wait_reentry = True
                elif reason == "eod":
                    day_done = True

                continue

        if day_done:
            break

        # ── Phase 5B: Entry ───────────────────────────────────────────────
        if (active is None
                and touched_level is not None
                and not day_done
                and not profit_booked
                and not no_entry):

            # Session budget check
            sl_budget_ok = (is_am and sl_am < 2) or (not is_am and sl_pm < 2)
            if not sl_budget_ok:
                continue

            if wait_reentry:
                if abs(ltp - touched_level) <= touched_zone:
                    wait_reentry = False
                continue

            opt_type = None
            if ltp > entry_high:
                opt_type = "CE"
            elif ltp < entry_low:
                opt_type = "PE"

            if opt_type:
                strike = round_atm(ltp)
                ep = get_opt_price(price_dict, ts, opt_type, strike)
                if ep and ep > 0:
                    cap_pct  = 0.10 if is_expiry else 0.30
                    capital  = BASE_CAPITAL * cap_pct
                    lots     = max(1, int(capital // (ep * LOT_SIZE)))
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
                        "lots":        lots,
                        "capital":     capital,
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
        "sl_am":         sl_am,
        "sl_pm":         sl_pm,
        "profit_booked": profit_booked,
        "trade_count":   len(closed_trades),
        "total_pnl":     round(total_pnl, 2),
        "trades":        closed_trades,
    }


# ── Main ──────────────────────────────────────────────────────────────────────

print("Loading data...")
real_1min  = load_real_nifty_1min()
real_daily = load_real_nifty_daily()
day_map    = build_day_file_map()

target_dates = sorted(d for d in day_map if "2026-01-01" <= d <= "2026-09-30")
print(f"Trading days to simulate: {len(target_dates)}")

# Build ordered list of real trading days for prev-day lookup
all_real_days = sorted(real_daily.keys())

results = []
errors  = []

for td in target_dates:
    # Find previous real trading day
    idx = all_real_days.index(td) if td in all_real_days else -1
    if idx <= 0:
        errors.append((td, "no prev day")); continue
    prev_td = all_real_days[idx - 1]
    prev    = real_daily[prev_td]

    prev_pdh = prev["high"]
    prev_pdl = prev["low"]
    cpr      = compute_cpr(prev["high"], prev["low"], prev["close"])

    try:
        r = simulate_day(td, prev_pdh, prev_pdl, cpr, real_1min, day_map)
        if r: results.append(r)
    except Exception as e:
        errors.append((td, str(e)))

# ── Print results ─────────────────────────────────────────────────────────────

df = pd.DataFrame(results).sort_values("date").reset_index(drop=True)

print(f"\n{'Date':<12} {'E':1} {'CPR-O':5} {'SLam':4} {'SLpm':4} {'PnL':>10} {'T':>2}  Detail")
print("-" * 110)
for _, r in df.iterrows():
    ovlp = ("P" if r["pdh_cpr_ovlp"] else "") + ("L" if r["pdl_cpr_ovlp"] else "")
    detail = "  ".join(
        f"{t['type']}@{t['entry_spot']:.0f}[{t['session']}]"
        f" {t['entry_prem']:.1f}->{t['exit_prem']:.1f} {t['reason']} {t['pnl']:+,.0f}"
        for t in r["trades"]
    )
    print(f"{r['date']:<12} {'Y' if r['is_expiry'] else 'N':1} {ovlp:<5} "
          f"{r['sl_am']:>4} {r['sl_pm']:>4} {r['total_pnl']:>10,.0f} {r['trade_count']:>2}  {detail}")

# ── Monthly summary ───────────────────────────────────────────────────────────

df["month"] = df["date"].str[:7]
monthly = (df.groupby("month")
             .agg(days=("date","count"),
                  trade_days=("trade_count", lambda x: (x>0).sum()),
                  trades=("trade_count","sum"),
                  pnl=("total_pnl","sum"),
                  wins=("total_pnl", lambda x: (x>0).sum()),
                  losses=("total_pnl", lambda x: (x<0).sum()),
                  best=("total_pnl","max"),
                  worst=("total_pnl","min"))
             .reset_index())

print("\n" + "=" * 80)
print("MONTHLY SUMMARY")
print("=" * 80)
print(f"{'Month':<10} {'Days':>5} {'Trd':>5} {'Trades':>7} {'PnL':>12} {'W':>4} {'L':>4} {'Best':>10} {'Worst':>10}")
print("-" * 80)
for _, m in monthly.iterrows():
    print(f"{m.month:<10} {m.days:>5} {m.trade_days:>5} {m.trades:>7} "
          f"{m.pnl:>12,.0f} {m.wins:>4} {m.losses:>4} "
          f"{m.best:>10,.0f} {m.worst:>10,.0f}")

# ── Overall summary ───────────────────────────────────────────────────────────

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

cpr_ovlp_days = int((df["pdh_cpr_ovlp"] | df["pdl_cpr_ovlp"]).sum())
pb_days       = int(df["profit_booked"].sum())
two_sl_days   = int(((df["sl_am"] >= 2) & (df["sl_pm"] >= 2)).sum())
am_cap_days   = int((df["sl_am"] >= 2).sum())
pm_cap_days   = int((df["sl_pm"] >= 2).sum())

print("\n" + "=" * 80)
print("OVERALL SUMMARY  (Real NIFTY data | 5L capital | Lot 75 | 2+2 SL | No entry 14:30+)")
print("=" * 80)
print(f"Trading days analysed       : {total_days}")
print(f"Days with trade signal      : {trade_days}  ({100*trade_days/total_days:.1f}%)")
print()
print(f"Win days                    : {win_days}  ({win_rate:.1f}% of trade days)")
print(f"Loss days                   : {loss_days_n}")
print(f"Avg win day                 : Rs.{avg_win:,.0f}")
print(f"Avg loss day                : Rs.{avg_loss:,.0f}")
print(f"Profit factor               : {pf:.2f}")
print(f"Best day                    : Rs.{df['total_pnl'].max():,.0f}")
print(f"Worst day                   : Rs.{df['total_pnl'].min():,.0f}")
print()
print(f"Total P&L (Jan-Sep 2026)    : Rs.{total_pnl:,.0f}  ({total_pnl/BASE_CAPITAL*100:.1f}% on 5L)")
print()
print(f"CPR overlap days            : {cpr_ovlp_days}  (zone widened on these days)")
print(f"Profit-booked exits         : {pb_days} days")
print(f"AM SL cap hit (sl_am>=2)    : {am_cap_days} days")
print(f"PM SL cap hit (sl_pm>=2)    : {pm_cap_days} days")
print(f"Both caps hit               : {two_sl_days} days")
print()
print(f"Expiry days P&L             : Rs.{df[df['is_expiry']]['total_pnl'].sum():,.0f}  ({df['is_expiry'].sum()} days)")
print(f"Non-expiry P&L              : Rs.{df[~df['is_expiry']]['total_pnl'].sum():,.0f}  ({(~df['is_expiry']).sum()} days)")

if errors:
    print(f"\nErrors/skipped: {len(errors)}")
    for td, e in errors[:5]:
        print(f"  {td}: {e}")
