"use client";
import {
  AlertTriangle, ArrowLeft, ArrowUp, BarChart3, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Database, Eye,
  LayoutGrid, Loader2, Maximize, RotateCcw, Search, Sparkles, Square, Wrench, X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Artifact, Board } from "@/lib/artifact";
import { ArtifactView } from "./ArtifactView";
import { BoardView } from "./BoardView";
import { HelpDialog, type Example } from "./HelpDialog";
import { Markdown } from "./Markdown";
import { useMeta } from "./useMeta";

type ToolStep = { id: string; name: string; status: "start" | "ok" | "error"; input?: unknown; summary?: string };
type Msg = {
  id: string;
  role: "user" | "assistant";
  content: string;
  artifacts: string[]; // artifact (A…) and grid (G…) ids this answer created
  tools: ToolStep[];
  contextArtifact?: string; // artifact or grid the user was looking at when they sent this
  model?: string;
  error?: string;
  errorCode?: string; // rate_limited | auth | unavailable | too_long | bad_request | config | unknown
  retryAfter?: number; // seconds, from the provider's Retry-After
  pending?: boolean;
  thinking?: boolean;
  ms?: number;
};
type Providers = { providers: { id: string; label: string; models: { id: string; label: string; note?: string }[] }[]; default: { provider: string; model: string } };

const STORE = "etbanks.chat.v1";
const SUGGESTIONS = [
  "Which bank recorded the highest net profit over the last three years?",
  "How has each bank's total asset value changed?",
  "Compare the loan-to-deposit ratios of the banks.",
  "Which bank had the highest year-over-year profit growth?",
  "Show a matrix of return on equity by bank and year",
  "Show the income mix of CBE, Awash, Dashen and Abyssinia side by side",
  "One screen on Awash Bank: assets, profit, ROE against the sector and deposit mix",
];

