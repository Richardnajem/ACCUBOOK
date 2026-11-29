// ─── Informed flow and liquidity-probe signatures ─────────────────────────
//
// Two questions this module answers from the bars the app already caches, and
// one it explicitly refuses to answer:
//
//   1. "Was somebody positioned before the move?" — a pre-event accumulation /
//      distribution reading. Informative flow shows up in three places at once:
//      volume that is large for the name, price that moves without the market,
//      and participation that is one-sided (up-volume vs down-volume). Each of
//      those is measured against the symbol's OWN history, so a quiet utility
//      and a 4×-volume semiconductor are judged on their own baselines.
//
//   2. "Did the tape look machine-driven today?" — a liquidity-probe signature:
//      a gap that reverts through the previous close, or a long wick that is
//      retraced, on outlier volume. That is the footprint a stop-run, a spoof
//      and an opening-auction imbalance all leave in daily OHLC.
//
//   3. What it does NOT do: identify sniping bots. Sniping is a *latency*
//      phenomenon — an order placed inside the spread ahead of resting interest
//      in microseconds. Daily bars aggregate ~6.5 hours into four prices; any
//      claim about who acted first inside that window is unfalsifiable from
//      them. `FLOW_DATA_NEEDED` states what would actually be required, and
//      every probe reading carries `scope: "daily-proxy"` so nothing downstream
//      can present it as more than a shape.
//
// Everything here is pure and causal: a reading at bar i uses bars [0..i] only.
// Insufficient history returns null, never a zero dressed up as a measurement.

import type { Bar } from "./market-data";

/** Bars of history a reading needs before it will speak. */
export const MIN_FLOW_HISTORY = 60;
/** Sessions over which drift and participation are measured. */
export const FLOW_WINDOW = 10;
/** Sessions used for the volume baseline (median + MAD). */
export const VOLUME_BASELINE = 60;
/** Sessions used for the excess-return dispersion. */
export const DRIFT_BASELINE = 120;

export type FlowLabel = "quiet" | "watch" | "elevated" | "unusual";

export interface ProbeReading {
  /** What the bar looked like. `null` on the reading means no probe. */
  kind: "gap-fade-up" | "gap-fade-down" | "upper-wick" | "lower-wick";
  /** Signed gap from the previous close, in percent (null for wick probes). */
  gapPct: number | null;
  /** Share of the bar's range taken by the pointing wick, 0..1. */
  wickShare: number;
  /** Robust volume z-score on the day, already reported in `components`. */
  volumeZ: number;
  /** Daily bars can see a shape, never an order — never presented otherwise. */
  scope: "daily-proxy";
}

export interface FlowComponents {
  /** Robust z-score of today's volume vs the trailing median/MAD. */
  volumeZ: number | null;
  /** Today's volume as a multiple of the trailing 60-session median. */
  volumeRatio: number | null;
  /** Market-adjusted 10-session drift, in standard errors (signed). */
  driftT: number | null;
  /** 10-session OBV change per average daily volume, in [-1, 1] (signed). */
  obvSlope: number | null;
  /** Mean close location within the day's range over 10 sessions, 0..1. */
  closeLocation: number | null;
}

export interface FlowReading {
  date: string;
  /** 0-100 attention score. Not a probability, not a signal to trade. */
  score: number | null;
  label: FlowLabel;
  components: FlowComponents;
  probe: ProbeReading | null;
  /** Which side the reading leans to, from the sign of the drift. */
  side: "accumulation" | "distribution" | "flat" | null;
  /** Human-readable statement of what the number is made of. */
  basis: string;
}

export interface FlowOptions {
  /**
   * Market series used to strip beta out of the drift. Aligned on date; when
   * omitted the drift is the symbol's own return and the basis string says so.
   */
  market?: Bar[];
}

/** Text every surface that shows a probe reading must be able to quote. */
export const FLOW_DATA_NEEDED =
  "Detecting actual sniping (an order placed ahead of resting interest) needs " +
  "message-level or quote-level data with exchange timestamps — TAQ, Databento, " +
  "or a full-depth L2 feed — plus the order book at the moment of the trade. " +
  "Daily OHLC bars cannot show who acted first inside a session, so this module " +
  "reports a daily-shape proxy and says so in every reading.";

