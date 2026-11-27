import "server-only";
import { jsonSchema, tool } from "ai";
import { z } from "zod";
import { ChartSpec, GRID_MAX, type Artifact, type Board } from "../artifact";
import { internal, readOnlyQuery } from "../server/db";
import { hydrate, hydrateGrid } from "../server/hydrate";
import { SqlRejected } from "../sqlguard";

export type ToolEvents = {
  onArtifact: (a: Artifact) => void;
  onBoard: (b: Board, members: Artifact[]) => void;
};

const MAX_ROWS_TO_MODEL = 60;

// The model sees the full ChartSpec JSON schema; validation is ours (hydrate) so
// the error text it gets back is specific and actionable instead of a provider 400.
const specJsonSchema = z.toJSONSchema(ChartSpec, { target: "draft-7", unrepresentable: "any" });

export function makeTools(ev: ToolEvents, nextArtifactNo: () => number, nextBoardNo: () => number) {
  return {
    run_sql: tool({
      description:
        "Run ONE read-only SQLite query (SELECT/WITH only) against the bank database and get the rows back. " +
        "Use it to look up figures before answering and to test a query before charting it. Window functions, CTEs, printf, round are available.",
      inputSchema: z.object({
        sql: z.string().describe("a single SELECT or WITH statement"),
      }),
      execute: async ({ sql }) => {
        try {
          const r = await readOnlyQuery(sql, 2000);
          return {
            columns: r.columns,
            rows: r.rows.slice(0, MAX_ROWS_TO_MODEL),
            row_count: r.rows.length,
            ...(r.rows.length > MAX_ROWS_TO_MODEL ? { note: `only the first ${MAX_ROWS_TO_MODEL} rows are shown; aggregate or filter` } : {}),
          };
        } catch (e) {
          if (e instanceof SqlRejected) return { error: e.message };
          throw e;
        }
      },
    }),

    search_reports: tool({
      description:
        "Full-text search over the narrative pages of the annual reports (management letters, strategy, risk, highlights). " +
        "Use for qualitative questions (why profit fell, strategy, NBE directives, digital banking) — NOT for figures, which come from run_sql. Returns passages with report_id and page for citation.",
      inputSchema: z.object({
        query: z.string().min(2).describe("keywords, e.g. 'foreign exchange shortage' or 'digital banking mobile'"),
        bank_id: z.string().optional(),
        fiscal_year: z.number().int().optional(),
      }),
      execute: async ({ query, bank_id, fiscal_year }) => {
        const terms = (query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).slice(0, 12);
        if (!terms.length) return { error: "no searchable words in query" };
        const match = terms.map((t) => `"${t}"`).join(" OR ");
        const where = ["passages_fts MATCH ?"];
        const binds: unknown[] = [match];
        if (bank_id) { where.push("r.bank_id = ?"); binds.push(bank_id); }
        if (fiscal_year) { where.push("r.fiscal_year = ?"); binds.push(fiscal_year); }
        const rows = await internal(
          `SELECT p.report_id, p.page, p.section,
                  snippet(passages_fts, 0, '', '', ' … ', 60) AS excerpt
           FROM passages_fts JOIN passages p ON p.id = passages_fts.rowid
           JOIN reports r ON r.id = p.report_id
           WHERE ${where.join(" AND ")}
           ORDER BY bm25(passages_fts) LIMIT 8`,
          ...binds,
        );
        return { passages: rows };
      },
    }),

    create_artifact: tool({
      description:
        "Create ONE visualization (chart, matrix/heatmap, table or KPI tiles) shown to the user in the side panel. " +
        "If the user wants things side by side, in a grid, or one chart per bank, use create_grid instead. " +
        "The server runs `spec.sql` and validates the result against the encoding. If it returns ok:false, read the errors, " +
        "fix the spec (usually the SQL) and call create_artifact again. Never put data values in the spec — only SQL and column names.",
      inputSchema: jsonSchema<{ spec: unknown }>({
        type: "object",
        properties: { spec: specJsonSchema as never },
        required: ["spec"],
      }),
      execute: async ({ spec }) => {
        const r = await hydrate(spec);
        if (!r.ok) return { ok: false, errors: r.errors, hint: "fix these and call create_artifact again" };
        const id = `A${nextArtifactNo()}`;
        const artifact: Artifact = { ...r.artifact, id, createdAt: Date.now() };
        ev.onArtifact(artifact);
        return {
          ok: true,
          artifact_id: id,
          row_count: artifact.rows.length,
          columns: artifact.columns,
          preview: artifact.rows.slice(0, 25),
          warnings: artifact.warnings,
          sources: artifact.sources.map((s) => `${s.report_id} p.${s.pages.join(",")}`),
        };
      },
    }),

    create_grid: tool({
      description:
        `Show 2-${GRID_MAX} visualizations together, side by side or in a grid, so the user compares them at a glance instead of clicking between charts. ` +
        "Two forms: (a) `charts`: a list of chart specs, each exactly what create_artifact takes (any mix of types); " +
        "(b) small multiples: ONE `chart` spec whose SQL returns rows for several entities, plus `facet_by` = the column to split on " +
        "(usually bank) — one panel per distinct value, drawn on a shared scale. " +
        "Use it whenever the user asks to compare things side by side, wants several charts at once, or says grid/dashboard/panels/'for each bank'. " +
        "All-or-nothing: if it returns ok:false, fix the listed charts and resend the whole call.",
      inputSchema: jsonSchema<{ title: string }>({
        type: "object",
        properties: {
          title: { type: "string", description: "heading over the whole grid" },
          subtitle: { type: "string" },
          columns: { type: "integer", minimum: 1, maximum: 4, description: "panels per row; omit to choose automatically. Side by side = number of charts (max 4)" },
          charts: {
            type: "array", minItems: 2, maxItems: GRID_MAX,
            items: { type: "object", description: "a chart spec, same schema as create_artifact's spec" },
          },
          chart: { type: "object", description: "small multiples: one chart spec, same schema as create_artifact's spec" },
          facet_by: { type: "string", description: "small multiples: the result column to split rows by, one panel per value" },
          shared_scale: { type: "boolean", description: "one value axis for every panel (default true for small multiples, false for charts)" },
        },
        required: ["title"],
      }),
      execute: async (input) => {
        const r = await hydrateGrid(input);
        if (!r.ok) return { ok: false, errors: r.errors, hint: "fix these and call create_grid again with the whole grid" };
        const createdAt = Date.now();
        const id = `G${nextBoardNo()}`;
        const members: Artifact[] = r.members.map((m, i) => ({ ...m, id: `A${nextArtifactNo()}`, createdAt: createdAt + i, board: id }));
        const board: Board = {
          id, title: r.title, subtitle: r.subtitle, columns: r.columns, members: members.map((m) => m.id),
          facet: r.facet, shared: r.shared, createdAt,
        };
        ev.onBoard(board, members);
        return {
          ok: true,
          grid_id: id,
          shared_scale: r.shared,
          panels: members.map((m) => ({
            artifact_id: m.id, title: m.spec.title, type: m.spec.type, row_count: m.rows.length,
            columns: m.columns, preview: m.rows.slice(0, 8), warnings: m.warnings,
            sources: m.sources.map((s) => `${s.report_id} p.${s.pages.join(",")}`).slice(0, 6),
          })),
        };
      },
    }),
  };
}
