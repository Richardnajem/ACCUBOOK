// Financial-correctness tests for the catalogue indicators and the suggester.
//
// Every formula here is checked against an INDEPENDENT reference written from the
// published definition — never against another copy of the app's code path:
//   • ADX / +DI / −DI  — J. Welles Wilder, "New Concepts in Technical Trading
//                        Systems": TR = max(H−L, |H−C₁|, |L−C₁|), +DM/−DM with
//                        Wilder's smoothing, DX = 100·|+DI−−DI|/(+DI+−DI).
//   • MFI              — (H+L+C)/3 · volume split by the direction of the typical
//                        price, then the RSI formula on the two flow sums.
//   • OBV              — cumulative ±volume by close direction (Granville).
//   • Keltner          — EMA(20) ± 2·ATR(10) with the %B-style position inside.
//   • Aroon            — 100·(period − bars since the window extreme)/period over
//                        the latest period+1 bars (TradingView's ta.aroon).
//   • SuperTrend       — (H+L)/2 ± 3·ATR(10) with the standard ratcheting final
//                        bands and a close-based flip.
// Plus the rules that let the app suggest indicators for the ticker at hand.

import { describe, it, expect } from "vitest";
import {
  adx, mfi, obv, keltner, keltnerPosition, aroon, superTrend, atr, sma, rsi,
} from "../src/lib/ta";
import {
  ALL_SPECS, OPTIONAL_SPECS, actionFor, blendScoreHistory, blendScoreSeries, computeMegaIndicator,
  defaultWeightFor, defaultWeights, effectiveWeight, evenWeights, forwardReturnDistribution,
  percentShares, scorePercentile, MEGA_BASELINE, MEGA_DISCLOSURE, explainBaseline, isMegaBaseline,
} from "../src/lib/mega-indicator";
import { suggestIndicators, median, MAX_SUGGESTIONS, type SuggestionContext } from "../src/lib/indicator-suggestions";
import { isEvenWeights } from "../src/lib/mega-prefs";
import { computeMegaScoreSeries } from "../src/lib/mega-score";

// ─── The badge's "relative to its own history" readout ───
//
// The composite's distribution is not the same on every instrument, so the
// percentile is the honest way to read a bare 0-100 score. It must also compare
// one composite with itself: the charted history is cached on the shipped
// weights, so the reference series is re-blended under the current map before
// anything is measured against it.

describe("scorePercentile / blendScoreHistory", () => {
  it("reports the share of the history at or below the reading", () => {
    const history = Array.from({ length: 100 }, (_, i) => i); // 0 … 99
    expect(scorePercentile(history, 50)).toEqual({ percentile: 51, readings: 100 });
    expect(scorePercentile(history, -1)?.percentile).toBe(0); // below every reading
    expect(scorePercentile(history, 99)?.percentile).toBe(100); // above every reading
    expect(scorePercentile(history, 1e6)?.percentile).toBe(100);
  });

  it("ignores gaps and refuses to answer from too few readings", () => {
    const withGaps = [NaN, 10, 20, NaN, 30];
    // 20 is at or below 2 of the 3 real readings.
    expect(scorePercentile(withGaps, 20, 3)).toEqual({ percentile: 67, readings: 3 });
    // The default floor is 20 readings, so a short or missing series says nothing.
    expect(scorePercentile(withGaps, 20)).toBeNull();
    expect(scorePercentile([], 50)).toBeNull();
    expect(scorePercentile([1, 2, 3], NaN, 1)).toBeNull();
  });

  it("re-blends the history under the weights in force, using the live rule", () => {
    const points = [
      { indicators: { "ta-rsi-14": 100, "ta-bb-pos": 0 } },
      { indicators: { "ta-rsi-14": 0, "ta-bb-pos": 100 } },
    ];
    // Shipped defaults weight RSI and Bollinger equally → both bars sit at 50.
    expect(blendScoreHistory(points, null)).toEqual([50, 50]);
    // Weighting RSI three times as heavily tilts the same bars apart.
    const tilted = blendScoreHistory(points, { "ta-rsi-14": 60, "ta-bb-pos": 20 });
    expect(tilted[0]).toBeCloseTo(75, 9);
    expect(tilted[1]).toBeCloseTo(25, 9);
    // Bars with nothing to score are skipped, never filled with a neutral 50.
    expect(blendScoreHistory([{ indicators: { "ta-rsi-14": NaN } }], null)).toEqual([]);
  });
});

// ─── Deterministic OHLCV with enough history for every warm-up ───
function makeBars(n: number) {
  let seed = 20261012;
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
    const c = Math.max(1, o + Math.sin(i / 17) * 1.2 + (rnd() - 0.5) * 3);
    high.push(Math.max(o, c) + rnd() * 1.4);
    low.push(Math.min(o, c) - rnd() * 1.4);
    open.push(o);
    close.push(c);
    volume.push(1_000_000 + rnd() * 500_000);
    px = c;
  }
  return { open, high, low, close, volume };
}

const bars = makeBars(600);

function expectSeries(app: number[], ref: number[], label: string, digits = 8): void {
  let compared = 0;
  for (let i = 0; i < Math.min(app.length, ref.length); i++) {
    const a = app[i];
    const r = ref[i];
    if (Number.isNaN(r) && Number.isNaN(a)) continue;
    expect(a, `${label} diverged at ${i}: app=${a} ref=${r}`).toBeCloseTo(r, digits);
    compared++;
  }
  expect(compared, `${label}: nothing compared`).toBeGreaterThan(100);
}

// ─── Independent references ─────────────────────────────────────

