/**
 * Portfolio rotation — the only form of the Mega Score that has measured an
 * edge. A single name's absolute score says nothing about its next month
 * (measured IC −0.011 over 10 years of live bars), so using it to time one
 * ticker against buy & hold loses. Its *rank across a universe* does carry
 * information, and so does plain momentum; the blend of the two beat
 * equal-weight buy & hold on that same live run.
 *
 * The rule, per the measurement in `tests/rotation.test.ts` and the live run
 * recorded in the README's backtest section:
 *
 *   every month, rank the universe by 12-month momentum and Mega Score, hold the
 *   top N that are still above their 200-day average, sell whatever leaves.
 *
 * Everything here is causal: the signal for a month is read from the previous
 * session's close and the return starts on the next session.
 */

import { sma } from "./ta";

export interface RotationSeriesInput {
  symbol: string;
  dates: string[];
  close: number[];
  /** Mega Score per bar, aligned to `dates`. NaN/null = not scored yet. */
  score: Array<number | null>;
}

export interface RotationConfig {
  /** How many names the portfolio holds. */
  topN: number;
  /** Momentum lookback in sessions (252 = 12 months). */
  lookback: number;
  /** 0.5 = half momentum, half Mega Score rank. 1 = momentum only. */
  momentumWeight: number;
  /** Round-trip cost per unit of turnover, in basis points. */
  costBps: number;
  /** Only hold names trading above their 200-day average. */
  trendFilter: boolean;
  /** Bars a symbol needs before it may be ranked. */
  minBars: number;
  /**
   * Point-in-time universe: the symbols that were actually in the index on a
   * date. Without it a backtest ranks today's members through their whole
   * history, which quietly keeps the names that survived (and were often picked
   * because they had run up) — the survivor bias this parameter removes.
   * `null` = no membership known for that date, which keeps every symbol.
   */
  membership?: (date: string) => string[] | null;
  /**
   * Equity-curve drawdown stop, in percent (0 = off). When the rule's own equity
   * sits this far under its peak it sells everything and holds cash until the
   * equal-weight benchmark is back above its own 200-day average — the control
   * that is meant to make the worst loss smaller than buy & hold's.
   */
  drawdownStopPct: number;
  /**
   * How much of the book stays invested while the equal-weight benchmark is
   * below its own 200-day average: 1 = ignore the regime, 0 = cash, 0.5 = half.
   * This is the control that reliably cuts the worst loss — the equity-curve stop
   * above whipsaws (measured: a 10 % stop made the max drawdown *worse*).
   */
  regimeExposure: number;
}

export interface RotationHoldingChange {
  date: string;
  held: string[];
  bought: string[];
  sold: string[];
  /** Rank score of each held name (0-1 blend), for the UI. */
  scores: Record<string, number>;
}

export interface RotationMetrics {
  totalPct: number;
  cagrPct: number;
  sharpe: number;
  maxDrawdownPct: number;
  /** How many times the drawdown stop sent the book to cash. */
  drawdownStops: number;
  benchmarkTotalPct: number;
  benchmarkCagrPct: number;
  benchmarkMaxDrawdownPct: number;
  /** Share of sessions with a position (0-1). */
  exposure: number;
  rebalances: number;
  avgHoldings: number;
}

export interface RotationResult {
  start: string;
  end: string;
  symbols: string[];
  curve: Array<{ date: string; equity: number; benchmark: number }>;
  changes: RotationHoldingChange[];
  current: string[];
  metrics: RotationMetrics;
  config: RotationConfig;
}

/** One symbol's standing in the rule on the day asked for. */
export interface RotationSignalRow {
  symbol: string;
  momentumPct: number | null;
  score: number | null;
  aboveTrend: boolean | null;
  /** 1-based position in the blend, among the names that qualify. */
  rank: number | null;
  of: number;
  /** Top N and above its 200-day average: the rule would own it. */
  qualifies: boolean;
}

/**
 * What the rotation would do today. Pure and causal: it reads each symbol's last
 * bar on or before `asOf`, which is why it can be shown next to live holdings
 * without the dashboard inventing a signal it cannot backtest.
 */
