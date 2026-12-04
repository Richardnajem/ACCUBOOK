"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  RadarChart, Radar, PolarGrid, PolarAngleAxis, PolarRadiusAxis,
  ResponsiveContainer, Tooltip, BarChart, Bar, XAxis, YAxis, CartesianGrid, Cell,
  AreaChart, Area, LineChart, Line, Legend, ReferenceLine,
} from "recharts";
import {
  actionFor, blendScoreHistory, blendScoreSeries, defaultWeightFor, effectiveWeight, getSpec,
  forwardReturnDistribution, percentShares, scoreColor, scoreLabel, scorePercentile,
  MEGA_BUY_ABOVE, MEGA_SELL_BELOW, WeightMap, type ForwardDistribution,
  MAX_OVERRIDE_NAME, MAX_OVERRIDE_UNIT, MAX_OVERRIDE_DESC, type IndicatorSpec,
} from "@/lib/mega-indicator";
import {
  scoreWithOverride,
  mergeFormula,
  isFormulaChanged,
  isOverrideChanged,
  loadOverrides,
  saveOverrides,
  setOverride as setFormulaOverride,
  clearOverride as clearFormulaOverride,
  formulaLabel,
  type ScoreOverride,
  type ScoreOverrideMap,
} from "@/lib/mega-overrides";
import {
  FUNCS,
  MAX_CUSTOM,
  MAX_FORMULA_LEN,
  MAX_NAME_LEN,
  VARS,
  loadCustom,
  newCustomId,
  normalizePastedFormula,
  parseFormula,
  saveCustom,
  specForCustom,
  type CustomIndicatorDef,
} from "@/lib/custom-indicators";
import { PanelBoard, ChartPanel } from "@/components/PanelBoard";
import IndicatorPicker from "@/components/IndicatorPicker";
import DetailDrawer from "@/components/DetailDrawer";
import MegaIndicatorHelp from "@/components/MegaIndicatorHelp";
import type { Suggestion } from "@/lib/indicator-suggestions";

interface MegaIndicator {
  id: string;
  name: string;
  category: string;
  unit: string;
  value: number;
  score: number;
  weight: number;
  enabled: boolean;
  direction: "higher" | "lower" | "band";
  thresholds: [number, number];
  description: string;
  /** Exact calculation, shown in the right-click inspector. */
  formula: string;
  /** Catalogue indicator that is not part of the composite until it is added. */
  optional?: boolean;
}

interface MegaCategory { category: string; score: number; weightShare: number; }

interface MegaResponse {
  score: number;
  grade: string;
  verdict: string;
  indicators: MegaIndicator[];
  categories: MegaCategory[];
  contributions: Array<{ id: string; name: string; contribution: number }>;
  meta: {
    asOf: string | null;
    ticker: string | null;
    dataSource: "cache" | "yahoo" | "nasdaq" | "stooq" | "none";
    technicalCount: number;
  };
  technicalError: string | null;
  /** Per-definition failures from user-defined indicators. */
  warnings?: string[];
  /** How many user-defined indicators evaluated successfully. */
  customCount?: number;
  /** Ranked suggestions from lib/indicator-suggestions. */
  suggestions?: Suggestion[];
  /** True when the bars were fetched from a provider for this request. */
  fresh?: boolean;
  /** A second provider's close for the same session, when one answered. */
  crossCheck?: { source: string; date: string; close: number; diffPct: number } | null;
  /** The confirmed swing the Fibonacci readings use, with its level prices. */
  fib?: {
    swingHigh: number;
    swingLow: number;
    up: boolean;
    levels: Array<{ kind: "retracement" | "extension"; ratio: number; price: number }>;
  } | null;
  error?: string;
}

interface SparkPoint { t: number; price: number; }

interface MegaHistoryPoint {
  date: string;
  score: number;
  grade: string;
  indicators: Record<string, number>;
  close: number;
}

interface MegaHistoryResponse {
  symbol: string;
  from: string;
  to: string;
  points: MegaHistoryPoint[];
  indicatorNames: Record<string, string>;
  cached: boolean;
  warnings: string[];
  error?: string;
}

interface SourceReport {
  source: string;
  ok: boolean;
  error?: string;
  price: number | null;
  changePercent: number | null;
  tradeTime: number | null;
  marketState: string | null;
  extended: boolean;
  ms: number;
  bid: number | null;
  ask: number | null;
  bidSize: number | null;
  askSize: number | null;
}

interface Verification {
  sourceCount: number;
  agreeing: number;
  spreadPct: number | null;
  verifiedBy: string[];
  sources: SourceReport[];
}

interface LiveResponse {
  quote: {
    symbol: string;
    price: number | null;
    previousClose: number | null;
    change: number | null;
    changePercent: number | null;
    dayHigh: number | null;
    dayLow: number | null;
    volume: number | null;
    marketState: string | null;
    lastTradeTime: number | null;
    quoteTime: number | null;
    name?: string | null;
    yearLow?: number | null;
    yearHigh?: number | null;
    /** exchange quoting decimals (sub-$1 = 4) */
    priceHint?: number | null;
    /** best bid / ask across sources (mini-NBBO) */
    bid?: number | null;
    ask?: number | null;
    bidSize?: number | null;
    askSize?: number | null;
    bidSource?: string | null;
    askSource?: string | null;
    spreadAbs?: number | null;
    spreadPct?: number | null;
    // Kept for the extended-hours session badge (session inference)
    displayPrice?: number | null;
    displayChange?: number | null;
    displayChangePercent?: number | null;
    displaySession?: "pre" | "regular" | "post" | null;
  };
  verification: Verification;
  spark: SparkPoint[];
  sparkError: string | null;
  error?: string;
}

// localStorage keys — weights / preset / ticker survive reloads
const LS_WEIGHTS = "mega-indicator:weights:v1";
const LS_PRESET = "mega-indicator:preset:v1";
const LS_TICKER = "mega-indicator:ticker:v1";

function loadStored<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const pct = (n: number | null) => (n == null ? "—" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`);

const categoryIcons: Record<string, string> = {
  Technical: "📉",
  "Moving Averages": "📈",
  Custom: "🧩",
  Trend: "🧭",
  Momentum: "🚀",
  Volume: "📊",
  Volatility: "🌊",
  Swing: "🔁",
  Composite: "🧮",
};

type Preset = "balanced" | "all" | "trend" | "momentum" | "reversal" | "smooth" | "custom";

const PRESETS: Array<{ key: Preset; label: string; hint: string }> = [
  { key: "balanced", label: "⚖️ Balanced", hint: "Calibrated default: RSI and Bollinger 20 weight each (≈21% of the composite), MACD 10, everything else sized by signal" },
  { key: "all", label: "⚖️ Everything", hint: "All indicators equally weighted" },
  { key: "trend", label: "🧭 Trend", hint: "Trend, MAs and kernel slope emphasized" },
  { key: "momentum", label: "🚀 Momentum", hint: "RSI, MACD and 3-month momentum emphasized" },
  { key: "reversal", label: "🔄 Mean Reversion", hint: "Bollinger position, RSI / StochRSI bands, Williams %R and 52w distance emphasized" },
  { key: "smooth", label: "🌊 Smooth Trends", hint: "Clean trends rewarded — efficiency ratio and kernel residual emphasized" },
];

/** History horizons the chart offers — also labels the percentile's reference window. */
const HISTORY_WINDOWS: Array<{ y: number; label: string }> = [
  { y: 1 / 12, label: "1M (30d)" },
  { y: 0.5, label: "6M" },
  { y: 1, label: "1Y" },
  { y: 3, label: "3Y" },
  { y: 5, label: "5Y" },
  { y: 10, label: "10Y" },
];

// Concrete weight maps per preset (indicator ids match lib/mega-indicator specs)
function presetWeights(p: Preset, indicators: MegaIndicator[]): WeightMap {
  const base: WeightMap = {};
  for (const ind of indicators) base[ind.id] = defaultWeightFor(ind.id, ind.optional);
  const setMany = (pred: (i: MegaIndicator) => boolean, w: number) => {
    for (const ind of indicators) if (pred(ind)) base[ind.id] = w;
  };
  const has = (id: string) => indicators.some((i) => i.id === id);
  switch (p) {
    case "balanced":
      break; // base is already the balanced default
    case "all":
      // Everything means everything: equal weight for the built-ins.
      for (const ind of indicators) base[ind.id] = ind.optional ? 0 : 1;
      break;
    case "trend":
      setMany((i) => ["ta-trend-50-200", "ta-kernel-slope"].includes(i.id), 4);
      setMany((i) => i.category === "Moving Averages", 2);
      setMany((i) => i.id === "ta-mom-63", 2);
      break;
    case "momentum":
      setMany((i) => ["ta-rsi-14", "ta-macd-hist", "ta-mom-63"].includes(i.id), 4);
      setMany((i) => i.id === "ta-vol-ratio", 2);
      break;
    case "reversal":
      setMany((i) => ["ta-bb-pos", "ta-rsi-14", "ta-stochrsi-k", "ta-williams-r", "ta-dist-52w-high"].includes(i.id), 4);
      setMany((i) => i.id === "ta-atr-pct", 2);
      break;
    case "smooth":
      setMany((i) => ["ta-er-10", "ta-kernel-residual"].includes(i.id), 4);
      setMany((i) => i.id === "ta-atr-pct", 2);
      break;
    default:
      if (!has("ta-trend-50-200")) break; // no indicators loaded yet
      break;
  }
  return base;
}

// ─── What followed readings in the same decile ─────────────────
// A spread per horizon: the middle half of the sample, a 95 % interval on the
// median, and the ticker's own all-readings median as a dotted baseline. The
// baseline is the point — a drifting stock makes every decile look profitable, so
// the panel prints the edge and says plainly when the interval still includes the
// baseline (i.e. this decile did not separate from the ticker's average).
function ForwardDistributionPanel({
  dist,
  windowLabel,
  symbol,
}: {
  dist: ForwardDistribution;
  windowLabel: string;
  symbol: string;
}) {
  const fmt = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}%`;
  return (
    <div className="mt-3 rounded-lg border border-[var(--card-border)] p-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-[10px] font-medium text-[var(--foreground)]">
          What followed decile {dist.decile}/10 readings
        </span>
        <span className="text-[10px] text-[var(--muted)]">
          {dist.readings} readings bucketed · {windowLabel} of its own history
        </span>
      </div>

      <div className="mt-2 space-y-2.5">
        {dist.horizons.map((h) => {
          const lo = Math.min(h.p10, h.medianLow, h.baselineMedian, 0);
          const hi = Math.max(h.p90, h.medianHigh, h.baselineMedian, 0);
          const span = hi - lo || 1;
          const x = (v: number) => Math.max(0, Math.min(100, ((v - lo) / span) * 100));
          const tone = h.median >= 0 ? "var(--success)" : "var(--danger)";
          return (
            <div key={h.horizon}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-[10px]">
                <span className="font-medium text-[var(--foreground)]">
                  {h.horizon} sessions
                </span>
                <span className="text-[var(--muted)]">
                  median <b style={{ color: tone }}>{fmt(h.median)}</b> (95 % {fmt(h.medianLow)} … {fmt(h.medianHigh)})
                  {" · "}middle half {fmt(h.q1)} … {fmt(h.q3)}
                  {" · "}{Math.round(h.winRate * 100)} % up
                  {" · "}n = {h.n} ({h.nEff} independent)
                </span>
              </div>
              <div className="relative mt-1 h-6 rounded bg-[var(--grid-stroke)]/20">
                {/* 95 % interval on the median — widened for the overlap */}
                <div
                  className="absolute top-3 h-1 border-l border-r"
                  style={{
                    left: `${x(h.medianLow)}%`,
                    width: `${Math.max(0, x(h.medianHigh) - x(h.medianLow))}%`,
                    borderColor: tone,
                  }}
                />
                {/* middle half of the sample */}
                <div
                  className="absolute top-1.5 h-3 rounded-sm opacity-40"
                  style={{
                    left: `${x(h.q1)}%`,
                    width: `${Math.max(0.6, x(h.q3) - x(h.q1))}%`,
                    background: tone,
                  }}
                />
                {/* median */}
                <div
                  className="absolute top-0.5 h-5 w-[2px]"
                  style={{ left: `calc(${x(h.median)}% - 1px)`, background: tone }}
                />
                {/* zero */}
                <div
                  className="absolute top-0 h-full border-l border-dashed border-[var(--muted)] opacity-50"
                  style={{ left: `${x(0)}%` }}
                />
                {/* the ticker's own all-readings median at this horizon */}
                <div
                  className="absolute top-0 h-full border-l border-dotted"
                  style={{ left: `${x(h.baselineMedian)}%`, borderColor: "var(--foreground)", opacity: 0.7 }}
                />
              </div>
              <div className="mt-1 text-[10px] leading-snug text-[var(--muted)]">
                All {symbol} readings, same horizon: <b>{fmt(h.baselineMedian)}</b> → this decile&apos;s value
                over that baseline{" "}
                <b style={{ color: h.separated ? tone : undefined }}>
                  {h.edge >= 0 ? "+" : "−"}{Math.abs(h.edge).toFixed(1)} pt
                </b>
                {h.separated
                  ? " (its 95 % interval excludes the all-readings median)."
                  : " — the interval still includes the all-readings median, so this decile has not separated from the ticker's average."}
              </div>
            </div>
          );
        })}
      </div>

      {dist.skipped.length > 0 && (
        <p className="mt-2 text-[10px] text-[var(--muted)]">
          Not shown: {dist.skipped.join(" / ")} sessions — fewer than 20 past readings in this decile have that
          much history behind them.
        </p>
      )}

      <p className="mt-2 text-[10px] leading-relaxed text-[var(--muted)]">
        Bar = middle half of the sample · whisker = 95 % interval on the median · dotted = median of every{" "}
        {symbol} reading at the same horizon (its own drift). The windows start one session apart and therefore
        overlap, so the bar is computed on roughly n ÷ horizon independent observations — which is why it is
        wide. A distribution of this ticker&apos;s own {windowLabel} past, not a forecast.
      </p>
    </div>
  );
}

