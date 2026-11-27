import "server-only";
import { z } from "zod";
import { bindings, ChartSpec, GRID_MAX, LIMITS, type Artifact, type Cell, type SourceRef } from "../artifact";
import { SqlRejected } from "../sqlguard";
import { internal, readOnlyQuery } from "./db";

export type HydrateResult =
  | { ok: true; artifact: Omit<Artifact, "id" | "createdAt"> }
  | { ok: false; errors: string[] };

// Derived bank_year columns -> the stored metrics they are computed from (for citations).
const DERIVED: Record<string, string[]> = {
  loan_to_deposit_ratio: ["loans_and_advances", "customer_deposits"],
  return_on_assets: ["net_profit", "total_assets"],
  return_on_equity: ["net_profit", "total_equity"],
  cost_to_income_ratio: ["operating_expenses", "total_operating_income", "impairment_charge", "profit_before_tax"],
  equity_to_assets: ["total_equity", "total_assets"],
  nii_share_of_income: ["net_interest_income", "total_operating_income"],
  net_to_pretax: ["net_profit", "profit_before_tax"],
};

/**
 * Validate a spec proposed by the agent, run its query and check the result
 * fits the encoding. Every failure comes back as a list of plain sentences the
 * agent can act on; this is the "test" half of the agent's test loop.
 */
export async function hydrate(input: unknown): Promise<HydrateResult> {
  const parsed = parseSpec(input);
  if (!parsed.ok) return parsed;
  const res = await query(parsed.spec.sql);
  if (!res.ok) return res;
  return check(parsed.spec, res.columns, res.rows);
}

function parseSpec(input: unknown, at = "spec"): { ok: true; spec: ChartSpec } | { ok: false; errors: string[] } {
  const parsed = ChartSpec.safeParse(input);
  if (parsed.success) return { ok: true, spec: parsed.data };
  return { ok: false, errors: parsed.error.issues.map((i) => `${at}.${i.path.join(".") || "(root)"}: ${i.message}`) };
}

async function query(sql: string): Promise<{ ok: true; columns: string[]; rows: Cell[][] } | { ok: false; errors: string[] }> {
  try {
    const r = await readOnlyQuery(sql, 5000);
    return { ok: true, columns: r.columns, rows: r.rows };
  } catch (e) {
    if (e instanceof SqlRejected) return { ok: false, errors: [`sql: ${e.message}`] };
    throw e;
  }
}

/** The encoding checks, on rows already fetched (a grid's small multiples share one query). */
async function check(spec: ChartSpec, columns: string[], rows: Cell[][]): Promise<HydrateResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (rows.length === 0) errors.push("sql returned 0 rows — check filters (bank ids, fiscal_year values, metric keys) with a query first");

  const { cols, numeric } = bindings(spec);
  const missing = cols.filter((c) => !columns.includes(c));
  if (missing.length) errors.push(`columns ${missing.join(", ")} are not in the result; the query returns: ${columns.join(", ")}`);

  if (!missing.length && rows.length) {
    for (const c of numeric) {
      const i = columns.indexOf(c);
      const bad = rows.filter((r) => r[i] !== null && typeof r[i] !== "number");
      if (bad.length) errors.push(`column ${c} must be numeric but has values like ${JSON.stringify(bad[0][i])}`);
      if (rows.every((r) => r[i] === null)) errors.push(`column ${c} is entirely NULL — the metric is probably not reported for this selection`);
      else if (rows.some((r) => r[i] === null)) warnings.push(`${rows.filter((r) => r[i] === null).length} row(s) have NULL ${c}; they are shown as gaps`);
    }
    const lim = LIMITS[spec.type];
    if (lim?.rows && rows.length > lim.rows) errors.push(`${spec.type} charts allow at most ${lim.rows} rows; got ${rows.length}`);
    const distinct = (c: string) => new Set(rows.map((r) => r[columns.indexOf(c)])).size;
    if (lim?.series && "series" in spec && spec.series && distinct(spec.series) > lim.series)
      errors.push(`too many series (${distinct(spec.series)}); max ${lim.series} — filter or aggregate`);

    // Categorical colour slots stop at 8; more series need folding (bank series carry logos, so they may go further).
    if ("series" in spec && spec.series && distinct(spec.series) > 8) {
      const bs = await banks();
      const allBanks = rows.every((r) => {
        const v = r[columns.indexOf(spec.series!)];
        return typeof v === "string" && bs.some((b) => b.id === v || b.short_name === v);
      });
      if (!allBanks)
        errors.push(`${distinct(spec.series)} series; at most 8 non-bank series are legible — keep the 7 largest and fold the rest into 'Other' in SQL`);
    }
    // Duplicate keys almost always mean a missing filter (e.g. both comparative and current figures).
    const key = keyColumns(spec);
    if (key.length) {
      const seen = new Map<string, number>();
      for (const r of rows) {
        const k = key.map((c) => String(r[columns.indexOf(c)])).join("|");
        seen.set(k, (seen.get(k) ?? 0) + 1);
      }
      const dup = [...seen].find(([, n]) => n > 1);
      if (dup) errors.push(`rows are not unique per (${key.join(", ")}): '${dup[0]}' appears ${dup[1]} times — add a filter or GROUP BY`);
    }
    // Format sanity: Birr amounts are large; percents are small.
    const fmtChecks: [string, string | undefined][] = formatBindings(spec);
    for (const [c, f] of fmtChecks) {
      const i = columns.indexOf(c);
      const vals = rows.map((r) => r[i]).filter((v): v is number => typeof v === "number");
      if (!vals.length) continue;
      const maxAbs = Math.max(...vals.map(Math.abs));
      if (f === "etb" && maxAbs < 1000) warnings.push(`${c} uses format etb but its largest value is ${maxAbs}; is it a ratio or percent?`);
      if (f === "percent" && maxAbs > 1000) warnings.push(`${c} uses format percent but has values up to ${maxAbs}`);
      if (f === "percent" && maxAbs <= 1 && maxAbs > 0) warnings.push(`${c} uses format percent but all values are <= 1; multiply by 100 in SQL if these are fractions`);
    }
  }
  if (errors.length) return { ok: false, errors };

  // citations are a bonus: a failed lookup must not take the chart down with it
  const sources = await provenance(spec.sql, columns, rows).catch((e) => {
    console.error("provenance failed", e);
    return [] as SourceRef[];
  });
  return { ok: true, artifact: { spec, columns, rows, sources, warnings } };
}

