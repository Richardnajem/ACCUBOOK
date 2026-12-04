// API-route tests. The routes are what the UI actually calls, and /api/import
// is the path money data enters the app through — so these exercise handlers
// end-to-end (parse → commit → query) rather than only the pure libraries.
//
// The database is isolated to a temp file BEFORE any route module loads:
// db.ts reads STOCKFOLIO_DB_PATH at import time.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as XLSX from "xlsx";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "stockfolio-api-"));
process.env.STOCKFOLIO_DB_PATH = path.join(TMP, "portfolio.db");

const tradesRoute = await import("../src/app/api/trades/route");
const importRoute = await import("../src/app/api/import/route");
const pricesRoute = await import("../src/app/api/import/prices/route");
const backupRoute = await import("../src/app/api/backup/route");
const megaIndicatorRoute = await import("../src/app/api/mega-indicator/route");
const db = await import("../src/lib/db");

/** Route handlers are typed against NextRequest; a plain Request satisfies
 *  them at runtime because none of them touch Next-only fields. */
function req(url: string, init?: RequestInit): Request {
  return new Request(`http://127.0.0.1${url}`, init);
}
function jsonReq(url: string, method: string, body: unknown): Request {
  return req(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

describe("schema migrations", () => {
  it("runs to the current version and stamps user_version", () => {
    const d = db.getDb();
    expect(db.SCHEMA_VERSION).toBeGreaterThan(0);
    expect(Number(d.pragma("user_version", { simple: true }))).toBe(db.SCHEMA_VERSION);
    // Base tables exist for a brand-new database (the first-run bug this
    // schema module was written to fix).
    for (const table of ["trades", "watchlist", "app_settings", "price_bars", "price_meta"]) {
      expect(
        d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(table),
      ).toEqual({ n: 1 });
    }
  });
});

describe("GET/POST /api/trades", () => {
  it("returns the seeded ledger", async () => {
    const res = await tradesRoute.GET();
    expect(res.ok).toBe(true);
    const { trades } = (await res.json()) as { trades: unknown[] };
    expect(trades.length).toBeGreaterThan(0);
  });

  it("rejects invalid input with 400", async () => {
    const badType = await tradesRoute.POST(jsonReq("/api/trades", "POST", { date: "2026-01-01", type: "yolo" }) as never);
    expect(badType.status).toBe(400);

    const noSymbol = await tradesRoute.POST(
      jsonReq("/api/trades", "POST", { date: "2026-01-01", type: "buy", shares: 1, price: 10 }) as never,
    );
    expect(noSymbol.status).toBe(400);
  });

  it("rejects selling more than is held", async () => {
    const res = await tradesRoute.POST(
      jsonReq("/api/trades", "POST", {
        date: "2026-01-02",
        type: "sell",
        symbol: "ZZZZ",
        shares: 5,
        price: 10,
      }) as never,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/only hold/i);
  });

  it("accepts a valid buy and it shows up in the ledger", async () => {
    const before = ((await (await tradesRoute.GET()).json()) as { trades: unknown[] }).trades.length;
    const res = await tradesRoute.POST(
      jsonReq("/api/trades", "POST", {
        date: "2026-01-03",
        type: "buy",
        symbol: "MSFT",
        shares: 3,
        price: 400,
        fees: 1,
      }) as never,
    );
    expect(res.ok).toBe(true);
    const after = ((await (await tradesRoute.GET()).json()) as { trades: unknown[] }).trades.length;
    expect(after).toBe(before + 1);
  });
});

describe("POST/PUT /api/import (trade import)", () => {
  it("parses a broker workbook and commits it exactly once", async () => {
    // Cash rows (dividends) need an Amount column: shares+price only covers
    // buys and sells, which is exactly how the importer classifies them.
    const sheet = XLSX.utils.aoa_to_sheet([
      ["Date", "Description", "Symbol", "Shares", "Price", "Amount"],
      ["2026-02-03", "BUY 10 AAPL @ 150.25", "AAPL", "10", "150.25", ""],
      ["2026-02-10", "SELL 5 AAPL @ 160.50", "AAPL", "5", "160.50", ""],
      ["2026-02-15", "AAPL dividend", "AAPL", "", "", "12.00"],
      // Empty row — importers must skip, not crash.
      ["", "", "", "", "", ""],
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, "Sheet1");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as ArrayBuffer;

    const form = new FormData();
    form.append("file", new File([buf], "broker-feb.xlsx", { type: "application/octet-stream" }));
    const preview = await importRoute.POST(new Request("http://127.0.0.1/api/import", { method: "POST", body: form }) as never);
    expect(preview.ok).toBe(true);
    const parsed = (await preview.json()) as { totalRows: number; rows: Array<Record<string, unknown>> };
    expect(parsed.totalRows).toBe(3);

    const before = ((await (await tradesRoute.GET()).json()) as { trades: unknown[] }).trades.length;

    const commit = await importRoute.PUT(
      jsonReq("/api/import", "PUT", { rows: parsed.rows }) as never,
    );
    expect(commit.ok).toBe(true);
    expect(((await commit.json()) as { inserted: number }).inserted).toBe(3);

    const after = ((await (await tradesRoute.GET()).json()) as { trades: unknown[] }).trades.length;
    expect(after).toBe(before + 3);

    // Re-importing the same file must not duplicate anything.
    const again = await importRoute.PUT(jsonReq("/api/import", "PUT", { rows: parsed.rows }) as never);
    const againBody = (await again.json()) as { inserted: number; skipped: number };
    expect(againBody.inserted).toBe(0);
    expect(againBody.skipped).toBe(3);
    const finalCount = ((await (await tradesRoute.GET()).json()) as { trades: unknown[] }).trades.length;
    expect(finalCount).toBe(after);
  });

  it("rejects an empty commit", async () => {
    const res = await importRoute.PUT(jsonReq("/api/import", "PUT", { rows: [] }) as never);
    expect(res.status).toBe(400);
  });
});

describe("price workbook import (/api/import/prices)", () => {
  const WORKBOOK = fileURLToPath(new URL("../tehnival analysis 19926.xlsx", import.meta.url));
  const hasWorkbook = fs.existsSync(WORKBOOK);
  // Personal fixture: gitignored, so it exists on the dev machine and never on
  // a CI runner — run when present, skip when not (same rule as
  // technical-workbook.test.ts).

  it("parses the real workbook (eight sheets)", { skip: !hasWorkbook, timeout: 30000 }, async () => {
    const buf = fs.readFileSync(WORKBOOK);
    const form = new FormData();
    form.append("file", new File([buf], "tehnival analysis 19926.xlsx"));
    const res = await pricesRoute.POST(new Request("http://127.0.0.1/api/import/prices", { method: "POST", body: form }) as never);
    expect(res.ok).toBe(true);
    const body = (await res.json()) as { totalRows: number; rows: unknown[]; sheets?: unknown };
    expect(body.totalRows).toBeGreaterThan(0);
    expect(body.rows.length).toBeGreaterThan(0);
  });

  it("parses a synthetic price workbook without the personal fixture", async () => {
    const sheet = XLSX.utils.aoa_to_sheet([
      ["Date", "Open", "High", "Low", "Close", "Volume"],
      ["2026-01-02", 100, 105, 99, 104, 1234567],
      ["2026-01-03", 104, 106, 102, 105.5, 987654],
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, "Prices");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as ArrayBuffer;

    const form = new FormData();
    form.append("file", new File([buf], "prices.xlsx"));
    const res = await pricesRoute.POST(new Request("http://127.0.0.1/api/import/prices", { method: "POST", body: form }) as never);
    expect(res.ok).toBe(true);
    expect(((await res.json()) as { totalRows: number }).totalRows).toBeGreaterThan(0);
  });
});

describe("backup / restore (/api/backup)", () => {
  it("snapshots, lists and restores — and the restored database still works", async () => {
    const before = ((await (await tradesRoute.GET()).json()) as { trades: unknown[] }).trades.length;

    // 1. Snapshot the current state.
    const create = await backupRoute.POST(jsonReq("/api/backup", "POST", { action: "create", label: "test" }) as never);
    expect(create.ok).toBe(true);
    const created = (await create.json()) as { backup: { name: string; sizeBytes: number } };
    expect(created.backup.sizeBytes).toBeGreaterThan(0);

    // 2. Change the data.
    await tradesRoute.POST(
      jsonReq("/api/trades", "POST", {
        date: "2026-03-01",
        type: "buy",
        symbol: "TSLA",
        shares: 1,
        price: 100,
      }) as never,
    );
    expect(((await (await tradesRoute.GET()).json()) as { trades: unknown[] }).trades.length).toBe(before + 1);

    // 3. The snapshot is listed.
    const list = await backupRoute.GET();
    const listed = (await list.json()) as { backups: Array<{ name: string }> };
    expect(listed.backups.some((b) => b.name === created.backup.name)).toBe(true);

    // 4. Restore it: the trade from step 2 must be gone.
    const restore = await backupRoute.POST(
      jsonReq("/api/backup", "POST", { action: "restore", name: created.backup.name }) as never,
    );
    expect(restore.status).toBe(200);
    expect(((await restore.json()) as { ok: boolean }).ok).toBe(true);

    const after = ((await (await tradesRoute.GET()).json()) as { trades: unknown[] }).trades.length;
    expect(after).toBe(before);

    // 5. The database is fully usable after the swap (reopened + re-migrated).
    expect(Number(db.getDb().pragma("user_version", { simple: true }))).toBe(db.SCHEMA_VERSION);
  });

  it("refuses path traversal", async () => {
    const res = await backupRoute.POST(
      jsonReq("/api/backup", "POST", { action: "restore", name: "../../portfolio.db" }) as never,
    );
    expect(res.status).toBe(400);
  });
});

describe("GET /api/mega-indicator (the payload the dashboard renders)", () => {
  const SYMBOL = "ZZTA";

  it("computes the indicators added with the new workbook", async () => {
    // Bars go in through the real price-import route and come back out through
    // the Mega Indicator route — the same path the page takes. ~3.3 years of
    // daily bars ending today, because the route asks for 3 years and only
    // serves a symbol straight from the cache when the history covers that
    // window and reaches the last completed session. Imported symbols are not
    // refetched, so this never needs the network.
    const rows: Array<Record<string, unknown>> = [];
    const day = 86400_000;
    let px = 100;
    for (let i = 1199; i >= 0; i--) {
      const date = new Date(Date.now() - i * day).toISOString().slice(0, 10);
      const open = px;
      const close = Math.max(1, px + Math.sin(i / 23) * 1.1);
      rows.push({
        symbol: SYMBOL,
        date,
        open,
        high: Math.max(open, close) + 0.4,
        low: Math.min(open, close) - 0.4,
        close,
        volume: 1_000_000,
      });
      px = close;
    }
    const commit = await pricesRoute.PUT(jsonReq("/api/import/prices", "PUT", { rows }) as never);
    expect(commit.ok).toBe(true);

    const res = await megaIndicatorRoute.GET(
      req(`/api/mega-indicator?ticker=${SYMBOL}`) as never,
    );
    expect(res.ok).toBe(true);
    const body = (await res.json()) as {
      score: number;
      technicalError: string | null;
      indicators: Array<{
        id: string; name: string; value: number; score: number;
        formula: string; description: string;
      }>;
      flow: {
        date: string; score: number | null; label: string; basis: string;
        probe: unknown;
      } | null;
      fresh: boolean;
      fib: {
        swingHigh: number; swingLow: number; up: boolean;
        levels: Array<{ kind: string; ratio: number; price: number }>;
      } | null;
    };
    expect(body.technicalError).toBeNull();

    // An imported series is served as-is and never passed off as a live fetch:
    // the route asks for fresh bars, the import is authoritative, and the
    // payload says so instead of claiming a provider read.
    expect(body.fresh).toBe(false);

    // The Fibonacci readings ship the level prices their panel shows: five
    // retracements and four extensions, inside a real high/low range.
    expect(body.fib).not.toBeNull();
    expect(body.fib!.levels).toHaveLength(9);
    expect(body.fib!.swingHigh).toBeGreaterThan(body.fib!.swingLow);
    for (const lv of body.fib!.levels) expect(Number.isFinite(lv.price)).toBe(true);

    // The informed-flow reading ships with the same payload. A flat-volume
    // synthetic series has no volume baseline and no gap, so the honest
    // expectation is a reading that says so rather than a number.
    expect(body.flow).not.toBeNull();
    expect(body.flow!.basis.length).toBeGreaterThan(10);
    expect(body.flow!.probe).toBeNull();
    expect(body.flow!.basis).toContain("volume baseline flat");
    if (body.flow!.score !== null) {
      expect(body.flow!.score).toBeGreaterThanOrEqual(0);
      expect(body.flow!.score).toBeLessThanOrEqual(100);
    }

    for (const id of ["ta-williams-r", "ta-stochrsi-k", "ta-stochrsi-d"]) {
      const ind = body.indicators.find((i) => i.id === id);
      expect(ind, `${id} is missing from the dashboard payload`).toBeTruthy();
      expect(Number.isFinite(ind!.value), `${id} value: ${ind!.value}`).toBe(true);
      // The right-click inspector renders these, so they must be filled in.
      expect(ind!.description.length, `${id} description`).toBeGreaterThan(10);
      expect(ind!.formula.length, `${id} formula`).toBeGreaterThan(10);
      expect(ind!.score).toBeGreaterThanOrEqual(0);
      expect(ind!.score).toBeLessThanOrEqual(100);
    }

    const wr = body.indicators.find((i) => i.id === "ta-williams-r")!;
    expect(wr.value).toBeGreaterThanOrEqual(-100);
    expect(wr.value).toBeLessThanOrEqual(0);
    for (const id of ["ta-stochrsi-k", "ta-stochrsi-d"]) {
      const v = body.indicators.find((i) => i.id === id)!.value;
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
    expect(body.score).toBeGreaterThanOrEqual(0);
    expect(body.score).toBeLessThanOrEqual(100);
  });
});
