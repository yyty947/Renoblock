import fs from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";

export interface RunnerModelProfile {
  readonly profileId: string;
  readonly model: Model<Api>;
  readonly keyEnv: string;
  readonly keyFileEnv?: string;
  readonly currency: "USD" | "CNY";
  readonly reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** Minimum output tokens requested per call (allow weak/fast models to trade thinking time for quality without artificial truncation!). */
  readonly minMaxOutputTokens: number;
  /** Output token budget for lightweight visual preflight probes (prevents max-effort thinking from exhausting 1024 tokens). */
  readonly probeMaxOutputTokens?: number;
  /** Timeout for lightweight visual preflight probes (ms). */
  readonly probeTimeoutMs?: number;
  /** Strip prior assistant thinking blocks before sending subsequent multi-turn requests (stateless store=false hygiene). */
  readonly clearThinking?: boolean;
  readonly timeoutMs: number;
}

export const BUILTIN_PROFILES: Readonly<Record<string, RunnerModelProfile>> = {
  "deepseek-flash": {
    profileId: "deepseek-flash",
    keyEnv: "DEEPSEEK_API_KEY",
    keyFileEnv: "DEEPSEEK_API_KEY_FILE",
    currency: "USD",
    reasoningEffort: "max",
    minMaxOutputTokens: 65_536,
    timeoutMs: 600_000,
    model: {
      id: "deepseek-flash",
      name: "DeepSeek Flash (V4.1-Flash)",
      api: "openai-responses",
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 384_000,
      maxTokens: 65_536,
      cost: {
        input: 0.30,
        output: 1.20,
        cacheRead: 0.006,
        cacheWrite: 0,
      },
      compat: {
        supportsDeveloperRole: false,
        supportsMaxOutputTokens: true,
      },
    } as Model<"openai-responses">,
  },
  "deepseek-chat": {
    profileId: "deepseek-chat",
    keyEnv: "DEEPSEEK_API_KEY",
    keyFileEnv: "DEEPSEEK_API_KEY_FILE",
    currency: "USD",
    minMaxOutputTokens: 8_192,
    timeoutMs: 180_000,
    model: {
      id: "deepseek-chat",
      name: "DeepSeek Chat",
      api: "openai-completions",
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      reasoning: false,
      input: ["text"],
      contextWindow: 128_000,
      maxTokens: 8_192,
      cost: {
        input: 0.27,
        output: 1.10,
        cacheRead: 0.07,
        cacheWrite: 0,
      },
      compat: {
        supportsDeveloperRole: false,
        supportsStore: false,
      },
    } as Model<"openai-completions">,
  },
  "glm-5.3-flash": {
    profileId: "glm-5.3-flash",
    keyEnv: "ZHIPU_API_KEY",
    keyFileEnv: "ZHIPU_API_KEY_FILE",
    currency: "USD",
    reasoningEffort: "max",
    minMaxOutputTokens: 131_072,
    probeMaxOutputTokens: 4_096,
    probeTimeoutMs: 120_000,
    clearThinking: true,
    timeoutMs: 600_000,
    model: {
      id: "glm-5.3-flash",
      name: "Zhipu GLM-5.3-Flash",
      api: "openai-responses",
      provider: "zai",
      baseUrl: "https://open.bigmodel.cn/api/v1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      cost: {
        input: 0.15,
        output: 0.50,
        cacheRead: 0.03,
        cacheWrite: 0,
      },
      compat: {
        supportsDeveloperRole: false,
        supportsMaxOutputTokens: true,
      },
    } as Model<"openai-responses">,
  },
};

export function resolveModelProfile(profileIdOrPath: string): RunnerModelProfile {
  const builtin = BUILTIN_PROFILES[profileIdOrPath];
  if (builtin) return builtin;
  if (fs.existsSync(profileIdOrPath)) {
    const raw = JSON.parse(fs.readFileSync(profileIdOrPath, "utf8")) as RunnerModelProfile;
    if (!raw.profileId || !raw.model?.id || !raw.model?.baseUrl) {
      throw new Error(`Invalid custom model profile JSON: ${profileIdOrPath}`);
    }
    return raw;
  }
  throw new Error(`Unknown model profile "${profileIdOrPath}". Available: ${Object.keys(BUILTIN_PROFILES).join(", ")}`);
}

/**
 * Safely resolves an API key from direct env var or strictly read-only key file env var.
 * NEVER logs, prints, or returns the key in error messages!
 */
export function resolveApiKeySafely(
  profile: RunnerModelProfile,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const direct = env[profile.keyEnv]?.trim();
  if (direct) return direct;
  if (profile.keyFileEnv) {
    const keyFile = env[profile.keyFileEnv]?.trim();
    if (keyFile && fs.existsSync(keyFile)) {
      const content = fs.readFileSync(keyFile, "utf8").trim().split(/\r?\n/)[0]?.trim();
      if (content) return content;
    }
  }
  throw new Error(
    `Missing API key for profile "${profile.profileId}". Set env ${profile.keyEnv}` +
      (profile.keyFileEnv ? ` or read-only file path ${profile.keyFileEnv}` : "") +
      ".",
  );
}

export function computeCallCost(
  profile: RunnerModelProfile,
  usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number },
): { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly total: number; readonly currency: "USD" | "CNY" } {
  const c = profile.model.cost;
  const inputRate = typeof c.input === "number" ? c.input : 0;
  const outputRate = typeof c.output === "number" ? c.output : 0;
  const cacheReadRate = typeof c.cacheRead === "number" ? c.cacheRead : 0;
  const cacheWriteRate = typeof c.cacheWrite === "number" ? c.cacheWrite : 0;
  const inCost = (usage.input / 1_000_000) * inputRate;
  const outCost = (usage.output / 1_000_000) * outputRate;
  const crCost = (usage.cacheRead / 1_000_000) * cacheReadRate;
  const cwCost = (usage.cacheWrite / 1_000_000) * cacheWriteRate;
  return {
    input: Number(inCost.toFixed(6)),
    output: Number(outCost.toFixed(6)),
    cacheRead: Number(crCost.toFixed(6)),
    cacheWrite: Number(cwCost.toFixed(6)),
    total: Number((inCost + outCost + crCost + cwCost).toFixed(6)),
    currency: profile.currency,
  };
}
