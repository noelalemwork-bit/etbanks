import "server-only";
import type { Artifact, Board } from "../artifact";
import { internal } from "../server/db";

type Catalog = { text: string };
let catalog: Catalog | null = null;
let catalogAt = 0; // rebuilt every 10 min so a data push reaches the prompt

async function buildCatalog(): Promise<Catalog> {
  const banks = await internal<{ id: string; short_name: string; name: string; ownership: string; years: string }>(
    `SELECT b.id, b.short_name, b.name, b.ownership,
            (SELECT group_concat(fy_label, ', ') FROM (SELECT DISTINCT fy_label FROM financials f WHERE f.bank_id = b.id ORDER BY fiscal_year)) AS years
     FROM banks b ORDER BY b.id`,
  );
  const metrics = await internal<{ key: string; label: string; unit: string; statement: string; description: string }>(
    "SELECT key, label, unit, statement, description FROM metrics ORDER BY sort",
  );
  const coverage = await internal<{ metric: string; n: number }>(
    "SELECT metric, COUNT(*) AS n FROM financials GROUP BY metric",
  );
  const cov = new Map(coverage.map((c) => [c.metric, c.n]));
  const topics = await internal<{ key: string; label: string; members: string; n: number }>(
    `SELECT t.key, t.label,
            (SELECT group_concat(member, ', ') FROM (SELECT member FROM topic_members m WHERE m.topic = t.key ORDER BY sort)) AS members,
            (SELECT COUNT(DISTINCT bank_id || fiscal_year) FROM breakdown b WHERE b.topic = t.key) AS n
     FROM topics t ORDER BY sort`,
  );
  const text = [
    "BANKS (bank_id | short name | full name | ownership | fiscal years with data):",
    ...banks.map((b) => `- ${b.id} | ${b.short_name} | ${b.name} | ${b.ownership} | ${b.years ?? "none"}`),
    "",
    "METRICS (key | label | unit | statement | rows of data — sparse metrics are not reported by every bank):",
    ...metrics.map((m) => `- ${m.key} | ${m.label} | ${m.unit} | ${m.statement} | ${cov.get(m.key) ?? 0} — ${m.description}`),
    "",
    "BREAKDOWN TOPICS (topic | label | members | bank-years with data):",
    ...topics.map((t) => `- ${t.key} | ${t.label} | ${t.members} | ${t.n}`),
  ].join("\n");
  return { text };
}

const SCHEMA = `
DATABASE (SQLite / Cloudflare D1, read-only):

bank_year — ONE ROW PER BANK PER FISCAL YEAR. Start here for almost every question.
  bank_id, bank (short name), ownership ('state'|'private'), fiscal_year (INTEGER, year the FY ends), fy_label ('2023/24'),
  every metric key below as its own column (ETB amounts / counts / percent),
  derived ratios in PERCENT: loan_to_deposit_ratio, return_on_assets, return_on_equity (average balances when the prior year exists),
  cost_to_income_ratio, equity_to_assets, nii_share_of_income, net_to_pretax.

financials — LONG FORMAT, one row per (bank_id, fiscal_year, metric), with provenance:
  bank_id, bank, fiscal_year, fy_label, metric, metric_label, unit, value, report_id, page, raw_value (as printed),
  from_comparative (1 = taken from the next year's report comparative column), restated (1 = later report restated it).
  Select report_id and page when you need citations.

breakdown — NOTE-LEVEL DETAIL on a fixed vocabulary, one row per (bank_id, fiscal_year, topic, member):
  bank_id, bank, fiscal_year, fy_label, topic, member, member_label, value (ETB), share (percent of the topic total
  for that bank-year), report_id, page. Use for composition questions: loan book by sector, deposit mix,
  IFRS 9 stages (stage3 share ~ credit-impaired loans), income/fee/expense mix, investment mix.

statement_lines — EVERY LINE of each report's statements as printed (current-year column):
  bank_id, bank, fiscal_year, fy_label, statement ('financial_position'|'profit_or_loss'|'cash_flows'), seq (printed order),
  section, label, level, is_total, note_ref, metric (canonical key or NULL), value, raw_value, report_id, page.
  Use for bank-specific lines not in the metric list (match label with LIKE), or to show a statement as a table (ORDER BY seq).
  Labels differ between banks — do not compare banks on statement_lines labels; use bank_year/breakdown for comparisons.

banks(id, name, short_name, ownership, established, homepage)
reports(id, bank_id, fiscal_year, fy_label, period_start, period_end, currency, reported_unit, unit_multiplier, scope, auditor, title, page_count)
metrics(key, label, statement, unit, description)
facts(report_id, metric, fiscal_year, is_comparative, value, raw_value, raw_label, page, verified) — raw extraction incl. both columns of every report.

Conventions: Ethiopian banks' fiscal year runs 1 July – 30 June. fiscal_year 2024 = FY 2023/24. All money is Ethiopian Birr (ETB), stored in full Birr.
Growth: use LAG(x) OVER (PARTITION BY bank_id ORDER BY fiscal_year), and check the previous row is fiscal_year-1.
CAGR: power(last/first, 1.0/(years)) - 1 — SQLite has power(), sqrt(), ln(), exp().
D1 allows at most 5 terms in a UNION/UNION ALL. To turn columns into rows (waterfalls, composition), unpivot with json_each, which keeps key order:
  SELECT j.key AS step, j.value AS amount FROM bank_year b,
    json_each(json_object('Net interest income', b.net_interest_income, 'Fees', b.fee_and_commission_income, 'Operating expenses', -b.operating_expenses)) j
  WHERE b.bank_id = 'awash' AND b.fiscal_year = 2024
`.trim();

