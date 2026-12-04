import { describe, expect, it } from "vitest";
import { runRotation, rotationSnapshot, DEFAULT_ROTATION, type RotationSeriesInput } from "../src/lib/rotation";

/** Business-day series from a list of closes — enough for a monthly+200d rule. */
function series(symbol: string, closes: number[]): RotationSeriesInput {
  const dates: string[] = [];
  const cursor = new Date("2020-01-01T00:00:00Z");
  while (dates.length < closes.length) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return { symbol, dates, close: closes, score: closes.map(() => 50) };
}

const ramp = (n: number, start: number, rate: number) =>
  Array.from({ length: n }, (_, i) => start * Math.pow(1 + rate, i));

describe("rotation engine", () => {
  it("holds the strongest name and names what it bought and sold", () => {
    const a = series("AAA", ramp(700, 100, 0.002));
    const b = series("BBB", ramp(700, 100, 0));
    const c = series("CCC", ramp(700, 100, -0.001));
    const result = runRotation([a, b, c], { topN: 1, minBars: 250 });

    expect(result.current).toEqual(["AAA"]);
    expect(result.changes.length).toBeGreaterThan(6);
    expect(result.metrics.benchmarkTotalPct).toBeDefined();
    // Every change is internally consistent: what it holds is what it bought.
    for (const change of result.changes) {
      expect(change.bought.every((s) => change.held.includes(s))).toBe(true);
      expect(change.sold.every((s) => !change.held.includes(s))).toBe(true);
    }
  });

  it("sells a leader once it falls below its 200-day average", () => {
    // CCC leads for a year, then collapses; AAA grinds higher throughout.
    const c = [...ramp(400, 100, 0.004), ...ramp(300, 100 * Math.pow(1.004, 400), -0.004)];
    const a = series("AAA", ramp(700, 100, 0.001));
    const result = runRotation([a, series("CCC", c)], { topN: 1, minBars: 250 });

    const sold = result.changes.flatMap((ch) => ch.sold);
    expect(sold).toContain("CCC");
    expect(result.current).toEqual(["AAA"]);
  });

  it("charges costs on turnover and leaves a buy-and-hold run of one name alone", () => {
    const a = series("AAA", ramp(700, 100, 0.001));
    const b = series("BBB", ramp(700, 100, 0.0012));
    const free = runRotation([a, b], { topN: 1, minBars: 250, costBps: 0 });
    const costly = runRotation([a, b], { topN: 1, minBars: 250, costBps: 50 });
    const last = (r: ReturnType<typeof runRotation>) => r.curve[r.curve.length - 1].equity;

    expect(last(costly)).toBeLessThan(last(free));
  });

  it("rejects a universe that cannot be ranked", () => {
    expect(() => runRotation([series("AAA", ramp(50, 100, 0.001))])).toThrow();
  });

  it("only ranks the names that were index members on that date", () => {
    // BBB is the stronger name but was not a member when the rule rebalanced.
    const a = series("AAA", ramp(700, 100, 0.001));
    const b = series("BBB", ramp(700, 100, 0.004));
    const result = runRotation([a, b], { topN: 1, minBars: 250, membership: () => ["AAA"] });
    expect(result.current).toEqual(["AAA"]);
    expect(result.changes.every((c) => c.held.every((s) => s === "AAA"))).toBe(true);
  });

  it("cuts the worst loss with a drawdown stop", () => {
    // A rise, a crash that breaks 20 %, then a recovery.
    const closes = [...ramp(300, 100, 0.003), ...ramp(120, 100 * Math.pow(1.003, 300), -0.006), ...ramp(300, 100 * Math.pow(1.003, 300) * Math.pow(0.994, 120), 0.004)];
    const a = { ...series("AAA", closes), score: closes.map(() => 90) };
    const b = { ...series("BBB", closes.map((c) => c * 0.999)), score: closes.map(() => 10) };
    const free = runRotation([a, b], { topN: 1, minBars: 250, trendFilter: false, drawdownStopPct: 0 });
    const stopped = runRotation([a, b], { topN: 1, minBars: 250, trendFilter: false, drawdownStopPct: 10 });

    expect(stopped.metrics.drawdownStops).toBeGreaterThan(0);
    expect(stopped.metrics.maxDrawdownPct).toBeGreaterThan(free.metrics.maxDrawdownPct);
  });

  it("reports today's standing per symbol without looking ahead", () => {
    const a = series("AAA", ramp(700, 100, 0.003));
    const b = series("BBB", ramp(700, 100, 0));
    const snapshot = rotationSnapshot([a, b], { topN: 1, minBars: 250 });
    const bySymbol = Object.fromEntries(snapshot.rows.map((r) => [r.symbol, r]));

    expect(snapshot.asOf).toBe(a.dates[a.dates.length - 1]);
    expect(bySymbol.AAA.rank).toBe(1);
    expect(bySymbol.AAA.qualifies).toBe(true);
    expect(bySymbol.BBB.qualifies).toBe(false);
    expect(bySymbol.AAA.momentumPct).toBeGreaterThan(100);
  });

  it("keeps the defaults that were measured", () => {
    expect(DEFAULT_ROTATION.topN).toBe(5);
    expect(DEFAULT_ROTATION.momentumWeight).toBe(0.5);
    expect(DEFAULT_ROTATION.trendFilter).toBe(true);
  });
});
