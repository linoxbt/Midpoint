#!/usr/bin/env python3
"""Independent reference for the guard pipeline, run over recorded market data.

Re-implements steps 2 to 8 of the guard pipeline, and the candle freshness
check (guard 4 and the decimals cross-check need a mint account and are
covered by the TypeScript suites), with Python's exact Fraction type, reading
the recorded CoinGecko-format responses in
packages/core/fixtures/bonk-market/. It writes expected.json there;
packages/core/test/recorded-e2e.test.ts runs the TypeScript pipeline on the
same files and must reproduce every value.

Usage:
    python3 scripts/guard_oracle.py          # rewrite expected.json
    python3 scripts/guard_oracle.py --check  # fail if it is out of date

Standard library only. Numbers are read from their JSON source text, never
through a binary float.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from datetime import datetime
from decimal import Decimal
from fractions import Fraction
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "packages/core/fixtures/bonk-market"
OUT = DATA / "expected.json"

MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
# Evaluation time: a minute boundary inside the recording span (the responses
# were fetched between 1797090845 and 1797090977, see recorded_at.txt). Every
# candle file reaches back past the 30-minute window before it.
NOW = 1797090960
CANDLE_SECS = 60

# The same values as packages/core/src/config.ts (GUARDS) and the constants in
# src/guards.ts; written out again here, not read from those files.
MIN_TOTAL_LIQUIDITY_USD = Fraction(50_000)
MIN_POOL_RESERVE_USD = Fraction(10_000)
MAX_POOL_RESERVE_USD = Fraction(10**12)
MIN_POOL_AGE_SECS = 1_800
WINDOW_SECS = 1_800
MIN_CANDLES = 5
MAX_POOLS = 5
MAX_POOL_DEVIATION = Fraction("0.08")
MAX_EXCLUDED_RESERVE_SHARE = Fraction("0.50")
MAX_CROSS_POOL_SPREAD = Fraction("0.15")
MAX_PRICE_E18 = 10**30
MAX_CANDLE_WEIGHT_MEDIANS = 3
MAX_CANDLE_AGE_SECS = 180


def _vectors_module():
    sys.dont_write_bytecode = True  # keep scripts/ free of __pycache__
    spec = importlib.util.spec_from_file_location("gen_test_vectors", ROOT / "scripts/gen_test_vectors.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pools_hash = _vectors_module().pools_hash


def exact(text: str | None) -> Fraction | None:
    return None if text in (None, "") else Fraction(Decimal(text))


def load(name: str):
    # parse_float/parse_int keep each number's source text.
    return json.loads((DATA / name).read_text(), parse_float=str, parse_int=str)


def floor_scaled(value: Fraction, scale: int) -> int:
    return (value * 10**scale).numerator // (value * 10**scale).denominator


def evaluate() -> dict:
    token = load("token.json")
    by_id = {p["id"]: p for p in token.get("included", []) if p["type"] == "pool"}
    order = [r["id"] for r in token["data"]["relationships"]["top_pools"]["data"]]

    pools = []
    for pid in order:
        p = by_id[pid]
        a = p["attributes"]
        base = p["relationships"]["base_token"]["data"]["id"].removeprefix("solana_")
        quote = p["relationships"]["quote_token"]["data"]["id"].removeprefix("solana_")
        side = "base" if base == MINT else "quote" if quote == MINT else None
        created = a.get("pool_created_at")
        pools.append({
            "address": a["address"],
            "side": side,
            "reserve": exact(a.get("reserve_in_usd")),
            "live": exact(a.get(f"{side}_token_price_usd")) if side else None,
            "created": int(datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp()) if created else None,
            "volume24h": exact((a.get("volume_usd") or {}).get("h24")) or Fraction(0),
            "status": "ineligible",
            "reason": None,
            "candles": 0,
            "estimate": None,
        })

    # Step 2.
    for p in pools:
        if p["side"] is None:
            p["reason"] = "token_not_in_pool"
        elif p["reserve"] is None:
            p["reason"] = "missing_reserve"
        elif p["reserve"] < MIN_POOL_RESERVE_USD:
            p["reason"] = "reserve_below_min"
        elif p["reserve"] > MAX_POOL_RESERVE_USD:
            p["reason"] = "reserve_out_of_range"
        elif p["created"] is None:
            p["reason"] = "missing_created_at"
        elif NOW - p["created"] < MIN_POOL_AGE_SECS:
            p["reason"] = "too_young"
    # Candidates are taken alternately from the reserve ranking and the 24-hour
    # volume ranking (stable sorts: ties keep CoinGecko's order).
    eligible = [p for p in pools if p["reason"] is None]
    by_reserve = sorted(eligible, key=lambda p: p["reserve"], reverse=True)
    by_volume = sorted(eligible, key=lambda p: p["volume24h"], reverse=True)
    picked = []
    while len(picked) < min(MAX_POOLS, len(eligible)):
        for ranking in (by_reserve, by_volume):
            nxt = next((p for p in ranking if p not in picked), None)
            if nxt is not None and len(picked) < MAX_POOLS:
                picked.append(nxt)
    for p in eligible:
        if p not in picked:
            p["reason"] = "beyond_pool_cap"

    # Steps 3 and 4: completed minutes only, each candle weighted by its volume
    # capped at MAX_CANDLE_WEIGHT_MEDIANS x the window's median volume.
    end = NOW // CANDLE_SECS * CANDLE_SECS
    passed = []
    newest_end = None
    for p in [p for p in pools if p in picked]:
        rows = load(f"ohlcv-{p['address']}.json")["data"]["attributes"]["ohlcv_list"]
        window = {}
        for t, _o, h, l, c, v in rows:
            t = int(t)
            h, l, c, v = exact(h), exact(l), exact(c), exact(v)
            if end - WINDOW_SECS <= t and t + CANDLE_SECS <= end and v > 0 and h > 0 and l > 0 and c > 0 and t not in window:
                window[t] = (h, l, c, v)
        p["candles"] = len(window)
        if window:
            last = max(window) + CANDLE_SECS
            newest_end = last if newest_end is None else max(newest_end, last)
        if len(window) < MIN_CANDLES:
            p["reason"] = "too_few_candles"
            continue
        volumes = sorted(v for _h, _l, _c, v in window.values())
        n = len(volumes)
        median = volumes[n // 2] if n % 2 else (volumes[n // 2 - 1] + volumes[n // 2]) / 2
        cap = MAX_CANDLE_WEIGHT_MEDIANS * median
        num = sum((h + l + c) / 3 * min(v, cap) for h, l, c, v in window.values())
        den = sum(min(v, cap) for _h, _l, _c, v in window.values())
        p["estimate"] = num / den
        if floor_scaled(p["estimate"], 18) == 0:
            p["reason"] = "zero_estimate"
            continue
        passed.append(p)

    def result(decision, reason=None, **extra):
        return {
            "mint": MINT,
            "now": NOW,
            "decision": decision,
            "reason": reason,
            "pools": [
                {
                    "address": p["address"],
                    "status": p["status"],
                    "reason": p["reason"],
                    "candleCount": p["candles"],
                    "estimateUsdE18": None if p["estimate"] is None else str(floor_scaled(p["estimate"], 18)),
                }
                for p in pools
            ],
            **extra,
        }

    # Freshness: some candidate traded within MAX_CANDLE_AGE_SECS of the window end.
    if newest_end is not None and end - newest_end > MAX_CANDLE_AGE_SECS:
        return result("rejected", "stale_data")

    # Step 5.
    for p in passed:
        if p["live"] is None or p["live"] <= 0:
            p["status"], p["reason"] = "excluded", "no_live_price"
        elif abs(p["live"] - p["estimate"]) / p["estimate"] > MAX_POOL_DEVIATION:
            p["status"], p["reason"] = "excluded", "deviation"
        else:
            p["status"] = "used"
    used = [p for p in passed if p["status"] == "used"]
    if passed:
        excluded = sum((p["reserve"] for p in passed if p["status"] == "excluded"), Fraction(0))
        if excluded / sum(p["reserve"] for p in passed) > MAX_EXCLUDED_RESERVE_SHARE:
            return result("rejected", "guard2_excluded_share")

    # Step 6.
    liquidity = sum((p["reserve"] for p in used), Fraction(0))
    if liquidity < MIN_TOTAL_LIQUIDITY_USD:
        return result("rejected", "guard1_liquidity")

    # Step 7.
    if len(used) >= 2:
        lo = min(p["estimate"] for p in used)
        if (max(p["estimate"] for p in used) - lo) / lo > MAX_CROSS_POOL_SPREAD:
            return result("rejected", "guard3_spread")

    # Step 8.
    price = sum(p["estimate"] * p["reserve"] for p in used) / liquidity
    price_e18 = floor_scaled(price, 18)
    if not 0 < price_e18 <= MAX_PRICE_E18:
        return result("rejected", "price_out_of_range")
    entries = [
        {
            "address": p["address"],
            "reserve_usd_cents": str(floor_scaled(p["reserve"], 2)),
            "estimate_usd_e18": str(floor_scaled(p["estimate"], 18)),
        }
        for p in used
    ]
    return result(
        "accepted",
        priceUsdE18=str(price_e18),
        liquidityUsdCents=str(floor_scaled(liquidity, 2)),
        poolCount=len(used),
        flags=1 if len(used) == 1 else 0,
        poolsHashHex=pools_hash(entries).hex(),
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--check", action="store_true", help="fail if expected.json is out of date")
    args = parser.parse_args()
    text = json.dumps(evaluate(), indent=2) + "\n"
    if args.check:
        if not OUT.exists() or OUT.read_text() != text:
            print(f"{OUT.relative_to(ROOT)} is out of date: run python3 scripts/guard_oracle.py", file=sys.stderr)
            return 1
        print("guard oracle output is up to date")
        return 0
    OUT.write_text(text)
    print(f"wrote {OUT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