export function rotationSnapshot(
  series: RotationSeriesInput[],
  config: Partial<RotationConfig> = {},
  asOf?: string
): { asOf: string; topN: string[]; rows: RotationSignalRow[]; eligible: number } {
  const cfg: RotationConfig = { ...DEFAULT_ROTATION, ...config };
  const usable = series.filter((s) => s.close.length > 0 && s.dates.length === s.close.length);
  if (usable.length === 0) throw new Error("No price history to score.");
  const cut = asOf ?? usable.map((s) => s.dates[s.dates.length - 1]).sort().pop()!;

  const scored = usable.map((s) => {
    let j = -1;
    for (let i = s.dates.length - 1; i >= 0; i--) { if (s.dates[i] <= cut) { j = i; break; } }
    const trend = sma(s.close, 200);
    const mom = j - cfg.lookback >= 0 ? s.close[j] / s.close[j - cfg.lookback] - 1 : NaN;
    return {
      symbol: s.symbol,
      index: j,
      mom,
      score: j >= 0 ? safe(s.score[j]) : NaN,
      aboveTrend: j >= 0 && trend[j] > 0 ? s.close[j] > trend[j] : null,
      bars: j + 1,
    };
  });

  const ready = scored.filter((r) => r.index >= cfg.minBars && Number.isFinite(r.mom));
  const eligible = ready.filter((r) => !cfg.trendFilter || r.aboveTrend === true);
  const momRank = ranks(eligible.map((r) => r.mom));
  const scoreRank = ranks(eligible.map((r) => r.score));
  const blended = eligible.map((r, k) => {
    const m = momRank[k] ?? 0;
    const sc = scoreRank[k];
    return { symbol: r.symbol, value: sc === null ? m : cfg.momentumWeight * m + (1 - cfg.momentumWeight) * sc };
  }).sort((a, b) => b.value - a.value);
  const rankOf = new Map(blended.map((r, i) => [r.symbol, i + 1]));
  const take = Math.max(1, Math.min(cfg.topN, Math.max(1, blended.length)));
  const topN = blended.slice(0, take).map((r) => r.symbol);

  const rows: RotationSignalRow[] = scored.map((r) => ({
    symbol: r.symbol,
    momentumPct: Number.isFinite(r.mom) ? r.mom * 100 : null,
    score: Number.isFinite(r.score) ? r.score : null,
    aboveTrend: r.aboveTrend,
    rank: rankOf.get(r.symbol) ?? null,
    of: blended.length,
    qualifies: Number.isFinite(r.mom) && (rankOf.get(r.symbol) ?? 999) <= take && (!cfg.trendFilter || r.aboveTrend === true),
  }));

  return { asOf: cut, topN, rows, eligible: blended.length };
}

export const DEFAULT_ROTATION: RotationConfig = {
  topN: 5,
  lookback: 252,
  momentumWeight: 0.5,
  costBps: 2,
  trendFilter: true,
  minBars: 252,
  drawdownStopPct: 0,
  regimeExposure: 1,
};

const safe = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);

/** Percentile rank of each finite value inside the group (0 = lowest). */
function ranks(values: number[]): Array<number | null> {
  const idx = values.map((v, i) => ({ v, i })).filter((x) => Number.isFinite(x.v)).sort((a, b) => a.v - b.v);
  const out = new Array<number | null>(values.length).fill(null);
  if (idx.length === 0) return out;
  if (idx.length === 1) { out[idx[0].i] = 1; return out; }
  idx.forEach((x, k) => { out[x.i] = k / (idx.length - 1); });
  return out;
}

function stats(equity: number[], benchmark: number[]) {
  const n = equity.length;
  const years = Math.max(1 / 12, n / 252);
  const rets: number[] = [];
  for (let i = 1; i < n; i++) rets.push(equity[i] / equity[i - 1] - 1);
  const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length));
  const drawdown = (series: number[]) => {
    let peak = series[0];
    let dd = 0;
    for (const v of series) { peak = Math.max(peak, v); dd = Math.min(dd, v / peak - 1); }
    return dd * 100;
  };
  return {
    totalPct: (equity[n - 1] / equity[0] - 1) * 100,
    cagrPct: (Math.pow(equity[n - 1] / equity[0], 1 / years) - 1) * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(252) : 0,
    maxDrawdownPct: drawdown(equity),
    benchmarkTotalPct: (benchmark[n - 1] / benchmark[0] - 1) * 100,
    benchmarkCagrPct: (Math.pow(benchmark[n - 1] / benchmark[0], 1 / years) - 1) * 100,
    benchmarkMaxDrawdownPct: drawdown(benchmark),
    years,
  };
}

