import { NextRequest, NextResponse } from 'next/server';
import * as XLSX from 'xlsx';
import { runStockBacktest, runStockBacktestDetailed, runStrategyComparison, runStrategyOptimization, runWalkForwardOptimization, BacktestConfig } from '@/lib/backtest-engine';
import { buildBacktestWorkbook, backtestFileName } from '@/lib/backtest-export';
import { STRATEGIES, defaultParams } from '@/lib/strategies';
import { BAR_INTERVALS, type BarInterval } from '@/lib/bar-resample';
import { getDailyBars, listCachedSymbols } from '@/lib/market-data';
import { sma } from '@/lib/ta';
import { runRotation, rotationSnapshot, type RotationSeriesInput } from '@/lib/rotation';
import { computeMegaScoreSeries, snapshotMegaScore } from '@/lib/mega-score';
import type { IndicatorOverrideMap, WeightMap } from '@/lib/mega-indicator';
import { sanitizeOverrides } from '@/lib/mega-overrides';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Sanitize the client's Mega Indicator weights (id -> weight ≥ 0). Invalid or
// empty maps are dropped so the server falls back to its own defaults.
function parseMegaWeights(raw: unknown): WeightMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>)
    .map(([k, v]) => [String(k).slice(0, 64), Math.max(0, Math.min(20, Number(v) || 0))] as const)
    .filter(([, v]) => Number.isFinite(v));
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries);
}

// The user's per-indicator formula/field edits from the Mega Indicator page.
// Sanitized with the SAME function the client stores them with, so a formula
// that cannot compile is dropped here rather than scored by accident.
function parseMegaOverrides(raw: unknown): IndicatorOverrideMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const clean = sanitizeOverrides(raw);
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/**
 * The trading frequency the client asked for: daily (default), weekly or
 * monthly. Unknown values fall back to daily rather than erroring — a run at
 * the wrong frequency would be worse than an explicit default.
 */
function parseBarInterval(raw: unknown): BarInterval {
  const v = String(raw ?? 'daily').toLowerCase();
  return (BAR_INTERVALS as string[]).includes(v) ? (v as BarInterval) : 'daily';
}

/**
 * The one place a single-run request becomes a BacktestConfig.
 *
 * The run and its Excel export must describe the same backtest — same ticker,
 * window, costs, bands, weights and per-indicator edits. Two hand-written field
 * lists would drift and the exported sheet would quietly stop matching the
 * screen, so both actions read the config from here.
 */
function parseRunConfig(data: Record<string, unknown>): BacktestConfig {
  return {
    symbol: String(data.symbol || '').trim(),
    strategyId: String(data.strategyId || ''),
    initialCapital: Number(data.initialCapital) || 100000,
    years: Number(data.years) || 10,
    commissionBps: Number(data.commissionBps ?? 0),
    slippageBps: Number(data.slippageBps ?? 0),
    positionPct: Number(data.positionPct ?? 100),
    params: (data.params && typeof data.params === 'object') ? (data.params as Record<string, number>) : {},
    stopLossPct: data.stopLossPct != null && Number(data.stopLossPct) > 0 ? Number(data.stopLossPct) : undefined,
    takeProfitPct: data.takeProfitPct != null && Number(data.takeProfitPct) > 0 ? Number(data.takeProfitPct) : undefined,
    maxTrades: data.maxTrades != null && Number(data.maxTrades) > 0 ? Math.floor(Number(data.maxTrades)) : undefined,
    flatAtSessionEnd: Boolean(data.flatAtSessionEnd),
    barInterval: parseBarInterval(data.barInterval),
    minTrades: data.minTrades != null && Number(data.minTrades) > 0 ? Math.floor(Number(data.minTrades)) : undefined,
    benchmarkSymbol: data.benchmarkSymbol ? String(data.benchmarkSymbol).trim().toUpperCase() : undefined,
    megaWeights: parseMegaWeights(data.megaWeights),
    megaOverrides: parseMegaOverrides(data.megaOverrides),
  };
}

/**
 * Bars + Mega Score for a rotation universe, cached-first like every other
 * backtest. Both the backtest and the live-signal action read it, so the numbers
 * on the portfolio page are the numbers the backtest measured.
 */
