#!/usr/bin/env node
// Records the example conversations shown in the chat's Help dialog
// (public/examples.json). Each example is a real run of the app: the questions
// go to /api/chat exactly as the browser sends them (history, the chart or grid
// on screen as context, artifact/grid counters), and the answer, tool steps,
// charts and grids are stored in the chat's own storage shape, so "Open in chat"
// restores them as if the user had asked.
//
// Every answer is checked like scripts/eval.mjs does (figures grounded in tool
// output, citations pointing at real reports, the expected tool used); an
// example that fails is reported and NOT written, so re-run it (--only id) or
// pick another model rather than publishing a bad answer.
//
//   node scripts/capture-examples.mjs                       # all, default model
//   node scripts/capture-examples.mjs --only grid-facet     # re-record one, keep the rest
//   node scripts/capture-examples.mjs --model groq:openai/gpt-oss-120b --base http://localhost:3000
//   node scripts/capture-examples.mjs --force               # write failing examples too
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const BASE = opt("--base", "http://localhost:3000");
const only = opt("--only", null);
const force = args.includes("--force");
const modelArg = opt("--model", null);
const [provider, ...rest] = modelArg ? modelArg.split(":") : [undefined];
const model = modelArg ? rest.join(":") : undefined;
const OUT = new URL("../public/examples.json", import.meta.url);

// `tool` / `grid`: what a good answer must have used/produced (checked per turn).
const EXAMPLES = [
  {
    id: "grid-income-mix",
    title: "Four banks' income mix, side by side",
    blurb: "One question, four panels; the follow-up is about the whole grid.",
    turns: [
      { q: "Show the income mix of CBE, Awash, Dashen and Abyssinia side by side for FY 2023/24.", grid: true },
      { q: "How did these mixes change compared with FY 2021/22?" },
    ],
  },
  {
    id: "grid-facet",
    title: "Deposits of the six largest banks, one panel each",
    blurb: "Small multiples on a shared scale, so panel heights compare honestly.",
    turns: [{ q: "For the six largest banks by total assets, show customer deposits over time, one panel per bank on the same scale.", grid: true }],
  },
  {
    id: "grid-one-pager",
    title: "A one-screen profile of Awash Bank",
    blurb: "Different charts in one grid: trend, profitability against peers, and composition.",
    turns: [{ q: "Give me one screen on Awash Bank: total assets over time, net profit over time, return on equity compared with the other large private banks, and its deposit mix.", grid: true }],
  },
  {
    id: "top-profit",
    title: "Who made the most profit?",
    blurb: "A direct answer with page citations, then a chart from the follow-up.",
    turns: [
      { q: "Which bank recorded the highest net profit over the last three fiscal years?", tool: "run_sql" },
      { q: "Chart the top five banks' net profit over those years." },
    ],
  },
  {
    id: "roe-matrix",
    title: "Return on equity, bank by year",
    blurb: "A heatmap matrix, then a follow-up that builds on the chart on screen.",
    turns: [
      { q: "Show a matrix of return on equity by bank and fiscal year." },
      { q: "Which banks improved ROE the most between their first and latest year here? Rank them." },
    ],
  },
  {
    id: "qualitative",
    title: "Why did profitability change?",
    blurb: "Searches the reports' own narrative and cites the pages.",
    turns: [{ q: "What reasons did the banks give in their latest reports for changes in their profitability?", tool: "search_reports" }],
  },
];

// ---- the browser's request shape (mirrors src/components/ChatApp.tsx) ----
function wireContent(m, artifacts, boards) {
  const sql = (a, n) => a.spec.sql.replace(/\s+/g, " ").slice(0, n);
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
  return [ctx + m.content, ...notes].filter(Boolean).join("\n");
}

