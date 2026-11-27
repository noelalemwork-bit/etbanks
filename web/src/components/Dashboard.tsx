"use client";
import { MessageSquareText, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import type { Artifact, ChartSpec } from "@/lib/artifact";
import { ArtifactView } from "./ArtifactView";
import { BankLogo } from "./BankLogo";
import { useMeta, type Meta } from "./useMeta";

// Preset views. {{banks}} -> quoted bank ids currently selected; {{fy}} -> the
// latest fiscal year most selected banks have reported.
const PRESETS: { span: 1 | 2; spec: ChartSpec }[] = [
  {
    span: 2,
    spec: {
      type: "kpi", title: "Sector snapshot, FY {{fyl}}", format: "etb", label: "label", value: "value", delta: "growth",
      sql: `WITH y AS (SELECT fiscal_year, SUM(total_assets) a, SUM(customer_deposits) d, SUM(loans_and_advances) l, SUM(net_profit) p
                 FROM bank_year WHERE bank_id IN ({{banks}}) AND fiscal_year IN ({{fy}}, {{fy}} - 1)
                   AND bank_id IN (SELECT bank_id FROM bank_year WHERE fiscal_year = {{fy}} - 1 AND total_assets IS NOT NULL)
                 GROUP BY fiscal_year),
             c AS (SELECT * FROM y WHERE fiscal_year = {{fy}}), p AS (SELECT * FROM y WHERE fiscal_year = {{fy}} - 1)
            SELECT 'Total assets' AS label, c.a AS value, 100.0 * (c.a - p.a) / p.a AS growth FROM c, p
            UNION ALL SELECT 'Customer deposits', c.d, 100.0 * (c.d - p.d) / p.d FROM c, p
            UNION ALL SELECT 'Loans and advances', c.l, 100.0 * (c.l - p.l) / p.l FROM c, p
            UNION ALL SELECT 'Net profit', c.p, 100.0 * (c.p - p.p) / p.p FROM c, p`,
      subtitle: "Selected banks that reported both years; change vs the prior year",
    },
  },
  {
    span: 1,
    spec: {
      // 16 lines is the legibility cap; 29 banks would be refused, so chart the largest
      type: "line", title: "Total assets", subtitle: "ETB, by fiscal year: the 8 largest selected banks", format: "etb", x: "fy_label", y: "total_assets", series: "bank",
      sql: `SELECT bank, fy_label, total_assets FROM bank_year
            WHERE bank_id IN (SELECT bank_id FROM bank_year WHERE bank_id IN ({{banks}}) AND fiscal_year = {{fy}} AND total_assets IS NOT NULL
                              ORDER BY total_assets DESC LIMIT 8)
              AND total_assets IS NOT NULL ORDER BY fiscal_year, bank`,
    },
  },
  {
    span: 1,
    spec: {
      type: "bar", title: "Profit for the year, FY {{fyl}}", subtitle: "ETB, after tax", format: "etb", x: "bank", y: "net_profit",
      horizontal: true, sort: "desc",
      sql: "SELECT bank, net_profit FROM bank_year WHERE bank_id IN ({{banks}}) AND fiscal_year = {{fy}} AND net_profit IS NOT NULL",
    },
  },
  {
    span: 1,
    spec: {
      // Deposit-funded banks only: DBE lends from borrowings (deposits < 1% of assets),
      // so its ratio runs to 14,000% and would wash out everyone else's colour.
      type: "heatmap", title: "Loan-to-deposit ratio", subtitle: "Net loans ÷ customer deposits, %; deposit-funded banks", format: "percent",
      x: "fy_label", y: "bank", value: "loan_to_deposit_ratio",
      sql: `SELECT bank, fy_label, round(loan_to_deposit_ratio, 1) AS loan_to_deposit_ratio FROM bank_year
            WHERE bank_id IN ({{banks}}) AND loan_to_deposit_ratio IS NOT NULL
              AND bank_id NOT IN (SELECT bank_id FROM bank_year GROUP BY bank_id HAVING MAX(customer_deposits / total_assets) < 0.1)
            ORDER BY bank, fiscal_year`,
    },
  },
  {
    span: 1,
    spec: {
      type: "heatmap", title: "Profit growth, year over year", subtitle: "% change in profit for the year", format: "percent", scale: "diverging",
      x: "fy_label", y: "bank", value: "growth",
      sql: `SELECT bank, fy_label, round(growth, 1) AS growth FROM (
              SELECT bank, fiscal_year, fy_label,
                     100.0 * (net_profit - LAG(net_profit) OVER w) / abs(LAG(net_profit) OVER w) AS growth,
                     fiscal_year - LAG(fiscal_year) OVER w AS gap
              FROM bank_year WHERE bank_id IN ({{banks}}) AND net_profit IS NOT NULL
              WINDOW w AS (PARTITION BY bank_id ORDER BY fiscal_year))
            WHERE gap = 1 ORDER BY bank, fiscal_year`,
    },
  },
  {
    span: 1,
    spec: {
      type: "scatter", title: "Profitability vs efficiency, FY {{fyl}}", subtitle: "Return on equity vs cost-to-income ratio",
      x: "cost_to_income_ratio", y: "return_on_equity", label: "bank", xFormat: "percent", yFormat: "percent",
      sql: "SELECT bank, round(cost_to_income_ratio, 1) AS cost_to_income_ratio, round(return_on_equity, 1) AS return_on_equity FROM bank_year WHERE bank_id IN ({{banks}}) AND fiscal_year = {{fy}} AND cost_to_income_ratio IS NOT NULL AND return_on_equity IS NOT NULL",
    },
  },
  {
    span: 1,
    spec: {
      // A ranked bar, not a donut: 25+ slices are unreadable (and donuts cap at 14 rows).
      type: "bar", title: "Share of deposits, FY {{fyl}}", subtitle: "Each bank's share of customer deposits among the selected banks", format: "percent",
      x: "bank", y: "share", horizontal: true, sort: "desc",
      sql: `SELECT bank, round(100.0 * customer_deposits / SUM(customer_deposits) OVER (), 2) AS share
            FROM bank_year WHERE bank_id IN ({{banks}}) AND fiscal_year = {{fy}} AND customer_deposits IS NOT NULL
            ORDER BY share DESC`,
    },
  },
  {
    span: 2,
    spec: {
      type: "bar", title: "Where income comes from, FY {{fyl}}", subtitle: "Share of total operating income", format: "etb",
      x: "bank", y: "amount", series: "source", stack: true, normalize: true, horizontal: true,
      sql: `SELECT bank, 'Net interest income' AS source, net_interest_income AS amount FROM bank_year WHERE bank_id IN ({{banks}}) AND fiscal_year = {{fy}} AND net_interest_income IS NOT NULL
            UNION ALL SELECT bank, 'Fees and commissions', fee_and_commission_income FROM bank_year WHERE bank_id IN ({{banks}}) AND fiscal_year = {{fy}} AND fee_and_commission_income IS NOT NULL
            UNION ALL SELECT bank, 'Other income', other_operating_income FROM bank_year WHERE bank_id IN ({{banks}}) AND fiscal_year = {{fy}} AND other_operating_income IS NOT NULL`,
    },
  },
  {
    span: 2,
    spec: {
      type: "bar", title: "Loan book by economic sector, FY {{fyl}}", subtitle: "Share of gross loans and advances (notes to the accounts)", format: "etb",
      x: "bank", y: "value", series: "sector", stack: true, normalize: true, horizontal: true,
      sql: `WITH b AS (SELECT bank, member, member_label, value FROM breakdown
                     WHERE topic = 'loans_by_sector' AND bank_id IN ({{banks}}) AND fiscal_year = {{fy}} AND value > 0),
                 top AS (SELECT member FROM b GROUP BY member ORDER BY SUM(value) DESC LIMIT 7)
            SELECT bank, CASE WHEN member IN (SELECT member FROM top) THEN member_label ELSE 'Other sectors' END AS sector,
                   SUM(value) AS value
            FROM b GROUP BY bank, sector ORDER BY bank, sector`,
    },
  },
  {
    span: 1,
    spec: {
      type: "bar", title: "Deposit mix, FY {{fyl}}", subtitle: "Share of customer deposits by type", format: "etb",
      x: "bank", y: "value", series: "member_label", stack: true, normalize: true, horizontal: true,
      sql: `SELECT bank, member_label, value FROM breakdown
            WHERE topic = 'deposits_by_type' AND bank_id IN ({{banks}}) AND fiscal_year = {{fy}} AND value > 0
            ORDER BY bank, member`,
    },
  },
  {
    span: 1,
    spec: {
      type: "heatmap", title: "Credit-impaired loans (IFRS 9 stage 3)", subtitle: "% of gross loans", format: "percent",
      x: "fy_label", y: "bank", value: "stage3_share",
      sql: `SELECT bank, fy_label, round(share, 2) AS stage3_share FROM breakdown
            WHERE topic = 'loans_by_stage' AND member = 'stage3' AND bank_id IN ({{banks}}) ORDER BY bank, fiscal_year`,
    },
  },
  {
    span: 2,
    spec: {
      type: "table", title: "Headline figures, FY {{fyl}}",
      formats: { total_assets: "etb", customer_deposits: "etb", loans_and_advances: "etb", net_profit: "etb", roe: "percent", roa: "percent", ldr: "percent", cir: "percent" },
      sql: `SELECT bank, total_assets, customer_deposits, loans_and_advances, net_profit,
                   round(return_on_equity, 1) AS roe, round(return_on_assets, 2) AS roa,
                   round(loan_to_deposit_ratio, 1) AS ldr, round(cost_to_income_ratio, 1) AS cir
            FROM bank_year WHERE bank_id IN ({{banks}}) AND fiscal_year = {{fy}} ORDER BY total_assets DESC`,
    },
  },
];

function latestCommonYear(meta: Meta, ids: string[]): number {
  const years = new Map<number, number>();
  for (const r of meta.reports) if (ids.includes(r.bank_id)) years.set(r.fiscal_year, (years.get(r.fiscal_year) ?? 0) + 1);
  const sorted = [...years].sort((a, b) => b[0] - a[0]);
  const need = Math.max(1, Math.ceil(ids.length * 0.6));
  return (sorted.find(([, n]) => n >= need) ?? sorted[0] ?? [new Date().getFullYear() - 1])[0];
}

function fill(spec: ChartSpec, ids: string[], fy: number): ChartSpec {
  const fyl = `${fy - 1}/${String(fy % 100).padStart(2, "0")}`;
  const sub = (s: string) =>
    s.replaceAll("{{banks}}", ids.map((i) => `'${i.replace(/'/g, "")}'`).join(",")).replaceAll("{{fyl}}", fyl).replaceAll("{{fy}}", String(fy));
  return { ...spec, title: sub(spec.title), subtitle: spec.subtitle && sub(spec.subtitle), sql: sub(spec.sql) } as ChartSpec;
}

export function Dashboard() {
  const meta = useMeta();
  const [selected, setSelected] = useState<string[] | null>(null);
  const ids = useMemo(() => selected ?? meta?.banks.map((b) => b.id) ?? [], [selected, meta]);
  const fy = useMemo(() => (meta ? latestCommonYear(meta, ids) : 0), [meta, ids]);

  if (!meta) return <div className="flex h-64 items-center justify-center text-[var(--muted)]"><Loader2 className="animate-spin" /></div>;
  const toggle = (id: string) =>
    setSelected((s) => {
      const cur = s ?? meta.banks.map((b) => b.id);
      const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
      return next.length ? next : cur;
    });

  return (
    <div className="mx-auto max-w-[1400px] px-5 py-6">
      <div className="mb-5 flex flex-wrap items-end gap-x-6 gap-y-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">Banking sector dashboard</h1>
          <p className="text-[13px] text-[var(--ink2)]">
            {meta.banks.length} banks · {meta.reports.length} annual reports · figures in Ethiopian Birr, fiscal years ending 30 June
          </p>
        </div>
      </div>
      <div className="mb-6 flex flex-wrap gap-1.5">
        {meta.banks.map((b) => {
          const on = ids.includes(b.id);
          return (
            <button
              key={b.id}
              onClick={() => toggle(b.id)}
              className={`flex items-center gap-2 rounded-full border px-3 py-1 text-[12.5px] transition ${on ? "border-[var(--accent)] bg-[var(--surface)] text-[var(--ink)]" : "border-[var(--line)] text-[var(--muted)] opacity-60 hover:opacity-100"}`}
              title={b.name}
            >
              <BankLogo logo={b.logo} className="h-4 w-auto max-w-[48px] object-contain" />
              {b.short_name}
            </button>
          );
        })}
        {selected && (
          <button onClick={() => setSelected(null)} className="px-2 text-[12px] text-[var(--accent)]">All banks</button>
        )}
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {PRESETS.map((p, i) => (
          // grid rows stretch to their tallest card; charts fill the stretch
          <div key={i} className={p.span === 2 ? "xl:col-span-2" : "min-w-0"}>
            <PresetCard spec={fill(p.spec, ids, fy)} banks={meta.banks} index={i} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Charts that list banks down the side grow with the bank count (~26px a row), so
 * 25+ banks get a readable label each instead of a squeezed or thinned axis. */
function chartHeight(spec: ChartSpec, a: Artifact): number {
  if (spec.type === "kpi") return 0;
  const down = spec.type === "heatmap" ? spec.y : spec.type === "bar" && spec.horizontal ? spec.x : null;
  const i = down ? a.columns.indexOf(down) : -1;
  if (i < 0) return 340;
  const n = new Set(a.rows.map((r) => r[i])).size;
  return Math.max(340, n * 26 + (spec.type === "heatmap" ? 110 : 90));
}

function PresetCard({ spec, banks, index }: { spec: ChartSpec; banks: Meta["banks"]; index: number }) {
  const router = useRouter();
  const [state, setState] = useState<{ a?: Artifact; err?: string }>({});
  const key = JSON.stringify({ spec });
  useEffect(() => {
    let live = true;
    setState({});
    fetch("/api/artifact", { method: "POST", headers: { "content-type": "application/json" }, body: key })
      .then((r) => r.json() as Promise<{ ok: boolean; artifact?: Omit<Artifact, "id" | "createdAt">; errors?: string[] }>)
      .then((r) => {
        if (!live) return;
        if (r.ok && r.artifact) setState({ a: { ...r.artifact, id: `D${index + 1}`, createdAt: Date.now() } });
        else setState({ err: r.errors?.join("; ") ?? "failed" });
      })
      .catch((e) => live && setState({ err: String(e) }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, index]);

  if (state.err)
    return (
      <div className="rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-5 text-[13px]">
        <div className="font-medium">{spec.title}</div>
        <div className="mt-1 text-[var(--muted)]">No data for this view with the current selection.</div>
      </div>
    );
  if (!state.a)
    return <div className="flex h-[300px] items-center justify-center rounded-2xl border border-[var(--line)] bg-[var(--surface)] text-[var(--muted)]"><Loader2 className="animate-spin" size={18} /></div>;

  const height = chartHeight(spec, state.a);
  const ask = () => {
    try {
      sessionStorage.setItem("etbanks.seed", JSON.stringify(state.a));
    } catch {}
    router.push("/");
  };
  return (
    <div className="relative h-full">
      <ArtifactView artifact={state.a} banks={banks} height={height} chrome="full" fill={spec.type !== "kpi" && spec.type !== "table"} />
      <button
        onClick={ask}
        className="absolute bottom-3 right-4 flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] text-[var(--muted)] hover:bg-[var(--chip)] hover:text-[var(--accent)]"
        title="Open in the analyst with this chart as context"
      >
        <MessageSquareText size={13} /> Ask about this
      </button>
    </div>
  );
}
