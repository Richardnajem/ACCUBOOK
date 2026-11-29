import { NextRequest, NextResponse } from "next/server";
import { getTrades } from "@/lib/db";
import { buildPortfolio } from "@/lib/portfolio";
import { getLiveQuote } from "@/lib/live-quotes";
import { fetchCompanyResearch } from "@/lib/research";
import { percentileRank, scoreCompany } from "@/lib/analytics/scoring";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface ScoredRow {
  symbol: string;
  name: string | null;
  fiscalYear: number | null;
  currency: string | null;
  marketCap: number | null;
  price: number | null;
  sic: string | null;
  /** 2-digit SIC division used for the within-cohort percentile. */
  sector: string | null;
  /** Where this composite sits among same-sector holdings, when the cohort is
   *  large enough to mean anything (≥ 5). Null otherwise — never a rank built
   *  on two companies. */
  sectorRank: { percentile: number; cohortSize: number } | null;
  /** The same question against the whole book rather than the sector. */
  bookRank: { percentile: number; cohortSize: number } | null;
  scores: ReturnType<typeof scoreCompany> | null;
  error: string | null;
  notes: string[];
}

/** Smallest cohort that gets a percentile; below this a "rank" is noise. */
const MIN_COHORT = 5;

/**
 * GET /api/analytics/scores
 *
 * Runs the fundamental scorecard (Piotroski, Altman, Beneish, Sloan, DuPont,
 * Graham, Magic Formula, PEG, EV/EBITDA, FCF yield, owner earnings) for every
 * held symbol, using SEC XBRL annual statements already fetched by the research
 * module. This is the only analytics endpoint that hits the network (SEC), so
 * the page loads it on demand instead of on every visit.
 *
 * Symbols without an SEC registrant (ETFs, funds, non-US listings) come back
 * with `scores: null` and an explanatory `error` — never with fabricated
 * fundamentals.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const limit = Math.min(40, Math.max(1, Number(searchParams.get("limit") ?? 25)));
  const snapshot = buildPortfolio(getTrades());
  const symbols = snapshot.positions.filter((p) => p.shares > 0).map((p) => p.symbol).slice(0, limit);
  if (symbols.length === 0) {
    return NextResponse.json({ rows: [], note: "No open positions — add a holding first." });
  }

  const rows: ScoredRow[] = [];
  // SEC asks for at most ~10 requests/second; 3 concurrent keeps us well under
  // that while still finishing a 20-name portfolio in a few seconds.
  const queue = [...symbols];
  const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
    while (queue.length > 0) {
      const symbol = queue.shift();
      if (!symbol) break;
      let quote: { price: number | null } | null = null;
      try {
        const q = await getLiveQuote(symbol);
        const price = q.displayPrice ?? q.price;
        if (price && price > 0) quote = { price };
      } catch {
        quote = null;
      }
      try {
        const research = await fetchCompanyResearch({
          ticker: symbol,
          // Scoring reads the statements only — the 5-source cross-check is on
          // the research page, where one company at a time is on screen.
          verify: false,
          // Ten fiscal years: the Graham decade tests and a decade-long EPS
          // CAGR were unreachable from the 5-year research window.
          maxYears: 10,
          quote: quote
            ? {
                price: quote.price,
                previousClose: null,
                changePercent: null,
                dayHigh: null,
                dayLow: null,
                marketState: null,
                tradeTime: null,
                source: null,
              }
            : null,
        });
        const price = research.quote?.price ?? quote?.price ?? null;
        rows.push({
          symbol,
          name: research.profile.name,
          fiscalYear: research.annual[0]?.fy ?? null,
          currency: research.currency,
          marketCap: research.valuation.marketCap,
          price,
          sic: research.profile.sic ?? null,
          sector: research.profile.sic ? research.profile.sic.slice(0, 2) : null,
          sectorRank: null,
          bookRank: null,
          scores: scoreCompany(research.annual, research.valuation.marketCap, price, {
            sic: research.profile.sic ?? null,
          }),
          error: null,
          notes: research.notes.slice(0, 4),
        });
      } catch (e) {
        rows.push({
          symbol,
          name: null,
          fiscalYear: null,
          currency: null,
          marketCap: null,
          price: quote?.price ?? null,
          sic: null,
          sector: null,
          sectorRank: null,
          bookRank: null,
          scores: null,
          error: e instanceof Error ? e.message : "Research failed.",
          notes: [],
        });
      }
    }
  });
  await Promise.all(workers);

  // ─── Within-sector percentile ────────────────────────────────────────────
  // Absolute anchors mostly answer "is this a mature profitable company", so
  // mega caps cluster at the top. A same-SIC-cohort percentile answers the
  // question a portfolio actually asks, and it is only reported where the
  // cohort is big enough to hold a rank.
  const bySector = new Map<string, ScoredRow[]>();
  for (const row of rows) {
    if (row.sector === null || row.scores?.composite == null) continue;
    const list = bySector.get(row.sector) ?? [];
    list.push(row);
    bySector.set(row.sector, list);
  }
  for (const list of bySector.values()) {
    if (list.length < MIN_COHORT) continue;
    const values = list.map((r) => r.scores!.composite!);
    for (const row of list) {
      const pct = percentileRank(values, row.scores!.composite!);
      if (pct !== null) row.sectorRank = { percentile: pct, cohortSize: list.length };
    }
  }

  // And against the whole book, which is the cohort the page is actually about.
  const scored = rows.filter((r) => r.scores?.composite != null);
  if (scored.length >= MIN_COHORT) {
    const values = scored.map((r) => r.scores!.composite!);
    for (const row of scored) {
      const pct = percentileRank(values, row.scores!.composite!);
      if (pct !== null) row.bookRank = { percentile: pct, cohortSize: scored.length };
    }
  }

  rows.sort((a, b) => {
    const av = a.scores?.composite;
    const bv = b.scores?.composite;
    if (av === null || av === undefined) return 1;
    if (bv === null || bv === undefined) return -1;
    return bv - av;
  });

  return NextResponse.json({
    rows,
    note:
      "Scores are computed from filed annual statements only. Missing inputs make a score unavailable (shown as —), never zero. Thresholds are conventions, not predictions; this is not investment advice.",
  });
}
