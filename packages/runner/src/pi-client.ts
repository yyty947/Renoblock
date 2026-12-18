import crypto from "node:crypto";
import { encode as encodePng } from "fast-png";
import {
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Context,
  type ImageContent,
  type Message,
  type Model,
  type StopReason,
  type TextContent,
  type Tool,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { stream as streamOpenAIResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { stream as streamOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { computeCallCost, resolveApiKeySafely, type RunnerModelProfile } from "./profiles.js";

export interface PayloadAuditInfo {
  readonly hadSystemPrompt: boolean;
  readonly imageCountSent: number;
  readonly totalImageB64Bytes: number;
  readonly storeForcedFalse: boolean;
}

export interface LlmCallReceipt {
  readonly callIndex: number;
  readonly stage: string;
  readonly modelId: string;
  readonly api: Api;
  readonly stopReason: StopReason;
  readonly errorMessage?: string;
  readonly latencyMs: number;
  readonly usage: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly reasoning?: number;
    readonly totalTokens: number;
  };
  readonly cost: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly total: number;
    readonly currency: "USD" | "CNY";
  };
  readonly payloadAudit: PayloadAuditInfo;
  readonly timestampIso: string;
}

export interface LlmCallResult {
  readonly message: AssistantMessage;
  readonly text: string;
  readonly thinking: string;
  readonly toolCalls: readonly ToolCall[];
  readonly receipt: LlmCallReceipt;
}

export interface PiClientCallOptions {
  readonly stage: string;
  readonly callIndex: number;
  readonly systemPrompt: string;
  readonly messages: Message[];
  readonly tools?: Tool[];
  readonly maxOutputTokens?: number;
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
}

function stripPriorThinkingMessages(messages: Message[]): Message[] {
  return messages.map((msg) => {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
    const filtered = msg.content.filter((part) => part.type !== "thinking");
    return filtered.length === msg.content.length ? msg : { ...msg, content: filtered };
  });
}

function inspectAndSanitizePayload(
  payload: unknown,
  api: Api,
  supportsStore?: boolean,
): { sanitized: unknown; audit: PayloadAuditInfo } {
  if (!payload || typeof payload !== "object") {
    return {
      sanitized: payload,
      audit: { hadSystemPrompt: false, imageCountSent: 0, totalImageB64Bytes: 0, storeForcedFalse: false },
    };
  }
  const obj = { ...(payload as Record<string, unknown>) };
  let storeForcedFalse = false;
  if (api === "openai-responses") {
    // Enforce Rule #2 & #3 of PI_RUNTIME_SHARING_GUIDE: explicit store:false & strip incompatible reasoning fields!
    obj.store = false;
    storeForcedFalse = true;
    delete obj.previous_response_id;
    if (obj.reasoning && typeof obj.reasoning === "object") {
      const r = { ...(obj.reasoning as Record<string, unknown>) };
      delete r.summary;
      if (Object.keys(r).length === 0) delete obj.reasoning;
      else obj.reasoning = r;
    }
    if (Array.isArray(obj.include)) {
      const filtered = obj.include.filter((x) => x !== "reasoning.encrypted_content");
      if (filtered.length === 0) delete obj.include;
      else obj.include = filtered;
    }
  } else if (api === "openai-completions") {
    if (supportsStore !== false) {
      obj.store = false;
      storeForcedFalse = true;
    }
  }

  // Deep scan outgoing payload to verify systemPrompt & full-byte image delivery (Gate 3 §2.3 anti-silent-drop!)
  let hadSystemPrompt = Boolean(typeof obj.instructions === "string" && obj.instructions.trim().length > 0);
  let imageCountSent = 0;
  let totalImageB64Bytes = 0;

  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (rec.role === "system" && rec.content) hadSystemPrompt = true;
    if (rec.type === "input_image" && typeof rec.image_url === "string") {
      imageCountSent++;
      totalImageB64Bytes += rec.image_url.length;
    } else if (rec.type === "image_url" && rec.image_url && typeof rec.image_url === "object") {
      const url = (rec.image_url as Record<string, unknown>).url;
      if (typeof url === "string") {
        imageCountSent++;
        totalImageB64Bytes += url.length;
      }
    }
    for (const v of Object.values(rec)) visit(v);
  };
  visit(obj);

  return { sanitized: obj, audit: { hadSystemPrompt, imageCountSent, totalImageB64Bytes, storeForcedFalse } };
}

/**
 * Executes a single normalized pi-ai LLM call with strict anti-drop payload auditing,
 * explicit timeout, store=false, and accurate token/cost ledger tracking.
 */