async function loadRotationSeries(
  symbols: string[],
  years: number,
  weights?: WeightMap,
  overrides?: IndicatorOverrideMap
): Promise<{ series: RotationSeriesInput[]; skipped: string[] }> {
  const series: RotationSeriesInput[] = [];
  const skipped: string[] = [];
  for (const symbol of symbols) {
    try {
      const { bars } = await getDailyBars(symbol, years);
      if (bars.length < 300) throw new Error(`only ${bars.length} bars`);
      const raw = computeMegaScoreSeries(
        {
          high: bars.map((b) => b.high),
          low: bars.map((b) => b.low),
          close: bars.map((b) => b.close),
          volume: bars.map((b) => b.volume),
          open: bars.map((b) => b.open),
        },
        weights,
        undefined,
        overrides
      ).score;
      // The same 5-day smoothing the shipped score strategy reads.
      const smoothed = sma(raw, 5);
      series.push({
        symbol,
        dates: bars.map((b) => b.date.slice(0, 10)),
        close: bars.map((b) => b.close),
        score: smoothed.map((v) => (Number.isFinite(v) ? v : null)),
      });
    } catch (e) {
      skipped.push(`${symbol}: ${e instanceof Error ? e.message : 'failed'}`);
    }
  }
  return { series, skipped };
}

const trimSymbols = (value: unknown, limit: number) => Array.isArray(value)
  ? Array.from(new Set((value as unknown[]).map((s) => String(s).trim().toUpperCase()).filter(Boolean))).slice(0, limit)
  : [];

