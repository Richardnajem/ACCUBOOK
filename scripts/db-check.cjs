#!/usr/bin/env node
/**
 * Read-only ledger check.
 *
 * The expensive failure in a local portfolio is a book that no longer
 * reconciles: a trade row entered twice, a sell with no matching buy, a symbol
 * with no price bars. This script opens portfolio.db read-only and reports
 * those. It never writes, migrates or repairs anything.
 *
 *   npm run db:check
 *   npm run db:check -- --strict     (warnings also fail)
 *   STOCKFOLIO_DB_PATH=... npm run db:check
 */
const fs = require("fs");
const path = require("path");

const MOVING = new Set(["buy", "sell"]);

function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function fingerprint(trade) {
  return [
    trade.date,
    trade.type,
    trade.symbol ?? "",
    trade.shares ?? "",
    trade.price ?? "",
    trade.fees ?? 0,
  ].join("|");
}

/**
 * Pure part of the check, so it can be tested without a database.
 * It never changes the rows it receives.
 */
function inspectTrades(trades) {
  const errors = [];
  const warnings = [];
  const ordered = [...trades].sort(
    (a, b) => String(a.date).localeCompare(String(b.date)) || Number(a.id) - Number(b.id),
  );

  const held = new Map();
  const bought = new Map();
  const sold = new Map();
  const seen = new Map();

  for (const trade of ordered) {
    const shares = number(trade.shares);
    const price = number(trade.price);
    const label = `trade #${trade.id} (${trade.date} ${trade.type}${trade.symbol ? " " + trade.symbol : ""})`;

    if (MOVING.has(trade.type)) {
      if (!trade.symbol) errors.push(`${label}: ${trade.type} has no symbol`);
      if (!shares || shares <= 0) errors.push(`${label}: ${trade.type} has no positive share count`);
      if (!price || price <= 0) errors.push(`${label}: ${trade.type} has no positive price`);
    }
    if ((trade.type === "deposit" || trade.type === "withdrawal" || trade.type === "fee") && !price) {
      errors.push(`${label}: cash event has no amount`);
    }

    const key = fingerprint(trade);
    if (seen.has(key)) {
      warnings.push(`${label}: same date, type, symbol, shares, price and fees as trade #${seen.get(key)}`);
    } else {
      seen.set(key, trade.id);
    }

    if (!trade.symbol || !MOVING.has(trade.type)) continue;

    const symbol = String(trade.symbol).toUpperCase();
    const before = held.get(symbol) ?? 0;
    if (trade.type === "buy") {
      held.set(symbol, before + (shares ?? 0));
      bought.set(symbol, (bought.get(symbol) ?? 0) + (shares ?? 0));
    } else {
      sold.set(symbol, (sold.get(symbol) ?? 0) + (shares ?? 0));
      if ((shares ?? 0) > before + 1e-9) {
        errors.push(
          `${label}: sells ${shares} but only ${before} was held at that date (no shorting)`,
        );
      }
      held.set(symbol, Math.max(0, before - (shares ?? 0)));
    }
  }

  const holdings = [...held.entries()]
    .filter(([, shares]) => shares > 1e-9)
    .map(([symbol, shares]) => ({
      symbol,
      shares,
      bought: bought.get(symbol) ?? 0,
      sold: sold.get(symbol) ?? 0,
    }))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));

  for (const holding of holdings) {
    const arithmetic = holding.bought - holding.sold;
    if (Math.abs(arithmetic - holding.shares) > 1e-9) {
      errors.push(
        `${holding.symbol}: buys ${holding.bought} - sells ${holding.sold} = ${arithmetic}, but replay holds ${holding.shares}`,
      );
    }
  }

  return { holdings, errors, warnings, checked: ordered.length };
}

function openDatabase(file) {
  // Requiring here keeps the pure function usable without the native module.
  const Database = require("better-sqlite3");
  return new Database(file, { readonly: true, fileMustExist: true });
}

function inspectFile(file) {
  const db = openDatabase(file);
  try {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'trades'")
      .get();
    if (!table) throw new Error("no trades table in this database");

    const trades = db.prepare("SELECT * FROM trades ORDER BY date, id").all();
    const result = inspectTrades(trades);

    const hasBars = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'price_bars'")
      .get();
    const coverage = new Map();
    if (hasBars) {
      for (const row of db
        .prepare("SELECT symbol, COUNT(*) AS bars, MIN(date) AS first, MAX(date) AS last FROM price_bars GROUP BY symbol")
        .all()) {
        coverage.set(String(row.symbol).toUpperCase(), row);
      }
    }
    for (const holding of result.holdings) {
      const bars = coverage.get(holding.symbol);
      if (!bars || !bars.bars) {
        result.warnings.push(`${holding.symbol}: held but no price bars cached`);
      }
    }

    return { ...result, coverage, dbPath: file };
  } finally {
    db.close();
  }
}

function format(report) {
  const lines = [];
  lines.push(`Stockfolio ledger check — ${report.dbPath}`);
  lines.push(`${report.checked} trade rows · ${report.holdings.length} open symbol(s)`);
  lines.push("");
  if (report.holdings.length) {
    lines.push("Holdings (from the trade replay)");
    for (const holding of report.holdings) {
      const bars = report.coverage.get(holding.symbol);
      const priceNote = bars && bars.bars ? `${bars.bars} bars ${bars.first}..${bars.last}` : "no price bars";
      lines.push(
        `  ${holding.symbol.padEnd(8)} ${String(holding.shares).padStart(12)}  bought ${holding.bought} · sold ${holding.sold} · ${priceNote}`,
      );
    }
    lines.push("");
  }
  if (report.warnings.length) {
    lines.push(`Warnings (${report.warnings.length})`);
    for (const warning of report.warnings) lines.push(`  ! ${warning}`);
    lines.push("");
  }
  if (report.errors.length) {
    lines.push(`Errors (${report.errors.length})`);
    for (const error of report.errors) lines.push(`  x ${error}`);
    lines.push("");
  }
  lines.push(
    report.errors.length
      ? `FAILED — ${report.errors.length} error(s), ${report.warnings.length} warning(s)`
      : `OK — ${report.warnings.length} warning(s)`,
  );
  return lines.join("\n");
}

function main(argv) {
  const strict = argv.includes("--strict");
  const explicit = argv.find((arg) => !arg.startsWith("-"));
  const file = path.resolve(
    explicit || process.env.STOCKFOLIO_DB_PATH || process.env.ACCUBOOKS_DB_PATH || path.join(process.cwd(), "portfolio.db"),
  );
  if (!fs.existsSync(file)) {
    console.error(`Stockfolio ledger check — no database at ${file}`);
    console.error("Start the app once, or set STOCKFOLIO_DB_PATH to the portfolio.db you want to check.");
    return 2;
  }
  try {
    const report = inspectFile(file);
    console.log(format(report));
    if (report.errors.length) return 1;
    if (strict && report.warnings.length) return 1;
    return 0;
  } catch (error) {
    console.error(`Stockfolio ledger check — could not read ${file}: ${error.message || error}`);
    return 2;
  }
}

module.exports = { inspectTrades, inspectFile };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