export async function callPiModel(
  profile: RunnerModelProfile,
  opts: PiClientCallOptions,
): Promise<LlmCallResult> {
  const apiKey = opts.apiKey ?? resolveApiKeySafely(profile);
  const effectiveMessages = profile.clearThinking ? stripPriorThinkingMessages(opts.messages) : opts.messages;
  const rawCtx: Context = {
    systemPrompt: opts.systemPrompt,
    messages: effectiveMessages,
    ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
  };
  // Rule #1: ALWAYS normalizeContext() so systemPrompt & tools never silently drop!
  const transcript = normalizeContext(rawCtx);
  const maxTokens = Math.max(opts.maxOutputTokens ?? profile.minMaxOutputTokens, 1024);
  const effectiveTimeoutMs = opts.timeoutMs ?? profile.timeoutMs;

  let payloadAudit: PayloadAuditInfo = {
    hadSystemPrompt: false,
    imageCountSent: 0,
    totalImageB64Bytes: 0,
    storeForcedFalse: false,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`LLM call timed out after ${effectiveTimeoutMs}ms`)), effectiveTimeoutMs);
  const t0 = Date.now();

  try {
    const supportsStore = (profile.model.compat as { supportsStore?: boolean } | undefined)?.supportsStore;
    const commonOpts = {
      apiKey,
      maxTokens,
      ...(profile.reasoningEffort ? { reasoningEffort: profile.reasoningEffort } : {}),
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      timeoutMs: effectiveTimeoutMs,
      maxRetries: 1,
      signal: controller.signal,
      ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
      onPayload: (payload: unknown) => {
        const res = inspectAndSanitizePayload(payload, profile.model.api, supportsStore);
        payloadAudit = res.audit;
        return res.sanitized;
      },
    };

    const eventStream =
      profile.model.api === "openai-responses"
        ? streamOpenAIResponses(profile.model as Model<"openai-responses">, transcript, commonOpts)
        : profile.model.api === "openai-completions"
          ? streamOpenAICompletions(profile.model as Model<"openai-completions">, transcript, commonOpts)
          : (() => {
              throw new Error(`Unsupported pi-ai api in M0 runner: ${profile.model.api}`);
            })();

    const msg = await eventStream.result();
    const latencyMs = Date.now() - t0;

    const textParts: string[] = [];
    const thinkParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const part of msg.content) {
      if (part.type === "text") textParts.push(part.text);
      else if (part.type === "thinking") thinkParts.push(part.thinking);
      else if (part.type === "toolCall") toolCalls.push(part);
    }

    const u = msg.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    const cost = computeCallCost(profile, u);
    const receipt: LlmCallReceipt = {
      callIndex: opts.callIndex,
      stage: opts.stage,
      modelId: profile.model.id,
      api: profile.model.api,
      stopReason: msg.stopReason,
      ...(msg.errorMessage ? { errorMessage: msg.errorMessage } : {}),
      latencyMs,
      usage: {
        input: u.input,
        output: u.output,
        cacheRead: u.cacheRead,
        cacheWrite: u.cacheWrite,
        ...(u.reasoning !== undefined ? { reasoning: u.reasoning } : {}),
        totalTokens: u.totalTokens || u.input + u.output + u.cacheRead + u.cacheWrite,
      },
      cost,
      payloadAudit,
      timestampIso: new Date().toISOString(),
    };

    return {
      message: msg,
      text: textParts.join("\n").trim(),
      thinking: thinkParts.join("\n").trim(),
      toolCalls,
      receipt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function pngBytesToImageContent(pngBytes: Uint8Array): ImageContent {
  return {
    type: "image",
    data: Buffer.from(pngBytes).toString("base64"),
    mimeType: "image/png",
  };
}

export function textBlock(text: string): TextContent {
  return { type: "text", text };
}

// --- Pure-CPU 5x7 Bitmap Font Swatch Generator for Gate 3 §2.3 Visual Preflight ---
const GLYPH_5X7: Readonly<Record<string, readonly string[]>> = {
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
};

export function renderShortCodeSwatchPng(
  code: string,
  bgRgb: readonly [number, number, number],
  fgRgb: readonly [number, number, number] = [255, 255, 255],
): Uint8Array {
  const width = 256;
  const height = 128;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = bgRgb[0];
    data[i * 4 + 1] = bgRgb[1];
    data[i * 4 + 2] = bgRgb[2];
    data[i * 4 + 3] = 255;
  }
  const scale = 8;
  const chars = code.toUpperCase().split("");
  const totalW = chars.length * (6 * scale) - scale;
  const startX = Math.floor((width - totalW) / 2);
  const startY = Math.floor((height - 7 * scale) / 2);
  for (let ci = 0; ci < chars.length; ci++) {
    const glyph = GLYPH_5X7[chars[ci]!];
    if (!glyph) continue;
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (glyph[gy]![gx] !== "1") continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const px = startX + ci * 6 * scale + gx * scale + sx;
            const py = startY + gy * scale + sy;
            if (px < 0 || py < 0 || px >= width || py >= height) continue;
            const idx = (py * width + px) * 4;
            data[idx] = fgRgb[0];
            data[idx + 1] = fgRgb[1];
            data[idx + 2] = fgRgb[2];
            data[idx + 3] = 255;
          }
        }
      }
    }
  }
  return encodePng({ width, height, data, channels: 4, depth: 8 });
}

