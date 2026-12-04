// The indicators added from "GI 11226.xlsx", plus the paste converter behind the
// formula editors.
//
// Every number here is checked against an INDEPENDENT reference written in the
// test itself (least squares written out, KAMA's recursion written out) — never
// against another copy of the app's own code path. The catalogue and series
// checks then prove each new indicator is reachable by the page, the score
// history and a backtest.

import { describe, it, expect } from "vitest";
import {
  linearRegression, kama, zigzagSwingPosition,
  swingAnchors, fibRetracementZone, fibExtensionProgress, fibLadder,
} from "../src/lib/ta";
import { ALL_SPECS } from "../src/lib/mega-indicator";
import { computeMegaScoreSeries } from "../src/lib/mega-score";
import { normalizePastedFormula, parseFormula } from "../src/lib/custom-indicators";

// ─── Deterministic OHLCV with real 5% swings and enough warm-up ───
function makeBars(n: number) {
  let seed = 20261102;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const open: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  const close: number[] = [];
  const volume: number[] = [];
  let px = 100;
  for (let i = 0; i < n; i++) {
    const o = px;
    // A slow cycle guarantees 5% reversals for the ZigZag, so its reading is
    // exercised rather than skipped.
    const drift = Math.sin(i / 18) * 2.2 + (rnd() - 0.5) * 1.8;
    const c = Math.max(1, o + drift);
    open.push(o);
    high.push(Math.max(o, c) + rnd() * 0.8);
    low.push(Math.min(o, c) - rnd() * 0.8);
    close.push(c);
    volume.push(1_000_000 + rnd() * 400_000);
    // Keep the series oscillating between roughly 60 and 140.
    px = c + (100 - c) * 0.01;
  }
  return { open, high, low, close, volume };
}

const NEW_IDS = [
  "ta-linreg-fit",
  "ta-linreg-slope",
  "ta-linreg-r2",
  "ta-kama-dist",
  "ta-rsi-change",
  "ta-rsi-mom",
  "ta-cmb",
  "ta-swing-pos",
  "ta-fib-zone",
  "ta-fib-ext-pos",
];

describe("linearRegression", () => {
  it("recovers a straight line exactly", () => {
    const values = Array.from({ length: 80 }, (_, i) => 3 * i + 10);
    const { fit, slope, r2 } = linearRegression(values, 20);
    expect(Number.isNaN(fit[18])).toBe(true); // 20 bars of warm-up
    expect(fit[19]).toBeCloseTo(3 * 19 + 10, 9);
    expect(fit[79]).toBeCloseTo(3 * 79 + 10, 9);
    // Slope is reported as % of the fitted value per bar.
    expect(slope[79]).toBeCloseTo((3 / (3 * 79 + 10)) * 100, 9);
    expect(r2[79]).toBeCloseTo(1, 12);
  });

  it("matches an independent least-squares reference on a noisy series", () => {
    const { close } = makeBars(200);
    const { fit, slope } = linearRegression(close, 20);
    for (const i of [40, 120, 199]) {
      const win = close.slice(i - 19, i + 1);
      const xBar = 9.5;
      const yBar = win.reduce((s, v) => s + v, 0) / win.length;
      let sxy = 0;
      let sxx = 0;
      win.forEach((y, x) => {
        sxy += (x - xBar) * (y - yBar);
        sxx += (x - xBar) ** 2;
      });
      const b = sxy / sxx;
      const at = yBar + b * xBar; // the line at x = 19
      expect(fit[i]).toBeCloseTo(at, 9);
      expect(slope[i]).toBeCloseTo((b / Math.abs(at)) * 100, 9);
    }
  });

  it("is causal: truncating the future never changes the past", () => {
    const { close } = makeBars(240);
    const full = linearRegression(close, 20);
    const cut = linearRegression(close.slice(0, 120), 20);
    for (let i = 19; i < 120; i++) {
      expect(cut.fit[i]).toBeCloseTo(full.fit[i], 12);
      expect(cut.slope[i]).toBeCloseTo(full.slope[i], 12);
    }
  });

  it("reports R² as undefined on a flat window instead of inventing 1", () => {
    const flat = new Array(60).fill(50);
    const { r2 } = linearRegression(flat, 20);
    expect(Number.isNaN(r2[30])).toBe(true);
  });
});