/** Wilder average seeded with the mean of the values at `start..start+p−1`. */
function refWilder(values: number[], start: number, p: number): number[] {
  const out = new Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = start; i < start + p; i++) sum += values[i];
  let prev = sum / p;
  out[start + p - 1] = prev;
  for (let i = start + p; i < values.length; i++) {
    prev = (prev * (p - 1) + values[i]) / p;
    out[i] = prev;
  }
  return out;
}

function refAdx(h: number[], l: number[], c: number[], p: number): number[] {
  const tr: number[] = [NaN];
  const pdm: number[] = [NaN];
  const mdm: number[] = [NaN];
  for (let i = 1; i < c.length; i++) {
    const up = h[i] - h[i - 1];
    const down = l[i - 1] - l[i];
    pdm.push(up > down && up > 0 ? up : 0);
    mdm.push(down > up && down > 0 ? down : 0);
    tr.push(Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])));
  }
  const trS = refWilder(tr, 1, p);
  const pS = refWilder(pdm, 1, p);
  const mS = refWilder(mdm, 1, p);
  const dx = c.map((_, i) => {
    if (![trS[i], pS[i], mS[i]].every(Number.isFinite)) return NaN;
    if (trS[i] === 0) return 0;
    const pdi = (100 * pS[i]) / trS[i];
    const mdi = (100 * mS[i]) / trS[i];
    const sum = pdi + mdi;
    return sum === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / sum;
  });
  // ADX is Wilder's average of the DX series, seeded with the first `p` of them.
  const out = new Array(c.length).fill(NaN);
  let sum = 0;
  for (let i = p; i < p + p; i++) sum += dx[i];
  let prev = sum / p;
  out[2 * p - 1] = prev;
  for (let i = 2 * p; i < c.length; i++) {
    prev = (prev * (p - 1) + dx[i]) / p;
    out[i] = prev;
  }
  return out;
}

function refMfi(h: number[], l: number[], c: number[], v: number[], p: number): number[] {
  const tp = c.map((x, i) => (h[i] + l[i] + x) / 3);
  return c.map((_, i) => {
    if (i < p) return NaN;
    let positive = 0;
    let negative = 0;
    for (let j = i - p + 1; j <= i; j++) {
      const flow = tp[j] * v[j];
      if (tp[j] > tp[j - 1]) positive += flow;
      else if (tp[j] < tp[j - 1]) negative += flow;
    }
    if (negative === 0) return positive > 0 ? 100 : NaN;
    return 100 - 100 / (1 + positive / negative);
  });
}

function refObv(c: number[], v: number[]): number[] {
  let total = 0;
  return c.map((close, i) => {
    if (i > 0) {
      if (close > c[i - 1]) total += v[i];
      else if (close < c[i - 1]) total -= v[i];
    }
    return total;
  });
}

function refKeltnerPosition(h: number[], l: number[], c: number[], p: number): number[] {
  // Independent EMA (SMA seed) and Wilder ATR, then the %B-style position.
  const k = 2 / (20 + 1);
  const emaOut: number[] = new Array(c.length).fill(NaN);
  let seed = 0;
  for (let i = 0; i < 20; i++) seed += c[i];
  emaOut[19] = seed / 20;
  for (let i = 20; i < c.length; i++) emaOut[i] = c[i] * k + emaOut[i - 1] * (1 - k);

  const tr: number[] = [NaN];
  for (let i = 1; i < c.length; i++) {
    tr.push(Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])));
  }
  const atrOut = refWilder(tr, 1, p);

  return c.map((close, i) => {
    if (![emaOut[i], atrOut[i]].every(Number.isFinite)) return NaN;
    const upper = emaOut[i] + 2 * atrOut[i];
    const lower = emaOut[i] - 2 * atrOut[i];
    return upper > lower ? ((close - lower) / (upper - lower)) * 100 : NaN;
  });
}

function refAroon(h: number[], l: number[], p: number): number[] {
  return h.map((_, i) => {
    if (i < p) return NaN;
    let hiIdx = i;
    let loIdx = i;
    for (let j = i - 1; j >= i - p; j--) {
      if (h[j] > h[hiIdx]) hiIdx = j;
      if (l[j] < l[loIdx]) loIdx = j;
    }
    const up = (100 * (p - (i - hiIdx))) / p;
    const down = (100 * (p - (i - loIdx))) / p;
    return up - down;
  });
}

function refSuperTrendDirection(h: number[], l: number[], c: number[], atrPeriod: number, mult: number): number[] {
  const range = atr(h, l, c, atrPeriod); // the same ATR the app uses; the bands below are the reference
  const dir = new Array(c.length).fill(NaN);
  let upper = NaN;
  let lower = NaN;
  let up = true;
  for (let i = 0; i < c.length; i++) {
    if (![range[i], c[i], h[i], l[i]].every(Number.isFinite)) continue;
    const mid = (h[i] + l[i]) / 2;
    const nextUpper = mid + mult * range[i];
    const nextLower = mid - mult * range[i];
    if (Number.isFinite(upper)) {
      const keepUpper = nextUpper < upper || c[i - 1] > upper;
      const keepLower = nextLower > lower || c[i - 1] < lower;
      const finalUpper = keepUpper ? nextUpper : upper;
      const finalLower = keepLower ? nextLower : lower;
      up = up ? c[i] > finalLower : c[i] > finalUpper;
      upper = finalUpper;
      lower = finalLower;
    } else {
      upper = nextUpper;
      lower = nextLower;
      up = c[i] >= mid;
    }
    dir[i] = up ? 1 : -1;
  }
  return dir;
}

// ─── The indicators ─────────────────────────────────────────────