type Stored = { messages: Msg[]; artifacts: Record<string, Artifact>; boards?: Record<string, Board>; active: string | null };
function load(): Stored | null {
  try {
    const raw = localStorage.getItem(STORE);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function save(v: unknown) {
  try {
    localStorage.setItem(STORE, JSON.stringify(v));
  } catch {
    /* quota or private mode: history just isn't kept */
  }
}

const uid = () => Math.random().toString(36).slice(2, 10);

export function ChatApp() {
  const meta = useMeta();
  const banks = useMemo(() => meta?.banks ?? [], [meta]);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [artifacts, setArtifacts] = useState<Record<string, Artifact>>({});
  const [boards, setBoards] = useState<Record<string, Board>>({});
  const [active, setActive] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<Providers | null>(null);
  const [choice, setChoice] = useState<{ provider: string; model: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const logEnd = useRef<HTMLDivElement>(null);
  // Saving must wait for the render that carries the restored state, or the
  // first (empty) render overwrites the stored history.
  const [hydrated, setHydrated] = useState(false);

  // restore history + model choice
  useEffect(() => {
    const s = load();
    if (s) {
      setMessages(s.messages.map((m) => ({ ...m, pending: false })));
      setArtifacts(s.artifacts);
      setBoards(s.boards ?? {});
      setActive(s.active);
    }
    let seedArtifact: Artifact | null = null;
    try {
      const raw = sessionStorage.getItem("etbanks.seed");
      sessionStorage.removeItem("etbanks.seed");
      seedArtifact = raw ? JSON.parse(raw) : null;
    } catch {}
    if (seedArtifact) {
      // Arrived from "Ask about this" on the dashboard: the chart becomes the next artifact.
      const base = s?.artifacts ?? {};
      const id = `A${Object.keys(base).length + 1}`;
      setArtifacts({ ...base, [id]: { ...seedArtifact, id, createdAt: Date.now() } });
      setActive(id);
    }
    try {
      const c = localStorage.getItem("etbanks.model");
      if (c) setChoice(JSON.parse(c));
    } catch {}
    setHydrated(true);
    fetch("/api/providers")
      .then((r) => r.json() as Promise<Providers>)
      .then((p) => {
        setProviders(p);
        // A remembered model whose provider is no longer configured falls back to the default.
        setChoice((c) => (c && p.providers.some((x) => x.id === c.provider && x.models.some((m) => m.id === c.model)) ? c : null));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (hydrated) save({ messages, artifacts, boards, active });
  }, [messages, artifacts, boards, active, hydrated]);

  useEffect(() => {
    logEnd.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, messages.at(-1)?.content.length]);

  // The strip lists grids and stand-alone charts; a grid's panels live inside it.
  const order = useMemo(
    () =>
      [
        ...Object.values(boards).map((b) => ({ id: b.id, at: b.createdAt })),
        ...Object.values(artifacts).filter((a) => !a.board).map((a) => ({ id: a.id, at: a.createdAt })),
      ].sort((p, q) => p.at - q.at).map((x) => x.id),
    [artifacts, boards],
  );
  const activeArtifact = active ? artifacts[active] ?? null : null;
  const activeBoard = active ? boards[active] ?? null : null;
  const parentBoard = activeArtifact?.board ? boards[activeArtifact.board] ?? null : null;
  const viewing = activeBoard ? { id: activeBoard.id, title: activeBoard.title } : activeArtifact ? { id: activeArtifact.id, title: activeArtifact.spec.title } : null;

  const step = useCallback(
    (dir: 1 | -1) => {
      if (!order.length) return;
      const at = active ? artifacts[active]?.board ?? active : null; // a panel steps as its grid
      const i = at ? order.indexOf(at) : order.length;
      const n = Math.min(order.length - 1, Math.max(0, i + dir));
      setActive(order[n]);
    },
    [order, active, artifacts],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest("textarea,input,select")) return;
      if (e.key === "ArrowLeft") step(-1);
      if (e.key === "ArrowRight") step(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step]);

  const closeHelp = useCallback(() => setHelp(false), []);
  const model = choice ?? providers?.default ?? null;

  function pickModel(c: { provider: string; model: string }) {
    setChoice(c);
    try { localStorage.setItem("etbanks.model", JSON.stringify(c)); } catch {}
  }

  /** First configured model on a different provider than `provider` (default model first). */
  const alternative = useCallback(
    (provider?: string) => {
      if (!providers) return null;
      const d = providers.default;
      if (d.provider !== provider && providers.providers.some((p) => p.id === d.provider)) return d;
      const p = providers.providers.find((x) => x.id !== provider);
      return p ? { provider: p.id, model: p.models[0].id } : null;
    },
    [providers],
  );

  function labelOf(c: { provider: string; model: string } | null) {
    const p = providers?.providers.find((x) => x.id === c?.provider);
    const m = p?.models.find((x) => x.id === c?.model);
    return p && m ? `${p.label} · ${m.label}` : "another model";
  }

  /** Re-asks a failed turn: drops the failed answer, resends the same question with the
   *  whole conversation, optionally on another model. Nothing else in the history changes. */
  function retry(failedId: string, on?: { provider: string; model: string }) {
    const i = messages.findIndex((m) => m.id === failedId);
    const q = messages[i - 1];
    if (i < 1 || q?.role !== "user" || busy) return;
    if (on) pickModel(on);
    void send(q.content, { base: messages.slice(0, i - 1), context: q.contextArtifact ?? null, model: on });
  }

  async function send(text: string, opts?: { base?: Msg[]; context?: string | null; model?: { provider: string; model: string } }) {
    text = text.trim();
    if (!text || busy) return;
    if (!opts) setInput("");
    const ctxId = opts ? opts.context ?? null : active;
    const use = opts?.model ?? model;
    const ctxArtifact = ctxId ? artifacts[ctxId] ?? null : null;
    const ctxBoard = ctxId ? boards[ctxId] ?? null : null;
    const user: Msg = { id: uid(), role: "user", content: text, artifacts: [], tools: [], contextArtifact: ctxId ?? undefined };
    const asst: Msg = { id: uid(), role: "assistant", content: "", artifacts: [], tools: [], pending: true };
    const history = [...(opts?.base ?? messages), user];
    setMessages([...history, asst]);
    setBusy(true);
    const ctrl = new AbortController();
    abort.current = ctrl;

    const patch = (fn: (m: Msg) => Msg) => setMessages((ms) => ms.map((m) => (m.id === asst.id ? fn(m) : m)));
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        signal: ctrl.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: history.map((m) => ({ role: m.role, content: wireContent(m, artifacts, boards) })).filter((m) => m.content),
          activeArtifact: ctxArtifact ? { ...ctxArtifact, rows: ctxArtifact.rows.slice(0, 40) } : null,
          activeBoard: ctxBoard
            ? {
                board: ctxBoard,
                members: ctxBoard.members.map((id) => artifacts[id]).filter(Boolean).map((a) => ({ ...a, rows: a.rows.slice(0, 12), sources: [] })),
              }
            : null,
          artifactCount: Object.keys(artifacts).length,
          boardCount: Object.keys(boards).length,
          provider: use?.provider,
          model: use?.model,
        }),
      });
      if (!res.ok || !res.body) {
        const j = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        patch((m) => ({ ...m, errorCode: j.code ?? (res.status >= 500 ? "unavailable" : "unknown") }));
        throw new Error(j.error ?? `The server answered HTTP ${res.status}.`);
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const ev = JSON.parse(line);
          switch (ev.t) {
            case "meta":
              patch((m) => ({ ...m, model: ev.model }));
              break;
            case "thinking":
              patch((m) => ({ ...m, thinking: true }));
              break;
            case "text":
              patch((m) => ({ ...m, thinking: false, content: m.content + ev.d }));
              break;
            case "tool":
              patch((m) => {
                const i = m.tools.findIndex((t) => t.id === ev.id);
                const tools = [...m.tools];
                if (i >= 0) tools[i] = { ...tools[i], ...ev };
                else tools.push(ev);
                return { ...m, tools, thinking: false };
              });
              break;
            case "artifact": {
              const a = ev.artifact as Artifact;
              setArtifacts((x) => ({ ...x, [a.id]: a }));
              setActive(a.id);
              patch((m) => ({ ...m, artifacts: [...m.artifacts, a.id] }));
              break;
            }
            case "board": {
              const b = ev.board as Board;
              const members = ev.artifacts as Artifact[];
              setArtifacts((x) => ({ ...x, ...Object.fromEntries(members.map((a) => [a.id, a])) }));
              setBoards((x) => ({ ...x, [b.id]: b }));
              setActive(b.id);
              patch((m) => ({ ...m, artifacts: [...m.artifacts, b.id] }));
              break;
            }
            case "error":
              patch((m) => ({ ...m, error: ev.message, errorCode: ev.code, retryAfter: ev.retryAfter }));
              break;
            case "done":
              patch((m) => ({ ...m, ms: ev.ms }));
              break;
          }
        }
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") {
        patch((m) => ({ ...m, error: m.content ? undefined : "Stopped.", errorCode: m.content ? undefined : "stopped" }));
      } else {
        const offline = e instanceof TypeError; // fetch() itself failed: dev server down / no network
        patch((m) => ({
          ...m,
          error: offline ? "Could not reach the server. Check the connection and retry." : (e as Error).message,
          errorCode: m.errorCode ?? (offline ? "offline" : "unknown"),
        }));
      }
    } finally {
      patch((m) => ({ ...m, pending: false, thinking: false }));
      setBusy(false);
      abort.current = null;
    }
  }

  function reset() {
    abort.current?.abort();
    setMessages([]);
    setArtifacts({});
    setBoards({});
    setActive(null);
  }

  /** Replace the conversation with a recorded example from the help dialog. */
  function openExample(ex: Example) {
    if (busy) return;
    if (messages.length && !window.confirm("Replace the current conversation with this example?")) return;
    setMessages(ex.messages.map((m) => ({ ...m, pending: false })));
    setArtifacts(ex.artifacts);
    setBoards(ex.boards);
    setActive(ex.active);
    setHelp(false);
  }

  return (
    <div className="grid h-[calc(100dvh-57px)] grid-cols-1 lg:grid-cols-[minmax(380px,460px)_1fr]">
      {/* chat column */}
      <section className="flex min-h-0 flex-col border-r border-[var(--line)]">
        <div className="flex items-center gap-2 border-b border-[var(--line)] px-4 py-2">
          <ModelPicker providers={providers} value={model} onChange={pickModel} />
          <button onClick={() => setHelp(true)} className="ml-auto flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--chip)] hover:text-[var(--ink)]" title="Help and example conversations">
            <CircleHelp size={13} /> Help
          </button>
          <button onClick={reset} className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-[var(--muted)] hover:bg-[var(--chip)] hover:text-[var(--ink)]" title="New conversation">
            <RotateCcw size={13} /> New
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {messages.length === 0 && (
            <div className="mt-6">
              <div className="mb-1 flex items-center gap-2 text-[var(--ink)]"><Sparkles size={16} className="text-[var(--accent)]" /><span className="font-semibold">Ask about the banks&apos; annual reports</span></div>
              <p className="mb-4 text-[13px] text-[var(--ink2)]">
                Answers come only from figures extracted from the reports, with page citations. Charts appear on the right; ask for several &ldquo;side by side&rdquo; and they come as one grid. Click any chart in the conversation to bring it back, and follow-up questions refer to the one you are viewing.
              </p>
              <button onClick={() => setHelp(true)} className="mb-3 flex items-center gap-1.5 text-[12.5px] text-[var(--accent)] hover:underline">
                <CircleHelp size={13} /> See example conversations
              </button>
              <div className="flex flex-col gap-1.5">
                {SUGGESTIONS.map((s) => (
                  <button key={s} onClick={() => send(s)} className="rounded-xl border border-[var(--line)] px-3 py-2 text-left text-[13px] text-[var(--ink2)] transition hover:border-[var(--accent)] hover:text-[var(--ink)]">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m, i) => {
            const last = i === messages.length - 1;
            const alt = alternative(model?.provider);
            return (
              <MessageView
                key={m.id} m={m} artifacts={artifacts} boards={boards} active={active} onSelect={setActive}
                // only the latest failed turn offers retries: resending an older one would fork the history
                retry={last && m.error && !busy ? {
                  // same model: pointless for a bad key or a long rate-limit wait
                  same: m.errorCode === "auth" || m.errorCode === "config" || (m.retryAfter ?? 0) > 60 ? null : () => retry(m.id),
                  other: alt ? { label: labelOf(alt), run: () => retry(m.id, alt) } : null,
                } : undefined}
              />
            );
          })}
          <div ref={logEnd} />
        </div>

        <form
          className="border-t border-[var(--line)] p-3"
          onSubmit={(e) => {
            e.preventDefault();
            send(input);
          }}
        >
          {viewing && (
            <div className="mb-2 flex items-center gap-2 rounded-lg bg-[var(--chip)] px-2.5 py-1.5 text-[12px] text-[var(--ink2)]">
              {activeBoard ? <LayoutGrid size={13} className="shrink-0 text-[var(--accent)]" /> : <Eye size={13} className="shrink-0 text-[var(--accent)]" />}
              <span className="truncate">Viewing <b className="font-mono">{viewing.id}</b> · {viewing.title}</span>
              <button type="button" onClick={() => setActive(null)} className="ml-auto text-[var(--muted)] hover:text-[var(--ink)]" title="Ask without this as context"><X size={13} /></button>
            </div>
          )}
          <div className="flex items-end gap-2 rounded-2xl border border-[var(--line)] bg-[var(--surface)] px-3 py-2 focus-within:border-[var(--accent)]">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send(input);
                }
              }}
              rows={Math.min(6, Math.max(1, input.split("\n").length))}
              placeholder={viewing ? `Ask about ${viewing.id}, or anything else…` : "Ask about profits, assets, ratios… or for charts side by side"}
              className="max-h-40 flex-1 resize-none bg-transparent text-[14px] text-[var(--ink)] outline-none placeholder:text-[var(--muted)]"
            />
            {busy ? (
              <button type="button" onClick={() => abort.current?.abort()} className="rounded-xl bg-[var(--ink)] p-2 text-[var(--surface)]" title="Stop">
                <Square size={14} />
              </button>
            ) : (
              <button type="submit" disabled={!input.trim()} className="rounded-xl bg-[var(--accent)] p-2 text-white disabled:opacity-40" title="Send">
                <ArrowUp size={14} />
              </button>
            )}
          </div>
        </form>
      </section>

      {/* artifact column */}
      <section ref={panel} className="hidden min-h-0 flex-col bg-[var(--plane)] lg:flex">
        <div className="flex items-center gap-2 px-5 pt-3">
          <button onClick={() => step(-1)} disabled={!order.length} className="rounded-lg p-1 text-[var(--muted)] hover:bg-[var(--chip)] disabled:opacity-30" title="Previous (←)"><ChevronLeft size={16} /></button>
          <div className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-1">
            {order.map((id) => {
              const b = boards[id];
              const title = b ? b.title : artifacts[id]?.spec.title ?? id;
              const on = id === active || (!!parentBoard && parentBoard.id === id);
              return (
                <button
                  key={id}
                  onClick={() => setActive(id)}
                  className={`flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-left text-[11.5px] transition ${on ? "border-[var(--accent)] bg-[var(--surface)] text-[var(--ink)]" : "border-transparent text-[var(--muted)] hover:bg-[var(--chip)]"}`}
                  title={b ? `${title} (${b.members.length} panels)` : title}
                >
                  {b && <LayoutGrid size={11} className="shrink-0" />}
                  <span className="font-mono">{id}</span> <span className="inline-block max-w-[140px] truncate align-bottom">{title}</span>
                </button>
              );
            })}
          </div>
          <button onClick={() => step(1)} disabled={!order.length} className="rounded-lg p-1 text-[var(--muted)] hover:bg-[var(--chip)] disabled:opacity-30" title="Next (→)"><ChevronRight size={16} /></button>
          <button
            onClick={() => void (document.fullscreenElement ? document.exitFullscreen() : panel.current?.requestFullscreen())?.catch(() => {})}
            disabled={!viewing} className="rounded-lg p-1 text-[var(--muted)] hover:bg-[var(--chip)] disabled:opacity-30" title="Full screen"
          >
            <Maximize size={15} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {activeBoard ? (
            <BoardView key={activeBoard.id} board={activeBoard} artifacts={artifacts} banks={banks} onOpen={setActive} />
          ) : activeArtifact ? (
            <>
              {parentBoard && (
                <button onClick={() => setActive(parentBoard.id)} className="mb-2 flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[12px] text-[var(--ink2)] hover:bg-[var(--chip)] hover:text-[var(--ink)]">
                  <ArrowLeft size={13} /> Back to grid <span className="font-mono">{parentBoard.id}</span> · {parentBoard.title}
                </button>
              )}
              <ArtifactView key={activeArtifact.id} artifact={activeArtifact} banks={banks} height={Math.max(380, 520)} />
              {activeArtifact.warnings.length > 0 && (
                <div className="mt-3 flex gap-2 rounded-xl border border-[var(--line)] px-3 py-2 text-[12px] text-[var(--ink2)]">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--warn)]" />
                  <div>{activeArtifact.warnings.map((w) => <div key={w}>{w}</div>)}</div>
                </div>
              )}
            </>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-[var(--muted)]">
              <BarChart3 size={28} />
              <p className="text-sm">{order.length ? "No chart selected — click one in the conversation." : "Charts the analyst creates appear here."}</p>
            </div>
          )}
        </div>
      </section>
      <HelpDialog open={help} onClose={closeHelp} onLoad={openExample} />
    </div>
  );
}

