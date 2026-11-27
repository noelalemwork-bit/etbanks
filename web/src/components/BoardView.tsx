"use client";
import { Check, Download, LayoutGrid, Scale, Sheet } from "lucide-react";
import { useRef, useState } from "react";
import type { Artifact, Board } from "@/lib/artifact";
import type { BankMeta } from "@/lib/chart/option";
import { ArtifactView, toCsv } from "./ArtifactView";
import { useTokens } from "./useTokens";

/** A grid of charts made by one create_grid call. Each panel can be opened on its own. */
export function BoardView({ board, artifacts, banks, onOpen }: {
  board: Board; artifacts: Record<string, Artifact>; banks: BankMeta[]; onOpen: (id: string) => void;
}) {
  const t = useTokens();
  const gridEl = useRef<HTMLDivElement>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const members = board.members.map((id) => artifacts[id]).filter(Boolean);
  const cols = Math.max(1, Math.min(board.columns, members.length));
  const height = cols >= 3 ? 250 : cols === 2 ? 310 : 420;

  const note = (m: string) => {
    setFlash(m);
    setTimeout(() => setFlash(null), 1600);
  };

  async function downloadPng() {
    if (!gridEl.current) return;
    const { toBlob } = await import("html-to-image");
    // ECharts canvases are copied pixel for pixel; the panels' toolbars are left out
    const b = await toBlob(gridEl.current, {
      backgroundColor: t.surface, pixelRatio: 2,
      filter: (n) => !(n instanceof HTMLElement && n.dataset.noexport !== undefined),
    });
    if (!b) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(b);
    a.download = `${board.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "grid"}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  async function copyCsv() {
    // one block per panel: the panels of a mixed grid have different columns
    const text = members.map((m) => `# ${m.id} ${m.spec.title}\n${toCsv(m)}`).join("\n\n");
    await navigator.clipboard.writeText(text);
    note("CSV copied (all panels)");
  }

  return (
    <div className="relative">
      <div className="mb-3 flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium uppercase tracking-wider text-[var(--muted)]">
            <span className="rounded bg-[var(--chip)] px-1.5 py-0.5 font-mono">{board.id}</span>
            <span className="flex items-center gap-1"><LayoutGrid size={12} /> grid · {members.length} panels</span>
            {board.facet && <span>· one per {board.facet.replace(/_/g, " ")}</span>}
            {board.shared && (
              <span className="flex items-center gap-1 normal-case tracking-normal text-[var(--ink2)]" title="Every panel uses the same value axis, so equal heights mean equal amounts">
                <Scale size={12} /> shared scale
              </span>
            )}
          </div>
          <h3 className="mt-1 text-[16px] font-semibold leading-snug text-[var(--ink)]">{board.title}</h3>
          {board.subtitle && <p className="mt-0.5 text-[13px] text-[var(--ink2)]">{board.subtitle}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-0.5">
          <button onClick={copyCsv} title="Copy CSV of every panel" aria-label="Copy CSV of every panel" className="rounded-lg p-1.5 text-[var(--muted)] hover:bg-[var(--chip)] hover:text-[var(--ink)]"><Sheet size={15} /></button>
          <button onClick={downloadPng} title="Download the whole grid as PNG" aria-label="Download the whole grid as PNG" className="rounded-lg p-1.5 text-[var(--muted)] hover:bg-[var(--chip)] hover:text-[var(--ink)]"><Download size={15} /></button>
        </div>
        {flash && (
          <div className="absolute right-0 top-10 z-10 flex items-center gap-1.5 rounded-lg bg-[var(--ink)] px-2.5 py-1 text-xs text-[var(--surface)] shadow">
            <Check size={13} /> {flash}
          </div>
        )}
      </div>
      <div ref={gridEl} className="grid gap-3" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {members.map((a) => (
          <div key={a.id} className="min-w-0">
            <ArtifactView artifact={a} banks={banks} height={height} chrome="compact" onExpand={() => onOpen(a.id)} />
          </div>
        ))}
      </div>
    </div>
  );
}