/**
 * Runs the rotation on aligned history. Every symbol keeps its own calendar
 * (holidays differ); a missing session simply contributes no return, which is
 * the same treatment the benchmark gets.
 */
export function runRotation(
  series: RotationSeriesInput[],
  config: Partial<RotationConfig> = {}
): RotationResult {
  const cfg: RotationConfig = { ...DEFAULT_ROTATION, ...config };
  const usable = series.filter((s) => s.close.length > 0 && s.dates.length === s.close.length);
  if (usable.length < 2) throw new Error("A rotation needs at least two symbols with price history.");

  const bySymbol = usable.map((s) => ({
    symbol: s.symbol,
    index: new Map(s.dates.map((d, i) => [d, i])),
    close: s.close,
    score: s.score,
    trend: sma(s.close, 200),
  }));

  const allDates = [...new Set(usable.flatMap((s) => s.dates))].sort();
  // Start when a quarter of the universe has the bars the rule needs — not when
  // the LAST symbol does. One recent IPO used to push a 671-name S&P backtest to
  // a nine-month window; a symbol that is not ready yet is simply not ranked on
  // that date, exactly as it would have been at the time.
  const ready = usable.filter((s) => s.dates.length > cfg.minBars).map((s) => s.dates[cfg.minBars]).sort();
  const firstDate = ready.length > 0 ? ready[Math.min(ready.length - 1, Math.floor(ready.length * 0.25))] : allDates[0];
  const dates = allDates.filter((d) => d >= firstDate);
  if (dates.length < 30) throw new Error("Not enough overlapping history to run a rotation.");

  const momentum = (s: (typeof bySymbol)[number], j: number) => {
    const k = j - cfg.lookback;
    return k >= 0 ? s.close[j] / s.close[k] - 1 : NaN;
  };

  const equity = [1];
  const benchmark = [1];
  const changes: RotationHoldingChange[] = [];
  let held: string[] = [];
  let exposureDays = 0;
  let heldSum = 0;
  let peak = 1;
  let riskOff = false;
  let drawdownStops = 0;
  let scale = 1;
  let scaleSum = 0;
  let scaleDays = 0;

  for (let i = 1; i < dates.length; i++) {
    const prev = dates[i - 1];
    const today = dates[i];
    // Point-in-time universe for this session, when membership is known.
    const members = cfg.membership ? cfg.membership(prev) : null;
    const eligible = members ? bySymbol.filter((s) => members.includes(s.symbol)) : bySymbol;

    // Drawdown control, decided on the previous close so it cannot peek at
    // today's bar.
    if (cfg.drawdownStopPct > 0) {
      if (!riskOff && equity[equity.length - 1] / peak - 1 <= -cfg.drawdownStopPct / 100) {
        riskOff = true;
        drawdownStops++;
        if (held.length) {
          changes.push({ date: today, held: [], bought: [], sold: [...held], scores: {} });
          // One side of cost: everything is sold.
          equity[equity.length - 1] *= 1 - cfg.costBps / 10_000;
          held = [];
        }
      } else if (riskOff && benchmark.length > 200) {
        // Back in only once the equal-weight benchmark is above its 200-day
        // average again — the stop is a pause, not an exit from the strategy.
        const window = benchmark.slice(benchmark.length - 200);
        const avg = window.reduce((a, b) => a + b, 0) / window.length;
        if (benchmark[benchmark.length - 1] > avg) {
          riskOff = false;
          // The stop measures loss from the high that was live when it fired.
          // Without resetting the peak here, the old high re-triggers the stop
          // on the first bad day for the rest of the sample (it fired 593 times
          // over seven years before this line existed).
          peak = equity[equity.length - 1];
        }
      }
    }

    // Rebalance when the previous session closed its month.
    if (!riskOff && prev.slice(0, 7) !== today.slice(0, 7)) {
      // A thin point-in-time universe is not padded: it ranks what it has.
      const rows = eligible.map((s) => {
        const j = s.index.get(prev);
        if (j === undefined || j < cfg.minBars) return null;
        const mom = momentum(s, j);
        if (!Number.isFinite(mom)) return null;
        if (cfg.trendFilter && !(s.trend[j] > 0 && s.close[j] > s.trend[j])) return null;
        return { symbol: s.symbol, mom, score: safe(s.score[j]) };
      }).filter((r): r is { symbol: string; mom: number; score: number } => r !== null);
      if (rows.length === 0) {
        // Nothing qualifies: hold cash, but keep the previous names as "sold".
        if (held.length) {
          changes.push({ date: today, held: [], bought: [], sold: [...held], scores: {} });
          const turnover = 1;
          equity[equity.length - 1] *= 1 - (turnover * cfg.costBps) / 10_000;
          held = [];
        }
      } else {
        const momRank = ranks(rows.map((r) => r.mom));
        const scoreRank = ranks(rows.map((r) => r.score));
        const blended = rows.map((r, k) => {
          const m = momRank[k] ?? 0;
          const sc = scoreRank[k];
          return {
            symbol: r.symbol,
            value: sc === null ? m : cfg.momentumWeight * m + (1 - cfg.momentumWeight) * sc,
          };
        }).sort((a, b) => b.value - a.value);
        const next = blended.slice(0, Math.max(1, Math.min(cfg.topN, blended.length)));
        const nextSymbols = next.map((r) => r.symbol);
        const bought = nextSymbols.filter((s) => !held.includes(s));
        const sold = held.filter((s) => !nextSymbols.includes(s));
        const turnover = (bought.length + sold.length) / Math.max(1, Math.max(held.length, nextSymbols.length));
        equity[equity.length - 1] *= 1 - (Math.min(2, turnover) * cfg.costBps) / 10_000;
        changes.push({
          date: today,
          held: nextSymbols,
          bought,
          sold,
          scores: Object.fromEntries(next.map((r) => [r.symbol, r.value])),
        });
        held = nextSymbols;
      }
    }

    // Regime control: scale the whole book down while the benchmark is under
    // its 200-day average, and charge the trade for changing gear.
    if (cfg.regimeExposure < 1 && benchmark.length >= 200) {
      const window = benchmark.slice(benchmark.length - 200);
      const avg = window.reduce((a, b) => a + b, 0) / window.length;
      const target = riskOff ? 0 : benchmark[benchmark.length - 1] < avg ? cfg.regimeExposure : 1;
      if (Math.abs(target - scale) > 1e-9) {
        equity[equity.length - 1] *= 1 - (Math.abs(target - scale) * cfg.costBps) / 10_000;
        scale = target;
      }
    }
    scaleSum += riskOff ? 0 : scale;
    scaleDays++;

    let sum = 0;
    let count = 0;
    for (const symbol of held) {
      const s = bySymbol.find((x) => x.symbol === symbol)!;
      const a = s.index.get(prev);
      const b = s.index.get(today);
      if (a !== undefined && b !== undefined) { sum += s.close[b] / s.close[a] - 1; count++; }
    }
    equity.push(equity[equity.length - 1] * (1 + (count ? (sum / count) * scale : 0)));

    let bSum = 0;
    let bCount = 0;
    for (const s of eligible) {
      const a = s.index.get(prev);
      const b = s.index.get(today);
      if (a !== undefined && b !== undefined) { bSum += s.close[b] / s.close[a] - 1; bCount++; }
    }
    benchmark.push(benchmark[benchmark.length - 1] * (1 + (bCount ? bSum / bCount : 0)));
    peak = Math.max(peak, equity[equity.length - 1]);

    if (held.length) { exposureDays++; heldSum += held.length; }
  }

  const s = stats(equity, benchmark);
  return {
    start: dates[0],
    end: dates[dates.length - 1],
    symbols: usable.map((x) => x.symbol),
    curve: dates.map((date, i) => ({ date, equity: equity[i], benchmark: benchmark[i] })),
    changes,
    current: held,
    metrics: {
      totalPct: s.totalPct,
      cagrPct: s.cagrPct,
      sharpe: s.sharpe,
      maxDrawdownPct: s.maxDrawdownPct,
      drawdownStops,
      benchmarkTotalPct: s.benchmarkTotalPct,
      benchmarkCagrPct: s.benchmarkCagrPct,
      benchmarkMaxDrawdownPct: s.benchmarkMaxDrawdownPct,
      exposure: scaleDays > 0 ? scaleSum / scaleDays : 0,
      rebalances: changes.length,
      avgHoldings: exposureDays ? heldSum / exposureDays : 0,
    },
    config: cfg,
  };
}