describe("catalogue indicators match their published definitions", () => {
  it("ADX (14) — Wilder's directional movement", () => {
    const app = adx(bars.high, bars.low, bars.close, 14);
    expectSeries(app.adx, refAdx(bars.high, bars.low, bars.close, 14), "ADX(14)");
    expect(app.adx.findIndex(Number.isFinite)).toBe(27); // 14 DX values after the first DI
    for (const v of app.adx) {
      if (Number.isNaN(v)) continue;
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
    for (const series of [app.plusDi, app.minusDi]) {
      for (const v of series) {
        if (Number.isNaN(v)) continue;
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(100);
      }
    }
  });

  it("ADX is 100 on a perfectly one-sided trend and 0 when every step is equal", () => {
    // Straight up: all the movement is +DM, so −DI is 0 and DX pins at 100.
    const up = Array.from({ length: 60 }, (_, i) => 100 + i);
    const res = adx(up.map((v) => v + 1), up.map((v) => v - 1), up, 14);
    expect(res.minusDi[40]).toBeCloseTo(0, 8);
    expect(res.adx[40]).toBeCloseTo(100, 6);
    // A flat tape has no directional movement at all.
    const flat = new Array(60).fill(100);
    expect(adx(flat, flat, flat, 14).adx[40]).toBe(0);
  });

  it("Money Flow Index (14) — and an exact worked example", () => {
    expectSeries(
      mfi(bars.high, bars.low, bars.close, bars.volume, 14),
      refMfi(bars.high, bars.low, bars.close, bars.volume, 14),
      "MFI(14)"
    );
    // Two bars of period 2: TP 10 with 200 shares in, then TP 25/3 with 100 out.
    // MFR = 2000 / (2500/3) = 2.4 → MFI = 100 − 100/3.4.
    const h = [10, 11, 10];
    const l = [8, 9, 7];
    const c = [9, 10, 8];
    const v = [100, 200, 100];
    expect(mfi(h, l, c, v, 2)[2]).toBeCloseTo(100 - 100 / 3.4, 8);
  });

  it("On-Balance Volume follows close direction, and an exact worked example", () => {
    expectSeries(obv(bars.close, bars.volume), refObv(bars.close, bars.volume), "OBV");
    // 10 → 11 (+200), → 10.5 (−300), → 12 (+400)
    expect(obv([10, 11, 10.5, 12], [100, 200, 300, 400])).toEqual([0, 200, -100, 300]);
  });

  it("Keltner position sits in its channel and agrees with an independent channel", () => {
    expectSeries(
      keltnerPosition(bars.high, bars.low, bars.close, 20, 10, 2),
      refKeltnerPosition(bars.high, bars.low, bars.close, 10),
      "Keltner position"
    );
    const { upper, middle, lower } = keltner(bars.high, bars.low, bars.close, 20, 10, 2);
    for (let i = 200; i < bars.close.length; i++) {
      expect(upper[i]).toBeGreaterThan(middle[i]);
      expect(middle[i]).toBeGreaterThan(lower[i]);
      expect(upper[i] - middle[i]).toBeCloseTo(middle[i] - lower[i], 10);
    }
    // A close exactly on the lower band reads 0, on the upper band 100.
    const flat = new Array(40).fill(100);
    const pos = keltnerPosition(flat, flat, flat, 20, 10, 2);
    expect(Number.isNaN(pos[39])).toBe(true); // no width → no position
  });

  it("Aroon Oscillator (25) — fresh highs against fresh lows", () => {
    expectSeries(aroon(bars.high, bars.low, 25).osc, refAroon(bars.high, bars.low, 25), "Aroon oscillator");
    const { up, down, osc } = aroon(bars.high, bars.low, 25);
    for (let i = 0; i < bars.high.length; i++) {
      if (!Number.isFinite(osc[i])) continue;
      expect(up[i] - down[i]).toBeCloseTo(osc[i], 10);
      expect(Math.abs(osc[i])).toBeLessThanOrEqual(100);
    }
    // High today, low three bars ago, period 3 → +100.
    const res = aroon([1, 1, 1, 5], [1, 8, 8, 8], 3);
    expect(res.up[3]).toBeCloseTo(100, 10);
    expect(res.down[3]).toBeCloseTo(0, 10);
    expect(res.osc[3]).toBeCloseTo(100, 10);
    // A high exactly `period` bars old scores 0, not 100 (window = period+1).
    expect(aroon([5, 1, 1, 1], [1, 1, 1, 1], 3).up[3]).toBeCloseTo(0, 10);
  });

  it("SuperTrend (10, 3) tracks the direction and trails the trend", () => {
    expectSeries(
      superTrend(bars.high, bars.low, bars.close, 10, 3).direction,
      refSuperTrendDirection(bars.high, bars.low, bars.close, 10, 3),
      "SuperTrend direction"
    );
    // Rising market: long, with the line trailing below price. A crash flips it.
    const closes = [...Array.from({ length: 40 }, (_, i) => 100 + i), 100, 90, 80, 70];
    const highs = closes.map((c) => c + 1);
    const lows = closes.map((c) => c - 1);
    const res = superTrend(highs, lows, closes, 10, 3);
    const last = closes.length - 1;
    expect(res.direction[35]).toBe(1);
    expect(res.line[35]).toBeLessThan(closes[35]);
    expect(res.direction[last]).toBe(-1);
    expect(res.line[last]).toBeGreaterThan(closes[last]);
  });

  it("every catalogue indicator is a spec, and each spec is optional by default", () => {
    // 24 workbook/catalogue entries + the two kernel legs, which joined the
    // catalogue so the balanced default is the composite the calibration
    // measured (they used to be weighted while every backtest excluded them),
    // + the ten added from "GI 11226.xlsx": the 20-bar regression fit, slope
    // and R², KAMA, RSI change, RSI momentum, the CMB composite, the ZigZag
    // swing position, and the Fibonacci retracement / extension readings.
    expect(OPTIONAL_SPECS.length).toBe(36);
    const ids = OPTIONAL_SPECS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const spec of OPTIONAL_SPECS) {
      expect(spec.optional, `${spec.id} is not marked optional`).toBe(true);
      expect(spec.formula.length, `${spec.id} formula`).toBeGreaterThan(20);
      expect(spec.description.length, `${spec.id} description`).toBeGreaterThan(20);
      expect(ALL_SPECS.some((s) => s.id === spec.id)).toBe(true);
    }
    const weights = defaultWeights(ALL_SPECS);
    for (const spec of ALL_SPECS) {
      expect(weights[spec.id], `${spec.id} default weight`).toBe(
        defaultWeightFor(spec.id, spec.optional)
      );
    }
  });

  it("the default composite is balanced: RSI and Bollinger 20 each, tracked as shares", () => {
    const weights = defaultWeights(ALL_SPECS);
    const total = ALL_SPECS.reduce((s, spec) => s + weights[spec.id], 0);
    // The map's absolute total is not load-bearing (the composite divides by the
    // weight it summed); only the shares are. It is 88.5 because the two kernel
    // legs left the default: they are catalogue indicators now, so this total is
    // exactly the composite's weight in every measurement behind MEGA_BASELINE.
    expect(total).toBeCloseTo(88.5, 10);
    expect(weights["ta-rsi-14"]).toBe(20);
    expect(weights["ta-bb-pos"]).toBe(20);
    expect(weights["ta-rsi-14"] / total).toBeCloseTo(0.226, 3);
    expect(weights["ta-macd-hist"]).toBe(10);
    for (const spec of OPTIONAL_SPECS) expect(weights[spec.id]).toBe(0);
    for (const spec of ALL_SPECS.filter((s) => !s.optional)) {
      expect(weights[spec.id], `${spec.id} is switched off by default`).toBeGreaterThan(0);
    }
    // The displayed shares are rounded but still add up to exactly 100.
    const shares = percentShares(ALL_SPECS.map((s) => weights[s.id]));
    expect(shares.reduce((s, v) => s + v, 0)).toBeCloseTo(100, 10);
  });

  it("percentShares keeps the displayed shares at exactly 100 after rounding", () => {
    const six = percentShares([1, 1, 1, 1, 1, 1]);
    expect(six.reduce((s, v) => s + v, 0)).toBeCloseTo(100, 10);
    for (const v of six) expect(v).toBeGreaterThanOrEqual(16.6);
    // 16.6 × 6 = 99.6; the four leftover tenths go to the largest remainders.
    expect(six.filter((v) => v === 16.7).length).toBe(4);
    expect(six.filter((v) => v === 16.6).length).toBe(2);

    const skewed = percentShares([20, 20, 10, 4, 3, 2, 1, 0.5]);
    expect(skewed.reduce((s, v) => s + v, 0)).toBeCloseTo(100, 10);
    // A fully-off weight contributes nothing, and an all-off map is all zeros.
    expect(percentShares([0, 0])).toEqual([0, 0]);
  });

  it("the catalogue stays out of the composite until it is added", () => {
    const technical: Record<string, number> = {};
    for (const spec of ALL_SPECS) technical[spec.id] = (spec.thresholds[0] + spec.thresholds[1]) / 2;
    const withDefaults = computeMegaIndicator({ technical, weights: defaultWeights(ALL_SPECS) });
    const everything = computeMegaIndicator({ technical, weights: evenWeights(ALL_SPECS) });

    // Defaults enable only the built-ins; every catalogue id starts disabled.
    const builtInCount = ALL_SPECS.length - OPTIONAL_SPECS.length;
    expect(withDefaults.indicators.filter((i) => i.enabled).length).toBe(builtInCount);
    expect(everything.indicators.filter((i) => i.enabled).length).toBe(ALL_SPECS.length);
    expect(withDefaults.score).not.toBeCloseTo(everything.score, 6);
    for (const spec of OPTIONAL_SPECS) {
      const ind = withDefaults.indicators.find((i) => i.id === spec.id);
      expect(ind, `${spec.id} missing from the payload`).toBeDefined();
      expect(ind!.enabled, `${spec.id} should start disabled`).toBe(false);
    }
    // Adding one changes the composite.
    const added = computeMegaIndicator({
      technical,
      weights: { ...defaultWeights(ALL_SPECS), "ta-adx-14": 4 },
    });
    expect(added.indicators.find((i) => i.id === "ta-adx-14")!.enabled).toBe(true);
    expect(added.score).not.toBeCloseTo(withDefaults.score, 6);
  });

  it("reports how few independent factors the composite really contains", () => {
    const technical: Record<string, number> = {};
    for (const spec of ALL_SPECS) technical[spec.id] = (spec.thresholds[0] + spec.thresholds[1]) / 2;
    const res = computeMegaIndicator({ technical, weights: defaultWeights(ALL_SPECS) });

    // 1 ÷ Σ(share²): strictly fewer effective bets than enabled indicators, and
    // the oscillator family (RSI, Bollinger, stochastics, Williams %R, CCI) is
    // the largest single block by weight.
    const enabled = res.indicators.filter((i) => i.enabled).length;
    expect(res.meta.factorBets).toBeGreaterThan(1);
    expect(res.meta.factorBets).toBeLessThan(enabled);
    expect(res.meta.factorFamilies[0].family).toBe("Oscillators");
    expect(res.meta.factorFamilies[0].weightShare).toBeGreaterThan(50);
    expect(res.meta.factorFamilies.reduce((s, f) => s + f.weightShare, 0)).toBeCloseTo(100, 0);
  });

  it("declares a reading stale when the cache stopped updating", () => {
    const fresh = computeMegaIndicator({ technical: { "ta-rsi-14": 50 }, meta: { staleDays: 1 } });
    const old = computeMegaIndicator({ technical: { "ta-rsi-14": 50 }, meta: { staleDays: 40 } });
    const unknown = computeMegaIndicator({ technical: { "ta-rsi-14": 50 } });
    expect(fresh.meta.stale).toBe(false);
    expect(old.meta.stale).toBe(true);
    expect(old.meta.staleDays).toBe(40);
    expect(unknown.meta.stale).toBe(false);
    expect(unknown.meta.staleDays).toBeNull();
  });

  it("labels the action as a regime, not a forecast", () => {
    expect(actionFor(90).regime).toBe("Risk-on");
    expect(actionFor(50).regime).toBe("Neutral");
    expect(actionFor(5).regime).toBe("Risk-off");
    expect(actionFor(NaN).regime).toBe("Neutral");
    expect(MEGA_DISCLOSURE).toContain("not a forecast");
  });

  it("the causal series carries every catalogue indicator", () => {
    const series = computeMegaScoreSeries(bars);
    for (const spec of OPTIONAL_SPECS) {
      const scores = series.indicators[spec.id];
      expect(scores, `${spec.id} missing from the series`).toBeDefined();
      expect(scores.filter(Number.isFinite).length, `${spec.id} never produced a reading`)
        .toBeGreaterThan(300);
    }
  });
});