export const FLOW_DISCLOSURE =
  "Informed-flow and probe readings are shapes in daily bars, not evidence of a " +
  "person or a machine. A large volume day with one-sided participation is also " +
  "what an index rebalance, an ETF flow, an analyst note and a scheduled " +
  "buyback print look like.";

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Saturate a magnitude onto 0..1 between `lo` and `hi`. */
function band(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value) || hi === lo) return 0;
  return clamp01((Math.abs(value) - lo) / (hi - lo));
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function mad(xs: number[], centre: number): number | null {
  if (xs.length === 0) return null;
  return median(xs.map((x) => Math.abs(x - centre)));
}

/** Robust z-score: (x − median) / (1.4826·MAD). Null with no usable spread. */
export function robustZ(history: number[], value: number): number | null {
  const m = median(history);
  if (m === null) return null;
  const d = mad(history, m);
  if (d === null || d <= 0) return null;
  return (value - m) / (1.4826 * d);
}

function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function stdev(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs);
  if (m === null) return null;
  let s = 0;
  for (const x of xs) s += (x - m) ** 2;
  return Math.sqrt(s / (xs.length - 1));
}

function labelFor(score: number | null): FlowLabel {
  if (score === null) return "quiet";
  if (score >= 75) return "unusual";
  if (score >= 55) return "elevated";
  if (score >= 35) return "watch";
  return "quiet";
}

/** Excess return of bar i over bar i−1, with the market removed when supplied. */
function excessReturns(bars: Bar[], market: Map<string, number> | null): (number | null)[] {
  const out: (number | null)[] = [null];
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1];
    const curr = bars[i];
    if (!(prev.close > 0) || !(curr.close > 0)) {
      out.push(null);
      continue;
    }
    let e = curr.close / prev.close - 1;
    if (market) {
      const mp = market.get(prev.date);
      const mc = market.get(curr.date);
      if (mp && mc && mp > 0) e -= mc / mp - 1;
    }
    out.push(e);
  }
  return out;
}

/**
 * One causal reading per bar. `bars` must be oldest → newest and already
 * split-adjusted (the daily cache already is).
 */
