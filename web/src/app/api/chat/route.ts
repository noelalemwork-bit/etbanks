import { isStepCount, streamText, type ModelMessage } from "ai";
import { z } from "zod";
import type { Artifact, Board } from "@/lib/artifact";
import { systemPrompt } from "@/lib/agent/prompt";
import { makeTools } from "@/lib/agent/tools";
import { classify, redact, type LlmErrorCode } from "@/lib/server/llmerror";
import { env } from "@/lib/server/db";
import { languageModel } from "@/lib/server/models";

const MAX_STEPS = 12;

// Wire format to the browser: newline-delimited JSON events.
export type ChatEvent =
  | { t: "meta"; model: string }
  | { t: "text"; d: string }
  | { t: "thinking" }
  | { t: "tool"; id: string; name: string; status: "start" | "ok" | "error"; input?: unknown; summary?: string; output?: unknown }
  | { t: "artifact"; artifact: Artifact }
  | { t: "board"; board: Board; artifacts: Artifact[] }
  | { t: "error"; code: LlmErrorCode | "config"; message: string; retryAfter?: number }
  | { t: "done"; steps: number; ms: number };

const Body = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(20000) }))
    .min(1)
    .max(60),
  activeArtifact: z.any().optional(),
  // the grid on screen: { board, members } with members' rows trimmed by the client
  activeBoard: z.any().optional(),
  artifactCount: z.number().int().min(0).max(10000).default(0),
  boardCount: z.number().int().min(0).max(10000).default(0),
  provider: z.string().max(40).optional(),
  model: z.string().max(120).optional(),
  debug: z.boolean().optional(), // include full tool outputs in the stream (eval harness)
});

export async function POST(req: Request) {
  // Per-IP cap on the public deployment (binding absent in `next dev`).
  const limiter = (await env()).CHAT_LIMIT;
  if (limiter) {
    const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
    const { success } = await limiter.limit({ key: ip });
    if (!success)
      return Response.json({ error: "Too many questions in a minute from this connection — wait a moment and retry.", code: "rate_limited" }, { status: 429 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message }, { status: 400 });
  const body = parsed.data;
  const active = (body.activeArtifact ?? null) as Artifact | null;
  const activeBoard = (body.activeBoard ?? null) as { board: Board; members: Artifact[] } | null;

  let lm;
  try {
    lm = await languageModel(body.provider, body.model);
  } catch (e) {
    return Response.json({ error: await redact((e as Error).message), code: "config" }, { status: 400 });
  }

  const enc = new TextEncoder();
  const started = Date.now();
  let artifactNo = body.artifactCount;
  let boardNo = body.boardCount;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (ev: ChatEvent) => controller.enqueue(enc.encode(JSON.stringify(ev) + "\n"));
      send({ t: "meta", model: lm.label });
      const tools = makeTools(
        {
          onArtifact: (artifact) => send({ t: "artifact", artifact }),
          onBoard: (board, artifacts) => send({ t: "board", board, artifacts }),
        },
        () => ++artifactNo,
        () => ++boardNo,
      );
      let steps = 0;
      let failed = false;
      try {
        const instructions = await systemPrompt(active, lm.id, activeBoard);
        const result = streamText({
          model: lm.model,
          instructions,
          messages: body.messages.slice(-24) as ModelMessage[],
          tools,
          stopWhen: isStepCount(MAX_STEPS),
          // The last step may not call tools: a model that keeps querying until the
          // cap would otherwise end the turn with no answer at all.
          prepareStep: ({ stepNumber }) =>
            stepNumber >= MAX_STEPS - 1
              ? { toolChoice: "none" as const, instructions: `${instructions}\n\nTOOL BUDGET USED UP: answer now from the tool results above; say what you could not finish.` }
              : {},
          temperature: 0.2,
          maxRetries: 1, // a dead or rate-limited provider should fail fast so the user can switch
          // A provider that accepts the request and then goes silent would otherwise hold the
          // turn open forever (seen: Nemotron Ultra, 20+ min). Reasoning counts as output.
          timeout: { firstChunkMs: 120_000, chunkMs: 60_000 },
          abortSignal: req.signal,
        });
        let thinking = false;
        for await (const part of result.stream) {
          switch (part.type) {
            case "text-delta":
              thinking = false;
              send({ t: "text", d: part.text });
              break;
            case "reasoning-delta":
              if (!thinking) send({ t: "thinking" });
              thinking = true;
              break;
            case "tool-call":
              send({ t: "tool", id: part.toolCallId, name: part.toolName, status: "start", input: part.input });
              break;
            case "tool-result": {
              const out = part.output as Record<string, unknown>;
              const failed = out && (out.error || out.ok === false);
              send({
                t: "tool", id: part.toolCallId, name: part.toolName, status: failed ? "error" : "ok",
                summary: summarize(part.toolName, out),
                ...(body.debug ? { output: out } : {}),
              });
              break;
            }
            case "tool-error":
              send({ t: "tool", id: part.toolCallId, name: part.toolName, status: "error", summary: (await redact(String((part.error as Error)?.message ?? part.error))).slice(0, 300) });
              break;
            case "finish-step":
              steps++;
              break;
            case "error":
              failed = true;
              send({ t: "error", ...(await classify(timedOut(part.error, req), lm.provider)) });
              break;
          }
        }
      } catch (e) {
        if (!failed && !req.signal.aborted) send({ t: "error", ...(await classify(timedOut(e, req), lm.provider)) });
      }
      send({ t: "done", steps, ms: Date.now() - started });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
  });
}

/** An abort the user didn't ask for is our timeout firing: report it as one (-> "unavailable", retry elsewhere). */
function timedOut(e: unknown, req: Request): unknown {
  const msg = String((e as Error)?.message ?? e);
  const name = (e as Error)?.name ?? "";
  if (!req.signal.aborted && (/abort|timeout/i.test(name) || /aborted|timed? ?out/i.test(msg)))
    return new Error("timeout: the model stopped responding");
  return e;
}

function summarize(tool: string, out: Record<string, unknown>): string {
  if (!out) return "";
  if (out.error) return String(out.error);
  if (tool === "run_sql") return `${out.row_count} row(s)`;
  if (tool === "search_reports") return `${(out.passages as unknown[])?.length ?? 0} passage(s)`;
  if (tool === "create_artifact")
    return out.ok ? `${out.artifact_id} · ${out.row_count} rows` : `rejected: ${(out.errors as string[]).join("; ")}`;
  if (tool === "create_grid")
    return out.ok ? `${out.grid_id} · ${(out.panels as unknown[]).length} panels` : `rejected: ${(out.errors as string[]).join("; ")}`;
  return "";
}