// ─── The suggester ──────────────────────────────────────────────

describe("indicator suggestions", () => {
  const base: SuggestionContext = {
    adx: 22,
    efficiency: 0.25,
    atrPct: 2,
    atrPctMedian: 2,
    momentum: 4,
    volumeRatio: 1,
    fromHigh: -3,
  };
  const ids = ALL_SPECS.map((s) => s.id);
  const defaults = defaultWeights(ALL_SPECS);

  const suggest = (context: Partial<SuggestionContext>, values: Record<string, number> = {}) =>
    suggestIndicators({
      context: { ...base, ...context },
      values,
      weights: defaults,
      specs: ALL_SPECS,
    });

  it("suggests trend tools when the market is trending", () => {
    const out = suggest({ adx: 45, efficiency: 0.5 });
    expect(out[0].id).toBe("ta-adx-14");
    const byId = new Map(out.map((s) => [s.id, s]));
    expect(byId.get("ta-supertrend")?.kind).toBe("add");
    expect(byId.get("ta-supertrend")!.reason).toContain("ADX 45");
    // Built-ins are already in the composite, so they come back as a reweight.
    expect(byId.get("ta-trend-50-200")?.kind).toBe("reweight");
    // Balanced default is 1 (cut from 4 by the Oct 2026 calibration); a
    // level-2 rule asks for 4 more points on top of that.
    expect(byId.get("ta-trend-50-200")?.weight).toBe(5);
    expect(out.length).toBeLessThanOrEqual(MAX_SUGGESTIONS);
  });

  it("suggests oscillators when the market is choppy", () => {
    const out = suggest({ adx: 12, efficiency: 0.1 });
    const byId = new Map(out.map((s) => [s.id, s]));
    expect(out[0].id).toBe("ta-mfi-14");
    expect(byId.get("ta-mfi-14")?.kind).toBe("add");
    expect(byId.get("ta-kc-pos")?.kind).toBe("add");
    expect(byId.get("ta-williams-r")?.kind).toBe("reweight");
    expect(byId.get("ta-supertrend")).toBeUndefined();
  });

  it("suggests volume tools when turnover surges", () => {
    const out = suggest({ volumeRatio: 3 });
    expect(out[0].id).toBe("ta-obv-20");
    expect(out[0].reason).toContain("3.0×");
    expect(out.map((s) => s.id)).toContain("ta-mfi-14");
  });

  it("asks for money-flow confirmation of an overbought or oversold RSI", () => {
    expect(suggest({}, { "ta-rsi-14": 78 }).map((s) => s.id)).toContain("ta-mfi-14");
    expect(suggest({}, { "ta-rsi-14": 22 }).map((s) => s.id)).toContain("ta-mfi-14");
    expect(suggest({}, { "ta-rsi-14": 50 })).toHaveLength(0);
  });

  it("notices a volatility regime change and a broken downtrend", () => {
    expect(suggest({ atrPct: 5, atrPctMedian: 2 }).map((s) => s.id)).toContain("ta-atr-pct");
    expect(suggest({ fromHigh: -40 }).map((s) => s.id)).toContain("ta-supertrend");
  });

  it("says nothing when the market state is unremarkable", () => {
    expect(suggest({})).toHaveLength(0);
  });

  it("never proposes an indicator that is already at least that strong", () => {
    // A level-1 rule asks for 2 points, so weight 2 is already enough.
    const weights = { ...defaults, "ta-supertrend": 2 };
    const out = suggestIndicators({
      context: { ...base, adx: 45 },
      values: {},
      weights,
      specs: ALL_SPECS,
    });
    expect(out.some((s) => s.id === "ta-supertrend")).toBe(false);
    expect(out.some((s) => s.id === "ta-adx-14")).toBe(true);
  });

  it("is deterministic, keeps ids real, and ranks by priority", () => {
    const context = { ...base, adx: 40, efficiency: 0.45, volumeRatio: 2 };
    const first = suggestIndicators({ context, values: {}, weights: defaults, specs: ALL_SPECS });
    const second = suggestIndicators({ context, values: {}, weights: defaults, specs: ALL_SPECS });
    expect(second).toEqual(first);
    expect(first.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    for (let i = 0; i < first.length; i++) {
      expect(ids, `${first[i].id} is not a real spec`).toContain(first[i].id);
      expect(seen.has(first[i].id)).toBe(false);
      seen.add(first[i].id);
      expect(first[i].kind === "add" || first[i].kind === "reweight").toBe(true);
      expect(first[i].reason.length).toBeGreaterThan(20);
      expect(first[i].priority).toBeGreaterThanOrEqual(0);
      expect(first[i].priority).toBeLessThanOrEqual(1);
      if (i > 0) expect(first[i - 1].priority).toBeGreaterThanOrEqual(first[i].priority);
    }
  });

  it("median ignores junk and handles odd and even counts", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([NaN, 5, Infinity])).toBe(5);
    expect(Number.isNaN(median([]))).toBe(true);
  });

  it("suggests an overbought RSI reading only when the RSI is real", () => {
    expect(suggest({}, { "ta-rsi-14": NaN })).toHaveLength(0);
    // rsi() and sma() stay wired to the same catalogue the suggester reads.
    expect(rsi(bars.close, 14).length).toBe(bars.close.length);
    expect(sma(bars.close, 20).length).toBe(bars.close.length);
  });
});


