// The informed-flow / probe detector: hermetics, synthetic bars only.
//
// Rules these tests protect:
//   · no history → null, never a zero pretending to be a reading;
//   · a reading at bar i does not change when later bars are appended (causal);
//   · a move that is entirely the market's earns no drift credit;
//   · a gap or wick is only reported as a probe on outlier volume, and always
//     labelled `daily-proxy`;
//   · up-side and down-side readings are mirror images.

import { describe, expect, it } from "vitest";
import type { Bar } from "../src/lib/market-data";
import {
  FLOW_DATA_NEEDED,
  FLOW_WINDOW,
  MIN_FLOW_HISTORY,
  informedFlowSeries,
  latestFlowReading,
  probeEvents,
  robustZ,
} from "../src/lib/flow-anomalies";

function makeBars(n: number, fn: (i: number) => Partial<Bar> = () => ({})): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    // a flat micro-oscillation: price barely moves and OBV nets to ~0, so a
    // single 4 % day with 5× volume is the only thing in the window
    const base = 100 + (i % 2) * 0.02;
    return {
      date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
      open: base,
      high: base + 1,
      low: base - 1,
      close: base,
      // alternating 900 / 1100 so the MAD is 100 and a z-score exists
      volume: i % 2 === 0 ? 900 : 1100,
      ...fn(i),
    };
  });
}

/** Append a deliberate accumulation day: +4% close, 5× volume, closed on the high. */
function withSurge(bars: Bar[]): Bar[] {
  const last = bars[bars.length - 1];
  const next = makeBars(bars.length + 1).slice(-1)[0];
  return [
    ...bars,
    {
      date: next.date,
      open: last.close,
      high: last.close * 1.05,
      low: last.close,
      close: last.close * 1.04,
      volume: 6000,
    },
  ];
}

/** Append a distribution day: −4% close, 5× volume, closed on the low. */
function withDump(bars: Bar[]): Bar[] {
  const last = bars[bars.length - 1];
  const next = makeBars(bars.length + 1).slice(-1)[0];
  return [
    ...bars,
    {
      date: next.date,
      open: last.close,
      high: last.close,
      low: last.close * 0.96,
      close: last.close * 0.96,
      volume: 6000,
    },
  ];
}

describe("robustZ", () => {
  it("is null when the sample has no spread", () => {
    expect(robustZ([100, 100, 100], 500)).toBeNull();
    expect(robustZ([], 500)).toBeNull();
  });

  it("scales by 1.4826·MAD", () => {
    // MAD of [900, 1100, 900, 1100] around 1000 is 100.
    expect(robustZ([900, 1100, 900, 1100], 1200)).toBeCloseTo(200 / (1.4826 * 100), 6);
  });
});

describe("informedFlowSeries", () => {
  it("refuses to score before it has history", () => {
    const out = informedFlowSeries(makeBars(20));
    expect(out).toHaveLength(20);
    for (const r of out) {
      expect(r.score).toBeNull();
      expect(r.label).toBe("quiet");
      expect(r.basis).toContain(String(MIN_FLOW_HISTORY));
    }
  });

  it("scores a volume-and-price surge as unusual accumulation", () => {
    const bars = withSurge(makeBars(MIN_FLOW_HISTORY + 20));
    const last = latestFlowReading(bars)!;
    expect(last.score).not.toBeNull();
    expect(last.score!).toBeGreaterThanOrEqual(75);
    expect(last.label).toBe("unusual");
    expect(last.side).toBe("accumulation");
    expect(last.components.volumeRatio!).toBeGreaterThan(4);
    expect(last.basis).toContain("× median");
  });

  it("mirrors the reading for a distribution day", () => {
    const bars = withDump(makeBars(MIN_FLOW_HISTORY + 20));
    const last = latestFlowReading(bars)!;
    expect(last.side).toBe("distribution");
    expect(last.components.driftT!).toBeLessThan(0);
    expect(last.components.obvSlope!).toBeLessThan(0);
  });

  it("is causal: appending future bars never rewrites a past reading", () => {
    const base = makeBars(MIN_FLOW_HISTORY + 30);
    const extended = withSurge(base);
    const before = informedFlowSeries(base);
    const after = informedFlowSeries(extended);
    for (let i = 0; i < before.length; i++) {
      expect(after[i].score).toBe(before[i].score);
      expect(after[i].probe).toEqual(before[i].probe);
    }
  });

  it("gives no drift credit to a move that is entirely the market's", () => {
    const bars = withSurge(makeBars(MIN_FLOW_HISTORY + 20));
    const last = latestFlowReading(bars, { market: bars })!;
    expect(last.components.driftT).toBeNull();
    expect(last.basis).toContain("drift n/a");
    // volume and participation are still real, so the score survives
    expect(last.score).not.toBeNull();
  });

  it("reports the window length it actually measured", () => {
    const out = informedFlowSeries(makeBars(MIN_FLOW_HISTORY + 20));
    expect(out[out.length - 1].basis).toContain(`over ${FLOW_WINDOW + 1} sessions`);
  });
});

describe("probe signatures", () => {
  const setup = makeBars(MIN_FLOW_HISTORY + 20);
  const prevClose = setup[setup.length - 1].close;

  it("flags a gap up that closes back through the previous close", () => {
    const bars: Bar[] = [
      ...setup,
      {
        date: "2026-06-01",
        open: prevClose * 1.03,
        high: prevClose * 1.035,
        low: prevClose * 0.99,
        close: prevClose * 0.995,
        volume: 6000,
      },
    ];
    const last = latestFlowReading(bars)!;
    expect(last.probe?.kind).toBe("gap-fade-up");
    expect(last.probe!.gapPct!).toBeCloseTo(3, 1);
    expect(last.probe?.scope).toBe("daily-proxy");
    expect(last.basis).toContain("gap-fade-up");
  });

  it("flags a lower wick that recovers on outlier volume", () => {
    const bars: Bar[] = [
      ...setup,
      {
        date: "2026-06-02",
        open: prevClose,
        high: prevClose * 1.01,
        low: prevClose * 0.94,
        close: prevClose * 1.005,
        volume: 8000,
      },
    ];
    const last = latestFlowReading(bars)!;
    expect(last.probe?.kind).toBe("lower-wick");
    expect(last.probe!.volumeZ!).toBeGreaterThanOrEqual(2);
  });

  it("does not call a wick a probe on ordinary volume", () => {
    const bars: Bar[] = [
      ...setup,
      {
        date: "2026-06-03",
        open: prevClose,
        high: prevClose * 1.01,
        low: prevClose * 0.94,
        close: prevClose * 1.005,
        volume: 1100,
      },
    ];
    expect(latestFlowReading(bars)!.probe).toBeNull();
  });

  it("lists probe events newest first", () => {
    const bars: Bar[] = [
      ...setup,
      {
        date: "2026-06-04",
        open: prevClose * 1.03,
        high: prevClose * 1.04,
        low: prevClose * 0.99,
        close: prevClose * 0.995,
        volume: 6000,
      },
      {
        date: "2026-06-05",
        open: prevClose,
        high: prevClose * 1.01,
        low: prevClose * 0.94,
        close: prevClose * 1.005,
        volume: 8000,
      },
    ];
    const events = probeEvents(bars);
    expect(events.map((e) => e.probe?.kind)).toEqual(["lower-wick", "gap-fade-up"]);
  });

  it("states what tick data would be needed for real sniping detection", () => {
    expect(FLOW_DATA_NEEDED).toContain("TAQ");
    expect(FLOW_DATA_NEEDED).toContain("cannot");
  });
});
