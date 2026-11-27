import type { FORMATS } from "../artifact";

export type Fmt = (typeof FORMATS)[number];

const nf = (d: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: d, minimumFractionDigits: 0 });

/** Compact form for axes and direct labels: 1.2T / 845.3B / 12.4M, 12.5%, 1.35x. */
export function short(v: unknown, f: Fmt | undefined): string {
  if (v === null || v === undefined || v === "") return "–";
  if (typeof v !== "number") return String(v);
  switch (f) {
    case "etb": {
      const a = Math.abs(v);
      if (a >= 1e12) return `${nf(2).format(v / 1e12)}T`;
      if (a >= 1e9) return `${nf(a >= 1e11 ? 0 : 1).format(v / 1e9)}B`;
      if (a >= 1e6) return `${nf(a >= 1e8 ? 0 : 1).format(v / 1e6)}M`;
      if (a >= 1e3) return `${nf(0).format(v / 1e3)}K`;
      return nf(0).format(v);
    }
    case "percent":
      return `${nf(1).format(v)}%`;
    case "ratio":
      return `${nf(2).format(v)}x`;
    case "count":
      return Math.abs(v) >= 1e4 ? `${nf(1).format(v / 1e3)}K` : nf(0).format(v);
    case "year":
      return String(v);
    default:
      return Math.abs(v) >= 1e6 ? short(v, "etb") : nf(2).format(v);
  }
}

/** Readable precise form for tooltips and tables: "ETB 12.43 bn". */
export function long(v: unknown, f: Fmt | undefined): string {
  if (v === null || v === undefined || v === "") return "–";
  if (typeof v !== "number") return String(v);
  switch (f) {
    case "etb": {
      const a = Math.abs(v);
      if (a >= 1e9) return `ETB ${nf(2).format(v / 1e9)} bn`;
      if (a >= 1e6) return `ETB ${nf(2).format(v / 1e6)} mn`;
      return `ETB ${nf(0).format(v)}`;
    }
    case "percent":
      return `${nf(2).format(v)}%`;
    case "ratio":
      return `${nf(3).format(v)}x`;
    case "count":
      return nf(0).format(v);
    case "year":
      return String(v);
    default:
      return nf(4).format(v);
  }
}

/** Exact value for CSV: full precision, no grouping. */
export function exact(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(+v.toPrecision(15));
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