let n = 0;
const uid = () => `ex${(++n).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function ask(state, q) {
  const ctxId = state.active;
  const user = { id: uid(), role: "user", content: q, artifacts: [], tools: [], ...(ctxId ? { contextArtifact: ctxId } : {}) };
  const asst = { id: uid(), role: "assistant", content: "", artifacts: [], tools: [] };
  const history = [...state.messages, user];
  const ctxA = ctxId ? state.artifacts[ctxId] : null;
  const ctxB = ctxId ? state.boards[ctxId] : null;
  const body = {
    messages: history.map((m) => ({ role: m.role, content: wireContent(m, state.artifacts, state.boards) })).filter((m) => m.content),
    activeArtifact: ctxA ? { ...ctxA, rows: ctxA.rows.slice(0, 40) } : null,
    activeBoard: ctxB
      ? { board: ctxB, members: ctxB.members.map((id) => state.artifacts[id]).filter(Boolean).map((a) => ({ ...a, rows: a.rows.slice(0, 12), sources: [] })) }
      : null,
    artifactCount: Object.keys(state.artifacts).length,
    boardCount: Object.keys(state.boards).length,
    provider, model,
    debug: true, // tool outputs, for the grounding check only; not stored
  };
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(10 * 60 * 1000), // the server times out a silent model; this is the backstop
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const outputs = [];
  const errors = [];
  for (const line of (await res.text()).split("\n")) {
    if (!line.trim()) continue;
    const ev = JSON.parse(line);
    if (ev.t === "meta") asst.model = ev.model;
    else if (ev.t === "text") asst.content += ev.d;
    else if (ev.t === "tool") {
      const { output, ...step } = ev;
      delete step.t;
      if (output) outputs.push(output);
      const i = asst.tools.findIndex((x) => x.id === step.id);
      if (i >= 0) asst.tools[i] = { ...asst.tools[i], ...step };
      else asst.tools.push(step);
    } else if (ev.t === "artifact") {
      state.artifacts[ev.artifact.id] = ev.artifact;
      state.active = ev.artifact.id;
      asst.artifacts.push(ev.artifact.id);
    } else if (ev.t === "board") {
      for (const a of ev.artifacts) state.artifacts[a.id] = a;
      state.boards[ev.board.id] = ev.board;
      state.active = ev.board.id;
      asst.artifacts.push(ev.board.id);
    } else if (ev.t === "error") errors.push(ev.message);
  }
  asst.ms = Date.now() - t0;
  state.messages = [...history, asst];
  return { asst, outputs, errors };
}

// ---- checks (same rules as scripts/eval.mjs) ----
function numbersInText(text, all = false) {
  const found = [];
  text = text.replace(/\[[^\]]{0,60}?p\.?\s*\d+[^\]]*\]/g, " "); // citations carry page numbers, not figures
  const re = /(?:ETB|Birr)?\s*(-?\d[\d,]*(?:\.\d+)?)\s*(bn|billion|mn|million|trillion|tn|%|percent|x)?/gi;
  for (const m of text.matchAll(re)) {
    const raw = m[1].replace(/,/g, "");
    let v = Number(raw);
    if (!Number.isFinite(v)) continue;
    const u = (m[2] || "").toLowerCase();
    if (/^(19|20)\d\d$/.test(raw) && !u) continue;
    if (!u && Math.abs(v) < 100 && !all) continue;
    if (u === "bn" || u === "billion") v *= 1e9;
    else if (u === "mn" || u === "million") v *= 1e6;
    else if (u === "tn" || u === "trillion") v *= 1e12;
    // half a unit of the last digit written: "ETB 5.3 bn" stands for anything in 5.25-5.35 bn
    const dec = (raw.split(".")[1] ?? "").length;
    const scale = u === "bn" || u === "billion" ? 1e9 : u === "mn" || u === "million" ? 1e6 : u === "tn" || u === "trillion" ? 1e12 : 1;
    found.push({ text: m[0].trim(), v, pct: u === "%" || u === "percent", half: 0.5 * 10 ** -dec * scale });
  }
  return found;
}
function pool(outputs, artifacts) {
  const nums = [];
  const walk = (x) => {
    if (typeof x === "number") nums.push(x);
    // figures quoted in report passages (search_reports) are grounded too
    else if (typeof x === "string") numbersInText(x, true).forEach((n) => nums.push(n.v));
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.values(x).forEach(walk);
  };
  outputs.forEach(walk);
  artifacts.forEach((a) => walk(a.rows));
  return nums;
}
function grounded(num, nums) {
  const tol = (x) => Math.max(Math.abs(x) * 0.006, num.pct ? 0.051 : 0.5, num.half * 1.001);
  // sign-insensitive: "a loss of ETB 2.98 bn" quotes a stored -2.98e9
  const v = Math.abs(num.v);
  return nums.some((p) => Math.abs(Math.abs(p) - v) <= tol(v) || (num.pct && Math.abs(Math.abs(p) * 100 - v) <= 0.051));
}

const known = new Set((await (await fetch(`${BASE}/api/meta`)).json()).reports.map((r) => r.id));
const file = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { generatedAt: null, examples: [] };
let wrote = 0;

for (const ex of EXAMPLES) {
  if (only && ex.id !== only) continue;
  const state = { messages: [], artifacts: {}, boards: {}, active: null };
  const issues = [];
  const seen = [];
  for (const turn of ex.turns) {
    let r;
    try {
      r = await ask(state, turn.q);
    } catch (e) {
      issues.push(String(e.message));
      break;
    }
    const { asst, outputs, errors } = r;
    errors.forEach((e) => issues.push(`stream error: ${e}`));
    if (!asst.content.trim()) issues.push(`"${turn.q.slice(0, 40)}…": no answer text`);
    const used = new Set(asst.tools.map((t) => t.name));
    if (turn.tool && !used.has(turn.tool)) issues.push(`expected tool ${turn.tool}`);
    if (turn.grid && !asst.artifacts.some((id) => id.startsWith("G"))) issues.push("expected a grid");
    const made = asst.artifacts.flatMap((id) => state.boards[id] ? state.boards[id].members.map((m) => state.artifacts[m]) : [state.artifacts[id]]);
    seen.push(...made);
    const nums = numbersInText(asst.content);
    const bad = nums.filter((x) => !grounded(x, pool(outputs, seen)));
    if (bad.length) issues.push(`ungrounded figures: ${bad.map((x) => x.text).slice(0, 6).join(" | ")}`);
    const cites = [...asst.content.matchAll(/\[([a-z0-9-]+-\d{4})\s+p\.?\s*\d+/g)].map((m) => m[1]);
    const badCites = cites.filter((c) => !known.has(c));
    if (badCites.length) issues.push(`unknown report ids cited: ${[...new Set(badCites)].join(", ")}`);
    console.log(`  ${ex.id} · ${(asst.ms / 1000).toFixed(1)}s · ${asst.tools.length} steps · ${asst.artifacts.join(",") || "no chart"} · ${asst.model}`);
  }
  if (issues.length) {
    console.log(`FAIL ${ex.id}`);
    issues.forEach((i) => console.log(`     - ${i}`));
    // keep the failed run for inspection (eval-results/ is git-ignored)
    mkdirSync(new URL("../eval-results/", import.meta.url), { recursive: true });
    writeFileSync(new URL(`../eval-results/example-${ex.id}.failed.json`, import.meta.url), JSON.stringify({ issues, messages: state.messages }, null, 1));
    if (!force) continue;
  } else console.log(`PASS ${ex.id}`);
  const rec = {
    id: ex.id, title: ex.title, blurb: ex.blurb,
    messages: state.messages, artifacts: state.artifacts, boards: state.boards, active: state.active,
  };
  const i = file.examples.findIndex((e) => e.id === ex.id);
  if (i >= 0) file.examples[i] = rec;
  else file.examples.push(rec);
  wrote++;
}

// keep the file in the order of EXAMPLES; drop examples no longer listed
file.examples = EXAMPLES.map((e) => file.examples.find((x) => x.id === e.id)).filter(Boolean);
if (wrote) {
  file.generatedAt = new Date().toISOString();
  writeFileSync(OUT, JSON.stringify(file));
}
console.log(`\n${wrote} example(s) written · ${file.examples.length} in ${OUT.pathname}`);
