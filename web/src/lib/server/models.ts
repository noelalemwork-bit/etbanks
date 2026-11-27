import "server-only";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { DEFAULT_MODEL, PROVIDERS } from "../providers";
import { secret } from "./db";

export async function availableProviders() {
  const out = [];
  for (const p of PROVIDERS) if (await secret(p.keyVar)) out.push({ id: p.id, label: p.label, models: p.models });
  return out;
}

export async function languageModel(providerId?: string, modelId?: string) {
  const p = PROVIDERS.find((x) => x.id === (providerId ?? DEFAULT_MODEL.provider));
  if (!p) throw new Error(`unknown provider ${providerId}`);
  const key = await secret(p.keyVar);
  if (!key) throw new Error(`${p.label} is not configured (${p.keyVar})`);
  // no model named: the default model when it is this provider's, else the provider's first
  const want = modelId ?? (p.id === DEFAULT_MODEL.provider ? DEFAULT_MODEL.model : undefined);
  const m = p.models.find((x) => x.id === want) ?? p.models[0];
  const provider = createOpenAICompatible({ name: p.id, baseURL: p.baseURL, apiKey: key });
  return { model: provider.chatModel(m.id), label: `${p.label} · ${m.label}`, id: m.id, provider: p.label };
}