export default function MegaIndicatorPage() {
  const [data, setData] = useState<MegaResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [ticker, setTicker] = useState("AAPL");
  const [tickerInput, setTickerInput] = useState("AAPL");
  const [weights, setWeights] = useState<WeightMap>({});
  const [preset, setPreset] = useState<Preset>("balanced"); // "custom" = user moved a slider manually
  const [expandedCat, setExpandedCat] = useState<string | null>(null);
  const [live, setLive] = useState<LiveResponse | null>(null);
  // When the current payload arrived. Quote staleness is measured against this
  // instead of Date.now() during render (which is impure — react-hooks/purity).
  const [liveReceivedAt, setLiveReceivedAt] = useState<number | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [flash, setFlash] = useState<"up" | "down" | null>(null);
  const weightsInitRef = useRef(false);
  const prevPriceRef = useRef<number | null>(null);
  const [search, setSearch] = useState("");
  // Per-indicator formula overrides (right-click editor) — persisted locally.
  // Lazy-initialised (loadOverrides guards SSR) so no setState-in-effect is needed.
  const [overrides, setOverrides] = useState<ScoreOverrideMap>(() => loadOverrides());
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  // Text fields of the open right-click editor, held locally and committed on
  // blur: a half-typed formula must never reach storage or the API, while the
  // weight/threshold inputs stay live for instant feedback.
  const [fieldDraft, setFieldDraft] = useState<{
    id: string; name: string; unit: string; description: string; formula: string;
  } | null>(null);

  // The part of the override map the SERVER needs: a replacement formula changes
  // the raw value, and the text fields change what the API reports. Direction and
  // thresholds are applied locally for instant feedback, so they stay out of the
  // request — and out of the fetch effects' dependencies, which would otherwise
  // refetch on every keystroke of a threshold. The serialized string is the
  // dependency, so a threshold edit that leaves the payload unchanged is free.
  const overridePayload = useMemo(() => {
    const server: ScoreOverrideMap = {};
    for (const [id, ov] of Object.entries(overrides)) {
      const o: ScoreOverride = {};
      if (ov.formula) o.formula = ov.formula;
      if (ov.name) o.name = ov.name;
      if (ov.unit) o.unit = ov.unit;
      if (ov.description) o.description = ov.description;
      if (Object.keys(o).length > 0) server[id] = o;
    }
    return Object.keys(server).length === 0 ? "" : JSON.stringify(server);
  }, [overrides]);

  // ─── User-defined indicators ("Add Indicator" editor) ─────────
  // Definitions live in localStorage and are sent to the API, which compiles
  // and evaluates them against the same bar history as the built-ins.
  const [custom, setCustom] = useState<CustomIndicatorDef[]>(() => loadCustom());
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<CustomIndicatorDef | null>(null);
  // What a pasted formula was rewritten to (and what it could not express).
  const [pasteNotes, setPasteNotes] = useState<string[]>([]);
  const [draftErr, setDraftErr] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ key: string; value: number; score: number } | null>(null);
  const [previewErr, setPreviewErr] = useState<{ key: string; message: string } | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  // "How this works": weights, presets and both formula editors, explained in-app.
  const [helpOpen, setHelpOpen] = useState(false);

  // ─── Score-over-time history ───────────────────────────────────
  const [history, setHistory] = useState<MegaHistoryResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyYears, setHistoryYears] = useState(3);
  const [overlayId, setOverlayId] = useState(""); // "" = composite only

  // Restore saved ticker + preset on first mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const t = loadStored<string>(LS_TICKER, "");
      const rawPreset = loadStored<string>(LS_PRESET, "balanced");
      // Ignore presets removed in the pivot (old values like "value" would
      // otherwise persist forever with no matching button).
      const VALID_PRESETS: Preset[] = ["balanced", "all", "trend", "momentum", "reversal", "smooth", "custom"];
      const p = (VALID_PRESETS as string[]).includes(rawPreset) ? (rawPreset as Preset) : "balanced";
      if (cancelled) return;
      if (t) { setTicker(t); setTickerInput(t); }
      if (p !== "custom") setPreset(p);
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams();
        if (ticker) params.set("ticker", ticker);
        if (custom.length) params.set("custom", JSON.stringify(custom));
        if (overridePayload) params.set("overrides", overridePayload);
        const res = await fetch(`/api/mega-indicator?${params.toString()}`, { cache: "no-store" });
        const json = await res.json();
        if (cancelled) return;
        if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
        setData(json);
        // Initialize weights exactly once: restore saved weights, else take the
        // server's balanced defaults (RSI + Bollinger 20 each, 100 in total;
        // catalogue entries arrive at 0 and stay out of the composite).
        if (json.indicators && !weightsInitRef.current) {
          weightsInitRef.current = true;
          const stored = loadStored<WeightMap>(LS_WEIGHTS, {});
          if (Object.keys(stored).length > 0) {
            setWeights(stored);
          } else {
            const init: WeightMap = {};
            for (const ind of json.indicators) init[ind.id] = ind.weight;
            setWeights(init);
          }
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [ticker, custom, overridePayload]);

  // Persist weights / preset / ticker on every change.
  useEffect(() => {
    if (!weightsInitRef.current) return; // don't save the empty initial state
    try {
      window.localStorage.setItem(LS_WEIGHTS, JSON.stringify(weights));
      window.localStorage.setItem(LS_PRESET, JSON.stringify(preset));
      window.localStorage.setItem(LS_TICKER, JSON.stringify(ticker));
    } catch { /* storage unavailable — ignore */ }
  }, [weights, preset, ticker]);

  // Persist per-indicator formula overrides on every change.
  useEffect(() => { saveOverrides(overrides); }, [overrides]);

  // ─── Right-click editor: open / close / commit ────────────────
  const openMenu = (
    e: { preventDefault: () => void; clientX: number; clientY: number },
    ind: MegaIndicator,
  ) => {
    e.preventDefault();
    const ov = overrides[ind.id] || {};
    setFieldDraft({
      id: ind.id,
      name: ov.name ?? "",
      unit: ov.unit ?? "",
      description: ov.description ?? "",
      formula: ov.formula ?? "",
    });
    setMenu({ id: ind.id, x: e.clientX, y: e.clientY });
  };

  const closeMenu = () => { setMenu(null); setFieldDraft(null); };

  /**
   * Commit one text field of the open indicator's override. Blank clears the
   * field back to the built-in, and a formula is only stored once it compiles —
   * checked with the same parser the server evaluates it with.
   */
  const commitOverrideField = (
    key: "name" | "unit" | "description" | "formula",
    raw: string,
  ) => {
    if (!fieldDraft) return;
    const value = raw.trim();
    if (key === "formula" && value && !parseFormula(value).ok) return;
    const patch: ScoreOverride =
      key === "formula" ? { formula: value || undefined }
      : key === "name" ? { name: value || undefined }
      : key === "unit" ? { unit: value || undefined }
      : { description: value || undefined };
    setOverrides((m) => setFormulaOverride(m, fieldDraft.id, patch));
  };

  /** The built-in spec behind an indicator — the reference the editor edits from. */
  const baseSpecOf = (id: string): IndicatorSpec | undefined => {
    const builtIn = getSpec(id);
    if (builtIn) return builtIn;
    const def = custom.find((c) => c.id === id);
    return def ? specForCustom(def) : undefined;
  };

  // Persist user-defined indicators on every change.
  useEffect(() => { saveCustom(custom); }, [custom]);
  // Escape closes the right-click formula editor — unless the help drawer is on
  // top of it, which closes itself first (both listen for Escape).
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !helpOpen) closeMenu(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu, helpOpen]);

  // ─── User-defined indicator editor ────────────────────────────
  const openIndicatorEditor = (def: CustomIndicatorDef) => {
    setDraft({ ...def });
    setPasteNotes([]);
    setDraftErr(null);
    setPreview(null);
    setPreviewErr(null);
    setEditorOpen(true);
  };

  const startNewIndicator = () => {
    // The cap is enforced on save (where the error is actually visible).
    openIndicatorEditor({
      id: newCustomId(),
      name: "",
      formula: "",
      direction: "higher",
      thresholds: [0, 1],
      unit: "",
      description: "",
    });
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setDraft(null);
    setDraftErr(null);
    setPreview(null);
    setPreviewErr(null);
  };

  const saveDraft = () => {
    if (!draft) return;
    const name = draft.name.trim();
    if (!name) { setDraftErr("Give the indicator a name."); return; }
    const parsed = parseFormula(draft.formula);
    if (!parsed.ok) { setDraftErr(parsed.error); return; }
    const [lo, hi] = draft.thresholds;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
      setDraftErr("Thresholds must be two numbers in ascending order.");
      return;
    }
    const exists = custom.some((c) => c.id === draft.id);
    if (!exists && custom.length >= MAX_CUSTOM) {
      setDraftErr(`You can define up to ${MAX_CUSTOM} indicators — remove one first.`);
      return;
    }
    const def: CustomIndicatorDef = { ...draft, name, thresholds: [lo, hi] };
    setCustom((prev) => (exists ? prev.map((c) => (c.id === def.id ? def : c)) : [...prev, def]));
    closeEditor();
  };

  const removeCustomIndicator = (id: string) => {
    setCustom((prev) => prev.filter((c) => c.id !== id));
    setWeights((prev) => { const next = { ...prev }; delete next[id]; return next; });
    setOverrides((m) => clearFormulaOverride(m, id));
    if (overlayId === id) setOverlayId("");
  };

  useEffect(() => {
    if (!editorOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !helpOpen) closeEditor(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editorOpen, helpOpen]);

  // Validation is pure, so it runs during render — the effect below therefore
  // never has to setState just to report a parse error.
  const draftState = useMemo(() => {
    if (!editorOpen || !draft || !draft.formula.trim()) return { kind: "empty" as const };
    const parsed = parseFormula(draft.formula);
    if (!parsed.ok) return { kind: "invalid" as const, message: parsed.error };
    const [lo, hi] = draft.thresholds;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
      return { kind: "invalid" as const, message: "Thresholds must be two numbers in ascending order." };
    }
    return { kind: "ready" as const };
  }, [editorOpen, draft]);

  // Identifies which draft a fetched preview belongs to, so results that come
  // back after the user has moved on are simply ignored instead of cleared.
  const previewKey =
    draftState.kind === "ready" && draft
      ? JSON.stringify([draft.id, draft.name.trim(), draft.formula, draft.direction, draft.thresholds])
      : "";

  // Only show a preview/error that belongs to the draft as it stands right now.
  const livePreview = preview && preview.key === previewKey ? preview : null;
  const previewMessage =
    draftState.kind === "invalid"
      ? draftState.message
      : previewErr && previewErr.key === previewKey
        ? previewErr.message
        : null;

  // Live preview: compile the draft against the real bar history (debounced),
  // so the raw value and score are verified before anything is saved.
  useEffect(() => {
    if (draftState.kind !== "ready" || !draft) return;
    const key = previewKey;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ ticker });
        params.set("custom", JSON.stringify([{ ...draft, name: draft.name.trim() || "Preview" }]));
        const res = await fetch(`/api/mega-indicator?${params.toString()}`, { cache: "no-store" });
        const json = await res.json();
        if (cancelled) return;
        if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
        const ind = (json.indicators || []).find((i: { id: string }) => i.id === draft.id);
        if (ind) {
          setPreview({ key, value: ind.value as number, score: ind.score as number });
          setPreviewErr(null);
        } else {
          setPreviewErr({
            key,
            message:
              (Array.isArray(json.warnings) && json.warnings[0]) ||
              "The formula produced no value for this ticker — check the lookback period.",
          });
        }
      } catch (e) {
        if (!cancelled) {
          setPreviewErr({ key, message: e instanceof Error ? e.message : "Preview failed." });
        }
      }
    }, 500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [draftState.kind, draft, previewKey, ticker]);

  // Fetch score history when ticker or horizon changes (weights intentionally
  // NOT a dependency — even-weight history is cached and instant; refetching on
  // every slider move would be slow and noisy). User-defined indicators ARE a
  // dependency: they change which series the history contains, and the server
  // caches the result keyed by their definitions.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setHistoryLoading(true);
      try {
        const params = new URLSearchParams({ ticker, years: String(historyYears) });
        if (custom.length) params.set("custom", JSON.stringify(custom));
        if (overridePayload) params.set("overrides", overridePayload);
        const res = await fetch(`/api/mega-history?${params.toString()}`, { cache: "no-store" });
        const json = await res.json();
        if (cancelled) return;
        if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
        setHistory(json);
      } catch {
        if (!cancelled) setHistory(null);
      } finally {
        if (!cancelled) setHistoryLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [ticker, historyYears, custom, overridePayload]);

  const historyData = useMemo(() => {
    if (!history?.points?.length) return [];
    return history.points.map((p) => ({
      date: p.date,
      score: p.score,
      overlay: overlayId ? p.indicators[overlayId] ?? null : null,
    }));
  }, [history, overlayId]);

  // ─── Live price polling (every ~3s, true Yahoo streaming price) ──
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (ms = 3000) => { timer = setTimeout(tick, ms); };
    const tick = async () => {
      if (cancelled) return;
      if (document.visibilityState === "hidden") {
        schedule(); // tab hidden — idle-poll without fetching
        return;
      }
      try {
        const res = await fetch(`/api/live-quote?ticker=${encodeURIComponent(ticker)}`, { cache: "no-store" });
        const json = await res.json();
        if (cancelled) return;
        if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
        setLive(json);
        setLiveReceivedAt(Date.now());
        setLiveError(null);
        const p = json?.quote?.price;
        if (typeof p === "number" && prevPriceRef.current !== null && p !== prevPriceRef.current) {
          setFlash(p > prevPriceRef.current ? "up" : "down");
          setTimeout(() => setFlash(null), 800);
        }
        if (typeof p === "number") prevPriceRef.current = p;
      } catch (e) {
        if (!cancelled) setLiveError(e instanceof Error ? e.message : "Live feed error");
      } finally {
        if (!cancelled) schedule();
      }
    };
    tick();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [ticker]);

  // Indicators with their score re-normalized through the user's formula
  // overrides (right-click editor). No override → the server object is returned
  // unchanged, so default accuracy is identical to before.
  const scored = useMemo(() => {
    if (!data) return [];
    return data.indicators.map((i) => {
      const ov = overrides[i.id];
      if (!ov) return i;
      const s = scoreWithOverride(i.value, { direction: i.direction, thresholds: i.thresholds }, ov);
      return { ...i, score: Math.round(s * 10) / 10 };
    });
  }, [data, overrides]);

  // Local live recompute of the composite from weights (instant slider feedback),
  // while the server value is the source of truth after each fetch.
  const view = useMemo(() => {
    if (!data) return null;
    const enabled = scored.filter((i) => effectiveWeight(i, weights) > 0);
    const tw = enabled.reduce((s, i) => s + effectiveWeight(i, weights), 0);
    const score = tw > 0 ? enabled.reduce((s, i) => s + i.score * effectiveWeight(i, weights), 0) / tw : 50;
    const cats: Record<string, { ws: number; wsum: number }> = {};
    for (const i of enabled) {
      if (!cats[i.category]) cats[i.category] = { ws: 0, wsum: 0 };
      cats[i.category].ws += i.score * effectiveWeight(i, weights);
      cats[i.category].wsum += effectiveWeight(i, weights);
    }
    const contributions = enabled
      .map((i) => ({ id: i.id, name: i.name, contribution: i.score * effectiveWeight(i, weights) }))
      .sort((a, b) => b.contribution - a.contribution);
    return {
      ...data,
      score: Math.round(score * 10) / 10,
      categories: data.categories
        .map((c) => cats[c.category]
          ? { ...c, score: Math.round((cats[c.category].ws / cats[c.category].wsum) * 10) / 10, weightShare: tw > 0 ? Math.round((cats[c.category].wsum / tw) * 1000) / 10 : 0 }
          : { ...c, score: 0, weightShare: 0 })
        .sort((a, b) => b.weightShare - a.weightShare),
      contributions,
    };
  }, [data, scored, weights]);

  const applyPreset = (p: Preset) => {
    setPreset(p);
    if (!data) return;
    setWeights(presetWeights(p, data.indicators));
  };

  const setWeight = (id: string, w: number) => {
    setPreset("custom"); // manual override — no preset matches anymore
    setWeights((prev) => ({ ...prev, [id]: w }));
  };

  const resetWeights = () => {
    if (!data) return;
    setPreset("balanced");
    const w: WeightMap = {};
    // Back to the research-weighted default — not a flat 1 on every row.
    for (const ind of data.indicators) w[ind.id] = defaultWeightFor(ind.id, ind.optional);
    setWeights(w);
  };

  const totalEffectiveWeight = useMemo(
    () => (data?.indicators || []).reduce((s, i) => s + effectiveWeight(i, weights), 0),
    [data, weights]
  );

  // Displayed weight shares. percentShares rounds the shares and hands the
  // leftover tenths out by largest remainder, so the panel's percentages always
  // add up to exactly 100 — a flat six-way split shows 16.7 four times and
  // 16.6 twice, never 100.2.
  const weightShares = useMemo(() => {
    const shares = percentShares(scored.map((i) => effectiveWeight(i, weights)));
    const map: Record<string, number> = {};
    scored.forEach((ind, idx) => { map[ind.id] = shares[idx]; });
    return map;
  }, [scored, weights]);

  // Category shares get the same treatment (the server rounds each to 0.1%).
  const categoryShares = useMemo(
    () => percentShares((view?.categories || []).map((c) => c.weightShare)),
    [view]
  );

  // How many indicators currently have a custom (right-click) formula.
  const customFormulaCount = useMemo(
    () =>
      (data?.indicators || []).filter((i) =>
        isFormulaChanged({ direction: i.direction, thresholds: i.thresholds }, overrides[i.id])
      ).length,
    [data, overrides]
  );

  const suggestions = data?.suggestions ?? [];
  // The picker opens from "Add Indicator": a searchable list of what can be added.
  const [pickerOpen, setPickerOpen] = useState(false);
  // Click ⓘ on an indicator row for its full spec.
  const [indDetail, setIndDetail] = useState<MegaIndicator | null>(null);
  const presetLabel =
    preset === "custom" ? "✎ Custom" : PRESETS.find((p) => p.key === preset)?.label ?? "✎ Custom";
  const inCompositeCount = data
    ? data.indicators.filter((i) => effectiveWeight(i, weights) > 0).length
    : 0;
  // Badge count: suggestions that are actually addable right now (a "boost"
  // suggestion for an indicator already in the composite is not an add).
  const suggestionsAvailable = data
    ? data.indicators.filter(
        (i) => suggestions.some((s) => s.id === i.id) && effectiveWeight(i, weights) <= 0,
      ).length
    : 0;

  const grouped = useMemo(() => {
    const g: Record<string, MegaIndicator[]> = {};
    for (const i of scored) {
      if (search && !i.name.toLowerCase().includes(search.toLowerCase())) continue;
      if (!g[i.category]) g[i.category] = [];
      g[i.category].push(i);
    }
    return g;
  }, [scored, search]);

  const radarData = (view?.categories || [])
    .filter((c) => c.weightShare > 0)
    .map((c) => ({ category: c.category, score: c.score }));

  const score = view?.score ?? 0;
  const col = scoreColor(score);

  // ─── Where this reading sits in the ticker's own history ──────
  // The reference series is re-blended from the chart history's per-indicator
  // scores under the CURRENT weights, so the percentile compares one composite
  // with itself. The chart's own line keeps the shipped weights on purpose (it is
  // cached, and moving a slider must not rewrite the past), which would otherwise
  // make the two incomparable the moment a user picks a preset or moves a slider.
  const historyScores = useMemo(
    () => blendScoreHistory(history?.points ?? [], weights),
    [history, weights]
  );
  const percentile = useMemo(() => scorePercentile(historyScores, score), [historyScores, score]);
  const historyWindowLabel =
    HISTORY_WINDOWS.find((w) => w.y === historyYears)?.label ?? `${historyYears}Y`;

  // ─── What the buy/sell bands mean for THIS ticker ─────────────
  // The bands are absolute scores measured across the calibration universe, and
  // the composite hugs its own middle (median ≈ 65, p90 ≈ 77), so "Sell < 25"
  // reads like an everyday rule when for most tickers it is a near-never event.
  // Saying where each band sits in the ticker's own history is the honest unit.
  const bandContext = useMemo(() => {
    if (historyScores.length < 20) return null;
    const buy = scorePercentile(historyScores, MEGA_BUY_ABOVE);
    const sell = scorePercentile(historyScores, MEGA_SELL_BELOW);
    return buy && sell ? { buy: buy.percentile, sell: sell.percentile, readings: buy.readings } : null;
  }, [historyScores]);
  /** A percentile that rounds to 0 is "under 1 %", not "never". */
  const pctText = (p: number) => (p <= 0 ? "<1" : String(p));

  // ─── What followed readings in the same decile as this one ────
  // The history is re-blended under the CURRENT weights first (the cached series
  // is on the shipped map), then bucketed by decile. Bar alignment is preserved:
  // an unscoreable bar stays in place as null so the forward return is still read
  // from the close at the same index.
  const forwardContext = useMemo(() => {
    const pts = history?.points ?? [];
    if (pts.length === 0) return null;
    return forwardReturnDistribution(
      blendScoreSeries(pts, weights),
      pts.map((p) => p.close),
      score,
      { horizons: [20, 60] }
    );
  }, [history, weights, score]);

  // ─── Why the score moved since the previous session ───────────
  // Each indicator's change in its own 0-100 score, weighted the same way the
  // composite weights it — so the moves add up to the composite's change. The
  // change is weight-independent per indicator, so the SERVER's history (shipped
  // weights) still explains the reading under the user's weights.
  const scoreMoves = useMemo(() => {
    const pts = history?.points ?? [];
    if (pts.length < 2) return null;
    const last = pts[pts.length - 1];
    const prev = pts[pts.length - 2];
    const ids = Object.keys(last.indicators).filter((id) => effectiveWeight({ id }, weights) > 0);
    const wsum = ids.reduce((s, id) => s + effectiveWeight({ id }, weights), 0);
    if (wsum <= 0) return null;
    const moves = ids
      .map((id) => {
        const before = prev.indicators[id];
        const now = last.indicators[id];
        const w = effectiveWeight({ id }, weights);
        return Number.isFinite(before) && Number.isFinite(now)
          ? { id, name: history?.indicatorNames[id] ?? id, delta: ((now - before) * w) / wsum }
          : null;
      })
      .filter((m): m is { id: string; name: string; delta: number } => m !== null && Math.abs(m.delta) >= 0.05)
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    const total = ids.reduce((s, id) => {
      const before = prev.indicators[id];
      const now = last.indicators[id];
      return Number.isFinite(before) && Number.isFinite(now)
        ? s + ((now - before) * effectiveWeight({ id }, weights)) / wsum
        : s;
    }, 0);
    return { from: prev.date, to: last.date, total, moves };
  }, [history, weights]);
  // Baseline decision for this score: buy / hold / sell (lib/mega-indicator
  // owns the bands so the UI and any strategy read the same rule).
  const action = actionFor(score);
  const actionCls =
    action.key === "buy"
      ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/40"
      : action.key === "sell"
        ? "bg-red-500/15 text-red-500 border-red-500/40"
        : "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/40";
  const circumference = 2 * Math.PI * 50;

  const gaugeArc = (score / 100) * circumference;

  // ─── Live strip helpers ─────────────────────────────────────────
  const q = live?.quote || null;
  // The API headline is already the freshest multi-source extended-hours
  // price; derive the session label from the market state for the badge.
  const sessionOf = (ms: string | null): "pre" | "regular" | "post" => {
    const s = (ms || "").toUpperCase();
    if (s.startsWith("PRE")) return "pre";
    if (s.startsWith("POST")) return "post";
    return "regular";
  };
  const disp = q && q.price != null
    ? { price: q.displayPrice ?? q.price, change: q.displayChange ?? q.change, pct: q.displayChangePercent ?? q.changePercent, session: q.displaySession ?? sessionOf(q.marketState) }
    : null;
  const up = (disp?.change ?? 0) >= 0;
  const changeColor = disp ? ((disp.change ?? 0) >= 0 ? "text-emerald-500" : "text-red-500") : "";
  // Exchange quoting decimals: sub-$1 symbols quote at 4 dp (priceHint from
  // Yahoo meta / Nasdaq), everything else 2. Min 2 keeps big prices clean.
  const hint = live?.quote?.priceHint ?? 2;
  const fmtPrice = (v: number | null) =>
    v === null ? "—" : v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: Math.max(2, hint) });
  const fmtVol = (v: number | null) => {
    if (v === null) return "—";
    if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
    if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
    if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
    return String(v);
  };
  const fmtSize = (v: number | null | undefined) =>
    v == null ? null : v >= 1000 ? `${(v / 1000).toFixed(1)}K` : String(Math.round(v));
  const statePill = (() => {
    const s = q?.marketState || "";
    if (s === "REGULAR") return { label: "MARKET OPEN", cls: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400", dot: "bg-emerald-500 animate-pulse" };
    if (s.startsWith("PRE")) return { label: "PRE-MARKET", cls: "bg-amber-500/15 text-amber-600 dark:text-amber-400", dot: "bg-amber-500" };
    if (s.startsWith("POST")) return { label: "AFTER HOURS", cls: "bg-indigo-500/15 text-indigo-500 dark:text-indigo-400", dot: "bg-indigo-400" };
    return { label: "MARKET CLOSED", cls: "bg-[var(--card-hover)] text-[var(--muted)]", dot: "bg-[var(--muted)]" };
  })();
  const sessionBadge = (() => {
    if (disp?.session === "post") return { label: "EXT · Post-market", cls: "bg-indigo-500/10 text-indigo-500 dark:text-indigo-400" };
    if (disp?.session === "pre") return { label: "EXT · Pre-market", cls: "bg-amber-500/10 text-amber-600 dark:text-amber-400" };
    return null;
  })();
  const sparkData = (live?.spark || []).map((p) => ({ t: p.t, price: p.price }));
  // Show the newest trade time in ANY session (lastTradeTime), not the regular
  // quote time — during pre/post hours regularMarketTime points at yesterday's
  // 16:00 close, which made a live pre-market feed look a day stale.
  const lastTradeMs = q?.lastTradeTime ?? q?.quoteTime ?? null;
  const quoteTimeStr = lastTradeMs
    ? new Date(lastTradeMs).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : null;
  // Age relative to when THIS payload arrived, not the wall clock at render
  // time: the poll refreshes both values together, so staleness still trips
  // when a feed stops moving, without an impure call in render.
  const quoteAge = lastTradeMs && liveReceivedAt ? liveReceivedAt - lastTradeMs : null;
  const quoteStale = quoteAge != null && quoteAge > 15 * 60_000;
  const sessionNote =
    disp?.session === "pre" ? "Today's pre-market vs yesterday's close"
    : disp?.session === "post" ? "Today's after-hours vs today's close"
    : "Regular session vs yesterday's close";
  const verification = live?.verification ?? null;
  const [showSources, setShowSources] = useState(false);

  // ─── Full-history Excel export (every day, every indicator) ───
  // The backtest export describes one run; this describes the whole series:
  // every trading day this ticker has, with one column per indicator in 0-100
  // scores and in its own units, computed with the weights and edits above.
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const exportPriceHistory = async () => {
    setExporting(true);
    setExportNote(null);
    try {
      const params = new URLSearchParams({ symbol: ticker, years: "30" });
      if (Object.keys(weights).length > 0) params.set("weights", JSON.stringify(weights));
      if (custom.length) params.set("custom", JSON.stringify(custom));
      if (overridePayload) params.set("overrides", overridePayload);
      const res = await fetch(`/api/export/prices?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) {
        let message = `Export failed (HTTP ${res.status})`;
        try {
          const data = await res.json();
          if (data?.error) message = data.error;
        } catch { /* the body was not JSON — keep the status line */ }
        throw new Error(message);
      }
      const blob = await res.blob();
      const fromHeader = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
      const name = fromHeader ?? `price-history-${ticker}.xlsx`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
      setExportNote(`Saved ${name}`);
    } catch (e) {
      setExportNote(e instanceof Error ? e.message : "Could not build the workbook.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* ─── Controls row ─────────────────────────────────────── */}
      <div className="glass rounded-2xl p-4 flex flex-wrap items-center gap-3">
        <form
          onSubmit={(e) => { e.preventDefault(); setTicker(tickerInput.trim().toUpperCase()); }}
          className="flex items-center gap-2"
        >
          <input
            value={tickerInput}
            onChange={(e) => setTickerInput(e.target.value.toUpperCase())}
            placeholder="Ticker (AAPL)"
            className="w-28 px-3 py-2 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-sm uppercase tracking-wide focus:ring-2 focus:ring-indigo-500 focus:outline-none"
          />
          <button type="submit" className="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-500 transition-colors">
            Analyze
          </button>
        </form>

        <button
          onClick={exportPriceHistory}
          disabled={exporting}
          title="Every trading day this ticker has, with one column per indicator in 0-100 scores and in its own units — the whole history, not a backtest window"
          className="px-3 py-2 text-xs font-medium rounded-lg border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--foreground)] hover:bg-[var(--card-hover)] disabled:opacity-50"
        >
          {exporting ? "Building workbook…" : "⬇ Export all days + indicators"}
        </button>

        <div className="flex-1" />

        <div className="flex items-center gap-1 bg-[var(--card)] border border-[var(--card-border)] rounded-lg p-1 flex-wrap">
          {PRESETS.map((p) => (
            <button key={p.key} onClick={() => applyPreset(p.key)} title={p.hint}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all ${preset === p.key ? "bg-indigo-600 text-white shadow-sm shadow-indigo-600/40" : "text-[var(--muted)] hover:text-[var(--foreground)] hover:bg-[var(--card-hover)]"}`}>
              {p.label}
            </button>
          ))}
          {preset === "custom" && (
            <span className="px-3 py-1.5 text-xs font-medium rounded-md bg-amber-500/15 text-amber-600 dark:text-amber-400">
              ✎ Custom
            </span>
          )}
          <button onClick={resetWeights} title="Reset to the balanced defaults"
            className="px-3 py-1.5 text-xs font-medium rounded-md text-[var(--muted)] hover:text-[var(--foreground)]">
            ↺ Reset
          </button>
        </div>

        <button
          onClick={() => setHelpOpen(true)}
          title="What a weight means, what each preset does, and how the two formula editors work"
          className="px-3 py-2 text-xs font-medium rounded-lg border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--foreground)] hover:bg-[var(--card-hover)]"
        >
          ? How this works
        </button>
      </div>

      {exportNote && (
        <p className="text-xs text-[var(--muted)] font-mono break-all">{exportNote}</p>
      )}

      {/* ─── Live price strip (3s polling) ─────────────────────── */}
      {q && (
        <div className="glass rounded-2xl p-4 flex flex-wrap items-center gap-x-6 gap-y-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-lg font-bold">{q.symbol}</span>
              {q.name && <span className="text-xs text-[var(--muted)] truncate max-w-40 hidden sm:inline">{q.name}</span>}
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold tracking-wide flex items-center gap-1.5 ${statePill.cls}`}>
                <span className={`w-1.5 h-1.5 rounded-full ${statePill.dot}`} />
                {statePill.label}
              </span>
            </div>
            <div className="flex items-baseline gap-3 mt-0.5">
              <span className={`text-4xl font-black tabular-nums px-2 -mx-2 rounded-lg ${flash === "up" ? "flash-up" : flash === "down" ? "flash-down" : ""}`}>
                {fmtPrice(disp?.price ?? q.price)}
              </span>
              {sessionBadge && (
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${sessionBadge.cls}`}>
                  {sessionBadge.label}
                </span>
              )}
              <span className={`text-sm font-bold tabular-nums ${changeColor}`}>
                {up ? "▲" : "▼"} {fmtPrice(disp?.change === null || disp?.change === undefined ? null : Math.abs(disp.change))} ({disp?.pct == null ? "—" : Math.abs(disp.pct).toFixed(2) + "%"})
              </span>
              <span className="text-[11px] text-[var(--muted)]">{sessionNote}</span>
            </div>
          </div>

          {/* Intraday sparkline */}
          <div className="flex-1 min-w-56 h-16">
            {sparkData.length > 1 ? (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={sparkData} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
                  <defs>
                    <linearGradient id="sparkFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={up ? "#22c55e" : "#ef4444"} stopOpacity={0.35} />
                      <stop offset="100%" stopColor={up ? "#22c55e" : "#ef4444"} stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <Tooltip
                    contentStyle={{ background: "var(--card)", border: "1px solid var(--card-border)", borderRadius: "8px", fontSize: 12 }}
                    labelFormatter={(l) => new Date(Number(l)).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
                    formatter={(v) => [fmtPrice(Number(v)), "Price"]}
                  />
                  <Area type="monotone" dataKey="price" stroke={up ? "#22c55e" : "#ef4444"} strokeWidth={1.5} fill="url(#sparkFill)" isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex items-center text-xs text-[var(--muted)]">
                {live?.sparkError ? `⚠ ${live.sparkError}` : "Waiting for intraday data…"}
              </div>
            )}
          </div>

          {/* Stats */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-1 text-xs">
            <div>
              <p className="text-[var(--muted)]">Live Price</p>
              <p className="font-semibold tabular-nums text-[var(--foreground)]">{fmtPrice(disp?.price ?? q.price)}</p>
            </div>
            <div>
              <p className="text-[var(--muted)]">Prev Close</p>
              <p className="font-medium tabular-nums">{fmtPrice(q.previousClose)}</p>
            </div>
            <div>
              <p className="text-[var(--muted)]">
                Bid{q.bidSource ? <span className="ml-1 text-[10px] opacity-60">{q.bidSource}</span> : null}
              </p>
              <p className="font-medium tabular-nums" title={q.bidSource ? `Best bid via ${q.bidSource}` : undefined}>
                {fmtPrice(q.bid ?? null)}{q.bidSize != null && fmtSize(q.bidSize) ? <span className="text-[var(--muted)]"> ×{fmtSize(q.bidSize)}</span> : null}
              </p>
            </div>
            <div>
              <p className="text-[var(--muted)]">
                Ask{q.askSource ? <span className="ml-1 text-[10px] opacity-60">{q.askSource}</span> : null}
              </p>
              <p className="font-medium tabular-nums" title={q.spreadPct != null ? `Best ask via ${q.askSource ?? ""} · spread ${fmtPrice(q.spreadAbs ?? null)} (${q.spreadPct.toFixed(2)}%)` : undefined}>
                {fmtPrice(q.ask ?? null)}{q.askSize != null && fmtSize(q.askSize) ? <span className="text-[var(--muted)]"> ×{fmtSize(q.askSize)}</span> : null}
                {q.spreadPct != null && <span className="ml-1.5 text-[10px] text-[var(--muted)]">{q.spreadPct.toFixed(2)}% spr</span>}
              </p>
            </div>
            <div>
              <p className="text-[var(--muted)]">Day Range</p>
              <p className="font-medium tabular-nums">{fmtPrice(q.dayLow)} – {fmtPrice(q.dayHigh)}</p>
            </div>
            <div>
              <p className="text-[var(--muted)]">52W Range</p>
              <p className="font-medium tabular-nums">{fmtPrice(q.yearLow ?? null)} – {fmtPrice(q.yearHigh ?? null)}</p>
            </div>
            <div>
              <p className="text-[var(--muted)]">Volume</p>
              <p className="font-medium tabular-nums">{fmtVol(q.volume)}</p>
            </div>
            <div>
              <p className="text-[var(--muted)]">Last Trade</p>
              <p className={`font-medium tabular-nums ${quoteStale ? "text-amber-500 dark:text-amber-400" : ""}`}>
                {quoteTimeStr ?? "—"}{liveError ? " ⚠" : ""}
              </p>
            </div>
          </div>

          {/* ─── Multi-source verification toggle ─────────────── */}
          {verification && verification.sourceCount > 0 && (
            <div className="w-full border-t border-[var(--card-border)] pt-2">
              <button
                onClick={() => setShowSources(v => !v)}
                className="flex items-center gap-2 text-xs text-[var(--muted)] hover:text-[var(--foreground)] transition-colors"
                title="Per-source prices from five independent free feeds"
              >
                <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                  verification.agreeing >= 3 ? "bg-emerald-500/10 text-[var(--success)]" :
                  verification.agreeing >= 2 ? "bg-amber-500/10 text-[var(--warning)]" :
                  "bg-red-500/10 text-[var(--danger)]"
                }`}>
                  <span className="w-1.5 h-1.5 rounded-full bg-current" />
                  {verification.agreeing}/{verification.sourceCount} sources live
                </span>
                {verification.spreadPct != null && (
                  <span className="tabular-nums">spread {verification.spreadPct.toFixed(2)}%</span>
                )}
                <span className="underline decoration-dotted">details</span>
              </button>
              {showSources && (
                <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
                  {verification.sources.map((s) => (
                    <div key={s.source} className={`rounded-lg border p-2 text-xs ${
                      s.ok && s.price != null ? "border-[var(--card-border)] bg-[var(--card-hover)]" : "border-red-500/30 bg-red-500/5"
                    }`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">{s.source}</span>
                        <span className={`w-1.5 h-1.5 rounded-full ${s.ok && s.price != null ? "bg-[var(--success)]" : "bg-[var(--danger)]"}`} />
                      </div>
                      {s.ok && s.price != null ? (
                        <>
                          <div className="tabular-nums font-medium mt-0.5">{fmtPrice(s.price)}</div>
                          <div className={`tabular-nums ${(s.changePercent ?? 0) >= 0 ? "text-[var(--success)]" : "text-[var(--danger)]"}`}>
                            {s.changePercent != null ? pct(s.changePercent) : "—"}
                          </div>
                          <div className="text-[10px] text-[var(--muted)] mt-0.5">
                            {s.tradeTime ? new Date(s.tradeTime).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "no time"}
                            {s.extended ? " · ext" : ""} · {s.ms}ms
                          </div>
                        </>
                      ) : (
                        <div className="text-[var(--danger)] mt-0.5 truncate" title={s.error}>{s.error ?? "failed"}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {liveError && !q && (
        <p className="text-xs text-amber-500 dark:text-amber-400">⚠ Live feed: {liveError}</p>
      )}

      {error && (
        <div className="p-4 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-400 text-sm">
          {error}
        </div>
      )}

      {loading && !view && (
        <div className="flex items-center justify-center py-20">
          <div className="animate-spin w-8 h-8 border-2 border-indigo-500 border-t-transparent rounded-full" />
        </div>
      )}

      {view && (
        <PanelBoard
          boardKey="mega-indicator"
          ids={["mega-score", "score-history", "contributions", "weights", "category"]}
          className="grid grid-cols-1 gap-6"
        >
          {/* ─── Mega gauge header ─────────────────────────────── */}
          <ChartPanel
            id="mega-score"
            title="Mega Score"
            subtitle="Composite technical health (0–100) — drag to move, ⤢ to expand"
            className="glow"
          >
            {totalEffectiveWeight === 0 && (
              <p className="mb-4 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-400 text-xs">
                All indicators are excluded (weight 0) — the Mega Score defaults to 50. Raise any weight below to include it.
              </p>
            )}
            <div className="flex flex-col lg:flex-row items-center gap-8">
              {/* Gauge */}
              <div className="relative w-48 h-48 flex-shrink-0">
                <svg viewBox="0 0 120 120" className="w-full h-full -rotate-90">
                  <circle cx="60" cy="60" r="50" fill="none" stroke="var(--card-border)" strokeWidth="10" />
                  <circle cx="60" cy="60" r="50" fill="none" stroke={col} strokeWidth="10"
                    strokeDasharray={`${gaugeArc} ${circumference}`} strokeLinecap="round"
                    style={{ transition: "stroke-dasharray 0.4s ease, stroke 0.4s ease" }} />
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center">
                  <span className="text-5xl font-black tabular-nums" style={{ color: col }}>{score.toFixed(1)}</span>
                  <span className="text-xs text-[var(--muted)]">MEGA SCORE / 100</span>
                  <span className="mt-1 text-2xl font-black" style={{ color: col }}>{view?.grade}</span>
                </div>
              </div>

              {/* Verdict + meta */}
              <div className="flex-1 min-w-0">
                <h2 className="text-2xl font-bold mb-1">{scoreLabel(score)}</h2>
                <p className="text-sm text-[var(--muted)] mb-3">{view?.verdict}</p>
                <div className="flex flex-wrap items-center gap-2 mb-4" title={action.detail}>
                  <span className={`px-3 py-1 rounded-full border text-sm font-bold tracking-wide ${actionCls}`}>
                    {action.label}
                  </span>
                  {percentile && (
                    <span
                      className="px-2.5 py-1 rounded-full bg-[var(--card-hover)] text-[11px] font-medium text-[var(--muted)]"
                      title={`This reading is higher than ${percentile.percentile}% of the ticker's own Mega Score readings over the charted window (${historyWindowLabel}, ${percentile.readings} readings${history ? `, ${history.from} → ${history.to}` : ""}), re-blended with the weights you have set. A position in its own past — not a forecast.`}
                    >
                      p{percentile.percentile} of its own {historyWindowLabel} history
                    </span>
                  )}
                  <span
                    className="text-[11px] text-[var(--muted)]"
                    title={bandContext
                      ? `The bands are absolute scores, so their meaning depends on the ticker: over this ${historyWindowLabel} window, ${MEGA_BUY_ABOVE} sits at its p${pctText(bandContext.buy)} and ${MEGA_SELL_BELOW} at its p${pctText(bandContext.sell)} of ${bandContext.readings} readings. A low sell percentile means the exit is a rare event for this symbol.`
                      : undefined}
                  >
                    Baseline: Buy ≥ {MEGA_BUY_ABOVE}
                    {bandContext && <span className="opacity-70"> (its p{pctText(bandContext.buy)})</span>}
                    {" · "}Hold {MEGA_SELL_BELOW}–{MEGA_BUY_ABOVE}{" · "}
                    Sell &lt; {MEGA_SELL_BELOW}
                    {bandContext && <span className="opacity-70"> (its p{pctText(bandContext.sell)})</span>}
                  </span>
                </div>
                <p className="text-[11px] text-[var(--muted)] mb-4">{action.detail}</p>

                {/* Why the number changed since the last session. */}
                {scoreMoves && (
                  <div className="mb-4 rounded-lg border border-[var(--card-border)] p-2">
                    <p className="text-[10px] text-[var(--muted)]">
                      Since the previous session ({scoreMoves.from} → {scoreMoves.to}){" "}
                      <b className={scoreMoves.total >= 0 ? "text-[var(--success)]" : "text-[var(--danger)]"}>
                        {scoreMoves.total >= 0 ? "+" : ""}{scoreMoves.total.toFixed(1)}
                      </b>
                    </p>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {scoreMoves.moves.slice(0, 6).map((m) => (
                        <span
                          key={m.id}
                          title={`${m.name}: ${m.delta >= 0 ? "+" : ""}${m.delta.toFixed(2)} points of the composite`}
                          className={`px-1.5 py-0.5 rounded text-[10px] tabular-nums ${
                            m.delta >= 0
                              ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                              : "bg-red-500/10 text-red-600 dark:text-red-400"
                          }`}
                        >
                          {m.name} {m.delta >= 0 ? "+" : ""}{m.delta.toFixed(1)}
                        </span>
                      ))}
                      {scoreMoves.moves.length === 0 && (
                        <span className="text-[10px] text-[var(--muted)]">No single indicator moved it by 0.05 or more.</span>
                      )}
                    </div>
                    <p className="mt-1 text-[9.5px] leading-relaxed text-[var(--muted)]">
                      Each indicator&apos;s own score change, weighted the way the composite weights it · the stored
                      readings are rounded to 0.1, so small moves are approximate.
                    </p>
                  </div>
                )}
                <div className="flex flex-wrap gap-2 text-xs">
                  <span className="px-2.5 py-1 rounded-full bg-[var(--card-hover)] text-[var(--muted)]">
                    {view?.meta.technicalCount} indicators
                  </span>
                  {view?.meta.ticker && (
                    <span className="px-2.5 py-1 rounded-full bg-indigo-500/15 text-indigo-500 dark:text-indigo-400 font-medium">
                      📉 {view.meta.ticker} · data to {view.meta.asOf} ({view.meta.dataSource})
                      {view.fresh ? " · fetched live" : ""}
                      {view.crossCheck
                        ? ` · ${view.crossCheck.source} agrees (${view.crossCheck.diffPct >= 0 ? "+" : ""}${view.crossCheck.diffPct.toFixed(2)}%)`
                        : ""}
                    </span>
                  )}
                </div>
                {view?.technicalError && (
                  <p className="mt-3 text-xs text-amber-500 dark:text-amber-400">⚠ {view.technicalError}</p>
                )}
                {view?.warnings && view.warnings.length > 0 && (
                  <div className="mt-3 space-y-1">
                    {view.warnings.map((w, i) => (
                      <p key={i} className="text-xs text-amber-500 dark:text-amber-400">⚠ {w}</p>
                    ))}
                  </div>
                )}
              </div>

              {/* Category radar */}
              <div className="w-72 h-56 flex-shrink-0">
                <ResponsiveContainer width="100%" height="100%">
                  <RadarChart data={radarData}>
                    <PolarGrid stroke="var(--grid-stroke)" />
                    <PolarAngleAxis dataKey="category" stroke="var(--muted)" tick={{ fontSize: 10 }} />
                    <PolarRadiusAxis stroke="var(--grid-stroke)" tick={false} domain={[0, 100]} />
                    <Tooltip contentStyle={{ background: "var(--card)", border: "1px solid var(--card-border)", borderRadius: "8px", fontSize: 12 }} />
                    <Radar name="Score" dataKey="score" stroke={col} fill={col} fillOpacity={0.25} strokeWidth={2} />
                  </RadarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </ChartPanel>

          {/* ─── Score history over time ──────────────────────── */}
          <ChartPanel
            id="score-history"
            title="Mega Score Over Time"
            subtitle={<>Every indicator recomputed per day (trailing windows only — no look-ahead){history?.cached && " · cached"}</>}
            right={
              <div className="flex items-center gap-2 flex-wrap">
                <select
                  value={overlayId}
                  onChange={(e) => setOverlayId(e.target.value)}
                  className="px-2 py-1.5 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-xs focus:ring-1 focus:ring-indigo-500 focus:outline-none max-w-56"
                  aria-label="Overlay indicator"
                >
                  <option value="">Composite only</option>
                  {(history ? Object.entries(history.indicatorNames) : []).map(([id, name]) => (
                    <option key={id} value={id}>{name}</option>
                  ))}
                </select>
                <div className="flex items-center bg-[var(--card)] border border-[var(--card-border)] rounded-lg p-0.5">
                  {HISTORY_WINDOWS.map(({ y, label }) => (
                    <button key={label} onClick={() => setHistoryYears(y)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                        historyYears === y ? "bg-indigo-600 text-white" : "text-[var(--muted)] hover:text-[var(--foreground)]"
                      }`}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            }
          >
            {historyLoading && !history ? (
              <div className="flex items-center justify-center py-16">
                <div className="animate-spin w-6 h-6 border-2 border-indigo-500 border-t-transparent rounded-full" />
              </div>
            ) : historyData.length === 0 ? (
              <p className="text-sm text-[var(--muted)] text-center py-12">No history available for {ticker}.</p>
            ) : (
              <>
                {history?.warnings?.map((w, i) => (
                  <p key={i} className="mb-2 text-xs text-amber-500 dark:text-amber-400">⚠ {w}</p>
                ))}
                <ResponsiveContainer width="100%" height={280}>
                  <LineChart data={historyData} margin={{ top: 4, right: 8, bottom: 0, left: -12 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--grid-stroke)" />
                    <XAxis
                      dataKey="date"
                      stroke="var(--muted)"
                      tick={{ fontSize: 10 }}
                      minTickGap={48}
                      tickFormatter={(v: string) => v.slice(0, 7)}
                    />
                    <YAxis domain={[0, 100]} stroke="var(--muted)" tick={{ fontSize: 10 }} />
                    <Tooltip
                      contentStyle={{ background: "var(--card)", border: "1px solid var(--card-border)", borderRadius: "8px", fontSize: 12 }}
                      labelFormatter={(l) => String(l)}
                    />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <ReferenceLine y={50} stroke="var(--grid-stroke)" strokeDasharray="4 4" />
                    <Line type="monotone" dataKey="score" name="Mega Score" stroke="#6366f1" strokeWidth={2} dot={false} isAnimationActive={false} />
                    {overlayId && (
                      <Line type="monotone" dataKey="overlay" name={history?.indicatorNames[overlayId] ?? overlayId} stroke={scoreColor(historyData[historyData.length - 1]?.overlay ?? 50)} strokeWidth={1.5} dot={false} isAnimationActive={false} />
                    )}
                  </LineChart>
                </ResponsiveContainer>

                {/* What followed readings in the same decile — spread, sample
                    size and an overlap-aware interval, against the baseline. */}
                {forwardContext && (
                  <ForwardDistributionPanel
                    dist={forwardContext}
                    windowLabel={historyWindowLabel}
                    symbol={history?.symbol ?? ticker}
                  />
                )}
              </>
            )}
          </ChartPanel>

          {/* ─── Contributions chart ───────────────────────────── */}
          <ChartPanel
            id="contributions"
            title="Top Contributions to the Mega Score"
            right={<span className="text-xs text-[var(--muted)]">score × weight</span>}
          >
            <ResponsiveContainer width="100%" height={Math.max(180, Math.min(360, (view?.contributions.length || 0) * 26))}>
              <BarChart data={(view?.contributions || []).slice(0, 12)} layout="vertical" margin={{ left: 80, right: 16 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--grid-stroke)" horizontal={false} />
                <XAxis type="number" stroke="var(--muted)" />
                <YAxis type="category" dataKey="name" stroke="var(--muted)" width={140} tick={{ fontSize: 11 }} />
                <Tooltip contentStyle={{ background: "var(--card)", border: "1px solid var(--card-border)", borderRadius: "8px", fontSize: 12 }} />
                <Bar dataKey="contribution" radius={[0, 4, 4, 0]}>
                  {(view?.contributions || []).slice(0, 12).map((c) => (
                    <Cell key={c.id} fill={scoreColor(Math.min(100, (c.contribution / Math.max(1, (weights[c.id] ?? 1))) ))} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </ChartPanel>

          {/* ─── Weight sliders grouped by category ────────────── */}
          <ChartPanel
            id="weights"
            title="Indicator Weights"
            right={
              <div className="flex items-center gap-3 flex-wrap">
                <button
                  onClick={() => setPickerOpen(true)}
                  title="Search the catalogue and add indicators to the composite"
                  className="text-xs px-2.5 py-1.5 rounded border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10 font-medium"
                >
                  ＋ Add Indicator{suggestionsAvailable > 0 ? ` (${suggestionsAvailable})` : ""}
                </button>
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search indicator…"
                  className="px-3 py-1.5 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none w-48"
                />
                <span className="text-xs text-[var(--muted)]">
                  Total weight: <b className="text-[var(--foreground)]">{totalEffectiveWeight.toFixed(1)}</b> across {inCompositeCount} of {data?.indicators.length} indicators
                  <span className="hidden sm:inline"> · a weight is its share of that total</span>
                  {" · "}
                  <button
                    onClick={() => setHelpOpen(true)}
                    title="Weights, presets and the formula editors explained"
                    className="underline decoration-dotted hover:text-[var(--foreground)]"
                  >
                    how weights work
                  </button>
                  <span className="hidden sm:inline"> · right-click a row to edit its scoring rule</span>
                </span>
                {customFormulaCount > 0 && (
                  <button
                    onClick={() => setOverrides({})}
                    title="Reset every custom formula back to the defaults"
                    className="text-xs px-2 py-1 rounded border border-indigo-500/40 text-indigo-300 hover:bg-indigo-500/10"
                  >
                    Reset {customFormulaCount} formula{customFormulaCount > 1 ? "s" : ""}
                  </button>
                )}
              </div>
            }
          >
            <div className="space-y-3">
              {Object.entries(grouped).map(([cat, items]) => {
                const open = expandedCat === cat || search.length > 0;
                const catAvg = items.reduce((s, i) => s + i.score, 0) / items.length;
                const catWeight = items.reduce((s, i) => s + effectiveWeight(i, weights), 0);
                return (
                  <div key={cat} className="border border-[var(--card-border)] rounded-xl overflow-hidden">
                    <button
                      onClick={() => setExpandedCat(open ? null : cat)}
                      className="w-full flex items-center gap-3 px-4 py-3 bg-[var(--card-hover)] hover:bg-[var(--card-hover)]/70 transition-colors text-left"
                    >
                      <span>{categoryIcons[cat] || "•"}</span>
                      <span className="font-medium text-sm">{cat}</span>
                      <span className="text-xs text-[var(--muted)]">{items.length} indicators</span>
                      <div className="flex-1" />
                      <div className="w-24 h-2 rounded-full overflow-hidden bg-[var(--card-border)] hidden sm:block">
                        <div className="h-full rounded-full" style={{ width: `${catAvg}%`, background: scoreColor(catAvg) }} />
                      </div>
                      <span className="text-xs font-bold tabular-nums" style={{ color: scoreColor(catAvg) }}>{catAvg.toFixed(0)}</span>
                      <span className="text-[10px] text-[var(--muted)] w-16 text-right">Σw {catWeight.toFixed(1)}</span>
                      <svg className={`w-4 h-4 text-[var(--muted)] transition-transform ${open ? "rotate-180" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                      </svg>
                    </button>

                    {open && (
                      <div className="divide-y divide-[var(--card-border)]">
                        {items.map((ind) => {
                          const w = effectiveWeight(ind, weights);
                          const wPct = weightShares[ind.id] ?? 0;
                          // Compare against the BUILT-IN (the API returns the
                          // already-patched indicator), so an edited indicator
                          // still reads as edited and can be reset.
                          const bSpec = baseSpecOf(ind.id);
                          const scoringBase = bSpec
                            ? { direction: bSpec.direction, thresholds: bSpec.thresholds }
                            : { direction: ind.direction, thresholds: ind.thresholds };
                          const edited = bSpec
                            ? isOverrideChanged(bSpec, overrides[ind.id])
                            : isFormulaChanged(scoringBase, overrides[ind.id]);
                          return (
                            <div key={ind.id}
                              onContextMenu={(e) => openMenu(e, ind)}
                              title="Right-click to edit this indicator's formula and fields"
                              className={`px-4 py-3 transition-colors cursor-context-menu ${w <= 0 ? "opacity-50" : w > 1 ? "bg-indigo-500/[0.04]" : ""}`}>
                              <div className="flex flex-wrap items-center gap-3">
                                {/* Name + value */}
                                <div className="min-w-0 flex-1 basis-56">
                                  <div className="flex items-center gap-2">
                                    <span className="text-sm font-medium truncate">{ind.name}</span>
                                    <button
                                      onClick={() => setIndDetail(ind)}
                                      title={`Details for ${ind.name}`}
                                      aria-label={`Details for ${ind.name}`}
                                      className="p-0.5 rounded text-[var(--muted)] hover:text-[var(--foreground)] hover:bg-[var(--card-hover)] shrink-0"
                                    >
                                      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                    </button>
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--card-hover)] text-[var(--muted)]">
                                      {ind.category === "Custom" ? "MY" : ind.category === "Moving Averages" ? "MA" : "TA"}
                                    </span>
                                  </div>
                                  <p className="text-[11px] text-[var(--muted)] truncate">
                                    {ind.unit === "$" ? "$" : ""}{ind.value.toLocaleString(undefined, { maximumFractionDigits: 2 })}{ind.unit !== "$" ? ` ${ind.unit}` : ""}
                                    {" · "}score {ind.score.toFixed(0)}
                                  </p>
                                </div>

                                {/* Score bar */}
                                <div className="w-20 h-2 rounded-full overflow-hidden bg-[var(--card-border)] hidden md:block">
                                  <div className="h-full rounded-full" style={{ width: `${ind.score}%`, background: scoreColor(ind.score) }} />
                                </div>

                                {/* Weight slider */}
                                <div className="flex items-center gap-2 basis-64">
                                  <input
                                    type="range" min={0} max={10} step={0.5}
                                    value={Math.min(10, w)}
                                    onChange={(e) => setWeight(ind.id, Number(e.target.value))}
                                    className="flex-1 accent-indigo-500"
                                    aria-label={`Weight for ${ind.name}`}
                                  />
                                  <input
                                    type="number" min={0} max={20} step={0.5}
                                    value={w}
                                    onChange={(e) => setWeight(ind.id, Math.max(0, Number(e.target.value)))}
                                    className="w-16 px-2 py-1 bg-[var(--input-bg)] border border-[var(--input-border)] rounded text-xs tabular-nums focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                                    aria-label={`Exact weight for ${ind.name}`}
                                  />
                                  <span className="text-[10px] text-[var(--muted)] w-12 text-right tabular-nums">
                                    {wPct.toFixed(1)}%
                                  </span>
                                </div>
                              </div>
                              {ind.optional && w <= 0 && (
                                <div className="mt-1.5 flex items-center gap-2">
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--card-hover)] text-[var(--muted)]">
                                    catalogue — not in the composite
                                  </span>
                                  <button
                                    onClick={() => setWeight(ind.id, 1)}
                                    className="text-[10px] px-1.5 py-0.5 rounded border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10"
                                  >
                                    Add
                                  </button>
                                </div>
                              )}
                              <p className="text-[10px] text-[var(--muted)] mt-1 line-clamp-1">{ind.description}</p>
                              <p className="text-[10px] mt-0.5 flex items-center gap-1.5">
                                <span className="text-[var(--muted)]">
                                  ƒ {formulaLabel(mergeFormula(scoringBase, overrides[ind.id]))}
                                </span>
                                {edited && (
                                  <span
                                    title={`You edited this indicator${overrides[ind.id]?.formula ? " — it uses your formula instead of the built-in calculation" : ""} · right-click it to change or reset the edit`}
                                    className="px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300"
                                  >
                                    {overrides[ind.id]?.formula ? "your formula" : "edited"}
                                  </span>
                                )}
                                {ind.category === "Custom" && custom.find((c) => c.id === ind.id) && (
                                  <span className="flex items-center gap-1.5 ml-auto">
                                    <button
                                      onClick={() => openIndicatorEditor(custom.find((c) => c.id === ind.id)!)}
                                      className="px-1.5 py-0.5 rounded border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--foreground)]"
                                    >
                                      Edit formula
                                    </button>
                                    <button
                                      onClick={() => removeCustomIndicator(ind.id)}
                                      className="px-1.5 py-0.5 rounded border border-red-500/40 text-red-400 hover:bg-red-500/10"
                                    >
                                      Remove
                                    </button>
                                  </span>
                                )}
                              </p>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </ChartPanel>

          {/* ─── Category roll-up table ────────────────────────── */}
          <ChartPanel id="category" title="Category Breakdown">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[var(--muted)] border-b border-[var(--card-border)]">
                    <th className="text-left py-2 font-medium">Category</th>
                    <th className="text-center py-2 font-medium">Weight Share</th>
                    <th className="text-right py-2 font-medium">Score</th>
                  </tr>
                </thead>
                <tbody>
                  {(view?.categories || []).map((c, idx) => {
                    const share = categoryShares[idx] ?? 0;
                    return (
                    <tr key={c.category} className="border-b border-[var(--card-border)] hover:bg-[var(--table-row-hover)]">
                      <td className="py-2.5 font-medium">{categoryIcons[c.category] || "•"} {c.category}</td>
                      <td className="py-2.5 text-center">
                        <div className="flex items-center justify-center gap-2">
                          <div className="w-24 h-2 rounded-full overflow-hidden bg-[var(--card-border)]">
                            <div className="h-full rounded-full bg-indigo-500" style={{ width: `${Math.min(100, share)}%` }} />
                          </div>
                          <span className="text-xs tabular-nums">{share.toFixed(1)}%</span>
                        </div>
                      </td>
                      <td className="py-2.5 text-right font-bold" style={{ color: scoreColor(c.score) }}>
                        {c.score.toFixed(1)}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </ChartPanel>
        </PanelBoard>
      )}

      {/* ─── Indicator detail (ⓘ on a row) ───────────────────────── */}
      <DetailDrawer
        open={!!indDetail}
        onClose={() => setIndDetail(null)}
        title={indDetail?.name ?? ""}
        subtitle={indDetail ? `${indDetail.category} · ${ticker || "no ticker"}` : undefined}
        badges={indDetail ? (
          <>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--card-hover)] text-[var(--muted)]">{indDetail.direction === "higher" ? "HIGHER = BETTER" : indDetail.direction === "lower" ? "LOWER = BETTER" : "BAND"}</span>
            {indDetail.optional && <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-500 dark:text-indigo-400">CATALOGUE</span>}
            {indDetail.enabled ? <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-[var(--success)]">IN COMPOSITE</span> : <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--card-hover)] text-[var(--muted)]">NOT IN COMPOSITE</span>}
          </>
        ) : undefined}
        sections={indDetail ? [
          { heading: "Reading", rows: [
            { label: "Value", value: `${indDetail.unit === "$" ? "$" : ""}${indDetail.value.toLocaleString(undefined, { maximumFractionDigits: 2 })}${indDetail.unit && indDetail.unit !== "$" ? ` ${indDetail.unit}` : ""}` },
            { label: "Score", value: indDetail.score.toFixed(1), tone: indDetail.score >= 60 ? "pos" as const : indDetail.score < 40 ? "neg" as const : undefined },
            { label: "Weight", value: effectiveWeight(indDetail, weights).toFixed(1) },
            { label: "Thresholds", value: `${indDetail.thresholds[0]} / ${indDetail.thresholds[1]}`, tone: "muted" as const },
            { label: "Scoring rule", value: formulaLabel(mergeFormula({ direction: indDetail.direction, thresholds: indDetail.thresholds }, overrides[indDetail.id])), tone: "muted" as const },
            { label: "Contribution", value: ((view?.contributions ?? []).find((c) => c.id === indDetail.id)?.contribution ?? 0).toFixed(2) },
          ] },
          { heading: "What it measures", body: <p className="text-xs text-[var(--muted)] leading-relaxed">{indDetail.description}</p> },
          { heading: "Formula", body: (
            <code className="block text-[11px] font-mono p-3 rounded-lg border border-[var(--card-border)] bg-[var(--input-bg)] whitespace-pre-wrap break-words">
              {indDetail.formula}
            </code>
          ) },
        ] : []}
      />

      {/* ─── In-app explainer for weights / presets / formula editors ── */}
      <MegaIndicatorHelp
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        presetLabel={presetLabel}
        totalWeight={totalEffectiveWeight}
        inComposite={inCompositeCount}
        totalIndicators={data?.indicators.length ?? 0}
        customCount={custom.length}
      />

      {/* ─── Searchable indicator picker ("Add Indicator") ──────── */}
      <IndicatorPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        indicators={data?.indicators ?? []}
        weights={weights}
        suggestions={suggestions}
        ticker={ticker}
        onAdd={(id, w) => setWeight(id, w)}
        onCreateCustom={() => { setPickerOpen(false); startNewIndicator(); }}
      />

      {/* ─── Add / edit a user-defined indicator ────────────────── */}
      {editorOpen && draft && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-start sm:items-center justify-center p-4 overflow-y-auto"
          onClick={closeEditor}
          onContextMenu={(e) => { e.preventDefault(); closeEditor(); }}
        >
          <div
            className="w-full max-w-2xl rounded-2xl border border-[var(--card-border)] bg-[var(--card)] shadow-2xl p-5 space-y-4 my-8"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold">{custom.some((c) => c.id === draft.id) ? "Edit Indicator" : "Add Indicator"}</h3>
                <p className="text-xs text-[var(--muted)]">
                  Your formula is compiled and evaluated on the same daily bars as the built-ins.
                </p>
              </div>
              <button onClick={closeEditor} className="text-[var(--muted)] hover:text-[var(--foreground)]" aria-label="Close">✕</button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="sm:col-span-2 block">
                <span className="text-xs text-[var(--muted)]">Name</span>
                <input
                  value={draft.name}
                  maxLength={MAX_NAME_LEN}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder="e.g. Price vs 200-day EMA"
                  className="w-full mt-1 px-3 py-2 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-xs text-[var(--muted)]">Unit</span>
                <input
                  value={draft.unit}
                  maxLength={8}
                  onChange={(e) => setDraft({ ...draft, unit: e.target.value })}
                  placeholder="%, x, $ …"
                  className="w-full mt-1 px-3 py-2 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </label>
            </div>

            <label className="block">
              <span className="text-xs text-[var(--muted)]">
                Formula — evaluated bar by bar, the latest value is scored
              </span>
              <textarea
                rows={3}
                value={draft.formula}
                maxLength={MAX_FORMULA_LEN}
                spellCheck={false}
                onChange={(e) => setDraft({ ...draft, formula: e.target.value })}
                // Pasting from an indicator site: convert its syntax first, and
                // say what was changed instead of failing with a parse error.
                onPaste={(e) => {
                  const pasted = e.clipboardData.getData("text");
                  if (!pasted.trim()) return;
                  e.preventDefault();
                  const res = normalizePastedFormula(pasted);
                  setPasteNotes([...res.notes, ...res.warnings]);
                  setDraft({ ...draft, formula: res.text.slice(0, MAX_FORMULA_LEN) });
                }}
                placeholder="(close - sma(close, 20)) / sma(close, 20) * 100 — or paste one from an indicator site"
                className="w-full mt-1 px-3 py-2 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </label>

            {pasteNotes.length > 0 && (
              <div className="rounded-lg border border-indigo-500/30 bg-indigo-500/5 px-3 py-2 -mt-1">
                <p className="text-[11px] font-medium text-indigo-400">What the paste was turned into</p>
                <ul className="mt-0.5 list-disc pl-4 text-[10.5px] leading-relaxed text-[var(--muted)]">
                  {pasteNotes.map((n) => <li key={n}>{n}</li>)}
                </ul>
              </div>
            )}

            <div className="flex items-start justify-between gap-3 text-xs min-h-[1.25rem]">
              {livePreview ? (
                <span className="text-emerald-500 dark:text-emerald-400">
                  ✓ <b>{draft.name.trim() || "Preview"}</b>{" "}
                  <b className="tabular-nums">{livePreview.value.toLocaleString(undefined, { maximumFractionDigits: 4 })}</b>
                  {draft.unit && draft.unit !== "$" ? ` ${draft.unit}` : ""}
                  {" → score "}
                  <b className="tabular-nums" style={{ color: scoreColor(livePreview.score) }}>{livePreview.score.toFixed(1)}</b>
                </span>
              ) : previewMessage ? (
                <span className="text-red-500 dark:text-red-400">⚠ {previewMessage}</span>
              ) : draftState.kind === "ready" ? (
                <span className="text-[var(--muted)]">Checking against {ticker}…</span>
              ) : (
                <span className="text-[var(--muted)]">Type a formula to preview it against {ticker}…</span>
              )}
              <button
                onClick={() => setShowHelp((v) => !v)}
                className="shrink-0 text-[var(--muted)] hover:text-[var(--foreground)] underline decoration-dotted"
              >
                {showHelp ? "Hide" : "Functions"}
              </button>
            </div>

            {showHelp && (
              <div className="rounded-lg border border-[var(--card-border)] bg-[var(--card-hover)] p-3 text-[11px] space-y-2 max-h-52 overflow-y-auto">
                <p className="text-[var(--muted)]"><b>Variables</b></p>
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(VARS).map(([k, v]) => (
                    <button
                      key={k}
                      onClick={() => setDraft({ ...draft, formula: `${draft.formula}${draft.formula ? " " : ""}${k}` })}
                      className="px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 font-mono hover:bg-indigo-500/25"
                      title={v}
                    >
                      {k}
                    </button>
                  ))}
                </div>
                <p className="text-[var(--muted)] pt-1"><b>Functions</b> — click to insert</p>
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(FUNCS).map(([k, f]) => (
                    <button
                      key={k}
                      onClick={() => setDraft({ ...draft, formula: `${draft.formula}${draft.formula ? " " : ""}${k}(` })}
                      className="px-1.5 py-0.5 rounded bg-[var(--card)] border border-[var(--card-border)] font-mono hover:border-indigo-500/50"
                      title={f.help}
                    >
                      {k}()
                    </button>
                  ))}
                </div>
                <p className="text-[var(--muted)] pt-1">
                  Operators: <b>+ − * / % ^</b> and comparisons <b>&gt; &lt; &gt;= &lt;= == !=</b> (1/0).
                  Lookback periods must be whole numbers.
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block">
                <span className="text-xs text-[var(--muted)]">What scores better</span>
                <select
                  value={draft.direction}
                  onChange={(e) => setDraft({ ...draft, direction: e.target.value as CustomIndicatorDef["direction"] })}
                  className="w-full mt-1 px-3 py-2 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                >
                  <option value="higher">Higher is better</option>
                  <option value="lower">Lower is better</option>
                  <option value="band">Healthy band (peak in the middle)</option>
                </select>
              </label>
              <label className="block">
                <span className="text-xs text-[var(--muted)]">
                  {draft.direction === "higher" ? "Bad (→0)" : draft.direction === "lower" ? "Good (→100)" : "Band low"}
                </span>
                <input
                  type="number"
                  step="any"
                  value={draft.thresholds[0]}
                  onChange={(e) => setDraft({ ...draft, thresholds: [Number(e.target.value), draft.thresholds[1]] })}
                  className="w-full mt-1 px-3 py-2 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-sm tabular-nums focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-xs text-[var(--muted)]">
                  {draft.direction === "higher" ? "Good (→100)" : draft.direction === "lower" ? "Bad (→0)" : "Band high"}
                </span>
                <input
                  type="number"
                  step="any"
                  value={draft.thresholds[1]}
                  onChange={(e) => setDraft({ ...draft, thresholds: [draft.thresholds[0], Number(e.target.value)] })}
                  className="w-full mt-1 px-3 py-2 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-sm tabular-nums focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </label>
            </div>

            <p className="text-[11px] leading-relaxed text-[var(--muted)]">
              {draft.direction === "higher"
                ? "Raw readings at or below the first number score 0, at or above the second 100, linear in between."
                : draft.direction === "lower"
                  ? "Raw readings at or below the first number score 100, at or above the second 0, linear in between."
                  : "Readings inside the band score 60–100 (100 mid-band); outside it they fall to 0 at 75 % of the band width past the edge."}{" "}
              Thresholds and direction score the value — they never change the formula above.{" "}
              <button
                type="button"
                onClick={() => setHelpOpen(true)}
                className="underline decoration-dotted hover:text-[var(--foreground)]"
              >
                More on how scoring works
              </button>
            </p>

            <label className="block">
              <span className="text-xs text-[var(--muted)]">Description (optional)</span>
              <input
                value={draft.description}
                maxLength={160}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                placeholder="How to read this indicator"
                className="w-full mt-1 px-3 py-2 bg-[var(--input-bg)] border border-[var(--input-border)] rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </label>

            {draftErr && (
              <p className="text-xs text-red-500 dark:text-red-400">⚠ {draftErr}</p>
            )}

            <div className="flex items-center justify-between gap-3 pt-1">
              <span className="text-[11px] text-[var(--muted)]">
                {custom.length} / {MAX_CUSTOM} custom indicators · saved on this device
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={closeEditor}
                  className="px-3 py-2 text-sm rounded-lg border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--foreground)]"
                >
                  Cancel
                </button>
                <button
                  onClick={saveDraft}
                  className="px-4 py-2 text-sm font-medium rounded-lg bg-emerald-600 text-white hover:bg-emerald-500 transition-colors"
                >
                  Save indicator
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Right-click formula editor for a single indicator */}
      {menu && data && (() => {
        const ind = data.indicators.find((i) => i.id === menu.id);
        if (!ind) return null;
        // The BUILT-IN spec is the reference: the API returns the already-patched
        // indicator, so comparing against its own fields would always say
        // "unchanged" and leave an edited indicator with no way back.
        const baseSpec = baseSpecOf(ind.id);
        const base = baseSpec
          ? { direction: baseSpec.direction, thresholds: baseSpec.thresholds }
          : { direction: ind.direction, thresholds: ind.thresholds };
        const ov = overrides[ind.id] || {};
        const eff = mergeFormula(base, ov);
        const changed = baseSpec ? isOverrideChanged(baseSpec, ov) : isFormulaChanged(base, ov);
        const draft = fieldDraft?.id === ind.id ? fieldDraft : null;
        const formulaCheck = draft && draft.formula.trim() ? parseFormula(draft.formula) : null;
        const formulaErr = formulaCheck && !formulaCheck.ok ? formulaCheck.error : null;
        const px = typeof window !== "undefined" ? Math.min(menu.x, window.innerWidth - 300) : menu.x;
        const py = typeof window !== "undefined" ? Math.min(menu.y, window.innerHeight - 350) : menu.y;
        const w = effectiveWeight(ind, weights);
        return (
          <div
            className="fixed inset-0 z-50"
            onClick={closeMenu}
            onContextMenu={(e) => { e.preventDefault(); closeMenu(); }}
          >
            <div
              className="absolute w-80 rounded-xl border border-[var(--card-border)] bg-[var(--card)] shadow-2xl p-3 text-xs space-y-2 max-h-[85vh] overflow-y-auto"
              style={{ left: Math.max(8, px), top: Math.max(8, py) }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-sm truncate" title={ind.name}>{ind.name}</span>
                <button onClick={closeMenu} className="text-[var(--muted)] hover:text-[var(--foreground)]" aria-label="Close">✕</button>
              </div>

              {/* What it does */}
              <p className="text-[11px] leading-relaxed text-[var(--foreground)]">{ind.description}</p>

              {/* The exact calculation behind the number */}
              <div className="rounded-lg border border-[var(--card-border)] bg-[var(--card-hover)] p-2">
                <p className="text-[9.5px] uppercase tracking-wider text-[var(--muted)] mb-1">
                  {ov.formula ? "Built-in calculation" : "How it's calculated"}
                </p>
                <p className="font-mono text-[10.5px] leading-relaxed break-words">
                  {baseSpec?.formula || ind.formula || "—"}
                </p>
                <button
                  onClick={() => {
                    const text = baseSpec?.formula || ind.formula || "";
                    if (text && typeof navigator !== "undefined") void navigator.clipboard?.writeText(text);
                  }}
                  className="mt-1 text-[10px] text-[var(--muted)] hover:text-[var(--foreground)] underline decoration-dotted"
                >
                  Copy this calculation
                </button>
                {ov.formula && (
                  <p className="mt-1.5 text-[10px] text-indigo-500 dark:text-indigo-300">
                    Replaced by your formula: <span className="font-mono break-words">{ov.formula}</span>
                  </p>
                )}
                <p className="text-[10px] text-[var(--muted)] mt-1.5">
                  Reading: {ind.direction === "higher" ? "higher is healthier" : ind.direction === "lower" ? "lower is healthier" : "middle of the band is healthiest"}
                  {" · "}score {scoreWithOverride(ind.value, base, ov).toFixed(1)} / 100
                </p>
              </div>

              {/* The actual level prices on the swing the Fib readings measure. */}
              {data.fib && (ind.id === "ta-fib-zone" || ind.id === "ta-fib-ext-pos") && (
                <div className="rounded-lg border border-[var(--card-border)] bg-[var(--card-hover)] p-2">
                  <p className="text-[9.5px] uppercase tracking-wider text-[var(--muted)] mb-1">
                    Levels on the last confirmed {data.fib.up ? "up" : "down"} swing
                  </p>
                  <p className="text-[10px] text-[var(--muted)] tabular-nums">
                    {data.fib.swingLow.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                    {" – "}
                    {data.fib.swingHigh.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                  </p>
                  <div className="grid grid-cols-2 gap-x-4 mt-1">
                    {data.fib.levels.map((lv) => (
                      <div
                        key={`${lv.kind}-${lv.ratio}`}
                        className="flex items-center justify-between gap-2 text-[10.5px] tabular-nums"
                      >
                        <span className="text-[var(--muted)]">
                          {lv.kind === "extension" ? "Ext" : "Ret"} {(lv.ratio * 100).toFixed(1)}%
                        </span>
                        <span>{lv.price.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <p className="text-[10px] text-[var(--muted)]">
                Scoring rule: <b className={changed ? "text-indigo-300" : "text-[var(--foreground)]"}>{formulaLabel(eff)}</b>
              </p>

              <label className="block">
                <span className="text-[10px] text-[var(--muted)]">Weight</span>
                <div className="flex items-center gap-2">
                  <input
                    type="range" min={0} max={10} step={0.5}
                    value={Math.min(10, w)}
                    onChange={(e) => setWeight(ind.id, Number(e.target.value))}
                    className="flex-1 accent-indigo-500"
                  />
                  <input
                    type="number" min={0} max={20} step={0.5}
                    value={w}
                    onChange={(e) => setWeight(ind.id, Math.max(0, Number(e.target.value)))}
                    className="w-16 px-2 py-1 bg-[var(--input-bg)] border border-[var(--input-border)] rounded tabular-nums focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                  />
                </div>
              </label>

              <label className="block">
                <span className="text-[10px] text-[var(--muted)]">Direction (what scores better)</span>
                <select
                  value={eff.direction}
                  onChange={(e) => setOverrides((m) => setFormulaOverride(m, ind.id, { direction: e.target.value as "higher" | "lower" | "band" }))}
                  className="w-full mt-0.5 px-2 py-1 bg-[var(--input-bg)] border border-[var(--input-border)] rounded focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                >
                  <option value="higher">Higher is better</option>
                  <option value="lower">Lower is better</option>
                  <option value="band">Healthy band (peak in the middle)</option>
                </select>
              </label>

              <div className="flex items-end gap-2">
                <label className="flex-1">
                  <span className="text-[10px] text-[var(--muted)]">{eff.direction === "higher" ? "Bad (→0)" : eff.direction === "lower" ? "Good (→100)" : "Band low"}</span>
                  <input
                    type="number" step="any"
                    value={eff.thresholds[0]}
                    onChange={(e) => setOverrides((m) => setFormulaOverride(m, ind.id, { thresholds: [Number(e.target.value), eff.thresholds[1]] }))}
                    className="w-full mt-0.5 px-2 py-1 bg-[var(--input-bg)] border border-[var(--input-border)] rounded tabular-nums focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                  />
                </label>
                <label className="flex-1">
                  <span className="text-[10px] text-[var(--muted)]">{eff.direction === "higher" ? "Good (→100)" : eff.direction === "lower" ? "Bad (→0)" : "Band high"}</span>
                  <input
                    type="number" step="any"
                    value={eff.thresholds[1]}
                    onChange={(e) => setOverrides((m) => setFormulaOverride(m, ind.id, { thresholds: [eff.thresholds[0], Number(e.target.value)] }))}
                    className="w-full mt-0.5 px-2 py-1 bg-[var(--input-bg)] border border-[var(--input-border)] rounded tabular-nums focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                  />
                </label>
              </div>

              {/* ─── Edit the indicator itself: formula and every other field ─── */}
              {draft && (
                <div className="rounded-lg border border-[var(--card-border)] p-2 space-y-2">
                  <p className="text-[9.5px] uppercase tracking-wider text-[var(--muted)]">
                    Edit this indicator {baseSpec ? "— leave a field blank to keep the built-in" : ""}
                  </p>

                  <label className="block">
                    <span className="text-[10px] text-[var(--muted)]">Formula (replaces the calculation above)</span>
                    <textarea
                      value={draft.formula}
                      rows={2}
                      maxLength={MAX_FORMULA_LEN}
                      spellCheck={false}
                      placeholder={baseSpec?.formula ? "e.g. rsi(close, 9)" : "e.g. (close - sma(close, 20)) / sma(close, 20) * 100"}
                      onChange={(e) => setFieldDraft({ ...draft, formula: e.target.value })}
                      onBlur={(e) => commitOverrideField("formula", e.target.value)}
                      onPaste={(e) => {
                        const pasted = e.clipboardData.getData("text");
                        if (!pasted.trim()) return;
                        e.preventDefault();
                        const res = normalizePastedFormula(pasted);
                        setPasteNotes([...res.notes, ...res.warnings]);
                        const next = res.text.slice(0, MAX_FORMULA_LEN);
                        setFieldDraft({ ...draft, formula: next });
                        commitOverrideField("formula", next);
                      }}
                      className="w-full mt-0.5 px-2 py-1 bg-[var(--input-bg)] border border-[var(--input-border)] rounded font-mono text-[10.5px] focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                    {formulaErr ? (
                      <span className="block mt-0.5 text-[10px] text-[var(--danger)]">{formulaErr}</span>
                    ) : (
                      <span className="block mt-0.5 text-[9.5px] leading-relaxed text-[var(--muted)]">
                        Saved when the box loses focus · variables {Object.keys(VARS).join(", ")} · functions{" "}
                        {Object.keys(FUNCS).join("(), ")}()
                      </span>
                    )}
                  </label>

                  <div className="flex items-end gap-2">
                    <label className="flex-1">
                      <span className="text-[10px] text-[var(--muted)]">Name</span>
                      <input
                        value={draft.name}
                        maxLength={MAX_OVERRIDE_NAME}
                        placeholder={baseSpec?.name ?? ""}
                        onChange={(e) => setFieldDraft({ ...draft, name: e.target.value })}
                        onBlur={(e) => commitOverrideField("name", e.target.value)}
                        className="w-full mt-0.5 px-2 py-1 bg-[var(--input-bg)] border border-[var(--input-border)] rounded focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                      />
                    </label>
                    <label className="w-16">
                      <span className="text-[10px] text-[var(--muted)]">Unit</span>
                      <input
                        value={draft.unit}
                        maxLength={MAX_OVERRIDE_UNIT}
                        placeholder={baseSpec?.unit || "—"}
                        onChange={(e) => setFieldDraft({ ...draft, unit: e.target.value })}
                        onBlur={(e) => commitOverrideField("unit", e.target.value)}
                        className="w-full mt-0.5 px-2 py-1 bg-[var(--input-bg)] border border-[var(--input-border)] rounded focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                      />
                    </label>
                  </div>

                  <label className="block">
                    <span className="text-[10px] text-[var(--muted)]">Description</span>
                    <input
                      value={draft.description}
                      maxLength={MAX_OVERRIDE_DESC}
                      placeholder={baseSpec?.description ?? ""}
                      onChange={(e) => setFieldDraft({ ...draft, description: e.target.value })}
                      onBlur={(e) => commitOverrideField("description", e.target.value)}
                      className="w-full mt-0.5 px-2 py-1 bg-[var(--input-bg)] border border-[var(--input-border)] rounded focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                  </label>

                  <p className="text-[9.5px] leading-relaxed text-[var(--muted)]">
                    Edits apply wherever this indicator is scored: the composite, the score history and any backtest run
                    from this app. A built-in whose formula you replace is listed with your formula in the panel below.
                  </p>
                </div>
              )}

              <div className="flex items-center justify-between pt-1">
                <button
                  onClick={() => setOverrides((m) => clearFormulaOverride(m, ind.id))}
                  disabled={!changed}
                  className="px-2 py-1 rounded border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--foreground)] disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Reset to built-in
                </button>
                <button
                  onClick={() => { setWeight(ind.id, 0); closeMenu(); }}
                  className="px-2 py-1 rounded border border-[var(--card-border)] text-[var(--muted)] hover:text-[var(--foreground)]"
                >
                  Exclude
                </button>
              </div>
              <p className="text-[10px] text-[var(--muted)]">
                Raw {ind.value.toLocaleString(undefined, { maximumFractionDigits: 3 })}{ind.unit !== "$" ? ` ${ind.unit}` : ""} → score {scoreWithOverride(ind.value, base, ov).toFixed(1)}
              </p>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