export function informedFlowSeries(bars: Bar[], options: FlowOptions = {}): FlowReading[] {
  const market = options.market
    ? new Map(options.market.map((b) => [b.date, b.close] as [string, number]))
    : null;
  const excess = excessReturns(bars, market);
  const out: FlowReading[] = [];

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const windowStart = i - FLOW_WINDOW;

    if (i < MIN_FLOW_HISTORY || windowStart < 1) {
      out.push({
        date: bar.date,
        score: null,
        label: "quiet",
        components: {
          volumeZ: null,
          volumeRatio: null,
          driftT: null,
          obvSlope: null,
          closeLocation: null,
        },
        probe: null,
        side: null,
        basis: `Needs ${MIN_FLOW_HISTORY} prior sessions; ${i} available.`,
      });
      continue;
    }

    // ── Volume: robust z against the trailing 60 sessions, excluding today ──
    const volHist = bars.slice(i - VOLUME_BASELINE, i).map((b) => b.volume);
    const volumeZ = robustZ(volHist, bar.volume);
    const volMedian = median(volHist);
    const volumeRatio = volMedian && volMedian > 0 ? bar.volume / volMedian : null;

    // ── Drift: 10-session excess return in standard errors ──
    const win = excess.slice(windowStart, i + 1).filter((x): x is number => x !== null);
    const driftMean = win.length >= Math.min(FLOW_WINDOW - 2, 3) ? mean(win) : null;
    const dispHist = excess
      .slice(Math.max(1, i - DRIFT_BASELINE + 1), i + 1)
      .filter((x): x is number => x !== null);
    const disp = stdev(dispHist);
    const driftT =
      driftMean !== null && disp !== null && disp > 0
        ? (driftMean * Math.sqrt(win.length)) / disp
        : null;

    // ── Participation: OBV change per average volume over the window ──
    let obvDelta = 0;
    for (let j = windowStart + 1; j <= i; j++) {
      const dir = Math.sign(bars[j].close - bars[j - 1].close);
      obvDelta += dir * bars[j].volume;
    }
    const avgVol = mean(bars.slice(windowStart + 1, i + 1).map((b) => b.volume));
    const obvSlope = avgVol && avgVol > 0 ? obvDelta / (FLOW_WINDOW * avgVol) : null;

    // ── Close location: mean of (close − low)/(high − low) over the window ──
    const clvs: number[] = [];
    for (let j = windowStart + 1; j <= i; j++) {
      const b = bars[j];
      const range = b.high - b.low;
      if (range > 0) clvs.push((b.close - b.low) / range);
    }
    const closeLocation = mean(clvs);

    // ── Score: four saturating sub-scores, weighted by what they can show ──
    const volumePart = volumeZ === null ? 0 : band(volumeZ, 1, 4);
    const driftPart = driftT === null ? 0 : band(driftT, 1, 3.5);
    const pressurePart = obvSlope === null ? 0 : band(obvSlope, 0.1, 0.45);
    let agreement = 0;
    if (driftT !== null && obvSlope !== null && closeLocation !== null) {
      const driftDir = Math.sign(driftT);
      const obvDir = Math.sign(obvSlope);
      const clvDir = Math.sign(closeLocation - 0.5);
      if (driftDir !== 0 && driftDir === obvDir) agreement = driftDir === clvDir ? 1 : 0.4;
      else if (driftDir !== 0) agreement = 0.15;
    }
    const scored = volumePart > 0 || driftPart > 0 || pressurePart > 0;
    const score = scored
      ? Math.round(
          100 *
            (0.3 * volumePart + 0.3 * driftPart + 0.25 * pressurePart + 0.15 * agreement)
        )
      : 0;

    // ── Probe: a gap or a wick that reverted, on outlier volume ──
    const prev = bars[i - 1];
    const range = bar.high - bar.low;
    const wickShare = range > 0 ? Math.max(bar.high - bar.close, bar.close - bar.low) / range : 0;
    const upperWick = range > 0 ? (bar.high - Math.max(bar.open, bar.close)) / range : 0;
    const lowerWick = range > 0 ? (Math.min(bar.open, bar.close) - bar.low) / range : 0;
    const gapPct = prev.close > 0 ? (bar.open / prev.close - 1) * 100 : null;

    let probe: ProbeReading | null = null;
    const loud = volumeZ !== null && volumeZ >= 2;
    if (gapPct !== null && Math.abs(gapPct) >= 1.5 && loud) {
      if (gapPct > 0 && bar.close <= prev.close) {
        probe = { kind: "gap-fade-up", gapPct, wickShare, volumeZ: volumeZ!, scope: "daily-proxy" };
      } else if (gapPct < 0 && bar.close >= prev.close) {
        probe = { kind: "gap-fade-down", gapPct, wickShare, volumeZ: volumeZ!, scope: "daily-proxy" };
      }
    }
    if (!probe && loud && upperWick >= 0.5 && bar.close < prev.close) {
      probe = { kind: "upper-wick", gapPct, wickShare, volumeZ: volumeZ!, scope: "daily-proxy" };
    }
    if (!probe && loud && lowerWick >= 0.5 && bar.close > prev.close) {
      probe = { kind: "lower-wick", gapPct, wickShare, volumeZ: volumeZ!, scope: "daily-proxy" };
    }

    const side =
      driftT === null
        ? null
        : driftT > 0.5
          ? "accumulation"
          : driftT < -0.5
            ? "distribution"
            : "flat";

    const bits: string[] = [];
    bits.push(
      volumeZ === null
        ? "volume baseline flat"
        : volumeRatio === null
          ? `volume ${volumeZ.toFixed(1)}σ`
          : `volume ${volumeRatio.toFixed(1)}× median (${volumeZ.toFixed(1)}σ)`
    );
    bits.push(
      driftT === null
        ? "drift n/a"
        : `drift ${driftT.toFixed(1)}σ ${market ? "vs market" : "own"}` +
            ` over ${win.length} sessions`
    );
    if (obvSlope !== null) bits.push(`participation ${obvSlope >= 0 ? "+" : ""}${obvSlope.toFixed(2)}`);
    if (closeLocation !== null) bits.push(`closes at ${(closeLocation * 100).toFixed(0)}% of range`);
    if (probe) bits.push(`${probe.kind} on ${probe.volumeZ.toFixed(1)}σ volume`);

    out.push({
      date: bar.date,
      score,
      label: labelFor(score),
      components: { volumeZ, volumeRatio, driftT, obvSlope, closeLocation },
      probe,
      side,
      basis: bits.join(" · "),
    });
  }

  return out;
}

/** The last reading of a series, or null for an empty series. */
export function latestFlowReading(bars: Bar[], options: FlowOptions = {}): FlowReading | null {
  const series = informedFlowSeries(bars, options);
  return series.length ? series[series.length - 1] : null;
}

/** Readings that fired a probe, newest first — what a watchlist screen lists. */
export function probeEvents(bars: Bar[], options: FlowOptions = {}): FlowReading[] {
  return informedFlowSeries(bars, options)
    .filter((r) => r.probe !== null)
    .reverse();
}
