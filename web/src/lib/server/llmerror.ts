import "server-only";
import { PROVIDERS } from "../providers";
import { secret } from "./db";

// Everything that leaves the server about a failed model call goes through here.
// Upstream bodies are never forwarded: some providers echo part of the key in
// auth errors, and all of them may echo request details. The browser gets a
// fixed message per error class, the HTTP status, and (for rate limits) how long
// to wait.

export type LlmErrorCode = "rate_limited" | "auth" | "unavailable" | "too_long" | "bad_request" | "unknown";
export type LlmError = { code: LlmErrorCode; status?: number; retryAfter?: number; message: string };

const KEYISH = /\b(?:sk|gsk|nvapi|mstrl|AIza|xai|csk|sk-or-v1)[-_A-Za-z0-9]{8,}|Bearer\s+[-_.A-Za-z0-9]{8,}|\borg_[A-Za-z0-9]{10,}/g;

let secretValues: string[] | null = null;
async function secrets(): Promise<string[]> {
  if (!secretValues) {
    const vals = await Promise.all(PROVIDERS.map((p) => secret(p.keyVar)));
    secretValues = vals.filter((v): v is string => !!v && v.length >= 8);
  }
  return secretValues;
}

/** Removes every configured key (whole, or any 8+ char slice of it) and anything key-shaped. */
export async function redact(text: string): Promise<string> {
  let out = text;
  for (const s of await secrets()) {
    out = out.split(s).join("[redacted]");
    // partial echoes ("sk-abc…xyz", "****Zj Tv"): any 8-char window of a key
    for (let i = 0; i + 8 <= s.length; i += 4) {
      const w = s.slice(i, i + 8);
      if (out.includes(w)) out = out.split(w).join("[redacted]");
    }
  }
  return out.replace(KEYISH, "[redacted]");
}

type Any = { statusCode?: number; message?: string; responseHeaders?: Record<string, string>; cause?: unknown; lastError?: unknown; errors?: unknown[]; name?: string };

function unwrap(e: unknown): Any {
  // RetryError wraps the last attempt; that one carries the status.
  const a = e as Any;
  if (a?.lastError) return unwrap(a.lastError);
  if (Array.isArray(a?.errors) && a.errors.length) return unwrap(a.errors[a.errors.length - 1]);
  return a ?? {};
}

function wait(s: number) {
  return s < 90 ? `~${Math.round(s)} s` : s < 5400 ? `~${Math.round(s / 60)} min` : `~${Math.round(s / 3600)} h`;
}

export async function classify(e: unknown, provider: string): Promise<LlmError> {
  const a = unwrap(e);
  const status = a.statusCode;
  const msg = String(a.message ?? e ?? "");
  const h = a.responseHeaders ?? {};
  const ra = Number(h["retry-after"] ?? h["Retry-After"]);
  const retryAfter = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) : undefined;
  let code: LlmErrorCode = "unknown";
  if (status === 429 || /rate.?limit|quota|too many requests/i.test(msg)) code = "rate_limited";
  // 402 = no paid plan / budget (Mistral since its free tier went to 0: "You need a subscription")
  else if (status === 401 || status === 402 || status === 403 || /api key|unauthori[sz]ed|forbidden|permission|subscription|billing/i.test(msg)) code = "auth";
  else if ((status && status >= 500) || /ECONNRESET|ETIMEDOUT|fetch failed|network|timeout|overloaded|unavailable/i.test(msg)) code = "unavailable";
  else if (/context|too long|maximum.*tokens|token limit|request too large/i.test(msg) || status === 413) code = "too_long";
  else if (status === 400 || status === 404 || status === 422) code = "bad_request";

  const text: Record<LlmErrorCode, string> = {
    rate_limited: `${provider} is rate-limiting this key${retryAfter ? ` (free again in ${wait(retryAfter)})` : ""} — switch model${retryAfter && retryAfter > 60 ? "" : " or retry"}.`,
    auth: `${provider} rejected the API key — it is missing, revoked or has no plan. Switch model.`,
    unavailable: `${provider} is unavailable right now (timeout or server error). Retry or switch model.`,
    too_long: `The conversation is too long for this model. Start a new conversation or switch to a long-context model.`,
    bad_request: `${provider} refused the request${status ? ` (HTTP ${status})` : ""}. Switch model; this model may not support tool calling.`,
    unknown: `${provider} failed: ${msg.slice(0, 160)}`,
  };
  return { code, status, retryAfter, message: await redact(text[code]) };
}
