import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { inspectTrades } = require("../scripts/db-check.cjs") as {
  inspectTrades: (trades: Array<Record<string, unknown>>) => {
    holdings: Array<{ symbol: string; shares: number; bought: number; sold: number }>;
    errors: string[];
    warnings: string[];
    checked: number;
  };
};

let id = 0;
function trade(partial: Record<string, unknown>) {
  id += 1;
  return {
    id,
    date: "2026-01-01",
    type: "buy",
    symbol: "AAPL",
    shares: 10,
    price: 100,
    fees: 0,
    notes: null,
    ...partial,
  };
}

describe("db:check", () => {
  it("reconciles a clean ledger", () => {
    const report = inspectTrades([
      trade({ date: "2026-01-01", type: "buy", shares: 10 }),
      trade({ date: "2026-02-01", type: "buy", shares: 5 }),
      trade({ date: "2026-03-01", type: "sell", shares: 4 }),
    ]);
    expect(report.errors).toEqual([]);
    expect(report.holdings).toEqual([{ symbol: "AAPL", shares: 11, bought: 15, sold: 4 }]);
  });

  it("fails a sell that is larger than the shares held on that date", () => {
    const report = inspectTrades([
      trade({ date: "2026-01-01", type: "buy", shares: 5 }),
      trade({ date: "2026-02-01", type: "sell", shares: 8 }),
    ]);
    expect(report.errors.some((error) => error.includes("only 5 was held"))).toBe(true);
    expect(report.holdings).toEqual([]);
  });

  it("reports a row entered twice without deleting it", () => {
    const row = { date: "2026-01-01", type: "buy", symbol: "AAPL", shares: 10, price: 100, fees: 0 };
    const report = inspectTrades([trade(row), trade(row)]);
    expect(report.warnings.some((warning) => warning.includes("same date, type, symbol"))).toBe(true);
  });

  it("fails a buy or sell with no symbol", () => {
    const report = inspectTrades([trade({ type: "buy", symbol: null })]);
    expect(report.errors.some((error) => error.includes("has no symbol"))).toBe(true);
  });
});