// ---------------------------------------------------------------------------
// Grids: several charts in one view, from a list of specs or as small multiples.

const ident = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a bare column name from the query's result");
export const GridInput = z
  .object({
    title: z.string().min(3).max(90),
    subtitle: z.string().max(160).optional(),
    columns: z.number().int().min(1).max(4).optional(),
    charts: z.array(z.unknown()).min(2).max(GRID_MAX).optional(),
    chart: z.unknown().optional(),
    facet_by: ident.optional(),
    shared_scale: z.boolean().optional(),
  })
  .refine((g) => !!g.charts !== !!(g.chart && g.facet_by), {
    message: "give EITHER charts (2-9 specs) OR chart + facet_by (one spec split into small multiples), not both",
  });

type Member = Omit<Artifact, "id" | "createdAt">;
export type GridResult =
  | { ok: true; title: string; subtitle?: string; columns: number; facet?: string; shared: boolean; members: Member[] }
  | { ok: false; errors: string[] };

/**
 * Validate and hydrate a whole grid. All or nothing: one bad chart fails the call
 * with errors prefixed by its position, so the agent fixes it and resends.
 */
export async function hydrateGrid(input: unknown): Promise<GridResult> {
  const g = GridInput.safeParse(input);
  if (!g.success) return { ok: false, errors: g.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  const { title, subtitle, charts, chart, facet_by } = g.data;
  let members: Member[] = [];

  if (charts) {
    const results = await Promise.all(charts.map((c) => hydrate(c)));
    const errors = results.flatMap((r, i) => (r.ok ? [] : r.errors.map((e) => `charts[${i}] ${e}`)));
    if (errors.length) return { ok: false, errors };
    members = results.map((r) => (r as Extract<HydrateResult, { ok: true }>).artifact);
  } else {
    const parsed = parseSpec(chart, "chart");
    if (!parsed.ok) return parsed;
    const spec = parsed.spec;
    const res = await query(spec.sql);
    if (!res.ok) return res;
    const fi = res.columns.indexOf(facet_by!);
    if (fi < 0) return { ok: false, errors: [`facet_by: column ${facet_by} is not in the result; the query returns: ${res.columns.join(", ")}`] };
    const groups = new Map<string, { value: Cell; rows: Cell[][] }>();
    for (const r of res.rows) {
      const k = JSON.stringify(r[fi]);
      if (!groups.has(k)) groups.set(k, { value: r[fi], rows: [] });
      groups.get(k)!.rows.push(r);
    }
    if (groups.size < 2) return { ok: false, errors: [`facet_by ${facet_by} has ${groups.size} distinct value(s); small multiples need 2-${GRID_MAX}`] };
    if (groups.size > GRID_MAX)
      return { ok: false, errors: [`facet_by ${facet_by} has ${groups.size} distinct values; at most ${GRID_MAX} panels — filter in SQL (e.g. the largest banks)`] };
    const body = spec.sql.trim().replace(/;+\s*$/, "");
    const results = await Promise.all(
      [...groups.values()].map(({ value, rows }) => {
        // Each panel's own SQL selects just its slice, so it can be re-run or modified alone.
        const lit = value === null ? "IS NULL" : typeof value === "number" ? `= ${value}` : `= '${String(value).replace(/'/g, "''")}'`;
        const panel: ChartSpec = {
          ...spec,
          title: String(value ?? "(none)").slice(0, 90),
          subtitle: spec.title,
          sql: `SELECT * FROM (\n${body}\n) WHERE "${facet_by}" ${lit}`,
        };
        return check(panel, res.columns, rows);
      }),
    );
    const errors = results.flatMap((r, i) => (r.ok ? [] : r.errors.map((e) => `panel ${i + 1} (${String([...groups.values()][i].value)}): ${e}`)));
    if (errors.length) return { ok: false, errors };
    members = results.map((r) => (r as Extract<HydrateResult, { ok: true }>).artifact);
  }

  // Small multiples share a scale unless told otherwise; a list of different charts only on request.
  const wantShared = g.data.shared_scale ?? !!facet_by;
  const scale = wantShared ? sharedScale(members) : null;
  if (scale) for (const m of members) m.scale = scale;
  const columns = g.data.columns ?? (members.length <= 3 ? members.length : members.length === 4 ? 2 : 3);
  return { ok: true, title, subtitle, columns, facet: facet_by, shared: !!scale, members };
}

/** One value range covering every member, or null when the members don't share an axis kind. */
function sharedScale(members: Member[]): { min: number; max: number } | null {
  const types = new Set(members.map((m) => m.spec.type));
  const fmts = new Set(members.map((m) => ("format" in m.spec ? m.spec.format : null)));
  if (types.size !== 1 || fmts.size !== 1) return null;
  const type = [...types][0];
  const vals: number[] = [];
  for (const m of members) {
    const s = m.spec;
    if (s.type === "line" || s.type === "bar") {
      if (s.type === "bar" && s.normalize) return null; // already 0-100
      const xi = m.columns.indexOf(s.x), yi = m.columns.indexOf(s.y);
      if (s.type === "bar" && s.stack) {
        const pos = new Map<string, number>(), neg = new Map<string, number>();
        for (const r of m.rows) {
          const v = r[yi];
          if (typeof v !== "number") continue;
          const k = String(r[xi]);
          const into = v >= 0 ? pos : neg;
          into.set(k, (into.get(k) ?? 0) + v);
        }
        vals.push(...pos.values(), ...neg.values());
      } else {
        for (const r of m.rows) if (typeof r[yi] === "number") vals.push(r[yi] as number);
      }
    } else if (s.type === "heatmap") {
      const vi = m.columns.indexOf(s.value);
      for (const r of m.rows) if (typeof r[vi] === "number") vals.push(r[vi] as number);
    } else {
      return null;
    }
  }
  if (!vals.length) return null;
  if (type === "heatmap") {
    // same robust 5th-95th percentile domain a single heatmap uses, over the pooled cells
    vals.sort((a, b) => a - b);
    const pct = (q: number) => vals[Math.min(vals.length - 1, Math.max(0, Math.round(q * (vals.length - 1))))];
    return vals.length >= 20 ? { min: pct(0.05), max: pct(0.95) } : { min: vals[0], max: vals[vals.length - 1] };
  }
  const lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
  return { min: lo < 0 ? -nice(-lo) : 0, max: hi > 0 ? nice(hi) : 0 };
}

/** Round up to a round multiple of a power of ten, so the shared axis ends on a clean tick. */
function nice(v: number): number {
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (v <= m * mag) return m * mag;
  return 10 * mag;
}

function keyColumns(spec: ChartSpec): string[] {
  switch (spec.type) {
    case "line":
    case "bar":
      return [spec.x, ...(spec.series ? [spec.series] : [])];
    case "pie":
    case "donut":
    case "treemap":
    case "waterfall":
      return [spec.category];
    case "heatmap":
      return [spec.x, spec.y];
    case "radar":
      return [spec.indicator, spec.series];
    default:
      return [];
  }
}

function formatBindings(spec: ChartSpec): [string, string | undefined][] {
  switch (spec.type) {
    case "scatter":
    case "bubble":
      return [[spec.x, spec.xFormat], [spec.y, spec.yFormat]];
    case "table":
      return Object.entries(spec.formats ?? {});
    case "line":
    case "bar":
      return [[spec.y, spec.format]];
    default:
      return "value" in spec ? [[spec.value, spec.format]] : [];
  }
}

type BankRow = { id: string; short_name: string; name: string };
let bankCache: BankRow[] | null = null;
export async function banks(): Promise<BankRow[]> {
  bankCache ??= await internal<BankRow>("SELECT id, short_name, name FROM banks");
  return bankCache;
}
let topicCache: string[] | null = null;
async function topicKeys(): Promise<string[]> {
  topicCache ??= (await internal<{ key: string }>("SELECT key FROM topics")).map((t) => t.key);
  return topicCache;
}
let metricCache: string[] | null = null;
async function metricKeys(): Promise<string[]> {
  metricCache ??= (await internal<{ key: string }>("SELECT key FROM metrics")).map((m) => m.key);
  return metricCache;
}

/**
 * Which report pages back this result. Uses explicit report_id/page columns when
 * the query returned them; otherwise infers (bank, year, metric) triples from the
 * result rows and the metric names mentioned in the SQL, and looks them up.
 */
// D1 caps a statement at 100 bound parameters; a sector-wide chart cites ~100
// reports, so lists go in as ONE JSON parameter (one "?" per value 500'd in prod
// while local SQLite, with no such cap, was fine).
const inJson = "(SELECT value FROM json_each(?))";

export async function provenance(sql: string, columns: string[], rows: Cell[][]): Promise<SourceRef[]> {
  const pages = new Map<string, Set<number>>();
  const add = (rid: string, p: number) => {
    if (!pages.has(rid)) pages.set(rid, new Set());
    pages.get(rid)!.add(p);
  };
  const ri = columns.indexOf("report_id");
  const pi = columns.indexOf("page");
  if (ri >= 0 && pi >= 0) {
    for (const r of rows) if (typeof r[ri] === "string" && typeof r[pi] === "number") add(r[ri] as string, r[pi] as number);
  } else {
    const words = new Set(sql.toLowerCase().match(/[a-z_]+/g) ?? []);
    const keys = await metricKeys();
    const mets = new Set<string>();
    for (const k of keys) if (words.has(k)) mets.add(k);
    for (const [d, parts] of Object.entries(DERIVED)) if (words.has(d)) parts.forEach((p) => mets.add(p));
    // Quoted metric keys inside string literals ('total_assets') are words too, so they are covered.
    const bs = await banks();
    const bankIds = new Set<string>();
    const years = new Set<number>();
    for (const r of rows)
      for (let i = 0; i < columns.length; i++) {
        const v = r[i];
        if (typeof v === "string") {
          const b = bs.find((b) => b.id === v || b.short_name === v || b.name === v);
          if (b) bankIds.add(b.id);
          const fy = /^(\d{4})\/(\d{2})$/.exec(v);
          if (fy) years.add(Number(fy[1]) + 1);
        }
        if (typeof v === "number" && /fiscal_year|year/.test(columns[i]) && v > 1990 && v < 2100) years.add(v);
      }
    if (!bankIds.size) for (const b of bs) if (words.has(b.id)) bankIds.add(b.id);
    const tops = (await topicKeys()).filter((t) => words.has(t));
    if (tops.length && bankIds.size) {
      const yrs = [...years];
      const rows2 = await internal<{ report_id: string; page: number }>(
        `SELECT DISTINCT report_id, page FROM breakdown WHERE topic IN ${inJson} AND bank_id IN ${inJson}` +
          (yrs.length ? ` AND fiscal_year IN ${inJson}` : ""),
        JSON.stringify(tops), JSON.stringify([...bankIds]), ...(yrs.length ? [JSON.stringify(yrs)] : []),
      );
      for (const f of rows2) add(f.report_id, f.page);
    }
    if (mets.size && bankIds.size) {
      const yrs = [...years];
      const facts = await internal<{ report_id: string; page: number }>(
        `SELECT DISTINCT report_id, page FROM financials WHERE metric IN ${inJson} AND bank_id IN ${inJson}` +
          (yrs.length ? ` AND fiscal_year IN ${inJson}` : ""),
        JSON.stringify([...mets]), JSON.stringify([...bankIds]), ...(yrs.length ? [JSON.stringify(yrs)] : []),
      );
      for (const f of facts) add(f.report_id, f.page);
    }
  }
  if (!pages.size) return [];
  const ids = [...pages.keys()];
  const reps = await internal<{ id: string; title: string; file_name: string; source_url: string }>(
    `SELECT id, title, file_name, source_url FROM reports WHERE id IN ${inJson} ORDER BY bank_id, fiscal_year`,
    JSON.stringify(ids),
  );
  return reps.map((r) => ({
    report_id: r.id, title: r.title, file: r.file_name, source_url: r.source_url,
    pages: [...pages.get(r.id)!].sort((a, b) => a - b),
  }));
}