export interface VisualPreflightResult {
  readonly passed: boolean;
  readonly expectedCodes: readonly [string, string];
  readonly expectedColors: readonly [string, string];
  readonly modelResponse: string;
  readonly receipt: LlmCallReceipt;
  readonly reason?: string;
}

/**
 * Gate 3 §2.3 Mandatory Endpoint Visual Preflight:
 * Generates 2 fresh color+short-code swatches (never cached/memorizable), confirms raw image bytes
 * actually left in the outgoing HTTP payload, and verifies the model accurately reads BOTH codes!
 */
export async function runVisualPreflight(
  profile: RunnerModelProfile,
  opts: { readonly seed?: number; readonly apiKey?: string; readonly fetchImpl?: typeof globalThis.fetch } = {},
): Promise<VisualPreflightResult> {
  const alphabet = "23456789ABCDEFGHKMNPRTWXYZ";
  const makeCode = (salt: string) => {
    const h = crypto.createHash("sha256").update(`${opts.seed ?? Date.now()}:${salt}`).digest();
    return Array.from({ length: 4 }, (_, i) => alphabet[h[i]! % alphabet.length]!).join("");
  };
  const codeA = makeCode("swatchA");
  const codeB = makeCode("swatchB");
  const pngA = renderShortCodeSwatchPng(codeA, [20, 145, 220], [255, 255, 255]); // blue
  const pngB = renderShortCodeSwatchPng(codeB, [225, 110, 20], [255, 255, 255]); // orange

  const res = await callPiModel(profile, {
    stage: "00_visual_preflight",
    callIndex: 0,
    systemPrompt: "You are a strict visual verification helper. Return ONLY valid JSON.",
    messages: [
      {
        role: "user",
        timestamp: Date.now(),
        content: [
          textBlock(
            'Inspect BOTH attached swatch images and return ONLY JSON: {"image1":{"code":"XXXX","color":"..."},"image2":{"code":"XXXX","color":"..."}}. Read the exact 4-character alphanumeric code printed on each swatch.',
          ),
          pngBytesToImageContent(pngA),
          pngBytesToImageContent(pngB),
        ],
      },
    ],
    maxOutputTokens: profile.probeMaxOutputTokens ?? 1024,
    timeoutMs: profile.probeTimeoutMs ?? Math.min(profile.timeoutMs, 120_000),
    apiKey: opts.apiKey,
    fetchImpl: opts.fetchImpl,
  });

  const up = res.text.toUpperCase();
  const hasA = up.includes(codeA);
  const hasB = up.includes(codeB);
  const sentImages = res.receipt.payloadAudit.imageCountSent >= 2;
  const hadSys = res.receipt.payloadAudit.hadSystemPrompt;
  const passed = res.receipt.stopReason !== "error" && sentImages && hadSys && hasA && hasB;

  let reason: string | undefined;
  if (!passed) {
    reason = !hadSys
      ? "Outgoing payload dropped systemPrompt!"
      : !sentImages
        ? `Outgoing payload dropped images (sent=${res.receipt.payloadAudit.imageCountSent}, expected=2)`
        : res.receipt.stopReason === "error"
          ? `Provider error: ${res.receipt.errorMessage ?? "unknown"}`
          : `Model misread swatch codes (expected ${codeA} & ${codeB}, got: ${res.text.slice(0, 160)})`;
  }

  return {
    passed,
    expectedCodes: [codeA, codeB],
    expectedColors: ["blue", "orange"],
    modelResponse: res.text,
    receipt: res.receipt,
    ...(reason ? { reason } : {}),
  };
}
