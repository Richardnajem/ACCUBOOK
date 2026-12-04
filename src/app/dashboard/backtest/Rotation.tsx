"use client";

import { useEffect, useState } from "react";
import {
  CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";

interface RotationResponse {
  start: string;
  end: string;
  symbols: string[];
  curve: Array<{ date: string; equity: number; benchmark: number }>;
  changes: Array<{ date: string; held: string[]; bought: string[]; sold: string[]; scores: Record<string, number> }>;
  current: string[];
  metrics: {
    totalPct: number;
    cagrPct: number;
    sharpe: number;
    maxDrawdownPct: number;
    benchmarkTotalPct: number;
    benchmarkCagrPct: number;
    benchmarkMaxDrawdownPct: number;
    drawdownStops: number;
    exposure: number;
    rebalances: number;
    avgHoldings: number;
  };
  config: { topN: number; lookback: number; momentumWeight: number; costBps: number; trendFilter: boolean };
  skipped?: string[];
}

const pct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;

/**
 * Portfolio rotation — the Mega Score as a buy/sell rule that actually sells.
 *
 * The score on its own does not predict one ticker's next month (it lost to buy
 * & hold on every single name measured), but its rank across a universe does.
 * This panel buys the top N names of a blend of 12-month momentum and the score,
 * holds them while they stay above their 200-day average, and sells whatever
 * leaves the top — the rule that measured ahead of equal-weight buy & hold.
 */
export default function Rotation() {
  const [universe, setUniverse] = useState("");
  const [topN, setTopN] = useState(5);
  const [years, setYears] = useState(10);
  const [momentumWeight, setMomentumWeight] = useState(0.5);
  const [costBps, setCostBps] = useState(2);
  const [trendFilter, setTrendFilter] = useState(true);
  // 0 = off. This is the control that is supposed to make the worst loss
  // smaller than buy & hold's, not a stop on any single name.
  const [drawdownStopPct, setDrawdownStopPct] = useState(0);
  // How much stays invested while the benchmark is under its 200-day average.
  const [regimeExposure, setRegimeExposure] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RotationResponse | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/api/backtest?type=cache")
      .then((r) => r.json())
      .then((rows: Array<{ symbol: string; bars: number }>) => {
        if (!alive || !Array.isArray(rows)) return;
        const picks = rows.filter((r) => r.bars >= 1500).slice(0, 25).map((r) => r.symbol);
        setUniverse((current: string) => current || picks.join(", "));
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  async function run() {
    setLoading(true);
    setError(null);
    try {
      const symbols = universe.split(/[\s,;]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
      const response = await fetch("/api/backtest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "rotation", symbols, years, topN, momentumWeight, costBps, trendFilter, drawdownStopPct, regimeExposure }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error || "Rotation failed");
      setResult(body as RotationResponse);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Rotation failed");
    } finally {
      setLoading(false);
    }
  }

  const m = result?.metrics;
  const beats = m ? m.totalPct > m.benchmarkTotalPct : false;

  return (
    <div className="glass rounded-xl p-5 space-y-4">
      <div>
        <h3 className="font-semibold">Portfolio rotation (Mega Score as a buy/sell rule)</h3>
        <p className="text-xs text-[var(--muted)]">
          Hold the top N by a blend of 12-month momentum and the Mega Score, sell whatever drops out or
          falls below its 200-day average. This is the form of the score that measured ahead of
          equal-weight buy &amp; hold; timing a single ticker with it did not.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="text-xs space-y-1">
          <span className="text-[var(--muted)]">Universe (blank = cached)</span>
          <textarea
            value={universe}
            onChange={(e) => setUniverse(e.target.value)}
            rows={2}
            className="w-full rounded-lg border border-[var(--card-border)] bg-[var(--input-bg)] p-2 font-mono text-[11px]"
          />
        </label>
        <label className="text-xs space-y-1">
          <span className="text-[var(--muted)]">Hold top N</span>
          <input type="number" min={1} max={20} value={topN}
            onChange={(e) => setTopN(Number(e.target.value) || 5)}
            className="w-full rounded-lg border border-[var(--card-border)] bg-[var(--input-bg)] p-2" />
        </label>
        <label className="text-xs space-y-1">
          <span className="text-[var(--muted)]">Years</span>
          <input type="number" min={1} max={20} value={years}
            onChange={(e) => setYears(Number(e.target.value) || 10)}
            className="w-full rounded-lg border border-[var(--card-border)] bg-[var(--input-bg)] p-2" />
        </label>
        <label className="text-xs space-y-1">
          <span className="text-[var(--muted)]">Momentum weight ({momentumWeight.toFixed(2)})</span>
          <input type="range" min={0} max={1} step={0.05} value={momentumWeight}
            onChange={(e) => setMomentumWeight(Number(e.target.value))} className="w-full" />
        </label>
        <label className="text-xs space-y-1">
          <span className="text-[var(--muted)]">Cost per side (bps)</span>
          <input type="number" min={0} max={100} value={costBps}
            onChange={(e) => setCostBps(Number(e.target.value) || 0)}
            className="w-full rounded-lg border border-[var(--card-border)] bg-[var(--input-bg)] p-2" />
        </label>
        <label className="text-xs space-y-1">
          <span className="text-[var(--muted)]">Drawdown stop % (0 = off)</span>
          <input type="number" min={0} max={60} value={drawdownStopPct}
            onChange={(e) => setDrawdownStopPct(Math.max(0, Number(e.target.value) || 0))}
            className="w-full rounded-lg border border-[var(--card-border)] bg-[var(--input-bg)] p-2" />
          <span className="block text-[10px] leading-tight text-[var(--muted)]">
            Sells everything if the rule&apos;s own equity falls this far under its peak.
          </span>
        </label>
        <label className="text-xs space-y-1">
          <span className="text-[var(--muted)]">Invested below 200-day avg</span>
          <select value={regimeExposure} onChange={(e) => setRegimeExposure(Number(e.target.value))}
            className="w-full rounded-lg border border-[var(--card-border)] bg-[var(--input-bg)] p-2">
            <option value={1}>100% (no regime control)</option>
            <option value={0.5}>50%</option>
            <option value={0.25}>25%</option>
            <option value={0}>0% (cash)</option>
          </select>
          <span className="block text-[10px] leading-tight text-[var(--muted)]">
            Book size while the benchmark is under its own 200-day average.
          </span>
        </label>
        <label className="text-xs flex items-end gap-2 pb-2">
          <input type="checkbox" checked={trendFilter} onChange={(e) => setTrendFilter(e.target.checked)} />
          <span>Above 200-day average only</span>
        </label>
        <div className="flex items-end">
          <button type="button" onClick={run} disabled={loading}
            className="px-4 py-2 rounded-lg bg-[var(--accent)] text-white text-sm font-medium disabled:opacity-50">
            {loading ? "Running…" : "Run rotation"}
          </button>
        </div>
      </div>

      <div className="rounded-lg border border-[var(--card-border)] bg-[var(--input-bg)] p-3 text-xs text-[var(--muted)] space-y-1">
        <p><strong className="text-[var(--foreground)]">What the risk controls do.</strong> Both are off by default, and both act on the whole book, not on a single name.</p>
        <p>
          <strong className="text-[var(--foreground)]">Drawdown stop</strong> — if the rule&apos;s own equity drops that % below its high, it sells every
          holding and waits in cash until the equal-weight benchmark is back above its 200-day average. It is the smaller
          size of loss, bought with a pause in the strategy. Used alone it whipsaws: measured on the point-in-time S&P 500
          (2005–2026), a 10 % stop fired 22 times and made the worst loss <em>worse</em> (−46.5 % vs −36.2 %).
        </p>
        <p>
          <strong className="text-[var(--foreground)]">Invested below 200-day avg</strong> — while the benchmark is under its
          200-day average the book is cut to this fraction. On the point-in-time S&P 500 half exposure took the worst loss
          from −55.7 % to −33.0 % and the CAGR from 12.3 % to 9.4 %; on sector ETFs it cut the worst loss in every start
          date tested (−49 % → −31…−36 %) while the return gain flipped sign (+0.4 pt on a 2006-12 start, −0.3 to −0.7 pt on
          2005-11 and 2007-12). Treat it as a smaller-loss control, not a return booster — run both settings and compare.
        </p>
      </div>

      {error && <p className="text-sm text-red-400">{error}</p>}

      {result && m && (
        <>
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6 text-sm">
            {[
              ["Rule total", pct(m.totalPct)],
              ["Rule CAGR", pct(m.cagrPct)],
              ["Rule max DD", pct(m.maxDrawdownPct)],
              ["Buy & hold total", pct(m.benchmarkTotalPct)],
              ["Buy & hold CAGR", pct(m.benchmarkCagrPct)],
              ["Sharpe", m.sharpe.toFixed(2)],
            ].map(([label, value], i) => (
              <div key={i} className="rounded-lg border border-[var(--card-border)] p-3">
                <div className="text-[var(--muted)] text-xs">{label}</div>
                <div className={`font-semibold ${i === 0 && beats ? "text-emerald-400" : ""}`}>{value}</div>
              </div>
            ))}
          </div>

          <p className="text-xs text-[var(--muted)]">
            {result.start} → {result.end} · {result.symbols.length} symbols · {m.rebalances} rebalances ·
            avg {m.avgHoldings.toFixed(1)} held · {Math.round(m.exposure * 100)}% invested on average
            {m.drawdownStops > 0 && ` · drawdown stop fired ${m.drawdownStops}×`}.
            {result.skipped && result.skipped.length > 0 && ` Skipped: ${result.skipped.join("; ")}`}
          </p>

          <ResponsiveContainer width="100%" height={300}>
            <LineChart data={result.curve}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--card-border)" />
              <XAxis dataKey="date" tick={{ fontSize: 10 }} minTickGap={60}
                tickFormatter={(d: string) => String(d).slice(0, 7)} />
              <YAxis tick={{ fontSize: 10 }} domain={["auto", "auto"]} />
              <Tooltip />
              <Legend />
              <Line type="monotone" dataKey="equity" name="Rotation" stroke="#10b981" dot={false} strokeWidth={2} />
              <Line type="monotone" dataKey="benchmark" name="Equal-weight buy & hold" stroke="#6366f1" dot={false} strokeWidth={1.5} strokeDasharray="4 4" />
            </LineChart>
          </ResponsiveContainer>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <h4 className="text-sm font-medium mb-2">Held today</h4>
              <div className="flex flex-wrap gap-2">
                {result.current.length === 0 && <span className="text-xs text-[var(--muted)]">In cash — nothing qualifies.</span>}
                {result.current.map((symbol) => (
                  <span key={symbol} className="px-2 py-1 rounded-md text-xs font-mono bg-[var(--input-bg)] border border-[var(--card-border)]">
                    {symbol}
                  </span>
                ))}
              </div>
            </div>
            <div>
              <h4 className="text-sm font-medium mb-2">Last rebalances</h4>
              <ul className="text-xs space-y-1 text-[var(--muted)]">
                {result.changes.slice(-5).reverse().map((change) => (
                  <li key={change.date}>
                    <span className="font-mono">{change.date}</span> — held {change.held.join(", ") || "cash"}
                    {change.bought.length > 0 && <span className="text-emerald-400"> · bought {change.bought.join(", ")}</span>}
                    {change.sold.length > 0 && <span className="text-red-400"> · sold {change.sold.join(", ")}</span>}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
