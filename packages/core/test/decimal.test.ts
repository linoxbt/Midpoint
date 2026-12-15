import { describe, expect, it } from "vitest";
import {
  add,
  cmp,
  decimalFrom,
  div,
  floor,
  floorScaled,
  mul,
  NumberText,
  parseDecimal,
  parseJsonExact,
  detectJsonSourceSupport,
  jsonSourceSupported,
  ratio,
  sub,
  toDecimalString,
} from "../src/decimal";

const r = parseDecimal;

describe("parseDecimal", () => {
  it.each([
    ["0", 0n, 1n],
    ["42", 42n, 1n],
    ["0.08", 2n, 25n],
    ["4.2e-4", 21n, 50_000n],
    ["1.8942807554042744e-06", 18942807554042744n, 10n ** 22n],
    ["1e3", 1000n, 1n],
    ["1.5E+2", 150n, 1n],
    [".5", 1n, 2n],
    ["-3.25", -13n, 4n],
    ["7.", 7n, 1n],
  ])("%s", (text, n, d) => {
    expect(r(text)).toEqual(ratio(n, d));
  });

  it("keeps every digit of a 150-digit CoinGecko reserve", () => {
    const text = "1260662." + "7543238413640244565526669746818567562086483326406422215876854666795160359156608839864053976673610225667768852932924584939605964853462682";
    const v = r(text);
    expect(toDecimalString(v, 137)).toBe(text.replace(/0+$/, ""));
  });

  it.each(["", " 1", "1 ", "1,000", "NaN", "Infinity", "0x10", "+1", "1e", "e5", "1.2.3", "--1", "1e401", "1".repeat(513)])(
    "rejects %j",
    (text) => {
      expect(() => r(text)).toThrow(/InvalidDecimal/);
    },
  );
});

describe("arithmetic is exact", () => {
  it("0.1 + 0.2 = 0.3", () => {
    expect(cmp(add(r("0.1"), r("0.2")), r("0.3"))).toBe(0);
  });

  it("(h + l + c) / 3 stays exact", () => {
    const typical = div(add(add(r("1.1"), r("1.0")), r("1.05")), r("3"));
    expect(typical).toEqual(ratio(21n, 20n));
    expect(cmp(mul(typical, r("3")), r("3.15"))).toBe(0);
  });

  it("sub, mul and div reduce", () => {
    expect(sub(r("1"), r("0.25"))).toEqual(ratio(3n, 4n));
    expect(mul(r("0.5"), r("0.5"))).toEqual(ratio(1n, 4n));
    expect(div(r("1"), r("3"))).toEqual({ n: 1n, d: 3n });
  });

  it("division by zero throws", () => {
    expect(() => div(r("1"), r("0"))).toThrow(RangeError);
  });
});

describe("rounding", () => {
  it("floor goes toward negative infinity", () => {
    expect(floor(ratio(7n, 2n))).toBe(3n);
    expect(floor(ratio(-7n, 2n))).toBe(-4n);
    expect(floor(ratio(-6n, 2n))).toBe(-3n);
  });

  it("floorScaled truncates at the scale", () => {
    expect(floorScaled(r("1.8942807554042744e-06"), 18)).toBe(1_894_280_755_404n);
    expect(floorScaled(r("182519.1254"), 2)).toBe(18_251_912n);
    expect(floorScaled(div(r("1"), r("3")), 18)).toBe(333_333_333_333_333_333n);
  });

  it("toDecimalString trims trailing zeros", () => {
    expect(toDecimalString(r("1.500"))).toBe("1.5");
    expect(toDecimalString(r("-0.25"))).toBe("-0.25");
    expect(toDecimalString(div(r("2"), r("3")), 4)).toBe("0.6666");
    expect(toDecimalString(r("12"), 0)).toBe("12");
  });
});

describe("parseJsonExact", () => {
  it("keeps number literals as source text", () => {
    const raw = '{"a":[1797089940,1.8942807554042744e-06,0.03505121097499999],"b":"0.5"}';
    const v = parseJsonExact(raw) as { a: NumberText[]; b: string };
    expect(v.a.map((x) => x.text)).toEqual(["1797089940", "1.8942807554042744e-06", "0.03505121097499999"]);
    expect(v.b).toBe("0.5");
    expect(decimalFrom(v.a[1], "x")).toEqual(r("1.8942807554042744e-06"));
    expect(decimalFrom(v.b, "x")).toEqual(r("0.5"));
  });

  it("keeps digits a double would lose", () => {
    const v = parseJsonExact("[0.1000000000000000055511151231257827]") as NumberText[];
    expect(v[0]?.text).toBe("0.1000000000000000055511151231257827");
  });

  it("F12: detects whether the runtime gives the reviver number source text", () => {
    expect(detectJsonSourceSupport()).toBe(true); // Node 22
    expect(jsonSourceSupported()).toBe(true);
    // An older engine: the reviver gets no context argument.
    const old = ((text: string, reviver: (this: unknown, k: string, v: unknown) => unknown) =>
      JSON.parse(text, function (this: unknown, k: string, v: unknown) {
        return reviver.call(this, k, v);
      })) as typeof JSON.parse;
    expect(detectJsonSourceSupport(old)).toBe(false);
    expect(detectJsonSourceSupport((() => {
      throw new SyntaxError("no");
    }) as typeof JSON.parse)).toBe(false);
  });

  it("decimalFrom rejects other types", () => {
    expect(() => decimalFrom(null, "price")).toThrow(/price is not a decimal/);
    expect(() => decimalFrom(1.5, "price")).toThrow(/InvalidDecimal/);
  });
});
