// LLM providers. All speak the OpenAI chat-completions dialect, so one adapter
// (@ai-sdk/openai-compatible) covers them; a provider shows up in the UI only
// when its key is configured. Tool calling verified 2026-11-25 for every model
// marked `tested`.

export type ModelInfo = { id: string; label: string; tested?: boolean; note?: string };
export type ProviderInfo = {
  id: string;
  label: string;
  baseURL: string;
  keyVar: string;
  models: ModelInfo[];
};

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "groq",
    label: "Groq",
    baseURL: "https://api.groq.com/openai/v1",
    keyVar: "GROQ_API_KEY",
    models: [
      { id: "openai/gpt-oss-120b", label: "GPT-OSS 120B", tested: true, note: "fast, strong SQL" },
      { id: "qwen/qwen3.8-27b", label: "Qwen 3.8 27B", tested: true },
    ],
  },
  {
    id: "nvidia",
    label: "NVIDIA NIM",
    baseURL: "https://integrate.api.nvidia.com/v1",
    keyVar: "NVIDIA_API_KEY",
    models: [
      // Super first: it is the default and what "retry on NVIDIA" picks. Lightning skipped
      // the grid tool and invented percentages in the 2026-11-27 example runs.
      { id: "nvidia/nemotron-3.5-super-vl-120b-a12b", label: "Nemotron 3.5 Super", tested: true, note: "default" },
      { id: "nvidia/nemotron-3-ultra-550b-a55b", label: "Nemotron 3 Ultra", tested: true, note: "slower, can stall" },
      { id: "nvidia/nemotron-3.5-lightning-30b-a3b", label: "Nemotron 3.5 Lightning", tested: true, note: "fastest, least accurate" },
    ],
  },
  {
    id: "gemini",
    label: "Google Gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyVar: "GEMINI_API_KEY",
    models: [{ id: "gemini-3.5-flash", label: "Gemini 3.5 Flash", tested: true }],
  },
  {
    id: "mistral",
    label: "Mistral",
    baseURL: "https://api.mistral.ai/v1",
    keyVar: "MISTRAL_API_KEY",
    models: [
      { id: "mistral-medium-latest", label: "Mistral Medium", note: "no free tier any more (HTTP 402): shows the no-plan error" },
      { id: "mistral-small-latest", label: "Mistral Small" },
    ],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseURL: "https://openrouter.ai/api/v1",
    keyVar: "OPENROUTER_API_KEY",
    models: [{ id: "thinkingmachines/inkling:free", label: "Inkling (Thinking Machines, free)" }],
  },
  {
    id: "cerebras",
    label: "Cerebras",
    baseURL: "https://api.cerebras.ai/v1",
    keyVar: "CEREBRAS_API_KEY",
    models: [{ id: "gpt-oss-120b", label: "GPT-OSS 120B" }],
  },
];

// Not Groq: its free tier is 8k tokens/min and 200k tokens/day per model, and one
// tool-using answer (7.4k-token system prompt x several steps) spends 30k+, so it
// runs dry after ~5 questions. NIM has no daily token cap on this key.
export const DEFAULT_MODEL = { provider: "nvidia", model: "nvidia/nemotron-3.5-super-vl-120b-a12b" };
