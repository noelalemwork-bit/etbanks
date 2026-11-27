"use client";
import { BarChart3, ChevronDown, LayoutGrid, Loader2, MessageSquareText, Play, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Artifact, Board } from "@/lib/artifact";
import { Markdown } from "./Markdown";

/** A recorded conversation, in the chat's own storage shape (see scripts/capture-examples.mjs). */
export type ExampleMsg = {
  id: string; role: "user" | "assistant"; content: string; artifacts: string[];
  tools: { id: string; name: string; status: "start" | "ok" | "error"; input?: unknown; summary?: string }[];
  contextArtifact?: string; model?: string; ms?: number;
};
export type Example = {
  id: string; title: string; blurb: string;
  messages: ExampleMsg[]; artifacts: Record<string, Artifact>; boards: Record<string, Board>; active: string | null;
};
type Examples = { generatedAt: string; examples: Example[] };

let cache: Promise<Examples> | null = null;
const loadExamples = () =>
  (cache ??= fetch("/examples.json").then((r) => {
    if (!r.ok) throw new Error(String(r.status));
    return r.json() as Promise<Examples>;
  }).catch((e) => {
    cache = null; // retry next open
    throw e;
  }));

const TIPS: [string, string][] = [
  ["Ask in plain language", "“Which bank grew deposits fastest since 2022?” The analyst writes the SQL, runs it, and answers only from figures in the reports."],
  ["Every number is cited", "[awash-2024 p.87] after a figure opens that report at that page. Chart footers list the pages behind the chart."],
  ["Compare several charts at once", "Ask for things “side by side” or “in a grid”: one panel per bank on a shared scale, or a mix of different charts on one screen. ↗ on a panel opens it alone."],
  ["Follow-ups use what you see", "Click any chart or grid in the conversation and your next question is about it: “make it quarterly”, “only private banks”, “now as growth rates”."],
  ["Take it with you", "Each chart copies as an image or CSV; a grid downloads as one PNG. ← / → step through the charts of this conversation."],
  ["If a model is busy", "Free model quotas run out. When an answer fails, retry it on another model from the button under the error, or pick one at the top."],
];

export function HelpDialog({ open, onClose, onLoad }: { open: boolean; onClose: () => void; onLoad: (e: Example) => void }) {
  const [data, setData] = useState<Examples | null>(null);
  const [err, setErr] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    loadExamples().then((d) => { setData(d); setErr(false); }).catch(() => setErr(true));
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    box.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 sm:items-center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="help-title"
        className="flex max-h-[min(860px,92dvh)] w-full max-w-[760px] flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--surface)] shadow-2xl outline-none"
      >
        <div className="flex items-center gap-2 border-b border-[var(--line)] px-5 py-3">
          <h2 id="help-title" className="text-[15px] font-semibold text-[var(--ink)]">How to use the analyst</h2>
          <button onClick={onClose} className="ml-auto rounded-lg p-1 text-[var(--muted)] hover:bg-[var(--chip)] hover:text-[var(--ink)]" aria-label="Close"><X size={16} /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="grid gap-x-5 gap-y-3 sm:grid-cols-2">
            {TIPS.map(([h, p]) => (
              <div key={h}>
                <div className="text-[13px] font-semibold text-[var(--ink)]">{h}</div>
                <p className="mt-0.5 text-[12.5px] leading-relaxed text-[var(--ink2)]">{p}</p>
              </div>
            ))}
          </div>

          <h3 className="mb-1 mt-6 text-[13px] font-semibold uppercase tracking-wider text-[var(--muted)]">Example conversations</h3>
          <p className="mb-3 text-[12.5px] text-[var(--ink2)]">
            Recorded from this app{data ? ` on ${new Date(data.generatedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}` : ""}, unedited. Open one to see its charts and keep asking from where it ends.
          </p>
          {!data && !err && <div className="flex items-center gap-2 text-[12.5px] text-[var(--muted)]"><Loader2 size={13} className="animate-spin" /> loading…</div>}
          {err && <div className="text-[12.5px] text-[var(--muted)]">Examples could not be loaded.</div>}
          <div className="flex flex-col gap-2">
            {data?.examples.map((ex) => {
              const expanded = openId === ex.id;
              const charts = Object.keys(ex.artifacts).filter((id) => !ex.artifacts[id].board).length;
              const grids = Object.keys(ex.boards).length;
              return (
                <div key={ex.id} className="rounded-xl border border-[var(--line)]">
                  <button onClick={() => setOpenId(expanded ? null : ex.id)} className="flex w-full items-start gap-3 px-3.5 py-2.5 text-left" aria-expanded={expanded}>
                    <MessageSquareText size={16} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13.5px] font-medium text-[var(--ink)]">{ex.title}</div>
                      <div className="text-[12px] text-[var(--ink2)]">{ex.blurb}</div>
                      <div className="mt-1 flex gap-3 text-[11px] text-[var(--muted)]">
                        <span>{ex.messages.filter((m) => m.role === "user").length} question(s)</span>
                        {grids > 0 && <span className="flex items-center gap-1"><LayoutGrid size={11} /> {grids} grid{grids > 1 ? "s" : ""}</span>}
                        {charts > 0 && <span className="flex items-center gap-1"><BarChart3 size={11} /> {charts} chart{charts > 1 ? "s" : ""}</span>}
                      </div>
                    </div>
                    <ChevronDown size={15} className={`mt-1 shrink-0 text-[var(--muted)] transition ${expanded ? "rotate-180" : ""}`} />
                  </button>
                  {expanded && (
                    <div className="border-t border-[var(--line)] px-3.5 py-3">
                      {ex.messages.map((m) =>
                        m.role === "user" ? (
                          <div key={m.id} className="mb-3 flex justify-end">
                            <div className="max-w-[88%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-[var(--bubble)] px-3 py-1.5 text-[13px] text-[var(--ink)]">{m.content}</div>
                          </div>
                        ) : (
                          <div key={m.id} className="mb-3 text-[13px]">
                            <Markdown text={m.content} />
                            {m.artifacts.length > 0 && (
                              <div className="mt-1.5 flex flex-wrap gap-1.5">
                                {m.artifacts.map((id) => {
                                  const b = ex.boards[id], a = ex.artifacts[id];
                                  return (
                                    <span key={id} className="inline-flex items-center gap-1 rounded-lg border border-[var(--line)] px-2 py-0.5 text-[11.5px] text-[var(--ink2)]">
                                      {b ? <LayoutGrid size={12} /> : <BarChart3 size={12} />}
                                      <span className="font-mono">{id}</span> {b ? `${b.title} · ${b.members.length} panels` : a?.spec.title}
                                    </span>
                                  );
                                })}
                              </div>
                            )}
                            {m.model && <div className="mt-1 text-[10.5px] text-[var(--muted)]">{m.model}{m.ms ? ` · ${(m.ms / 1000).toFixed(1)}s` : ""}</div>}
                          </div>
                        ),
                      )}
                      <button
                        onClick={() => onLoad(ex)}
                        className="flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12.5px] font-medium text-white hover:opacity-90"
                      >
                        <Play size={12} /> Open in chat
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
