#!/usr/bin/env python3
"""Independent reference for the guard pipeline, run over recorded market data.

Re-implements steps 2 to 8 of the spec's guard pipeline (guard 4 needs a mint
account and is covered elsewhere) with Python's exact Fraction type, reading
the recorded CoinGecko-format responses in
packages/core/test/fixtures/recorded/bonk-e2e/. It writes expected.json there;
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
DATA = ROOT / "packages/core/test/fixtures/recorded/bonk-e2e"
OUT = DATA / "expected.json"

MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
# Evaluation time: the first minute boundary after the last response was recorded.
NOW = 1797090960

# Mirrors packages/core/src/config.ts and src/guards.ts.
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
    eligible = sorted((p for p in pools if p["reason"] is None), key=lambda p: p["reserve"], reverse=True)
    for p in eligible[MAX_POOLS:]:
        p["reason"] = "beyond_pool_cap"

    # Steps 3 and 4.
    passed = []
    for p in eligible[:MAX_POOLS]:
        rows = load(f"ohlcv-{p['address']}.json")["data"]["attributes"]["ohlcv_list"]
        window = {}
        for t, _o, h, l, c, v in rows:
            t = int(t)
            h, l, c, v = exact(h), exact(l), exact(c), exact(v)
            if NOW - WINDOW_SECS <= t < NOW and v > 0 and h > 0 and l > 0 and c > 0 and t not in window:
                window[t] = (h, l, c, v)
        p["candles"] = len(window)
        if len(window) < MIN_CANDLES:
            p["reason"] = "too_few_candles"
            continue
        num = sum((h + l + c) / 3 * v for h, l, c, v in window.values())
        den = sum(v for _h, _l, _c, v in window.values())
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
