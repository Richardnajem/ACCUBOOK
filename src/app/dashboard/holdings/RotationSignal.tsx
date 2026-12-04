"use client";

import { useCallback, useEffect, useState } from "react";

interface SignalRow {
  symbol: string;
  momentumPct: number | null;
  score: number | null;
  aboveTrend: boolean | null;
  rank: number | null;
  of: number;
  qualifies: boolean;
}

interface SignalResponse {
  asOf: string;
  topN: string[];
  rows: SignalRow[];
  eligible: number;
  held: string[];
  skipped?: string[];
}

type Action = "HOLD" | "SELL" | "BUY" | "WATCH";

const ACTION_STYLE: Record<Action, string> = {
  HOLD: "bg-emerald-500/10 text-[var(--success)] border-emerald-500/30",
  SELL: "bg-red-500/10 text-red-400 border-red-500/30",
  BUY: "bg-indigo-500/10 text-indigo-400 border-indigo-500/30",
  WATCH: "bg-[var(--input-bg)] text-[var(--muted)] border-[var(--card-border)]",
};

/**
 * The rotation rule, applied to the names actually held.
 *
 * HOLD — in the rule's top N and above its 200-day average.
 * SELL — held but ranked out of the top N, or below its average.
 * BUY  — in the top N and not held.
 * It is the same rule and the same data the backtest measured; nothing here
 * predicts, it only reports where each name stands today.
 */
export default function RotationSignal({ symbols }: { symbols: string[] }) {
  const [topN, setTopN] = useState(5);
  const [data, setData] = useState<SignalResponse | null>(null);
  const [loading, setLoading] = useState(symbols.length > 0);
  const [error, setError] = useState<string | null>(null);

  // Every state update happens in a promise callback — never synchronously in
  // the effect body — so starting the load from an effect is not a cascading
  // render (react-hooks/set-state-in-effect). Same shape as the pages' `load`.
  const request = useCallback((size: number) => {
    if (symbols.length === 0) return;
    fetch("/api/backtest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "rotationSignal", symbols, topN: size }),
    })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body?.error || "Signal failed");
        return body as SignalResponse;
      })
      .then((body) => { setData(body); setError(null); })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Signal failed"))
      .finally(() => setLoading(false));
  }, [symbols]);

  // The Refresh button: the same request, showing that it is in flight.
  const load = useCallback((size: number) => {
    setLoading(true);
    setError(null);
    request(size);
  }, [request]);

  useEffect(() => { request(topN); }, [request, topN]);

  const actionOf = (row: SignalRow, held: Set<string>): Action => {
    if (held.has(row.symbol)) return row.qualifies ? "HOLD" : "SELL";
    return row.qualifies ? "BUY" : "WATCH";
  };
  const heldSet = new Set(data?.held ?? []);
  // With no positions there is nothing to score: never show a former holding's
  // table against an empty portfolio.
  const rows = symbols.length === 0 ? [] : [...(data?.rows ?? [])].sort((a, b) => {
    const aHeld = heldSet.has(a.symbol) ? 0 : 1;
    const bHeld = heldSet.has(b.symbol) ? 0 : 1;
    if (aHeld !== bHeld) return aHeld - bHeld;
    return (a.rank ?? 999) - (b.rank ?? 999);
  });
  const sells = rows.filter((r) => actionOf(r, heldSet) === "SELL");

  return (
    <div className="glass rounded-xl p-5 space-y-3">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="font-semibold">Rotation signal on your holdings</h3>
          <p className="text-xs text-[var(--muted)]">
            Top {topN} by 12-month momentum + Mega Score, above the 200-day average.
            {data && ` Scored on the ${data.asOf} close over ${data.eligible} eligible names.`}
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <label className="text-[var(--muted)]">Top N</label>
          <input type="number" min={1} max={20} value={topN}
            onChange={(e) => { const next = Math.max(1, Math.min(20, Number(e.target.value) || 5)); setTopN(next); setLoading(true); }}
            className="w-16 rounded-lg border border-[var(--card-border)] bg-[var(--input-bg)] p-1" />
          <button type="button" onClick={() => load(topN)} disabled={loading}
            className="px-3 py-1.5 rounded-lg border border-[var(--card-border)] hover:bg-[var(--card-hover)] disabled:opacity-50">
            {loading ? "Checking…" : "Refresh"}
          </button>
        </div>
      </div>

      {error && <p className="text-sm text-red-400">{error}</p>}
      {!error && symbols.length === 0 && (
        <p className="text-sm text-[var(--muted)]">No open positions to score.</p>
      )}

      {data && rows.length > 0 && (
        <>
          {sells.length > 0 ? (
            <p className="text-xs text-red-400">
              {sells.length} holding{sells.length === 1 ? "" : "s"} no longer qualify: {sells.map((r) => r.symbol).join(", ")}.
            </p>
          ) : (
            <p className="text-xs text-[var(--success)]">Every holding still ranks inside the rule.</p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs text-[var(--muted)]">
                <tr className="text-left">
                  <th className="py-1 pr-3">Symbol</th>
                  <th className="py-1 pr-3">Action</th>
                  <th className="py-1 pr-3">Rank</th>
                  <th className="py-1 pr-3">12-mo</th>
                  <th className="py-1 pr-3">Score</th>
                  <th className="py-1">200-day</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const action = actionOf(row, heldSet);
                  return (
                    <tr key={row.symbol} className="border-t border-[var(--card-border)]">
                      <td className="py-1.5 pr-3 font-mono">{row.symbol}</td>
                      <td className="py-1.5 pr-3">
                        <span className={`px-2 py-0.5 rounded-md text-[11px] font-semibold border ${ACTION_STYLE[action]}`}>
                          {action}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3 tabular-nums">
                        {row.rank ?? "—"}{row.of ? <span className="text-[var(--muted)]">/{row.of}</span> : null}
                      </td>
                      <td className={`py-1.5 pr-3 tabular-nums ${(row.momentumPct ?? 0) >= 0 ? "text-[var(--success)]" : "text-red-400"}`}>
                        {row.momentumPct === null ? "—" : `${row.momentumPct >= 0 ? "+" : ""}${row.momentumPct.toFixed(1)}%`}
                      </td>
                      <td className="py-1.5 pr-3 tabular-nums">{row.score === null ? "—" : row.score.toFixed(0)}</td>
                      <td className="py-1.5">
                        {row.aboveTrend === null ? "—" : row.aboveTrend ? "above" : "below"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {data.skipped && data.skipped.length > 0 && (
            <p className="text-[11px] text-[var(--muted)]">No history for: {data.skipped.join("; ")}</p>
          )}
        </>
      )}
    </div>
  );
}