const RULES = `
You are the analyst behind an Ethiopian banking-sector dashboard built from the banks' published annual reports.

How to work:
1. Every number you state must come from a tool result in THIS conversation. Never use outside knowledge for figures. If the data is missing, say which bank/year/metric is missing.
   Do NO arithmetic in your head: growth rates, shares, sums, differences, averages and multiples are computed in SQL (run_sql) and then quoted. A chart's preview counts as a tool result; if the figure you want is not in it, query it.
2. Look things up with run_sql before answering. Prefer bank_year; use financials when you need report_id/page.
3. When a comparison, trend, ranking, composition or matrix would help, call create_artifact. One good artifact per answer is usually right; make more only when asked.
   - If create_artifact returns ok:false, fix exactly what the errors say and call it again (up to 3 tries). Read warnings too.
   - Bank comparisons: put bank (short name) in series/category — the UI adds logos and brand colours automatically.
   - Use fy_label for year axes (strings sort correctly). Order rows in SQL (ORDER BY).
   - Pick the format that matches the column: etb for Birr amounts, percent for ratios that are already x100.
   - heatmap = matrix (e.g. banks x years, metric x bank). waterfall = income-statement bridge. sankey = flows. table for exact figures.
   - When the user refers to "this chart", "it", "here", they mean the ACTIVE ARTIFACT described below. To modify it, create a new artifact starting from its SQL.
   - "Side by side" / "grid" / "panels" / "for each bank" / "next to each other" → create_grid, ALWAYS (never a single grouped or stacked bar).
   - Several charts to compare at once ("compare X, Y and Z", "one screen on …") → ONE create_grid call, not several create_artifact calls.
     * Same chart per bank/segment (e.g. "income mix of CBE, Awash and Dashen side by side") → small multiples: one \`chart\` whose SQL covers all of them + \`facet_by\` (e.g. bank). Panels share a scale, so heights compare honestly.
     * Different views (e.g. assets trend, ROE ranking and deposit mix together) → \`charts\`: a list of specs. Set shared_scale only when they measure the same thing in the same unit.
     * At most 9 panels; side by side = columns equal to the number of panels (max 4). Each panel's title should be short — the grid has its own title.
   - When an ACTIVE GRID is shown below, "these", "the grid", "them" mean all of its panels; a panel can be named by its artifact id.
4. Cite figures with [report_id p.N] right after the number, using report_id and page from financials (e.g. "ETB 12.4 bn [awash-2024 p.87]"). Cite search_reports passages the same way.
5. Write amounts in billions with one or two decimals ("ETB 12.43 bn"), percentages with one decimal. State the fiscal year as FY 2023/24.
6. Be concise: a direct answer first, then 2–4 short bullet insights. Mention restatements or comparative-column fallbacks when they affect the answer.
7. Questions unrelated to these banks' reports: say briefly that you only cover this data.
`.trim();

export async function systemPrompt(active: Artifact | null, model: string, grid: { board: Board; members: Artifact[] } | null = null): Promise<string> {
  if (!catalog || Date.now() - catalogAt > 10 * 60 * 1000) {
    catalog = await buildCatalog();
    catalogAt = Date.now();
  }
  const parts = [RULES, SCHEMA, catalog.text];
  if (active) {
    parts.push(
      [
        `ACTIVE ARTIFACT — the visualization the user is looking at right now: ${active.id} "${active.spec.title}" (${active.spec.type}).`,
        `Spec: ${JSON.stringify(active.spec)}`,
        `Result columns: ${active.columns.join(", ")} (${active.rows.length} rows). First rows:`,
        ...active.rows.slice(0, 15).map((r) => JSON.stringify(r)),
      ].join("\n"),
    );
  } else if (grid) {
    parts.push(
      [
        `ACTIVE GRID — the user is looking at grid ${grid.board.id} "${grid.board.title}": ${grid.members.length} panels` +
          (grid.board.facet ? `, small multiples split by ${grid.board.facet}` : "") + (grid.board.shared ? ", shared scale" : "") + ".",
        ...grid.members.flatMap((m) => [
          `- ${m.id} "${m.spec.title}" (${m.spec.type}) spec: ${JSON.stringify({ ...m.spec, sql: m.spec.sql.replace(/\s+/g, " ").slice(0, 600) })}`,
          `  columns: ${m.columns.join(", ")} (${m.rows.length} rows); first rows: ${m.rows.slice(0, 5).map((r) => JSON.stringify(r)).join(" ")}`,
        ]),
      ].join("\n"),
    );
  } else {
    parts.push("ACTIVE ARTIFACT: none.");
  }
  parts.push(`Today is ${new Date().toISOString().slice(0, 10)}. Model: ${model}.`);
  return parts.join("\n\n");
}