/** What the model sees of a past message: text plus a one-line note per artifact or grid it produced. */
function wireContent(m: Msg, artifacts: Record<string, Artifact>, boards: Record<string, Board>): string {
  const sql = (a: Artifact, n: number) => a.spec.sql.replace(/\s+/g, " ").slice(0, n);
  const notes = m.artifacts.flatMap((id) => {
    const b = boards[id];
    if (b) {
      const ms = b.members.map((x) => artifacts[x]).filter(Boolean);
      return [
        `[created grid ${b.id}: "${b.title}"${b.facet ? ` (small multiples by ${b.facet})` : ""}; panels: ` +
          ms.map((a) => `${a.id} "${a.spec.title}" (${a.spec.type}${b.facet ? "" : `; sql: ${sql(a, 160)}`})`).join(", ") +
          (b.facet && ms[0] ? `; panel sql: ${sql(ms[0], 400)}` : "") + "]",
      ];
    }
    const a = artifacts[id];
    return a ? [`[created ${a.id}: "${a.spec.title}" (${a.spec.type}); sql: ${sql(a, 400)}]`] : [];
  });
  const ctx = m.role === "user" && m.contextArtifact ? `[user was viewing ${m.contextArtifact}] ` : "";
  // A failed turn keeps its place so user/assistant still alternate (some providers reject two user turns in a row).
  if (m.role === "assistant" && !m.content && !notes.length && m.error) return "[no answer — that model call failed]";
  return [ctx + m.content, ...notes].filter(Boolean).join("\n");
}