// ─── GET ────────────────────────────────────────────────────────
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const type = searchParams.get('type') || 'catalog';

    switch (type) {
      case 'catalog':
        // Available stock strategies + their parameters (for the GUI)
        return NextResponse.json(
          STRATEGIES.map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            params: s.params,
            minBars: s.minBars,
            defaults: defaultParams(s),
          }))
        );

      case 'cache':
        return NextResponse.json(listCachedSymbols());

      default:
        return NextResponse.json({ error: 'Invalid type' }, { status: 400 });
    }
  } catch (error) {
    console.error('Error in backtest GET:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// ─── POST ───────────────────────────────────────────────────────
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { action, ...data } = body;

    switch (action) {
      case 'runStockBacktest': {
        const cfg = parseRunConfig(data);
        if (!cfg.symbol) {
          return NextResponse.json({ error: 'Ticker symbol is required (e.g. AAPL).' }, { status: 400 });
        }
        if (!cfg.strategyId) {
          return NextResponse.json({ error: 'Strategy is required.' }, { status: 400 });
        }
        const result = await runStockBacktest(cfg);
        return NextResponse.json(result);
      }

      // The run as a spreadsheet: the summary, every bar (open/high/low/close,
      // both change readings, volume, Mega Score raw + signal, zone, in-market,
      // equity, benchmark, drawdown, trade actions), one column per indicator in
      // its 0-100 score and in its own units, the indicator catalogue, trades,
      // equity and monthly returns. Re-runs the SAME config, so the file is the
      // run the button was pressed on.
      case 'exportWorkbook': {
        const cfg = parseRunConfig(data);
        if (!cfg.symbol) {
          return NextResponse.json({ error: 'Ticker symbol is required (e.g. AAPL).' }, { status: 400 });
        }
        if (!cfg.strategyId) {
          return NextResponse.json({ error: 'Strategy is required.' }, { status: 400 });
        }
        const detail = await runStockBacktestDetailed(cfg);
        const workbook = buildBacktestWorkbook({
          run: detail.run,
          bars: detail.bars,
          series: detail.series,
          signalScores: detail.signalScores,
          weights: detail.weights,
          bands: detail.bands,
          overrideCount: detail.overrideCount,
        });
        const bytes = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
        const filename = backtestFileName(detail.run);
        return new Response(new Uint8Array(bytes), {
          headers: {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': `attachment; filename="${filename}"`,
            'Content-Length': String(bytes.byteLength),
            'Cache-Control': 'no-store',
          },
        });
      }

      // Portfolio rotation: the Mega Score used as a BUY/SELL rule the way it
      // has to be used — ranking names, holding the top N, selling the rest.
      // Single-name timing with this score is a losing rule (measured IC ≈ 0);
      // ranking it against a universe is the form that beat buy & hold.
      case 'rotation': {
        const requested = trimSymbols(data.symbols, 60);
        const universe = requested.length > 0
          ? requested
          : listCachedSymbols().sort((a, b) => b.bars - a.bars).slice(0, 25).map((c) => c.symbol);
        if (universe.length < 2) {
          return NextResponse.json({ error: 'Pick at least two tickers for a rotation.' }, { status: 400 });
        }
        const years = Math.min(20, Math.max(1, Number(data.years) || 10));
        const { series, skipped } = await loadRotationSeries(
          universe,
          years,
          parseMegaWeights(data.megaWeights),
          parseMegaOverrides(data.megaOverrides)
        );
        if (series.length < 2) {
          return NextResponse.json({ error: 'Not enough symbols had usable history for a rotation.' }, { status: 400 });
        }
        const result = runRotation(series, {
          topN: Math.max(1, Math.min(20, Number(data.topN) || 5)),
          lookback: Math.max(20, Math.min(500, Number(data.lookback) || 252)),
          momentumWeight: Math.max(0, Math.min(1, Number(data.momentumWeight ?? 0.5))),
          costBps: Math.max(0, Math.min(100, Number(data.costBps ?? 2))),
          trendFilter: data.trendFilter !== false,
          drawdownStopPct: Math.max(0, Math.min(60, Number(data.drawdownStopPct) || 0)),
          regimeExposure: Math.max(0, Math.min(1, Number(data.regimeExposure ?? 1))),
        });
        return NextResponse.json({ ...result, skipped });
      }

      // The same rule, evaluated on today's last close for the names the user
      // holds (plus a comparison universe). No forecast: every number comes
      // from the bars and the score the backtest uses.
      case 'rotationSignal': {
        const held = trimSymbols(data.symbols, 40);
        if (held.length === 0) {
          return NextResponse.json({ error: 'Pass the symbols you hold.' }, { status: 400 });
        }
        const extra = trimSymbols(data.universe, 40);
        const universe = Array.from(new Set([
          ...held,
          ...(extra.length > 0 ? extra : listCachedSymbols().sort((a, b) => b.bars - a.bars).slice(0, 25).map((c) => c.symbol)),
        ]));
        const years = Math.min(20, Math.max(1, Number(data.years) || 10));
        const { series, skipped } = await loadRotationSeries(
          universe,
          years,
          parseMegaWeights(data.megaWeights),
          parseMegaOverrides(data.megaOverrides)
        );
        if (series.length === 0) {
          return NextResponse.json({ error: 'No price history for those symbols.' }, { status: 400 });
        }
        const snapshot = rotationSnapshot(series, {
          topN: Math.max(1, Math.min(20, Number(data.topN) || 5)),
          lookback: Math.max(20, Math.min(500, Number(data.lookback) || 252)),
          momentumWeight: Math.max(0, Math.min(1, Number(data.momentumWeight ?? 0.5))),
          trendFilter: data.trendFilter !== false,
        });
        return NextResponse.json({ ...snapshot, held, skipped });
      }

      case 'compareStrategies': {
        const cfg: BacktestConfig = {
          symbol: String(data.symbol || '').trim(),
          strategyId: 'buy_hold', // unused by the comparison itself
          initialCapital: Number(data.initialCapital) || 100000,
          years: Number(data.years) || 10,
          commissionBps: Number(data.commissionBps ?? 0),
          slippageBps: Number(data.slippageBps ?? 0),
          positionPct: Number(data.positionPct ?? 100),
          megaWeights: parseMegaWeights(data.megaWeights),
          megaOverrides: parseMegaOverrides(data.megaOverrides),
          barInterval: parseBarInterval(data.barInterval),
          params: {},
        };
        if (!cfg.symbol) {
          return NextResponse.json({ error: 'Ticker symbol is required (e.g. AAPL).' }, { status: 400 });
        }
        const result = await runStrategyComparison(cfg);
        return NextResponse.json(result);
      }

      case 'optimizeStrategy': {
        const cfg: BacktestConfig = {
          symbol: String(data.symbol || '').trim(),
          strategyId: String(data.strategyId || ''),
          initialCapital: Number(data.initialCapital) || 100000,
          years: Number(data.years) || 10,
          commissionBps: Number(data.commissionBps ?? 0),
          slippageBps: Number(data.slippageBps ?? 0),
          positionPct: Number(data.positionPct ?? 100),
          megaWeights: parseMegaWeights(data.megaWeights),
          megaOverrides: parseMegaOverrides(data.megaOverrides),
          barInterval: parseBarInterval(data.barInterval),
          minTrades: data.minTrades != null && Number(data.minTrades) > 0 ? Math.floor(Number(data.minTrades)) : undefined,
          params: (data.params && typeof data.params === 'object') ? data.params : {},
        };
        if (!cfg.symbol || !cfg.strategyId) {
          return NextResponse.json({ error: 'Ticker and strategy are required.' }, { status: 400 });
        }
        const result = await runStrategyOptimization(cfg);
        return NextResponse.json(result);
      }

      // Per-indicator breakdown for specific bars (the trade log's "every
      // indicator" view). Recomputed on demand so a normal backtest response
      // never has to carry ~150 series × every bar to the browser.
      case 'indicatorSnapshot': {
        const symbol = String(data.symbol || '').trim().toUpperCase();
        const years = Number(data.years) || 10;
        const dates: string[] = Array.isArray(data.dates)
          ? Array.from(new Set((data.dates as unknown[]).map((d) => String(d)).filter(Boolean))).slice(0, 8)
          : [];
        if (!symbol || dates.length === 0) {
          return NextResponse.json({ error: 'Ticker and at least one date are required.' }, { status: 400 });
        }
        const weights = parseMegaWeights(data.megaWeights);
        const overrides = parseMegaOverrides(data.megaOverrides);
        const { bars } = await getDailyBars(symbol, years);
        if (bars.length === 0) throw new Error(`No price history available for ${symbol}.`);
        const series = computeMegaScoreSeries(
          {
            high: bars.map((b) => b.high),
            low: bars.map((b) => b.low),
            close: bars.map((b) => b.close),
            volume: bars.map((b) => b.volume),
            open: bars.map((b) => b.open),
          },
          weights,
          undefined,
          overrides
        );
        const indexByDate = new Map(bars.map((b, i) => [b.date, i]));
        const snapshots = dates.map((date) => {
          const index = indexByDate.get(date);
          if (index === undefined) return null;
          return snapshotMegaScore(series, index, date, weights);
        });
        return NextResponse.json({
          symbol,
          bars: bars.length,
          snapshots: snapshots.filter(Boolean),
          missingDates: dates.filter((d) => !indexByDate.has(d)),
        });
      }

      case 'walkForward': {
        const cfg: BacktestConfig = {
          symbol: String(data.symbol || '').trim(),
          strategyId: String(data.strategyId || ''),
          initialCapital: Number(data.initialCapital) || 100000,
          years: Number(data.years) || 10,
          commissionBps: Number(data.commissionBps ?? 0),
          slippageBps: Number(data.slippageBps ?? 0),
          positionPct: Number(data.positionPct ?? 100),
          megaWeights: parseMegaWeights(data.megaWeights),
          megaOverrides: parseMegaOverrides(data.megaOverrides),
          minTrades: data.minTrades != null && Number(data.minTrades) > 0 ? Math.floor(Number(data.minTrades)) : undefined,
          params: {},
        };
        if (!cfg.symbol || !cfg.strategyId) {
          return NextResponse.json({ error: 'Ticker and strategy are required.' }, { status: 400 });
        }
        const result = await runWalkForwardOptimization(cfg, {
          trainYears: Number(data.trainYears) || 3,
          testYears: Number(data.testYears) || 1,
        });
        return NextResponse.json(result);
      }

      default:
        return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    }
  } catch (error) {
    console.error('Error in backtest POST:', error);
    const message = error instanceof Error ? error.message : 'Internal server error';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