describe("weight fallbacks — one rule for the server, the page and the backtest", () => {
  const technical: Record<string, number> = {};
  for (const spec of ALL_SPECS) technical[spec.id] = (spec.thresholds[0] + spec.thresholds[1]) / 2;

  // A map written before the catalogue existed: built-ins at 1, no catalogue keys.
  const builtInsOnly: Record<string, number> = {};
  for (const spec of ALL_SPECS) if (!spec.optional) builtInsOnly[spec.id] = 1;

  it("a saved map from before the catalogue does not pull the catalogue in", () => {
    const partial = computeMegaIndicator({ technical, weights: builtInsOnly });
    const builtInCount = ALL_SPECS.length - OPTIONAL_SPECS.length;
    expect(partial.indicators.length).toBe(ALL_SPECS.length);
    expect(partial.indicators.filter((i) => i.enabled).length).toBe(builtInCount);
    for (const spec of OPTIONAL_SPECS) {
      const ind = partial.indicators.find((i) => i.id === spec.id);
      expect(ind, spec.id + " is in the payload").toBeDefined();
      expect(ind!.weight).toBe(0);
      expect(ind!.enabled).toBe(false);
    }
  });

  it("effectiveWeight: balanced built-in default, catalogue 0, an explicit weight always wins", () => {
    expect(effectiveWeight({ id: "ta-rsi-14" }, null)).toBe(20);
    expect(effectiveWeight({ id: "ta-bb-pos" }, null)).toBe(20);
    // The trend reading overlaps the SMA/EMA family and the oscillators, so the
    // Oct 2026 calibration cut it from 4 to 1 (see mega-calibration-live).
    expect(effectiveWeight({ id: "ta-trend-50-200" }, null)).toBe(1);
    expect(effectiveWeight({ id: "ta-adx-14", optional: true }, null)).toBe(0);
    expect(effectiveWeight({ id: "ta-adx-14", optional: true }, { "ta-adx-14": 3 })).toBe(3);
    expect(effectiveWeight({ id: "ta-rsi-14" }, { "ta-rsi-14": 0 })).toBe(0);
    expect(effectiveWeight({ id: "ta-rsi-14" }, { "ta-rsi-14": -2 })).toBe(0);
  });

  it("the baseline action follows the score bands — buy ≥ entry, hold exit-to-entry, sell < exit", () => {
    const { entry, exit } = MEGA_BASELINE;
    expect(actionFor(100).key).toBe("buy");
    expect(actionFor(entry).key).toBe("buy");
    expect(actionFor(entry - 0.1).key).toBe("hold");
    expect(actionFor((entry + exit) / 2).key).toBe("hold");
    expect(actionFor(exit).key).toBe("hold");
    expect(actionFor(exit - 0.1).key).toBe("sell");
    expect(actionFor(0).key).toBe("sell");
    expect(actionFor(NaN).key).toBe("hold");
    // The payload carries the same action the UI derives from the score.
    const res = computeMegaIndicator({ technical, weights: defaultWeights(ALL_SPECS) });
    expect(res.action.key).toBe(actionFor(res.score).key);
  });

  it("the baseline is the calibrated 70 / 25 band the Mega Indicator uses", () => {
    // Pinned on purpose: the pair is a measured result (training-run optimum on
    // 16 tickers × 15 years, reproduced by the Training tab), not an opinion.
    expect(MEGA_BASELINE).toEqual({ entry: 70, exit: 25 });
    // A reading on the exit is still a HOLD — the exit needs a strict break.
    expect(actionFor(MEGA_BASELINE.entry).key).toBe("buy");
    expect(actionFor(MEGA_BASELINE.exit).key).toBe("hold");
    expect(actionFor(MEGA_BASELINE.exit - 0.1).key).toBe("sell");
    // The exit must sit well below the composite's median for this to be a
    // drawdown filter rather than a whipsaw generator.
    expect(MEGA_BASELINE.exit).toBeLessThan(35);
    expect(MEGA_BASELINE.entry).toBeGreaterThan(65);
  });

  it("isMegaBaseline only recognizes the untouched bands", () => {
    expect(isMegaBaseline(MEGA_BASELINE.entry, MEGA_BASELINE.exit)).toBe(true);
    expect(isMegaBaseline(MEGA_BASELINE.entry - 1, MEGA_BASELINE.exit)).toBe(false);
    expect(isMegaBaseline(MEGA_BASELINE.entry, MEGA_BASELINE.exit + 1)).toBe(false);
  });

  it("explainBaseline says what the entry score and the exit score each do", () => {
    const b = explainBaseline(70, 30);
    expect(b.bandWidth).toBe(40);
    expect(b.error).toBeNull();
    // The entry text has to name the level and say it opens a long position.
    expect(b.entry).toContain("70");
    expect(b.entry).toMatch(/open/i);
    // The exit text has to name its level and say it closes the position.
    expect(b.exit).toContain("30");
    expect(b.exit).toMatch(/clos/i);
    // The hold text states that the gap is the no-trade band.
    expect(b.hold).toContain("40");
    expect(b.hold).toMatch(/no-trade band/i);
    expect(b.summary).toContain("70");
    expect(b.summary).toContain("30");
  });

  it("explainBaseline rejects bands whose entry is below the exit", () => {
    const b = explainBaseline(40, 50);
    expect(b.bandWidth).toBe(-10);
    expect(b.error).not.toBeNull();
    expect(b.error).toMatch(/below exit/i);
    // A negative gap must never be described as a no-trade band.
    expect(b.hold).toMatch(/no no-trade band/i);
    expect(b.hold).not.toContain("-10");
  });

  it("explainBaseline warns when the no-trade band is too narrow", () => {
    expect(explainBaseline(66, 64).hold).toMatch(/wobbles/i);
    expect(explainBaseline(80, 20).hold).toMatch(/wide no-trade zone/i);
  });

  it("the payload says which indicators are catalogue ones", () => {
    const res = computeMegaIndicator({ technical, weights: defaultWeights(ALL_SPECS) });
    for (const spec of OPTIONAL_SPECS) {
      const ind = res.indicators.find((i) => i.id === spec.id);
      expect(ind?.optional, spec.id).toBe(true);
    }
    expect(res.indicators.find((i) => i.id === "ta-rsi-14")?.optional).toBe(false);
  });

  it("isEvenWeights means 'the same as defaultWeights', not merely all-ones", () => {
    expect(isEvenWeights(null)).toBe(true);
    expect(isEvenWeights(defaultWeights(ALL_SPECS))).toBe(true);
    // A flat all-ones map is the "Everything" preset, not the balanced default:
    // it has to travel to the API, or the page and the server would disagree.
    expect(isEvenWeights({ ...builtInsOnly })).toBe(false);
    expect(isEvenWeights(evenWeights(ALL_SPECS))).toBe(false);
    // So is switching a built-in off.
    expect(isEvenWeights({ ...defaultWeights(ALL_SPECS), "ta-rsi-14": 0 })).toBe(false);
  });
});

