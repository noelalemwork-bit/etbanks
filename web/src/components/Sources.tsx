"use client";
import { CheckCircle2, ExternalLink, FileText, Loader2, PenLine } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { long } from "@/lib/chart/format";
import { BankLogo } from "./BankLogo";
import { useMeta } from "./useMeta";

type Fact = {
  metric: string; label: string; statement: string; unit: string; fiscal_year: number; is_comparative: number;
  value: number; raw_value: string; raw_label: string; page: number; method: string;
};

const STATEMENT_LABEL: Record<string, string> = {
  financial_position: "Statement of financial position",
  profit_or_loss: "Statement of profit or loss",
  cash_flows: "Statement of cash flows",
  operational: "Operations",
  regulatory: "Regulatory ratios",
};

export function Sources() {
  const meta = useMeta();
  const [sel, setSel] = useState<string | null>(null);
  const [facts, setFacts] = useState<Fact[] | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [bds, setBds] = useState<Bd[]>([]);
  const [tab, setTab] = useState<"metrics" | "statements" | "notes">("metrics");

  useEffect(() => {
    const h = decodeURIComponent(location.hash.slice(1));
    if (h) setSel(h);
  }, []);
  useEffect(() => {
    if (!meta || sel) return;
    setSel(meta.reports[0]?.id ?? null);
  }, [meta, sel]);
  useEffect(() => {
    if (!sel) return;
    setFacts(null);
    history.replaceState(null, "", `#${sel}`);
    fetch(`/api/facts?report=${sel}`)
      .then((r) => r.json() as Promise<{ facts: Fact[]; lines: Line[]; breakdowns: Bd[] }>)
      .then((j) => {
        setFacts(j.facts);
        setLines(j.lines ?? []);
        setBds(j.breakdowns ?? []);
      });
  }, [sel]);

  const byBank = useMemo(() => {
    const m = new Map<string, NonNullable<typeof meta>["reports"]>();
    for (const r of meta?.reports ?? []) m.set(r.bank_id, [...(m.get(r.bank_id) ?? []), r]);
    return m;
  }, [meta]);

  if (!meta) return <div className="flex h-64 items-center justify-center text-[var(--muted)]"><Loader2 className="animate-spin" /></div>;
  const report = meta.reports.find((r) => r.id === sel);
  const bank = meta.banks.find((b) => b.id === report?.bank_id);
  const grouped = new Map<string, Fact[]>();
  for (const f of facts ?? []) grouped.set(f.statement, [...(grouped.get(f.statement) ?? []), f]);

  return (
    <div className="mx-auto grid max-w-[1400px] grid-cols-1 gap-6 px-5 py-6 lg:grid-cols-[340px_1fr]">
      <aside>
        <h1 className="text-[22px] font-semibold tracking-tight">Sources</h1>
        <p className="mb-4 mt-1 text-[13px] text-[var(--ink2)]">
          Every figure in the app comes from these reports. Each figure keeps its printed value and page, and is only loaded if that printed value appears on that page.
        </p>
        <div className="flex flex-col gap-3">
          {meta.banks.map((b) => (
            <div key={b.id}>
              <div className="mb-1 flex items-center gap-2 text-[13px] font-medium">
                  <BankLogo logo={b.logo} className="h-4 w-auto max-w-[56px] object-contain" />
                {b.name}
              </div>
              <div className="flex flex-wrap gap-1">
                {(byBank.get(b.id) ?? []).map((r) => (
                  <button
                    key={r.id}
                    onClick={() => setSel(r.id)}
                    className={`rounded-lg border px-2 py-0.5 text-[12px] tabular-nums transition ${r.id === sel ? "border-[var(--accent)] bg-[var(--surface)] text-[var(--ink)]" : "border-[var(--line)] text-[var(--ink2)] hover:border-[var(--accent)]"}`}
                  >
                    FY {r.fy_label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </aside>

      <section className="min-w-0">
        {report && (
          <div className="mb-4 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-5">
            <div className="flex flex-wrap items-start gap-4">
              <BankLogo logo={bank?.logo} className="h-10 w-auto max-w-[120px] object-contain" />
              <div className="min-w-0 flex-1">
                <h2 className="text-[17px] font-semibold">{report.title}</h2>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-[var(--ink2)]">
                  <span>Period ending {report.period_end}</span>
                  <span>Currency {report.currency} (printed in {report.reported_unit})</span>
                  <span>{report.scope === "group" ? "Consolidated (group)" : "Bank (separate)"} statements</span>
                  {report.auditor && <span>Auditor: {report.auditor}</span>}
                  <span>{report.page_count} pages</span>
                </div>
              </div>
              <div className="flex gap-2">
                <a href={`/reports/${report.file_name}`} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 rounded-lg border border-[var(--line)] px-2.5 py-1 text-[12.5px] hover:border-[var(--accent)]">
                  <FileText size={14} /> PDF
                </a>
                <a href={report.source_url} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 rounded-lg border border-[var(--line)] px-2.5 py-1 text-[12.5px] hover:border-[var(--accent)]">
                  <ExternalLink size={14} /> Bank&apos;s site
                </a>
              </div>
            </div>
          </div>
        )}
        <div className="mb-3 flex gap-1">
          {([["metrics", "Headline metrics"], ["statements", `Statements as printed${lines.length ? ` (${lines.length} lines)` : ""}`], ["notes", `Note breakdowns${bds.length ? ` (${bds.length})` : ""}`]] as const).map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)} className={`rounded-lg px-3 py-1 text-[12.5px] ${tab === k ? "bg-[var(--chip)] text-[var(--ink)]" : "text-[var(--ink2)] hover:text-[var(--ink)]"}`}>{l}</button>
          ))}
        </div>
        {tab === "statements" && report && <StatementsView lines={lines} file={report.file_name} />}
        {tab === "notes" && report && <NotesView rows={bds} file={report.file_name} fy={report.fiscal_year} />}
        {tab !== "metrics" ? null : !facts ? (
          <div className="flex h-40 items-center justify-center text-[var(--muted)]"><Loader2 className="animate-spin" size={18} /></div>
        ) : facts.length === 0 ? (
          <p className="text-[13px] text-[var(--muted)]">No figures stored for this report.</p>
        ) : (
          [...grouped].map(([st, fs]) => (
            <div key={st} className="mb-4 overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--surface)]">
              <div className="border-b border-[var(--line)] px-5 py-2.5 text-[13px] font-semibold">{STATEMENT_LABEL[st] ?? st}</div>
              <div className="overflow-x-auto">
                <table className="w-full text-[12.5px]">
                  <thead>
                    <tr className="text-left text-[var(--muted)]">
                      <th className="px-5 py-2 font-medium">Metric</th>
                      <th className="px-3 py-2 font-medium">Printed label</th>
                      <th className="px-3 py-2 font-medium">FY</th>
                      <th className="px-3 py-2 text-right font-medium">As printed</th>
                      <th className="px-3 py-2 text-right font-medium">Stored value</th>
                      <th className="px-5 py-2 font-medium">Page</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fs.map((f) => (
                      <tr key={f.metric + f.fiscal_year} className="border-t border-[var(--line)] hover:bg-[var(--chip)]">
                        <td className="px-5 py-1.5 text-[var(--ink)]">{f.label}</td>
                        <td className="px-3 py-1.5 text-[var(--ink2)]">{f.raw_label}</td>
                        <td className="px-3 py-1.5 tabular-nums text-[var(--ink2)]">
                          {f.fiscal_year - 1}/{String(f.fiscal_year % 100).padStart(2, "0")}
                          {f.is_comparative ? <span className="ml-1 text-[10.5px] text-[var(--muted)]">comparative</span> : null}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-[11.5px] text-[var(--ink2)]">{f.raw_value}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-[var(--ink)]" title={String(f.value)}>
                          {long(f.value, f.unit === "ETB" ? "etb" : f.unit === "percent" ? "percent" : f.unit === "count" ? "count" : "number")}
                        </td>
                        <td className="px-5 py-1.5">
                          <a href={`/reports/${report?.file_name}#page=${f.page}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[var(--accent)]">
                            {f.method === "manual" ? <PenLine size={12} /> : <CheckCircle2 size={12} />} p.{f.page}
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))
        )}
      </section>
    </div>
  );
}

type Line = { statement: string; seq: number; section: string | null; label: string; level: number; is_total: number; note_ref: string | null; metric: string | null; page: number; current_raw: string | null; prior_raw: string | null };
type Bd = { topic: string; topic_label: string; member: string; member_label: string; raw_label: string; fiscal_year: number; is_comparative: number; value: number; raw_value: string; page: number };

function StatementsView({ lines, file }: { lines: Line[]; file: string }) {
  if (!lines.length) return <p className="text-[13px] text-[var(--muted)]">No statement lines extracted for this report.</p>;
  const by = new Map<string, Line[]>();
  for (const l of lines) by.set(l.statement, [...(by.get(l.statement) ?? []), l]);
  return (
    <>
      {[...by].map(([st, ls]) => (
        <div key={st} className="mb-4 overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--surface)]">
          <div className="border-b border-[var(--line)] px-5 py-2.5 text-[13px] font-semibold">{STATEMENT_LABEL[st] ?? st}</div>
          <table className="w-full text-[12.5px]">
            <thead>
              <tr className="text-left text-[var(--muted)]">
                <th className="px-5 py-2 font-medium">Line (as printed)</th>
                <th className="px-3 py-2 font-medium">Note</th>
                <th className="px-3 py-2 text-right font-medium">Current year</th>
                <th className="px-3 py-2 text-right font-medium">Prior year</th>
                <th className="px-5 py-2 font-medium">Page</th>
              </tr>
            </thead>
            <tbody>
              {ls.map((l) => (
                <tr key={l.seq} className={`border-t border-[var(--line)] ${l.is_total ? "font-semibold" : ""}`}>
                  <td className="py-1.5 pr-3 text-[var(--ink)]" style={{ paddingLeft: 20 + Math.max(0, l.level - 1) * 16 }}>
                    {l.label}
                    {l.metric && <span className="ml-2 rounded bg-[var(--chip)] px-1 font-mono text-[10px] font-normal text-[var(--muted)]">{l.metric}</span>}
                  </td>
                  <td className="px-3 py-1.5 text-[var(--muted)]">{l.note_ref}</td>
                  <td className="px-3 py-1.5 text-right font-mono text-[11.5px] tabular-nums">{l.current_raw}</td>
                  <td className="px-3 py-1.5 text-right font-mono text-[11.5px] tabular-nums text-[var(--ink2)]">{l.prior_raw}</td>
                  <td className="px-5 py-1.5"><a className="text-[var(--accent)]" href={`/reports/${file}#page=${l.page}`} target="_blank" rel="noreferrer">p.{l.page}</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}

function NotesView({ rows, file, fy }: { rows: Bd[]; file: string; fy: number }) {
  if (!rows.length) return <p className="text-[13px] text-[var(--muted)]">No note breakdowns extracted for this report.</p>;
  const by = new Map<string, Bd[]>();
  for (const r of rows) by.set(r.topic_label, [...(by.get(r.topic_label) ?? []), r]);
  return (
    <>
      {[...by].map(([topic, rs]) => {
        const labels = [...new Set(rs.map((r) => r.raw_label))];
        const cell = (lab: string, y: number) => rs.find((r) => r.raw_label === lab && r.fiscal_year === y);
        return (
          <div key={topic} className="mb-4 overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--surface)]">
            <div className="border-b border-[var(--line)] px-5 py-2.5 text-[13px] font-semibold">{topic}</div>
            <table className="w-full text-[12.5px]">
              <thead>
                <tr className="text-left text-[var(--muted)]">
                  <th className="px-5 py-2 font-medium">Printed row</th>
                  <th className="px-3 py-2 font-medium">Mapped to</th>
                  <th className="px-3 py-2 text-right font-medium">FY {fy - 1}/{String(fy % 100).padStart(2, "0")}</th>
                  <th className="px-3 py-2 text-right font-medium">Prior year</th>
                  <th className="px-5 py-2 font-medium">Page</th>
                </tr>
              </thead>
              <tbody>
                {labels.map((lab) => {
                  const c = cell(lab, fy), p = cell(lab, fy - 1);
                  return (
                    <tr key={lab} className="border-t border-[var(--line)]">
                      <td className="px-5 py-1.5">{lab}</td>
                      <td className="px-3 py-1.5 text-[var(--ink2)]">{(c ?? p)?.member_label}</td>
                      <td className="px-3 py-1.5 text-right font-mono text-[11.5px]">{c?.raw_value}</td>
                      <td className="px-3 py-1.5 text-right font-mono text-[11.5px] text-[var(--ink2)]">{p?.raw_value}</td>
                      <td className="px-5 py-1.5"><a className="text-[var(--accent)]" href={`/reports/${file}#page=${(c ?? p)?.page}`} target="_blank" rel="noreferrer">p.{(c ?? p)?.page}</a></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      })}
    </>
  );
}