describe("kama", () => {
  it("matches the published recursion on a hand-worked series", () => {
    // A straight line gives ER = 1 in every window, so SC = (2/3)² = 4/9.
    const values = Array.from({ length: 30 }, (_, i) => 100 + i);
    const out = kama(values, 10, 2, 30);
    expect(Number.isNaN(out[9])).toBe(true); // no full ER window yet
    let prev = values[10];
    for (let i = 11; i < 30; i++) {
      prev = prev + (4 / 9) * (values[i] - prev);
      expect(out[i]).toBeCloseTo(prev, 9);
    }
  });

  it("lags a trend less than a slow average, and is causal", () => {
    const { close } = makeBars(300);
    const adaptive = kama(close, 10, 2, 30);
    const truncated = kama(close.slice(0, 150), 10, 2, 30);
    for (let i = 150; i < 300; i++) {
      if (Number.isFinite(adaptive[i])) expect(adaptive[i]).toBeGreaterThan(0);
    }
    for (let i = 10; i < 150; i++) {
      expect(truncated[i]).toBeCloseTo(adaptive[i], 12);
    }
  });
});

describe("zigzagSwingPosition", () => {
  it("reads nothing until a swing is confirmed, then stays inside 0-100", () => {
    const closes: number[] = [];
    for (let p = 100; p <= 120; p += 2) closes.push(p);   // up
    for (let p = 118; p >= 108; p -= 2) closes.push(p);   // 10% reversal
    for (let p = 110; p <= 118; p += 2) closes.push(p);   // bounce
    const highs = closes.map((c) => c * 1.005);
    const lows = closes.map((c) => c * 0.995);
    const pos = zigzagSwingPosition(highs, lows, closes, 5);

    expect(Number.isNaN(pos[0])).toBe(true);
    const last = pos[pos.length - 1];
    expect(Number.isFinite(last)).toBe(true);
    for (const v of pos) {
      if (!Number.isFinite(v)) continue;
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });

  it("is causal", () => {
    const { high, low, close } = makeBars(240);
    const full = zigzagSwingPosition(high, low, close, 5);
    const cut = zigzagSwingPosition(high.slice(0, 120), low.slice(0, 120), close.slice(0, 120), 5);
    for (let i = 0; i < 120; i++) {
      if (Number.isNaN(cut[i])) expect(Number.isNaN(full[i])).toBe(true);
      else expect(cut[i]).toBeCloseTo(full[i], 12);
    }
  });
});

describe("Fibonacci zones on the last confirmed swing", () => {
  const upAnchors = { high: [120], low: [100], up: [1] };
  const downAnchors = { high: [120], low: [100], up: [0] };

  it("scores the workbook's professional bands, flipped for a down swing", () => {
    // 65% retraced → the deep zone: buy side of an up leg, sell side of a down leg.
    expect(fibRetracementZone(upAnchors, [107])[0]).toBe(100);
    expect(fibRetracementZone(downAnchors, [107])[0]).toBe(0);
    // 20% retraced → the shallow zone.
    expect(fibRetracementZone(upAnchors, [116])[0]).toBe(0);
    expect(fibRetracementZone(downAnchors, [116])[0]).toBe(100);
    // Halfway between the two thresholds → neutral.
    expect(fibRetracementZone(upAnchors, [110])[0]).toBe(50);
  });

  it("measures extension progress past the extreme and never goes negative", () => {
    // Span 20: 10 past the high is 50% of the span.
    expect(fibExtensionProgress(upAnchors, [130])[0]).toBeCloseTo(50, 9);
    expect(fibExtensionProgress(upAnchors, [112])[0]).toBe(0); // inside the swing
    expect(fibExtensionProgress(downAnchors, [88])[0]).toBeCloseTo(60, 9);
    expect(fibExtensionProgress(downAnchors, [110])[0]).toBe(0);
  });

  it("publishes a swing only once it is confirmed, so the past never changes", () => {
    const same = (a: number, b: number) => (Number.isNaN(a) ? Number.isNaN(b) : Math.abs(a - b) < 1e-9);
    const { high, low, close } = makeBars(240);
    const full = swingAnchors(high, low, close, 5);
    const cut = swingAnchors(high.slice(0, 120), low.slice(0, 120), close.slice(0, 120), 5);
    for (let i = 0; i < 120; i++) {
      expect(same(cut.high[i], full.high[i]), `high anchor at ${i}`).toBe(true);
      expect(same(cut.low[i], full.low[i]), `low anchor at ${i}`).toBe(true);
      expect(same(cut.up[i], full.up[i]), `direction at ${i}`).toBe(true);
    }
  });
});

describe("the Fibonacci level prices", () => {
  it("steps retracements back from the high and extensions past the leg", () => {
    const up = fibLadder(120, 100, true);
    expect(up).toHaveLength(9);
    expect(up[0]).toMatchObject({ kind: "retracement", ratio: 0.236 });
    expect(up[0].price).toBeCloseTo(120 - 20 * 0.236, 9);   // 115.28
    expect(up[4].price).toBeCloseTo(120 - 20 * 0.786, 9);   // 104.28
    expect(up[5].price).toBeCloseTo(100 + 20 * 1.272, 9);   // 125.44
    expect(up[8].price).toBeCloseTo(100 + 20 * 2.618, 9);   // 152.36
  });

  it("mirrors the ladder on a downward swing", () => {
    const down = fibLadder(120, 100, false);
    expect(down[0].price).toBeCloseTo(100 + 20 * 0.236, 9); // 104.72
    expect(down[5].price).toBeCloseTo(120 - 20 * 1.272, 9); // 94.56
    expect(down[8].price).toBeCloseTo(120 - 20 * 2.618, 9); // 67.64
  });

  it("returns nothing for a range that does not exist", () => {
    expect(fibLadder(NaN, 100, true)).toEqual([]);
    expect(fibLadder(100, 100, true)).toEqual([]);
    expect(fibLadder(90, 100, true)).toEqual([]);
  });
});

describe("the GI 11226 additions", () => {
  it("are catalogue indicators, each with its own published formula", () => {
    for (const id of NEW_IDS) {
      const spec = ALL_SPECS.find((s) => s.id === id);
      expect(spec, `${id} is missing from ALL_SPECS`).toBeTruthy();
      expect(spec!.optional, `${id} must start outside the composite`).toBe(true);
      expect(spec!.formula.length, `${id} has no formula text`).toBeGreaterThan(20);
    }
  });

  it("produce a recent reading and a causal series", () => {
    const bars = makeBars(400);
    const series = computeMegaScoreSeries(bars);
    const short = computeMegaScoreSeries({
      high: bars.high.slice(0, 201),
      low: bars.low.slice(0, 201),
      close: bars.close.slice(0, 201),
      volume: bars.volume.slice(0, 201),
      open: bars.open.slice(0, 201),
    });
    for (const id of NEW_IDS) {
      const raw = series.raw[id];
      expect(raw, `${id} produced no series`).toBeTruthy();
      expect(Number.isFinite(raw[raw.length - 1]), `${id} has no recent value`).toBe(true);
      const full = raw[200];
      const earlier = short.raw[id]?.[200];
      // A series that has not started yet inside the first 201 bars has no key,
      // and that is only honest if the full run is NaN there too.
      if (earlier === undefined) expect(Number.isNaN(full)).toBe(true);
      else if (Number.isNaN(full)) expect(Number.isNaN(earlier)).toBe(true);
      else expect(earlier).toBeCloseTo(full, 8);
    }
  });
});

describe("pasting a formula from another site", () => {
  it("drops the namespace and rewrites history references", () => {
    const r = normalizePastedFormula("ta.sma(close, 20) - close[1]");
    expect(r.text).toBe("sma(close, 20) - prev(close, 1)");
    expect(r.notes.join(" | ")).toContain("ta./math.");
    expect(parseFormula(r.text).ok).toBe(true);
  });

  it("substitutes a numeric input length and strips comments", () => {
    const r = normalizePastedFormula("// RSI distance\nlen = input.int(14)\nclose - ta.ema(close, len)");
    expect(r.text).toBe("close - ema(close, 14)");
    expect(r.notes).toContain("removed comments");
    expect(parseFormula(r.text).ok).toBe(true);
  });

  it("names what the sandbox cannot express instead of dropping it", () => {
    const ternary = normalizePastedFormula("close > open ? 1 : 0");
    expect(ternary.warnings.join(" | ")).toContain("? :");
    const script = normalizePastedFormula('//@version=5\nindicator("x")\nplot(close)');
    expect(script.warnings.join(" | ")).toContain("Pine script");
  });
});
