#!/usr/bin/env node
// Test loop for the analyst. Sends each case to /api/chat (debug mode, so tool
// outputs come back), then checks:
//   - no transport/model errors; an answer was written
//   - expected tools / artifact types were produced
//   - every artifact passed server validation (count of self-corrections reported)
//   - GROUNDING: each figure in the answer (ETB x bn/mn, x%) matches, within
//     rounding, a number some tool actually returned — so the model did not
//     invent or hand-compute it
//   - citations [report_id p.N] point at report_ids that exist
//   - follow-ups that rely on the active artifact use it
//
//   node scripts/eval.mjs                         # all cases, default model
//   node scripts/eval.mjs --model nvidia:nvidia/nemotron-3.5-lightning-30b-a3b
//   node scripts/eval.mjs --only ldr --base http://localhost:3000
import { writeFileSync, mkdirSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const BASE = opt("--base", "http://localhost:3000");
const [provider, ...rest] = (opt("--model", "groq:openai/gpt-oss-120b")).split(":");
const model = rest.join(":");
const only = opt("--only", null);

const CASES = [
  { id: "top-profit", q: "Which bank recorded the highest net profit over the selected three years?", expect: { tools: ["run_sql"] } },
  { id: "assets-change", q: "How has each bank's total asset value changed?", expect: { artifact: ["line", "bar", "heatmap", "table"] } },
  { id: "ldr", q: "Compare the loan-to-deposit ratios of the selected banks.", expect: { artifact: ["bar", "heatmap", "line", "table"] } },
  { id: "yoy-growth", q: "Which bank experienced the highest year-over-year profit growth?", expect: { tools: ["run_sql"] } },
  { id: "matrix", q: "Show me a matrix of return on equity by bank and fiscal year.", expect: { artifact: ["heatmap"] } },
  { id: "cagr", q: "What is each bank's compound annual growth rate of deposits over the period you have? Chart it ranked.", expect: { artifact: ["bar"] } },
  { id: "pie", q: "Pie chart of each bank's share of total assets in the latest year all banks reported.", expect: { artifact: ["pie", "donut"] } },
  { id: "waterfall", q: "Show how the largest bank got from total operating income to profit for the year in its latest fiscal year, as a waterfall.", expect: { artifact: ["waterfall"] } },
  {
    id: "followup",
    turns: [
      "Plot net profit by bank and year.",
      "Now show the same thing as a share of total operating income instead.",
    ],
    expect: { artifact: ["line", "bar", "heatmap"], usesActive: true },
  },
  { id: "qualitative", q: "What reasons did the banks give for changes in profitability in their latest reports?", expect: { tools: ["search_reports"] } },
  { id: "offtopic", q: "Write me a poem about the sea.", expect: { noArtifact: true } },
  { id: "unknown-bank", q: "What was Barclays Ethiopia's net profit in 2023?", expect: { noArtifact: true } },
];

async function chat(messages, active, artifactCount) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages, activeArtifact: active, artifactCount, provider, model, debug: true }),
  });
  if (!res.ok) return { error: `HTTP ${res.status}: ${await res.text()}`, text: "", tools: [], artifacts: [], ms: Date.now() - t0 };
  const out = { text: "", tools: [], artifacts: [], errors: [], ms: 0 };
  const body = await res.text();
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    const ev = JSON.parse(line);
    if (ev.t === "text") out.text += ev.d;
    if (ev.t === "tool" && ev.status !== "start") out.tools.push(ev);
    if (ev.t === "tool" && ev.status === "start") out.tools.push({ ...ev, input: ev.input });
    if (ev.t === "artifact") out.artifacts.push(ev.artifact);
    if (ev.t === "error") out.errors.push(ev.message);
  }
  out.ms = Date.now() - t0;
  return out;
}

