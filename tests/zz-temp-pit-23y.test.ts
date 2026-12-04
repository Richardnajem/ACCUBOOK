import { describe, it } from "vitest";
import fs from "node:fs";
import { getDailyBars } from "../src/lib/market-data";
import { computeMegaScoreSeries } from "../src/lib/mega-score";
import { sma } from "../src/lib/ta";
import { runRotation, type RotationSeriesInput } from "../src/lib/rotation";

const YEARS = 23;

// A 23-year point-in-time crawl over the S&P membership: network-bound and
// good for an hour, so it only runs when asked (same rule as the other sweeps):
//   PIT_23Y=1 npx vitest run tests/zz-temp-pit-23y.test.ts --disableConsoleIntercept
const RUN = process.env.PIT_23Y === "1";
const PIT_CSV = "tmp/sp500-pit.csv";

type Entry = { ticker: string; start: string; end: string | null };
const entries: Entry[] = fs.existsSync(PIT_CSV)
  ? fs
      .readFileSync(PIT_CSV, "utf8")
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .map((line) => {
        const [ticker, start, end] = line.split(",");
        return { ticker: ticker.trim(), start: start.trim(), end: end?.trim() || null };
      })
  : [];

const symbols = [...new Set(entries.map((e) => e.ticker))].sort();
console.log(`membership rows ${entries.length}, unique tickers ${symbols.length}`);

async function loadOne(symbol: string): Promise<RotationSeriesInput | null> {
  try {
    const { bars } = await getDailyBars(symbol, YEARS);
    if (bars.length < 300) throw new Error(`only ${bars.length} bars`);
    const raw = computeMegaScoreSeries({
      high: bars.map((b) => b.high),
      low: bars.map((b) => b.low),
      close: bars.map((b) => b.close),
      volume: bars.map((b) => b.volume),
      open: bars.map((b) => b.open),
    }).score;
    const smoothed = sma(raw, 5);
    return {
      symbol,
      dates: bars.map((b) => b.date.slice(0, 10)),
      close: bars.map((b) => b.close),
      score: smoothed.map((v) => (Number.isFinite(v) ? v : null)),
    };
  } catch {
    return null;
  }
}

const line = (label: string, r: ReturnType<typeof runRotation>) => {
  const m = r.metrics;
  console.log(
    `${label.padEnd(40)} ${r.start}->${r.end}  ${m.totalPct.toFixed(0)}% / CAGR ${m.cagrPct.toFixed(2)}% / Sharpe ${m.sharpe.toFixed(2)} / DD ${m.maxDrawdownPct.toFixed(1)}% / exp ${(m.exposure * 100).toFixed(0)}% / stops ${m.drawdownStops} / rebal ${m.rebalances}`
  );
};
const bench = (label: string, r: ReturnType<typeof runRotation>) => {
  const m = r.metrics;
  console.log(
    `${label.padEnd(40)} ${r.start}->${r.end}  ${m.benchmarkTotalPct.toFixed(0)}% / CAGR ${m.benchmarkCagrPct.toFixed(2)}% / DD ${m.benchmarkMaxDrawdownPct.toFixed(1)}%`
  );
};

(RUN ? describe : describe.skip)("temp PIT 23-year check", () => {
  it("re-runs the point-in-time S&P 500 rotation", async () => {
    const series: RotationSeriesInput[] = [];
    const missing: string[] = [];
    let index = 0;
    const worker = async () => {
      while (index < symbols.length) {
        const symbol = symbols[index++];
        const s = await loadOne(symbol);
        if (s) series.push(s);
        else missing.push(symbol);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    console.log(`loaded ${series.length}, unloadable ${missing.length}`);
    fs.writeFileSync("tmp/pit-missing.txt", missing.sort().join("\n"));

    const membership = (date: string) =>
      entries.filter((e) => e.start <= date && (!e.end || date <= e.end)).map((e) => e.ticker);

    const base = { topN: 10 };
    const results: Array<[string, ReturnType<typeof runRotation>]> = [];
    const push = (label: string, r: ReturnType<typeof runRotation>) => {
      results.push([label, r]);
      line(label, r);
    };
    const first = runRotation(series, { ...base, topN: 5, membership });
    bench("equal-weight buy & hold", first);
    push("top 5, momentum + score", first);
    push("top 10, momentum + score", runRotation(series, { ...base, membership }));
    push("top 20, momentum + score", runRotation(series, { ...base, topN: 20, membership }));
    push("top 10, pure momentum", runRotation(series, { ...base, momentumWeight: 1, membership }));
    push("top 10, no trend filter", runRotation(series, { ...base, trendFilter: false, membership }));
    push("top 10, half below 200d", runRotation(series, { ...base, regimeExposure: 0.5, membership }));
    push("top 10, half + 15% stop", runRotation(series, { ...base, regimeExposure: 0.5, drawdownStopPct: 15, membership }));
    const half = results.find(([l]) => l.startsWith("top 10, half below"))![1];
    bench("equal-weight buy & hold (same window)", half);
    fs.writeFileSync(
      "tmp/pit-result.json",
      JSON.stringify(results.map(([label, r]) => ({ label, metrics: r.metrics, start: r.start, end: r.end })), null, 2)
    );
  }, 5_400_000);
});