const TOOL_LABEL: Record<string, string> = { run_sql: "Query", search_reports: "Search reports", create_artifact: "Chart", create_grid: "Grid" };
const TOOL_ICON: Record<string, typeof Database> = { run_sql: Database, search_reports: Search, create_artifact: BarChart3, create_grid: LayoutGrid };

type RetryOpts = { same: (() => void) | null; other: { label: string; run: () => void } | null };

function MessageView({ m, artifacts, boards, active, onSelect, retry }: { m: Msg; artifacts: Record<string, Artifact>; boards: Record<string, Board>; active: string | null; onSelect: (id: string) => void; retry?: RetryOpts }) {
  const [open, setOpen] = useState(false);
  if (m.role === "user")
    return (
      <div className="mb-4 flex flex-col items-end">
        {m.contextArtifact && (
          <button onClick={() => onSelect(m.contextArtifact!)} className="mb-1 flex items-center gap-1 text-[11px] text-[var(--muted)] hover:text-[var(--accent)]">
            <Eye size={11} /> about {m.contextArtifact}
          </button>
        )}
        <div className="max-w-[88%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-[var(--bubble)] px-3.5 py-2 text-[14px] text-[var(--ink)]">{m.content}</div>
      </div>
    );
  const errs = m.tools.filter((t) => t.status === "error").length;
  return (
    <div className="mb-5">
      {m.tools.length > 0 && (
        <div className="mb-2">
          <button onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 text-[11.5px] text-[var(--muted)] hover:text-[var(--ink2)]">
            <Wrench size={12} />
            {m.tools.length} step{m.tools.length > 1 ? "s" : ""}
            {errs > 0 && <span className="text-[var(--warn)]">· {errs} self-corrected</span>}
            <ChevronDown size={12} className={`transition ${open ? "rotate-180" : ""}`} />
          </button>
          {open && (
            <div className="mt-1.5 flex flex-col gap-1 border-l border-[var(--line)] pl-3">
              {m.tools.map((t) => {
                const Icon = TOOL_ICON[t.name] ?? Wrench;
                return (
                  <details key={t.id} className="text-[11.5px]">
                    <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[var(--ink2)]">
                      {t.status === "start" ? <Loader2 size={11} className="animate-spin" /> : <Icon size={11} className={t.status === "error" ? "text-[var(--warn)]" : "text-[var(--good)]"} />}
                      <span>{TOOL_LABEL[t.name] ?? t.name}</span>
                      <span className="truncate text-[var(--muted)]">{t.summary}</span>
                    </summary>
                    <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--code)] p-2 font-mono text-[10.5px] text-[var(--ink2)]">
                      {formatInput(t.input)}
                    </pre>
                  </details>
                );
              })}
            </div>
          )}
        </div>
      )}
      {m.content ? <Markdown text={m.content} /> : null}
      {m.pending && !m.content && (
        <div className="flex items-center gap-2 text-[12.5px] text-[var(--muted)]">
          <Loader2 size={13} className="animate-spin" />
          {m.thinking ? "Thinking…" : m.tools.at(-1)?.status === "start" ? `${TOOL_LABEL[m.tools.at(-1)!.name] ?? "Working"}…` : "Working…"}
        </div>
      )}
      {m.artifacts.length > 0 && (
        <div className="mt-2 flex flex-col gap-1.5">
          {m.artifacts.map((id) => {
            const b = boards[id];
            if (b) {
              const on = id === active || artifacts[active ?? ""]?.board === id;
              return (
                <button
                  key={id}
                  onClick={() => onSelect(id)}
                  className={`flex items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition ${on ? "border-[var(--accent)] bg-[var(--accent-soft)]" : "border-[var(--line)] hover:border-[var(--accent)]"}`}
                >
                  <LayoutGrid size={16} className="shrink-0 text-[var(--accent)]" />
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-medium text-[var(--ink)]">{b.title}</div>
                    <div className="text-[11px] text-[var(--muted)]"><span className="font-mono">{id}</span> · grid · {b.members.length} panels{b.facet ? ` · one per ${b.facet.replace(/_/g, " ")}` : ""}</div>
                  </div>
                  {on && <Eye size={14} className="ml-auto shrink-0 text-[var(--accent)]" />}
                </button>
              );
            }
            const a = artifacts[id];
            if (!a) return null;
            return (
              <button
                key={id}
                onClick={() => onSelect(id)}
                className={`flex items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition ${id === active ? "border-[var(--accent)] bg-[var(--accent-soft)]" : "border-[var(--line)] hover:border-[var(--accent)]"}`}
              >
                <BarChart3 size={16} className="shrink-0 text-[var(--accent)]" />
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-medium text-[var(--ink)]">{a.spec.title}</div>
                  <div className="text-[11px] text-[var(--muted)]"><span className="font-mono">{id}</span> · {a.spec.type} · {a.rows.length} rows</div>
                </div>
                {id === active && <Eye size={14} className="ml-auto shrink-0 text-[var(--accent)]" />}
              </button>
            );
          })}
        </div>
      )}
      {m.error && (
        <div className={`mt-2 rounded-xl border border-[var(--line)] px-3 py-2 text-[12px] ${m.errorCode === "stopped" ? "text-[var(--muted)]" : "text-[var(--bad)]"}`} role="alert" data-turn-error={m.errorCode ?? "unknown"}>
          <div className="flex gap-2">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" /> <span className="break-words">{m.error}</span>
          </div>
          {retry && (retry.same || retry.other) && (
            <div className="mt-2 flex flex-wrap gap-1.5 pl-[22px]">
              {retry.same && (
                <button onClick={retry.same} className="flex items-center gap-1 rounded-lg border border-[var(--line)] px-2 py-1 text-[11.5px] text-[var(--ink2)] hover:border-[var(--accent)] hover:text-[var(--ink)]">
                  <RotateCcw size={11} /> Retry
                </button>
              )}
              {retry.other && (
                <button onClick={retry.other.run} className="flex items-center gap-1 rounded-lg border border-[var(--accent)] px-2 py-1 text-[11.5px] text-[var(--accent)] hover:bg-[var(--accent-soft)]">
                  <ArrowUp size={11} className="rotate-90" /> Retry with {retry.other.label}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {!m.pending && m.model && (
        <div className="mt-1.5 text-[10.5px] text-[var(--muted)]">{m.model}{m.ms ? ` · ${(m.ms / 1000).toFixed(1)}s` : ""}</div>
      )}
    </div>
  );
}

function formatInput(i: unknown): string {
  if (!i || typeof i !== "object") return String(i ?? "");
  const o = i as Record<string, unknown>;
  if (typeof o.sql === "string") return o.sql;
  return JSON.stringify(o, null, 2);
}

function ModelPicker({ providers, value, onChange }: { providers: Providers | null; value: { provider: string; model: string } | null; onChange: (v: { provider: string; model: string }) => void }) {
  if (!providers) return <span className="text-xs text-[var(--muted)]">loading models…</span>;
  return (
    <select
      value={value ? `${value.provider}|${value.model}` : ""}
      onChange={(e) => {
        const [provider, model] = e.target.value.split("|");
        onChange({ provider, model });
      }}
      className="max-w-[260px] rounded-lg border border-[var(--line)] bg-[var(--surface)] px-2 py-1 text-xs text-[var(--ink2)] outline-none"
    >
      {providers.providers.map((p) => (
        <optgroup key={p.id} label={p.label}>
          {p.models.map((m) => (
            <option key={m.id} value={`${p.id}|${m.id}`}>
              {m.label}{m.note ? ` — ${m.note}` : ""}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
