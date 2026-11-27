"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Check, ClipboardCopy, Code2, Download, FileText, Image as ImageIcon, Maximize2, Sheet } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Artifact, Cell } from "@/lib/artifact";
import { exact, long, short, type Fmt } from "@/lib/chart/format";
import { buildOption, csvColumns, type BankMeta } from "@/lib/chart/option";
import type { Tokens } from "@/lib/chart/theme";
import { BankLogo, themedLogo } from "./BankLogo";
import { useTokens } from "./useTokens";

type Props = { artifact: Artifact; banks: BankMeta[]; height?: number; chrome?: "full" | "compact"; fill?: boolean; onExpand?: () => void };

/** fill: grow to the parent's height (dashboard rows match their tallest card); `height` is then the minimum. */
export function ArtifactView({ artifact, banks, height = 420, chrome = "full", fill = false, onExpand }: Props) {
  const t = useTokens();
  const chartEl = useRef<HTMLDivElement>(null);
  const htmlEl = useRef<HTMLDivElement>(null);
  const chart = useRef<any>(null);
  const [showSql, setShowSql] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const isHtml = artifact.spec.type === "table" || artifact.spec.type === "kpi";

  const themedBanks = useMemo(() => banks.map((b) => ({ ...b, logo: themedLogo(b.logo, t.mode === "dark") })), [banks, t.mode]);
  const compact = chrome === "compact";
  const option = useMemo(() => (isHtml ? null : buildOption(artifact, { t, banks: themedBanks, compact })), [artifact, t, themedBanks, isHtml, compact]);

  useEffect(() => {
    if (isHtml || !chartEl.current) return;
    let disposed = false;
    let ro: ResizeObserver | null = null;
    import("echarts").then((echarts) => {
      if (disposed || !chartEl.current) return;
      chart.current?.dispose();
      chart.current = echarts.init(chartEl.current, undefined, { renderer: "canvas" });
      chart.current.setOption(option, true);
      ro = new ResizeObserver(() => chart.current?.resize());
      ro.observe(chartEl.current);
    });
    return () => {
      disposed = true;
      ro?.disconnect();
      chart.current?.dispose();
      chart.current = null;
    };
  }, [option, isHtml]);

  const note = (msg: string) => {
    setFlash(msg);
    setTimeout(() => setFlash(null), 1600);
  };

  async function imageBlob(): Promise<Blob> {
    if (isHtml) {
      const { toBlob } = await import("html-to-image");
      const b = await toBlob(htmlEl.current!, { backgroundColor: t.surface, pixelRatio: 2 });
      if (!b) throw new Error("render failed");
      return composeImage(await blobToImage(b), artifact, t, 2);
    }
    const url = chart.current.getDataURL({ type: "png", pixelRatio: 2, backgroundColor: t.surface });
    return composeImage(await urlToImage(url), artifact, t, 2);
  }

  async function copyImage() {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": imageBlob() })]);
      note("Image copied");
    } catch (e) {
      console.error(e);
      note("Copy blocked — use download");
    }
  }
  async function downloadImage() {
    const b = await imageBlob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(b);
    a.download = `${slug(artifact.spec.title)}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  async function copyCsv() {
    await navigator.clipboard.writeText(toCsv(artifact));
    note("CSV copied");
  }

  return (
    <div className={`artifact group relative flex flex-col rounded-2xl border border-[var(--line)] bg-[var(--surface)]${fill ? " h-full" : ""}`}>
      <div className="flex items-start gap-3 px-5 pt-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-wider text-[var(--muted)]">
            <span className="rounded bg-[var(--chip)] px-1.5 py-0.5 font-mono">{artifact.id}</span>
            <span>{artifact.spec.type}</span>
          </div>
          <h3 className={`mt-1 font-semibold leading-snug text-[var(--ink)] ${compact ? "truncate text-[14px]" : "text-[15px]"}`} title={artifact.spec.title}>{artifact.spec.title}</h3>
          {artifact.spec.subtitle && (
            <p className={`mt-0.5 text-[var(--ink2)] ${compact ? "truncate text-[12px]" : "text-[13px]"}`} title={artifact.spec.subtitle}>{artifact.spec.subtitle}</p>
          )}
        </div>
        {/* in a grid panel the toolbar floats over the header on hover instead of squeezing the title */}
        <div data-noexport className={`flex shrink-0 items-center gap-0.5 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-0.5 transition ${compact ? "absolute right-3 top-3 z-10 opacity-0 shadow-sm focus-within:opacity-100 group-hover:opacity-100" : "opacity-80 group-hover:opacity-100"}`}>
          <ToolBtn label="Copy image" onClick={copyImage}><ImageIcon size={15} /></ToolBtn>
          <ToolBtn label="Copy CSV" onClick={copyCsv}><Sheet size={15} /></ToolBtn>
          <ToolBtn label="Download PNG" onClick={downloadImage}><Download size={15} /></ToolBtn>
          {chrome === "full" && (
            <ToolBtn label="Show SQL" active={showSql} onClick={() => setShowSql((s) => !s)}><Code2 size={15} /></ToolBtn>
          )}
          {onExpand && <ToolBtn label="Open on its own" onClick={onExpand}><Maximize2 size={15} /></ToolBtn>}
        </div>
        {flash && (
          <div className="absolute right-4 top-14 z-10 flex items-center gap-1.5 rounded-lg bg-[var(--ink)] px-2.5 py-1 text-xs text-[var(--surface)] shadow">
            <Check size={13} /> {flash}
          </div>
        )}
      </div>

      <div className={`px-3 pb-2 pt-2${fill ? " flex flex-1 flex-col" : ""}`}>
        {isHtml ? (
          <div ref={htmlEl} className="px-2 py-1" style={{ background: t.surface }}>
            {artifact.spec.type === "table" ? <TableView a={artifact} banks={banks} /> : <KpiView a={artifact} banks={banks} />}
          </div>
        ) : (
          <div ref={chartEl} className={fill ? "flex-1" : undefined} style={fill ? { minHeight: height, width: "100%" } : { height, width: "100%" }} />
        )}
      </div>

      {showSql && (
        <div className="relative mx-5 mb-3 rounded-xl bg-[var(--code)] p-3">
          <button
            className="absolute right-2 top-2 text-[var(--muted)] hover:text-[var(--ink)]"
            title="Copy SQL"
            onClick={() => navigator.clipboard.writeText(artifact.spec.sql).then(() => note("SQL copied"))}
          >
            <ClipboardCopy size={14} />
          </button>
          <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-[var(--ink2)]">{artifact.spec.sql}</pre>
        </div>
      )}

      {(artifact.spec.note || artifact.sources.length > 0) && (
        <div className="border-t border-[var(--line)] px-5 py-2.5 text-[11.5px] leading-relaxed text-[var(--muted)]">
          {artifact.spec.note && <p className="mb-1 text-[var(--ink2)]">{artifact.spec.note}</p>}
          {artifact.sources.length > 0 && <SourceChips sources={artifact.sources} max={compact ? 2 : 6} />}
        </div>
      )}
    </div>
  );
}

function ToolBtn({ label, onClick, children, active }: { label: string; onClick: () => void; children: React.ReactNode; active?: boolean }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className={`rounded-lg p-1.5 transition hover:bg-[var(--chip)] hover:text-[var(--ink)] ${active ? "bg-[var(--chip)] text-[var(--ink)]" : "text-[var(--muted)]"}`}
    >
      {children}
    </button>
  );
}

function BankCell({ v, banks }: { v: Cell; banks: BankMeta[] }) {
  const b = typeof v === "string" ? banks.find((x) => x.id === v || x.short_name === v || x.name === v) : undefined;
  if (!b) return <>{String(v ?? "–")}</>;
  return (
    <span className="inline-flex items-center gap-2">
      <BankLogo logo={b.logo} className="h-4 w-auto max-w-[56px] object-contain" />
      {b.short_name}
    </span>
  );
}

function TableView({ a, banks }: { a: Artifact; banks: BankMeta[] }) {
  const spec = a.spec.type === "table" ? a.spec : null;
  const [sort, setSort] = useState<{ i: number; dir: 1 | -1 } | null>(null);
  const fmtOf = (c: string, i: number): Fmt | null => {
    const f = spec?.formats?.[c];
    if (f) return f;
    return a.rows.some((r) => typeof r[i] === "number") ? (/year/.test(c) ? "year" : "number") : null;
  };
  const rows = useMemo(() => {
    if (!sort) return a.rows;
    return [...a.rows].sort((p, q) => {
      const x = p[sort.i], y = q[sort.i];
      if (typeof x === "number" && typeof y === "number") return (x - y) * sort.dir;
      return String(x).localeCompare(String(y)) * sort.dir;
    });
  }, [a.rows, sort]);
  return (
    <div className="max-h-[460px] overflow-auto">
      <table className="w-full border-collapse text-[12.5px]">
        <thead className="sticky top-0 bg-[var(--surface)]">
          <tr>
            {a.columns.map((c, i) => (
              <th
                key={c}
                onClick={() => setSort((s) => (s?.i === i ? { i, dir: s.dir === 1 ? -1 : 1 } : { i, dir: -1 }))}
                className={`cursor-pointer select-none border-b border-[var(--line)] px-2.5 py-2 font-medium text-[var(--muted)] ${fmtOf(c, i) && fmtOf(c, i) !== "year" ? "text-right" : "text-left"}`}
              >
                {c.replace(/_/g, " ")}
                {sort?.i === i ? (sort.dir === 1 ? " ↑" : " ↓") : ""}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri} className="hover:bg-[var(--chip)]">
              {r.map((v, i) => {
                const f = fmtOf(a.columns[i], i);
                return (
                  <td
                    key={i}
                    className={`border-b border-[var(--line)] px-2.5 py-1.5 text-[var(--ink)] ${f && f !== "year" ? "text-right tabular-nums" : ""}`}
                    title={typeof v === "number" ? String(v) : undefined}
                  >
                    {f ? long(v, f) : <BankCell v={v} banks={banks} />}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function KpiView({ a, banks }: { a: Artifact; banks: BankMeta[] }) {
  if (a.spec.type !== "kpi") return null;
  const s = a.spec;
  const li = a.columns.indexOf(s.label), vi = a.columns.indexOf(s.value), di = s.delta ? a.columns.indexOf(s.delta) : -1;
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3 py-2">
      {a.rows.map((r, i) => {
        const delta = di >= 0 ? (r[di] as number | null) : null;
        return (
          <div key={i} className="rounded-xl border border-[var(--line)] px-4 py-3">
            <div className="text-[12px] text-[var(--ink2)]"><BankCell v={r[li]} banks={banks} /></div>
            <div className="mt-1 text-[26px] font-semibold tracking-tight text-[var(--ink)]">{short(r[vi], s.format)}</div>
            {delta !== null && (
              <div className={`mt-0.5 text-[12px] font-medium ${delta >= 0 ? "text-[var(--good)]" : "text-[var(--bad)]"}`}>
                {delta >= 0 ? "▲" : "▼"} {Math.abs(delta).toFixed(1)}%
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function toCsv(a: Artifact): string {
  const cols = csvColumns(a);
  const idx = cols.map((c) => a.columns.indexOf(c));
  return [cols.join(","), ...a.rows.map((r) => idx.map((i) => exact(r[i])).join(","))].join("\n");
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

function urlToImage(url: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = rej;
    img.src = url;
  });
}
function blobToImage(b: Blob) {
  return urlToImage(URL.createObjectURL(b));
}

/** Title + chart + source line on one canvas, so a pasted image stands on its own. */
async function composeImage(img: HTMLImageElement, a: Artifact, t: Tokens, ratio: number): Promise<Blob> {
  const pad = 24 * ratio;
  const titleH = 26 * ratio, subH = a.spec.subtitle ? 20 * ratio : 0, footH = 26 * ratio;
  const w = img.width + pad * 2;
  const h = img.height + pad * 2 + titleH + subH + footH;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  g.fillStyle = t.surface;
  g.fillRect(0, 0, w, h);
  g.fillStyle = t.ink;
  g.font = `600 ${17 * ratio}px ${t.font}`;
  g.textBaseline = "top";
  g.fillText(a.spec.title, pad, pad);
  if (a.spec.subtitle) {
    g.fillStyle = t.ink2;
    g.font = `${13 * ratio}px ${t.font}`;
    g.fillText(a.spec.subtitle, pad, pad + titleH);
  }
  g.drawImage(img, pad, pad + titleH + subH);
  g.fillStyle = t.muted;
  g.font = `${11 * ratio}px ${t.font}`;
  const src = a.sources.length ? `Source: ${[...new Set(a.sources.map((s) => s.title))].slice(0, 4).join("; ")}` : "Source: bank annual reports";
  g.fillText(src.length > 160 ? src.slice(0, 157) + "…" : src, pad, h - pad - 12 * ratio);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("toBlob failed"))), "image/png"));
}

/** One chip per report ("awash-2024 · p.58, 59"), first 6 shown, the rest behind "+N more". */
function SourceChips({ sources, max = 6 }: { sources: Artifact["sources"]; max?: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? sources : sources.slice(0, max);
  return (
    <div className="flex flex-wrap items-center gap-1">
      <FileText size={12} className="mr-0.5" />
      <span className="mr-1">Sources</span>
      {shown.map((s) => (
        <span key={s.report_id} className="inline-flex items-center gap-1 rounded-md bg-[var(--chip)] px-1.5 py-px" title={s.title}>
          <span className="font-mono text-[10.5px] text-[var(--ink2)]">{s.report_id}</span>
          <span className="text-[10.5px]">·</span>
          {s.pages.slice(0, 4).map((p, i) => (
            <a key={p} href={`/reports/${s.file}#page=${p}`} target="_blank" rel="noreferrer" className="font-mono text-[10.5px] text-[var(--ink2)] hover:text-[var(--accent)]">
              {i === 0 ? "p." : ""}{p}{i < Math.min(s.pages.length, 4) - 1 ? "," : ""}
            </a>
          ))}
          {s.pages.length > 4 && <span className="text-[10px]">…</span>}
        </span>
      ))}
      {sources.length > max && (
        <button onClick={() => setAll((a) => !a)} className="rounded-md px-1.5 text-[10.5px] text-[var(--accent)] hover:bg-[var(--chip)]">
          {all ? "show fewer" : `+${sources.length - max} more`}
        </button>
      )}
    </div>
  );
}