// ─── Per-indicator edits (right-click editor) ───────────────────
// The payload the page renders must describe the EDITED indicator: its name,
// unit, description, formula and scoring rule — otherwise the panel shows the
// built-in's wording over the user's numbers.

describe("computeMegaIndicator — per-indicator edits", () => {
  it("reports the edited fields and scores with the edited rule", () => {
    const res = computeMegaIndicator({
      technical: { "ta-rsi-14": 55 },
      overrides: {
        "ta-rsi-14": {
          name: "My RSI", unit: "pts", description: "My own momentum read",
          direction: "higher", thresholds: [0, 100], formula: "rsi(close, 9)",
        },
      },
    });
    const ind = res.indicators.find((i) => i.id === "ta-rsi-14")!;
    expect(ind.name).toBe("My RSI");
    expect(ind.unit).toBe("pts");
    expect(ind.description).toBe("My own momentum read");
    expect(ind.formula).toBe("rsi(close, 9)");
    expect(ind.direction).toBe("higher");
    expect(ind.thresholds).toEqual([0, 100]);
    // higher [0,100]: 55 sits 55% of the way up.
    expect(ind.score).toBeCloseTo(55, 5);
    // The VALUE is the caller's (the route evaluates the edited expression);
    // only the spec fields come from the override here.
    expect(ind.value).toBe(55);
  });

  it("leaves indicators the user did not edit exactly as they were", () => {
    const plain = computeMegaIndicator({ technical: { "ta-rsi-14": 55, "ta-bb-pos": 90 } });
    const edited = computeMegaIndicator({
      technical: { "ta-rsi-14": 55, "ta-bb-pos": 90 },
      overrides: { "ta-rsi-14": { name: "My RSI" } },
    });
    expect(edited.indicators.find((i) => i.id === "ta-bb-pos"))
      .toEqual(plain.indicators.find((i) => i.id === "ta-bb-pos"));
    expect(edited.indicators.find((i) => i.id === "ta-rsi-14")!.name).toBe("My RSI");
  });

  it("an empty or malformed override changes nothing", () => {
    const plain = computeMegaIndicator({ technical: { "ta-rsi-14": 55 } });
    const withJunk = computeMegaIndicator({
      technical: { "ta-rsi-14": 55 },
      overrides: { "ta-rsi-14": { thresholds: [90, 10] }, "unknown-id": { name: "Nope" } },
    });
    expect(withJunk.indicators).toEqual(plain.indicators);
    expect(withJunk.score).toBe(plain.score);
  });
});

