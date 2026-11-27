// Artifact = a chart/table the agent proposes: a read-only SQL query plus a
// strict encoding that maps result columns to visual channels. The agent never
// supplies data values, colours or free-form chart options — the server runs the
// query and the renderer owns all styling — so a chart can only show what the
// database returned.
import { z } from "zod";

const col = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "column names are bare identifiers from the query's result")
  .describe("a column name returned by the SQL query");

export const FORMATS = ["etb", "percent", "number", "count", "ratio", "year"] as const;
const format = z
  .enum(FORMATS)
  .describe(
    "etb = Birr amounts (auto-scaled to M/B in axes, exact in tooltips and CSV); percent = values already in percent (12.5 means 12.5%); ratio = plain multiple like 1.35x; count = integers; number = anything else",
  );

const base = {
  title: z.string().min(3).max(90),
  subtitle: z.string().max(160).optional(),
  sql: z.string().min(10).max(8000).describe("one read-only SELECT/WITH query; the chart's only data source"),
  note: z.string().max(280).optional().describe("short footnote, e.g. a definition or caveat"),
};

const cartesian = {
  x: col.describe("category/time axis, usually fiscal_year or fy_label or bank"),
  y: col.describe("numeric column"),
  series: col.optional().describe("column that splits rows into series (e.g. bank). Omit for a single series"),
  format,
  labels: z.boolean().optional().describe("print values on the marks"),
};

export const ChartSpec = z.discriminatedUnion("type", [
  z.object({ type: z.literal("line"), ...base, ...cartesian, area: z.boolean().optional(), smooth: z.boolean().optional() }),
  z.object({
    type: z.literal("bar"), ...base, ...cartesian,
    stack: z.boolean().optional(),
    horizontal: z.boolean().optional(),
    normalize: z.boolean().optional().describe("100% stacked bars (requires stack)"),
    sort: z.enum(["none", "asc", "desc"]).optional().describe("sort categories by value (single-series only)"),
  }),
  z.object({
    type: z.enum(["pie", "donut"]), ...base,
    category: col, value: col, format,
  }),
  z.object({
    type: z.literal("heatmap"), ...base,
    x: col, y: col, value: col, format,
    scale: z.enum(["sequential", "diverging"]).optional().describe("diverging centres on 0 — use for growth rates / changes"),
  }),
  z.object({
    type: z.enum(["scatter", "bubble"]), ...base,
    x: col, y: col, size: col.optional().describe("bubble only: numeric column for bubble area"),
    label: col.describe("point label, usually bank"), series: col.optional(),
    xFormat: format, yFormat: format,
  }),
  z.object({
    type: z.literal("radar"), ...base,
    indicator: col.describe("column naming each spoke (e.g. metric label)"),
    series: col.describe("column naming each polygon (e.g. bank)"),
    value: col, format,
  }),
  z.object({
    type: z.literal("waterfall"), ...base,
    category: col.describe("step label, rows in display order"),
    value: col.describe("signed step amount; negative = decrease"),
    format, total: z.string().max(40).optional().describe("label for a final total bar"),
  }),
  z.object({
    type: z.literal("treemap"), ...base,
    category: col, value: col, group: col.optional().describe("parent level, e.g. ownership"), format,
  }),
  z.object({
    type: z.literal("sankey"), ...base,
    source: col, target: col, value: col, format,
  }),
  z.object({
    type: z.literal("table"), ...base,
    formats: z.record(z.string(), format).optional().describe("column -> format; unlisted numeric columns use 'number'"),
  }),
  z.object({
    type: z.literal("kpi"), ...base,
    label: col.describe("tile caption column"), value: col, format,
    delta: col.optional().describe("optional percent change shown under the value"),
  }),
]);
export type ChartSpec = z.infer<typeof ChartSpec>;
export type ChartType = ChartSpec["type"];

export type Cell = string | number | null;
export type SourceRef = { report_id: string; title: string; file: string; source_url: string; pages: number[] };

/** A validated, hydrated artifact as stored in the chat log. */
export type Artifact = {
  id: string; // 'A1', 'A2', ... per conversation
  spec: ChartSpec;
  columns: string[];
  rows: Cell[][];
  sources: SourceRef[];
  warnings: string[];
  createdAt: number;
  /** Value-axis range shared by every chart of a grid, so equal heights mean equal amounts. */
  scale?: { min: number; max: number };
  /** The grid this chart was created in, if any. */
  board?: string;
};

/**
 * Board = several artifacts laid out together (side by side or in a grid), made
 * by one create_grid call, so comparisons need no clicking between charts.
 * Members are ordinary artifacts: each can be opened on its own, and the board
 * is the active context when it is the thing on screen.
 */
export type Board = {
  id: string; // 'G1', 'G2', ... per conversation
  title: string;
  subtitle?: string;
  columns: number; // 1-4; members wrap onto further rows
  members: string[]; // artifact ids, in display order
  facet?: string; // column the rows were split by, for small multiples
  shared?: boolean; // members share one value scale
  createdAt: number;
};

export const GRID_MAX = 9;

/** Columns each chart type binds, and which must be numeric. */
export function bindings(spec: ChartSpec): { cols: string[]; numeric: string[] } {
  switch (spec.type) {
    case "line":
    case "bar":
      return { cols: [spec.x, spec.y, ...(spec.series ? [spec.series] : [])], numeric: [spec.y] };
    case "pie":
    case "donut":
    case "treemap":
      return {
        cols: [spec.category, spec.value, ...("group" in spec && spec.group ? [spec.group] : [])],
        numeric: [spec.value],
      };
    case "heatmap":
      return { cols: [spec.x, spec.y, spec.value], numeric: [spec.value] };
    case "scatter":
    case "bubble":
      return {
        cols: [spec.x, spec.y, spec.label, ...(spec.size ? [spec.size] : []), ...(spec.series ? [spec.series] : [])],
        numeric: [spec.x, spec.y, ...(spec.size ? [spec.size] : [])],
      };
    case "radar":
      return { cols: [spec.indicator, spec.series, spec.value], numeric: [spec.value] };
    case "waterfall":
      return { cols: [spec.category, spec.value], numeric: [spec.value] };
    case "sankey":
      return { cols: [spec.source, spec.target, spec.value], numeric: [spec.value] };
    case "kpi":
      return { cols: [spec.label, spec.value, ...(spec.delta ? [spec.delta] : [])], numeric: [spec.value] };
    case "table":
      return { cols: [], numeric: [] };
  }
}

/** Upper bounds that keep charts legible; exceeding one is a validation error the agent must fix. */
export const LIMITS: Partial<Record<ChartType, { rows?: number; categories?: number; series?: number }>> = {
  line: { rows: 600, series: 16 },
  bar: { rows: 400, series: 16, categories: 60 },
  pie: { rows: 14 },
  donut: { rows: 14 },
  heatmap: { rows: 2500 },
  scatter: { rows: 600 },
  bubble: { rows: 300 },
  radar: { rows: 200, series: 10, categories: 12 },
  waterfall: { rows: 30 },
  treemap: { rows: 200 },
  sankey: { rows: 120 },
  table: { rows: 500 },
  kpi: { rows: 8 },
};
