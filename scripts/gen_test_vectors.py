#!/usr/bin/env python3
"""Golden test vectors for Midpoint, from an independent reference implementation.

The settlement math, the 232-byte attestation message, pools_hash and price
encoding are each implemented three times: here (Python, standard library
only), in the program (Rust) and in @midpoint/core (TypeScript). The Rust and
TypeScript suites both consume the JSON this script writes, so all three must
agree byte for byte.

Usage:
    python3 scripts/gen_test_vectors.py          # rewrite test-vectors/*.json
    python3 scripts/gen_test_vectors.py --check  # fail if they are out of date

Output is deterministic: random cases come from a fixed seed.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "test-vectors"

U8_MAX = 2**8 - 1
U16_MAX = 2**16 - 1
U32_MAX = 2**32 - 1
U64_MAX = 2**64 - 1
U128_MAX = 2**128 - 1
I64_MIN = -(2**63)
I64_MAX = 2**63 - 1

# Mirrors programs/midpoint/src/constants.rs.
MAX_TOKEN_DECIMALS = 12
USDC_DECIMALS = 6
MAX_DISCOUNT_BPS = 5_000
BPS = 10_000
MAX_PRICE_E18 = 10**30
DOMAIN_TAG = b"MIDPOINT_ATTEST\x00"
MESSAGE_VERSION = 1
MESSAGE_LEN = 232

GENESIS = {
    "mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    "devnet": "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    "localnet": "6ChC3B7mGARZhW7Rt8EkzX1vTGcRk4Hd99cr8hPZLBpS",
}
PROGRAM_ID = "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC"

# ---------------------------------------------------------------- base58

B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def b58encode(data: bytes) -> str:
    n = int.from_bytes(data, "big")
    out = ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    zeros = len(data) - len(data.lstrip(b"\x00"))
    return "1" * zeros + out


def b58decode(text: str) -> bytes:
    n = 0
    for ch in text:
        n = n * 58 + B58.index(ch)
    body = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    zeros = len(text) - len(text.lstrip("1"))
    return b"\x00" * zeros + body


def key32(text: str) -> bytes:
    raw = b58decode(text)
    assert len(raw) == 32, f"{text} is not a 32-byte key"
    return raw


# ---------------------------------------------------------------- math


def payment_usdc(a: int, d_t: int, p: int, d_u: int, disc: int) -> int | str:
    """The spec's formula. Checks run in the spec's order; the first failure wins."""
    if d_t > MAX_TOKEN_DECIMALS:
        return "UnsupportedDecimals"
    if d_u != USDC_DECIMALS:
        return "InvalidUsdcMint"
    if disc > MAX_DISCOUNT_BPS:
        return "DiscountTooHigh"
    if not 0 < p <= MAX_PRICE_E18:
        return "InvalidAmount"
    q = (a * p * 10**d_u * (BPS - disc)) // (10 ** (d_t + 18) * BPS)
    if q > U64_MAX:
        return "PaymentOverflow"
    if q == 0:
        return "ZeroPayment"
    return q


# The spec's published table (pages 18-19). The generator refuses to run if
# its own math disagrees with any of these.
SPEC_MATH_CASES = [
    ("spec: 50M tokens at $0.001, 3% discount", 50_000_000_000_000, 6, 10**15, 300, 48_500_000_000),
    ("spec: 1,234.567891234 tokens at $2.50", 1_234_567_891_234, 9, 2_500_000_000_000_000_000, 0, 3_086_419_728),
    ("spec: floor rounding, 0-decimal token", 7, 0, 333_333_333_333_333_333, 100, 2_309_999),
    ("spec: overflow", U64_MAX, 0, 10**30, 0, "PaymentOverflow"),
    ("spec: rounds to zero", 1, 9, 1_000_000, 0, "ZeroPayment"),
    ("spec: decimals too high", 1, 13, 10**18, 0, "UnsupportedDecimals"),
]


def math_case(name: str, a: int, d_t: int, p: int, disc: int, d_u: int = USDC_DECIMALS) -> dict:
    assert 0 <= a <= U64_MAX and 0 <= d_t <= U8_MAX and 0 <= p <= U128_MAX
    assert 0 <= d_u <= U8_MAX and 0 <= disc <= U16_MAX
    result = payment_usdc(a, d_t, p, d_u, disc)
    expected = {"error": result} if isinstance(result, str) else {"payment_usdc": str(result)}
    return {
        "name": name,
        "token_amount": str(a),
        "token_decimals": d_t,
        "price_usd_e18": str(p),
        "usdc_decimals": d_u,
        "discount_bps": disc,
        "expected": expected,
    }


def math_cases() -> list[dict]:
    cases = []
    for name, a, d_t, p, disc, want in SPEC_MATH_CASES:
        got = payment_usdc(a, d_t, p, USDC_DECIMALS, disc)
        assert got == want, f"{name}: generator computes {got}, spec says {want}"
        cases.append(math_case(name, a, d_t, p, disc))

    cases += [
        math_case("max discount (5000 bps)", 1_000_000, 6, 10**18, 5_000),
        math_case("discount one above max", 1_000_000, 6, 10**18, 5_001),
        math_case("max token decimals (12)", 10**12, 12, 10**18, 0),
        math_case("USDC decimals not 6", 1_000_000, 6, 10**18, 0, d_u=9),
        math_case("minimum price (1e-18 USD)", U64_MAX, 0, 1, 0),
        math_case("price zero", 1_000_000, 6, 0, 0),
        math_case("maximum price (1e12 USD)", 1, 0, MAX_PRICE_E18, 0),
        math_case("price one above maximum", 1, 0, MAX_PRICE_E18 + 1, 0),
        math_case("u128::MAX price", 1, 0, U128_MAX, 0),
        math_case("result exactly u64::MAX", U64_MAX, 0, 10**12, 0),
        math_case("result u64::MAX + 18446744 (overflow)", U64_MAX, 0, 10**12 + 1, 0),
        math_case("zero token amount", 0, 6, 10**18, 0),
        math_case("smallest non-zero payment", 1, 0, 10**12, 0),
        math_case("one base unit below a whole cent", 9_999, 6, 10**18, 0),
        math_case("u64::MAX amount, 12 decimals, max price, max discount", U64_MAX, 12, MAX_PRICE_E18, 5_000),
        # Check order: the first failing check decides the error.
        math_case("order: decimals before USDC decimals", 1, 13, 10**18, 0, d_u=9),
        math_case("order: USDC decimals before discount", 1, 6, 10**18, 6_000, d_u=9),
        math_case("order: discount before price", 1, 6, 0, 6_000),
    ]

    rng = random.Random(0x4D4944)  # "MID"
    for i in range(48):
        d_t = rng.randint(0, MAX_TOKEN_DECIMALS)
        # Integer-only sampling (no floats), so output is identical on every platform.
        a = min(rng.randint(1, 10 ** rng.randint(1, 20)), U64_MAX)
        p = rng.randint(1, 10 ** rng.randint(1, 30))
        disc = rng.choice([0, 0, 50, 300, 1_000, 2_500, 5_000, rng.randint(0, 5_000)])
        cases.append(math_case(f"random #{i:02d}", a, d_t, p, disc))
    return cases


# ---------------------------------------------------------------- price encoding

# ASCII digits only, like the TypeScript parser: Python's \d also matches
# other Unicode digits (Arabic-Indic, fullwidth, ...).
PRICE_RE = re.compile(r"^([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$")
MAX_PRICE_INPUT_LEN = 128
MAX_PRICE_EXPONENT = 1_000


def price_to_e18(text: str) -> int | str:
    """Decimal string to USD x 1e18, truncated toward zero. No floating point."""
    if len(text) > MAX_PRICE_INPUT_LEN:
        return "InvalidPrice"
    m = PRICE_RE.match(text)
    if not m:
        return "InvalidPrice"
    whole, frac, exp = m.group(1), m.group(2) or "", int(m.group(3) or "0")
    if abs(exp) > MAX_PRICE_EXPONENT:
        return "InvalidPrice"
    digits = int(whole + frac)
    shift = 18 + exp - len(frac)  # value_e18 = digits * 10^shift
    value = digits * 10**shift if shift >= 0 else digits // 10**-shift
    if value == 0:
        return "ZeroPrice"
    if value > MAX_PRICE_E18:
        return "PriceTooHigh"
    return value


PRICE_INPUTS = [
    ("one dollar", "1"),
    ("one tenth of a cent", "0.001"),
    ("two fifty", "2.50"),
    ("smallest representable", "0.000000000000000001"),
    ("truncates below 1e-18", "0.0000000000000000019"),
    ("truncates to zero", "0.0000000000000000009"),
    ("zero", "0"),
    ("zero with decimals", "0.000"),
    ("maximum (1e12 USD)", "1000000000000"),
    ("just above maximum", "1000000000000.000000000000000001"),
    ("30 decimal places truncate to 18", "0.123456789012345678901234567890"),
    ("leading zeros", "000012.5"),
    ("scientific, negative exponent", "1e-7"),
    ("scientific, upper case, positive exponent", "1.5E+3"),
    ("scientific, tiny pump.fun-like price", "4.2069e-9"),
    ("scientific, below 1e-18", "9e-19"),
    ("scientific, huge", "1e400"),
    ("exponent beyond limit", "1e1001"),
    ("negative", "-1"),
    ("leading plus", "+1"),
    ("leading dot", ".5"),
    ("trailing dot", "1."),
    ("whitespace", " 1"),
    ("comma decimal separator", "1,5"),
    ("NaN", "NaN"),
    ("Infinity", "Infinity"),
    ("empty", ""),
    ("hexadecimal", "0x10"),
    ("too long", "1." + "0" * 127),
    ("Arabic-Indic digits", "\u0661\u0662"),
    ("fullwidth digits", "\uff11.\uff15"),
    ("Devanagari digit in the exponent", "1e\u0967"),
]


def price_cases() -> list[dict]:
    out = []
    for name, text in PRICE_INPUTS:
        result = price_to_e18(text)
        expected = {"error": result} if isinstance(result, str) else {"price_usd_e18": str(result)}
        out.append({"name": name, "input": text, "expected": expected})
    return out


# ---------------------------------------------------------------- pools_hash


def pools_hash(pools: list[dict]) -> bytes | str:
    """SHA-256 over pools sorted by raw address bytes, each address(32) || reserve(u64 LE) || estimate(u128 LE)."""
    if not pools:
        return "NoPools"
    rows = [(key32(p["address"]), int(p["reserve_usd_cents"]), int(p["estimate_usd_e18"])) for p in pools]
    if len({addr for addr, _, _ in rows}) != len(rows):
        return "DuplicatePool"
    h = hashlib.sha256()
    for addr, reserve, estimate in sorted(rows, key=lambda r: r[0]):
        assert 0 <= reserve <= U64_MAX and 0 <= estimate <= U128_MAX
        h.update(addr + reserve.to_bytes(8, "little") + estimate.to_bytes(16, "little"))
    return h.digest()


def pool(addr: bytes, reserve_cents: int, estimate_e18: int) -> dict:
    return {"address": b58encode(addr), "reserve_usd_cents": str(reserve_cents), "estimate_usd_e18": str(estimate_e18)}


def order_trap_pair() -> tuple[bytes, bytes]:
    """Two addresses whose base58 strings sort opposite to their bytes, so a
    string sort produces a different hash from the required byte sort."""
    for first in range(1, 256):
        a = bytes([first]) + bytes(31)
        b = bytes([0xFF]) + bytes(31)
        if (b58encode(a) > b58encode(b)) != (a > b):
            return a, b
    raise AssertionError("no order trap found")


def pools_cases(rng: random.Random) -> dict[str, list[dict]]:
    rand = lambda: rng.randbytes(32)  # noqa: E731
    trap_a, trap_b = order_trap_pair()
    assert trap_a < trap_b and b58encode(trap_a) > b58encode(trap_b)
    sets = {
        "single pool": [pool(rand(), 7_500_000, 1_234_000_000_000_000)],
        "three pools, unsorted input": [
            pool(rand(), 12_000_000, 998_000_000_000_000),
            pool(rand(), 410_000_000, 1_002_500_000_000_000),
            pool(rand(), 2_250_000, 1_010_000_000_000_000),
        ],
        "byte order differs from base58 order": [
            pool(trap_b, 3_000_000, 2 * 10**18),
            pool(trap_a, 5_000_000, 10**18),
        ],
        "five pools at the API cap": [pool(rand(), rng.randint(10**6, 10**10), rng.randint(1, 10**30)) for _ in range(5)],
        "extreme values": [pool(bytes(32), U64_MAX, U128_MAX), pool(b"\xff" * 32, 0, 0)],
        "empty": [],
    }
    dup = pool(rand(), 1, 1)
    sets["duplicate address"] = [dup, dict(dup, reserve_usd_cents="2")]

    cases = []
    for name, pools in sets.items():
        result = pools_hash(pools)
        expected = {"error": result} if isinstance(result, str) else {"pools_hash": result.hex()}
        cases.append({"name": name, "pools": pools, "expected": expected})
    return {"cases": cases, "by_name": {c["name"]: c for c in cases}}


# ---------------------------------------------------------------- pools_hash, method 2

POOLS_V2_DOMAIN = b"MIDPOINT_POOLS_V2"
METHOD_CANDLE_ESTIMATE = 1
METHOD_CANDLE_VWAP_BOUND = 2
SOURCE_KINDS = {"token": 0, "candles": 1}


def sources_digest(sources: list[dict]) -> bytes:
    """SHA-256 over the logged responses in log order, each
    kind (u8) || pool (32, zeros for the token) || sha256(body) (32) || fetched_at_ms (u64 LE)."""
    h = hashlib.sha256()
    for s in sources:
        pool = bytes(32) if s["kind"] == "token" else key32(s["pool"])
        assert (s["pool"] is None) == (s["kind"] == "token")
        fetched = int(s["fetched_at_ms"])
        assert 0 <= fetched <= 2**53 - 1
        h.update(bytes([SOURCE_KINDS[s["kind"]]]) + pool + bytes.fromhex(s["sha256"]) + fetched.to_bytes(8, "little"))
    return h.digest()


def pools_hash_v2(pool_list_hash: bytes, sources: list[dict], evaluated_at: int, engine: int) -> bytes:
    """SHA-256("MIDPOINT_POOLS_V2" || pool_list_hash || sources_digest || evaluated_at (i64 LE) || engine (u8))."""
    assert len(pool_list_hash) == 32 and 0 <= engine <= U8_MAX
    return hashlib.sha256(
        POOLS_V2_DOMAIN + pool_list_hash + sources_digest(sources) + struct.pack("<q", evaluated_at) + bytes([engine])
    ).digest()


def pools_v2_cases(rng: random.Random, pools: dict) -> list[dict]:
    three = pools["by_name"]["three pools, unsorted input"]
    single = pools["by_name"]["single pool"]
    digest = lambda: rng.randbytes(32).hex()  # noqa: E731

    def src(kind: str, pool: str | None, fetched: int) -> dict:
        return {"kind": kind, "pool": pool, "sha256": digest(), "fetched_at_ms": str(fetched)}

    raw = [
        ("three pools: token and three candle responses", three, 1_797_090_960, 3, [
            src("token", None, 1_797_090_961_204),
            *[src("candles", p["address"], 1_797_090_961_530 + i) for i, p in enumerate(three["pools"])],
        ]),
        ("single pool, one candle response unreadable (absent)", single, 1_797_091_020, 3, [
            src("token", None, 1_797_091_020_001),
            src("candles", single["pools"][0]["address"], 1_797_091_020_377),
        ]),
        ("order matters: the same responses reversed", three, 1_797_090_960, 3, None),
        ("no responses, boundary values", single, 0, U8_MAX, []),
        ("largest fetch time", single, 2**53 - 1, 3, [src("token", None, 2**53 - 1)]),
    ]  # fmt: skip
    cases = []
    for name, pset, evaluated_at, engine, sources in raw:
        if sources is None:
            sources = list(reversed(cases[0]["sources"]))
        list_hash = bytes.fromhex(pset["expected"]["pools_hash"])
        cases.append({
            "name": name,
            "pool_list_hash": list_hash.hex(),
            "sources": sources,
            "evaluated_at": str(evaluated_at),
            "engine": engine,
            "expected": {
                "sources_digest": sources_digest(sources).hex(),
                "pools_hash": pools_hash_v2(list_hash, sources, evaluated_at, engine).hex(),
            },
        })  # fmt: skip
    assert cases[0]["expected"]["pools_hash"] != cases[2]["expected"]["pools_hash"]
    return cases


# ---------------------------------------------------------------- message


def encode_message(f: dict) -> bytes:
    out = b"".join(
        [
            DOMAIN_TAG,
            struct.pack("<B", MESSAGE_VERSION),
            key32(f["genesis_hash"]),
            key32(f["program_id"]),
            key32(f["deal"]),
            key32(f["token_mint"]),
            struct.pack("<q", int(f["created_at"])),
            int(f["price_usd_e18"]).to_bytes(16, "little"),
            struct.pack("<Q", int(f["liquidity_usd_cents"])),
            struct.pack("<B", f["pool_count"]),
            bytes.fromhex(f["pools_hash"]),
            struct.pack("<B", f["method"]),
            struct.pack("<B", f["flags"]),
            struct.pack("<I", f["window_secs"]),
            struct.pack("<q", int(f["issued_at"])),
            struct.pack("<q", int(f["expires_at"])),
        ]
    )
    assert len(out) == MESSAGE_LEN
    return out


# Offsets from the spec's layout table; checked against the encoder below.
OFFSETS = {
    "domain_tag": 0, "version": 16, "genesis_hash": 17, "program_id": 49, "deal": 81,
    "token_mint": 113, "created_at": 145, "price_usd_e18": 153, "liquidity_usd_cents": 169,
    "pool_count": 177, "pools_hash": 178, "method": 210, "flags": 211, "window_secs": 212,
    "issued_at": 216, "expires_at": 224,
}  # fmt: skip


def message_cases(rng: random.Random, pools: dict) -> list[dict]:
    rand = lambda: b58encode(rng.randbytes(32))  # noqa: E731
    three = pools["by_name"]["three pools, unsorted input"]
    single = pools["by_name"]["single pool"]

    def fields(cluster: str, created_at: int, price: int, liq: int, pset: dict, flags: int, issued: int, **over) -> dict:
        f = {
            "genesis_hash": GENESIS[cluster],
            "program_id": PROGRAM_ID,
            "deal": rand(),
            "token_mint": rand(),
            "created_at": str(created_at),
            "price_usd_e18": str(price),
            "liquidity_usd_cents": str(liq),
            "pool_count": len(pset["pools"]),
            "pools_hash": pset["expected"]["pools_hash"],
            "method": 1,
            "flags": flags,
            "window_secs": 1_800,
            "issued_at": str(issued),
            "expires_at": str(issued + 180),
        }
        f.update(over)
        return f

    raw = [
        ("localnet, three pools (Rust build_message uses this)", fields("localnet", 1_765_500_000, 1_003_212_000_000_000, 4_172_500_000, three, 0, 1_765_503_600)),
        ("mainnet, single pool flag", fields("mainnet-beta", 1_765_512_345, 4_206_900_000, 7_500_000, single, 1, 1_765_512_400)),
        ("devnet, three pools", fields("devnet", 1_765_400_000, 2_500_000_000_000_000_000, 99_000_000, three, 0, 1_765_400_100)),
        ("codec extremes (not valid on-chain)", fields(
            "mainnet-beta", I64_MIN, U128_MAX, U64_MAX, three, U8_MAX, I64_MAX - 180,
            pool_count=U8_MAX, method=U8_MAX, window_secs=U32_MAX, expires_at=str(I64_MAX),
            deal=b58encode(bytes(32)), token_mint=b58encode(b"\xff" * 32))),
        ("codec zeros (not valid on-chain)", fields(
            "localnet", 0, 0, 0, three, 0, 0, pool_count=0, method=0, window_secs=0,
            expires_at="0", pools_hash="00" * 32)),
    ]  # fmt: skip

    cases = []
    for name, f in raw:
        msg = encode_message(f)
        assert msg[:16] == DOMAIN_TAG and msg[OFFSETS["pools_hash"] : OFFSETS["pools_hash"] + 32] == bytes.fromhex(f["pools_hash"])
        assert msg[OFFSETS["deal"] : OFFSETS["deal"] + 32] == key32(f["deal"])
        assert msg[OFFSETS["expires_at"] :] == struct.pack("<q", int(f["expires_at"]))
        cases.append(
            {
                "name": name,
                "fields": f,
                "expected": {"message_hex": msg.hex(), "digest_hex": hashlib.sha256(msg).hexdigest()},
            }
        )
    return cases


def method2_message_cases(rng: random.Random, v2: list[dict]) -> list[dict]:
    """Messages signed with method 2: the same layout, pools_hash from pools_hash_v2."""
    cases = []
    for name, cluster, v2case, flags in [
        ("devnet, method 2 (provenance-bound pools_hash)", "devnet", v2[0], 0),
        ("mainnet, method 2, single pool flag", "mainnet-beta", v2[1], 1),
    ]:
        issued = int(v2case["evaluated_at"]) + 3
        f = {
            "genesis_hash": GENESIS[cluster],
            "program_id": PROGRAM_ID,
            "deal": b58encode(rng.randbytes(32)),
            "token_mint": b58encode(rng.randbytes(32)),
            "created_at": str(issued - 7_200),
            "price_usd_e18": str(rng.randint(1, MAX_PRICE_E18)),
            "liquidity_usd_cents": str(rng.randint(5_000_000, 10**10)),
            "pool_count": 3 if flags == 0 else 1,
            "pools_hash": v2case["expected"]["pools_hash"],
            "method": METHOD_CANDLE_VWAP_BOUND,
            "flags": flags,
            "window_secs": 1_800,
            "issued_at": str(issued),
            "expires_at": str(issued + 60),
        }
        msg = encode_message(f)
        assert msg[OFFSETS["method"]] == METHOD_CANDLE_VWAP_BOUND
        cases.append({"name": name, "fields": f, "expected": {"message_hex": msg.hex(), "digest_hex": hashlib.sha256(msg).hexdigest()}})
    return cases


def decode_error_cases(valid_hex: str) -> list[dict]:
    msg = bytes.fromhex(valid_hex)
    bad_tag = b"MIDPOINT_ATTESX\x00" + msg[16:]
    bad_version = msg[:16] + b"\x02" + msg[17:]
    return [
        {"name": "one byte short", "message_hex": msg[:-1].hex(), "error": "InvalidLength"},
        {"name": "one byte long", "message_hex": (msg + b"\x00").hex(), "error": "InvalidLength"},
        {"name": "wrong domain tag", "message_hex": bad_tag.hex(), "error": "InvalidDomainTag"},
        {"name": "unsupported version", "message_hex": bad_version.hex(), "error": "UnsupportedVersion"},
    ]


# ---------------------------------------------------------------- PDAs and the buy-request message

ED25519_P = 2**255 - 19
ED25519_D = -121665 * pow(121666, -1, ED25519_P) % ED25519_P
BID_SEED = b"bid"


def is_on_curve(b: bytes) -> bool:
    """Whether 32 bytes decompress to an Edwards point, like curve25519-dalek's
    decompress (non-canonical y accepted): x^2 = (y^2 - 1) / (d y^2 + 1) must be a square."""
    y = int.from_bytes(b, "little") & ((1 << 255) - 1)
    u = (y * y - 1) % ED25519_P
    v = (ED25519_D * y * y + 1) % ED25519_P
    if v == 0:
        return u == 0
    r = u * pow(v, -1, ED25519_P) % ED25519_P
    return r == 0 or pow(r, (ED25519_P - 1) // 2, ED25519_P) == 1


def find_program_address(seeds: list[bytes], program_id: str) -> tuple[str, int]:
    for bump in range(255, -1, -1):
        h = hashlib.sha256(b"".join(seeds) + bytes([bump]) + key32(program_id) + b"ProgramDerivedAddress").digest()
        if not is_on_curve(h):
            return b58encode(h), bump
    raise AssertionError("no viable bump")


def bid_message_cases(rng: random.Random, pools: dict) -> list[dict]:
    """A buy request's message: the same layout as a deal's, with the bid PDA
    (seeds "bid", buyer, bid_id as u64 LE) in the deal field."""
    three = pools["by_name"]["three pools, unsorted input"]
    single = pools["by_name"]["single pool"]
    cases = []
    for name, cluster, bid_id, pset, flags in [
        ("localnet buy request, three pools (Rust build_bid_message uses this)", "localnet", 1, three, 0),
        ("devnet buy request, single pool flag", "devnet", 2**40 + 7, single, 1),
    ]:
        buyer = b58encode(rng.randbytes(32))
        bid, bump = find_program_address([BID_SEED, key32(buyer), struct.pack("<Q", bid_id)], PROGRAM_ID)
        issued = 1_765_600_000 + bid_id % 1_000
        f = {
            "genesis_hash": GENESIS[cluster],
            "program_id": PROGRAM_ID,
            "deal": bid,
            "token_mint": b58encode(rng.randbytes(32)),
            "created_at": str(issued - 3_600),
            "price_usd_e18": str(rng.randint(1, MAX_PRICE_E18)),
            "liquidity_usd_cents": str(rng.randint(5_000_000, 10**10)),
            "pool_count": len(pset["pools"]),
            "pools_hash": pset["expected"]["pools_hash"],
            "method": 1,
            "flags": flags,
            "window_secs": 1_800,
            "issued_at": str(issued),
            "expires_at": str(issued + 60),
        }
        msg = encode_message(f)
        cases.append(
            {
                "name": name,
                "buyer": buyer,
                "bid_id": str(bid_id),
                "bump": bump,
                "fields": f,
                "expected": {"message_hex": msg.hex(), "digest_hex": hashlib.sha256(msg).hexdigest()},
            }
        )
    return cases


# ---------------------------------------------------------------- output


def build() -> dict[str, dict]:
    rng = random.Random(0x4D50)  # "MP"
    pools = pools_cases(rng)
    messages = message_cases(rng, pools)
    bid_messages = bid_message_cases(rng, pools)
    # Method 2 vectors draw from their own generator, so the method-1 vectors above stay byte-identical.
    rng2 = random.Random(0x4D5032)  # "MP2"
    pools_v2 = pools_v2_cases(rng2, pools)
    messages = messages + method2_message_cases(rng2, pools_v2)
    header = {
        "generator": "scripts/gen_test_vectors.py",
        "note": "Generated. Do not edit by hand; rerun the generator. Integers wider than 32 bits are decimal strings.",
    }
    return {
        "math.json": {
            **header,
            "payment_usdc": math_cases(),
            "price_usd_e18": price_cases(),
        },
        "message.json": {
            **header,
            "message_len": MESSAGE_LEN,
            "offsets": OFFSETS,
            "messages": messages,
            "decode_errors": decode_error_cases(messages[0]["expected"]["message_hex"]),
            "pools_hash": pools["cases"],
            "pools_hash_v2": pools_v2,
            "bid_messages": bid_messages,
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="fail if test-vectors/ is out of date")
    args = parser.parse_args()

    stale = []
    for filename, data in build().items():
        text = json.dumps(data, indent=2) + "\n"
        path = OUT_DIR / filename
        if args.check:
            if not path.exists() or path.read_text() != text:
                stale.append(filename)
        else:
            OUT_DIR.mkdir(exist_ok=True)
            path.write_text(text)
            print(f"wrote {path.relative_to(ROOT)}")
    if stale:
        print(f"out of date: {', '.join(stale)}. Run: python3 scripts/gen_test_vectors.py", file=sys.stderr)
        return 1
    if args.check:
        print("test vectors are up to date")
    return 0


if __name__ == "__main__":
    sys.exit(main())