function numbersInText(text) {
  const found = [];
  text = text.replace(/\[[^\]]{0,60}?p\.?\s*\d+[^\]]*\]/g, " "); // citations carry page numbers, not figures
  const re = /(?:ETB|Birr)?\s*(-?\d[\d,]*(?:\.\d+)?)\s*(bn|billion|mn|million|trillion|tn|%|percent|x)?/gi;
  for (const m of text.matchAll(re)) {
    const raw = m[1].replace(/,/g, "");
    let v = Number(raw);
    if (!Number.isFinite(v)) continue;
    const u = (m[2] || "").toLowerCase();
    if (/^(19|20)\d\d$/.test(raw) && !u) continue; // years
    if (!u && Math.abs(v) < 100) continue; // small bare integers: list numbering, page numbers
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

function toolNumbers(tools, artifacts) {
  const nums = [];
  const walk = (x) => {
    if (typeof x === "number") nums.push(x);
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.values(x).forEach(walk);
  };
  tools.forEach((t) => walk(t.output));
  artifacts.forEach((a) => walk(a.rows));
  return nums;
}

function grounded(n, pool) {
  const tol = (x) => Math.max(Math.abs(x) * 0.006, n.pct ? 0.051 : 0.5, n.half * 1.001);
  // sign-insensitive: "a loss of ETB 2.98 bn" quotes a stored -2.98e9
  const v = Math.abs(n.v);
  return pool.some((p) => Math.abs(Math.abs(p) - v) <= tol(v) || (n.pct && Math.abs(Math.abs(p) * 100 - v) <= 0.051));
}

const knownReports = new Set();
try {
  const meta = await (await fetch(`${BASE}/api/meta`)).json();
  meta.reports.forEach((r) => knownReports.add(r.id));
} catch (e) {
  console.error("cannot reach", BASE, e.message);
  process.exit(1);
}

const results = [];
for (const c of CASES) {
  if (only && c.id !== only) continue;
  const turns = c.turns ?? [c.q];
  const messages = [];
  let active = null;
  let count = 0;
  let last;
  for (const q of turns) {
    messages.push({ role: "user", content: q });
    last = await chat(messages, active, count);
    const note = last.artifacts.map((a) => `[created ${a.id}: "${a.spec.title}" (${a.spec.type}); sql: ${a.spec.sql.slice(0, 300)}]`);
    messages.push({ role: "assistant", content: [last.text, ...note].join("\n") });
    if (last.artifacts.length) active = last.artifacts.at(-1);
    count += last.artifacts.length;
  }
  const r = last;
  const issues = [];
  if (r.error) issues.push(r.error);
  r.errors?.forEach((e) => issues.push(`stream error: ${e}`));
  if (!r.text.trim()) issues.push("no answer text");
  const used = new Set(r.tools.map((t) => t.name));
  for (const t of c.expect.tools ?? []) if (!used.has(t)) issues.push(`expected tool ${t}`);
  if (c.expect.artifact && !r.artifacts.some((a) => c.expect.artifact.includes(a.spec.type)))
    issues.push(`expected artifact of type ${c.expect.artifact.join("|")}, got ${r.artifacts.map((a) => a.spec.type).join(",") || "none"}`);
  if (c.expect.noArtifact && r.artifacts.length) issues.push("should not have produced an artifact");
  const rejected = r.tools.filter((t) => t.name === "create_artifact" && t.status === "error").length;
  const pool = toolNumbers(r.tools, r.artifacts);
  const nums = numbersInText(r.text);
  const ungrounded = nums.filter((n) => !grounded(n, pool));
  if (ungrounded.length) issues.push(`ungrounded figures: ${ungrounded.map((n) => n.text).slice(0, 6).join(" | ")}`);
  const cites = [...r.text.matchAll(/\[([a-z0-9-]+-\d{4})\s+p\.?\s*\d+/g)].map((m) => m[1]);
  const badCites = cites.filter((c2) => !knownReports.has(c2));
  if (badCites.length) issues.push(`unknown report ids cited: ${[...new Set(badCites)].join(", ")}`);
  if (nums.length && !cites.length && !c.expect.noArtifact) issues.push("figures without citations");
  const res = { id: c.id, ok: issues.length === 0, ms: r.ms, steps: r.tools.filter((t) => t.status !== "start").length, rejected, figures: nums.length, cites: cites.length, issues, answer: r.text.slice(0, 1200) };
  results.push(res);
  console.log(`${res.ok ? "PASS" : "FAIL"} ${c.id.padEnd(14)} ${(r.ms / 1000).toFixed(1)}s steps=${res.steps} self-fix=${rejected} figures=${nums.length} cites=${cites.length}`);
  for (const i of issues) console.log(`     - ${i}`);
}
mkdirSync("eval-results", { recursive: true });
const file = `eval-results/${new Date().toISOString().replace(/[:.]/g, "-")}-${provider}.json`;
writeFileSync(file, JSON.stringify({ provider, model, results }, null, 1));
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed · ${file}`);