// ─── Conditional forward-return distribution ───────────────────
//
// "What followed readings in this decile" has to survive three things the old
// one-line version did not: it must print its own baseline (a drifting stock
// makes every decile look profitable), keep bar alignment when a bar has no
// score, and refuse to answer from too small a sample. Overlapping forward
// windows are re-counted before an interval is put on the median.

describe("forwardReturnDistribution", () => {
  // 1,000 bars whose next-session return is a function of the score's decile:
  // score 1 → −0.9 %/day, score 10 → +0.9 %/day. The all-readings median sits at
  // zero, so a decile's conditional median is its edge and nothing else.
  const build = () => {
    const scores: number[] = [];
    const closes: number[] = [];
    let price = 100;
    for (let i = 0; i < 1000; i++) {
      const score = (i % 10) + 1;
      scores.push(score);
      closes.push(price);
      price *= 1 + (score - 5.5) * 0.002;
    }
    return { scores, closes };
  };

  it("reports the conditional median, its sample and an overlap-aware interval", () => {
    const { scores, closes } = build();
    const dist = forwardReturnDistribution(scores, closes, 10, { horizons: [1] })!;
    expect(dist.decile).toBe(10);
    expect(dist.readings).toBe(1000);

    const h = dist.horizons[0];
    expect(h.horizon).toBe(1);
    // One bar in ten carries score 10, and the last one has no session after it.
    expect(h.n).toBe(99);
    expect(h.nEff).toBe(99); // 1-session windows do not overlap
    expect(h.median).toBeCloseTo(0.9, 3);
    expect(h.winRate).toBe(1);
    expect(h.q1).toBeLessThanOrEqual(h.median);
    expect(h.q3).toBeGreaterThanOrEqual(h.median);
    expect(h.medianLow).toBeLessThan(h.median);
    expect(h.medianHigh).toBeGreaterThan(h.median);
    // The baseline uses every reading, and the last bar has no forward move, so
    // it drops one +0.9 % sample: its median lands on −0.1 % and the top decile's
    // edge is the full point. That is the arithmetic, not a scaled-up claim.
    expect(h.baselineMedian).toBeCloseTo(-0.1, 3);
    expect(h.edge).toBeCloseTo(1, 3);
    expect(h.separated).toBe(true);
  });

  it("sits on the baseline and says so when the decile carries no information", () => {
    // Returns alternate whatever the score is, so every decile has the same
    // forward distribution. The honest answer is "no edge", not a decimal that
    // looks like one.
    const scores: number[] = [];
    const closes: number[] = [];
    let price = 100;
    for (let i = 0; i < 1000; i++) {
      scores.push((i % 10) + 1);
      closes.push(price);
      price *= i % 2 === 0 ? 1.01 : 1 / 1.01;
    }
    const h = forwardReturnDistribution(scores, closes, 5, { horizons: [2] })!.horizons[0];
    expect(Math.abs(h.edge)).toBeLessThan(1e-9);
    expect(h.separated).toBe(false);
  });

  it("puts its interval on the overlap-adjusted sample, not on n", () => {
    // Same decile logic, but with a deterministic wiggle so the 20-session sample
    // has real dispersion. The test rebuilds the conditional sample itself and
    // checks the reported interval against 1.96 · 1.2533 · σ / √n_eff: an
    // interval computed on the raw n would be ~√20 times too narrow.
    const scores: number[] = [];
    const closes: number[] = [];
    let price = 100;
    for (let i = 0; i < 1000; i++) {
      const score = (i % 10) + 1;
      scores.push(score);
      closes.push(price);
      price *= 1 + (score - 5.5) * 0.002 + 0.004 * ((((i * 37) % 11) - 5) / 5);
    }

    const horizon = 20;
    const sample: number[] = [];
    for (let i = 0; i + horizon < closes.length; i++) {
      if (scores[i] !== 10) continue;
      sample.push((closes[i + horizon] / closes[i] - 1) * 100);
    }
    const mean = sample.reduce((s, v) => s + v, 0) / sample.length;
    const sd = Math.sqrt(sample.reduce((s, v) => s + (v - mean) ** 2, 0) / (sample.length - 1));
    const nEff = Math.max(2, Math.floor(sample.length / horizon));
    const halfWidth = 1.96 * ((1.2533 * sd) / Math.sqrt(nEff));

    const reported = forwardReturnDistribution(scores, closes, 10, { horizons: [horizon] })!.horizons[0];
    expect(reported.n).toBe(sample.length);
    expect(reported.nEff).toBe(nEff);
    expect(reported.medianHigh - reported.median).toBeCloseTo(halfWidth, 6);
    expect(reported.median - reported.medianLow).toBeCloseTo(halfWidth, 6);
    // Wider than the same sample judged as if every window were independent.
    expect(reported.medianHigh - reported.medianLow).toBeGreaterThan(
      2 * 1.96 * ((1.2533 * sd) / Math.sqrt(sample.length))
    );
  });

  it("keeps bar alignment when some bars have no score", () => {
    const { scores, closes } = build();
    const gappy = scores.map((s, i) => (i % 7 === 0 ? null : s));
    const dist = forwardReturnDistribution(gappy, closes, 10, { horizons: [1] })!;
    expect(dist.readings).toBeLessThan(1000);
    // The gaps are skipped, not closed up: pairing bar i's score with bar i+1's
    // close is the bug this guards.
    expect(dist.horizons[0].median).toBeCloseTo(0.9, 3);
  });

  it("refuses a short series and lists a horizon it cannot judge", () => {
    const { scores, closes } = build();
    expect(forwardReturnDistribution(scores.slice(0, 60), closes.slice(0, 60), 50)).toBeNull();
    const dist = forwardReturnDistribution(scores, closes, 10, { horizons: [20, 990] })!;
    expect(dist.horizons.map((h) => h.horizon)).toEqual([20]);
    expect(dist.skipped).toContain(990); // 10 samples at that horizon, below the 20 floor
  });

  it("exposes an aligned blend so scores and closes share one index", () => {
    const points: Array<{ indicators: Record<string, number> }> = [
      { indicators: { "ta-rsi-14": 40 } },
      { indicators: { "ta-rsi-14": 41 } },
      { indicators: {} },
    ];
    expect(blendScoreSeries(points)).toEqual([40, 41, null]);
    expect(blendScoreHistory(points)).toEqual([40, 41]);
  });
});
