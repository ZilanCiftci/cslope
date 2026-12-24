/**
 * A stream request from the page, checked before anything is sent: the
 * main process forwards only the shapes of the shared protocol, within
 * limits, never whatever the page passes.
 */
import type {
  AssistantBlockOrder,
  AssistantImage,
  AssistantThinking,
  AssistantMessage,
  AssistantStreamRequest,
  AssistantTool,
  AssistantToolCall,
  AssistantToolResult,
  JsonSchemaObject,
} from "../../src/features/assistant/protocol";

import { MAX_CALL_ID, TOOL_NAME } from "../../src/features/assistant/protocol";
import { assistantParts } from "./provider";

const MAX_MESSAGES = 1000;
const MAX_TOOLS = 128;
const MAX_ID = MAX_CALL_ID;
/** The whole request as JSON: far above a model and its results, far below what would stall the app. */
export const MAX_REQUEST_CHARS = 8_000_000;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ID;

function toolCall(v: unknown): AssistantToolCall | null {
  if (!isObject(v) || !isId(v.id) || typeof v.name !== "string" || !TOOL_NAME.test(v.name)) return null;
  return { id: v.id, name: v.name, input: v.input ?? {} };
}

/** The most images one tool result carries (get_sheet_image sends one). */
const MAX_IMAGES = 4;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function image(v: unknown): AssistantImage | null {
  if (!isObject(v) || v.mediaType !== "image/png" || typeof v.data !== "string" || !v.data || !BASE64.test(v.data)) return null;
  return { mediaType: "image/png", data: v.data };
}

function toolResult(v: unknown): AssistantToolResult | null {
  if (!isObject(v) || !isId(v.id) || typeof v.content !== "string") return null;
  let images: AssistantImage[] | undefined;
  if (v.images !== undefined) {
    if (!Array.isArray(v.images) || v.images.length > MAX_IMAGES) return null;
    const parsed = v.images.map(image);
    if (!parsed.every((i) => i)) return null;
    if (parsed.length) images = parsed as AssistantImage[];
  }
  return { id: v.id, content: v.content, ...(v.isError === true ? { isError: true } : {}), ...(images ? { images } : {}) };
}

/** The most thinking blocks one assistant message carries back. */
const MAX_THINKING = 64;

function thinkingBlock(v: unknown): AssistantThinking | null {
  if (!isObject(v)) return null;
  if (v.type === "thinking" && typeof v.thinking === "string" && typeof v.signature === "string" && v.signature) {
    return { type: "thinking", thinking: v.thinking, signature: v.signature };
  }
  if (v.type === "redacted_thinking" && typeof v.data === "string" && v.data) return { type: "redacted_thinking", data: v.data };
  return null;
}

/** The most blocks one assistant message's order names. */
const MAX_ORDER = 1024;

function blockOrder(v: unknown): AssistantBlockOrder | null {
  if (!Array.isArray(v) || v.length > MAX_ORDER) return null;
  const out: AssistantBlockOrder = [];
  for (const entry of v as unknown[]) {
    if (entry === "thinking" || entry === "call") out.push(entry);
    else if (isObject(entry) && typeof entry.text === "number" && Number.isInteger(entry.text) && entry.text > 0) out.push({ text: entry.text });
    else return null;
  }
  return out;
}

function message(v: unknown): AssistantMessage | null {
  if (!isObject(v)) return null;
  if (v.role === "user") return typeof v.text === "string" ? { role: "user", text: v.text } : null;
  if (v.role === "assistant") {
    if (typeof v.text !== "string" || !Array.isArray(v.toolCalls)) return null;
    const calls = v.toolCalls.map(toolCall);
    if (!calls.every((c) => c)) return null;
    let thinking: AssistantThinking[] | undefined;
    if (v.thinking !== undefined) {
      if (!Array.isArray(v.thinking) || v.thinking.length > MAX_THINKING) return null;
      const blocks = v.thinking.map(thinkingBlock);
      if (!blocks.every((b) => b)) return null;
      if (blocks.length) thinking = blocks as AssistantThinking[];
    }
    const parsed = { role: "assistant" as const, text: v.text, toolCalls: calls as AssistantToolCall[], ...(thinking ? { thinking } : {}) };
    if (v.order === undefined) return parsed;
    // The order names each block and each character of the text once, or the request is refused.
    const order = blockOrder(v.order);
    if (!order || !assistantParts({ ...parsed, order })) return null;
    return { ...parsed, order };
  }
  if (v.role === "tool") {
    if (!Array.isArray(v.results) || !v.results.length) return null;
    const results = v.results.map(toolResult);
    return results.every((r) => r) ? { role: "tool", results: results as AssistantToolResult[] } : null;
  }
  return null;
}

function tool(v: unknown): AssistantTool | null {
  if (!isObject(v) || typeof v.name !== "string" || !TOOL_NAME.test(v.name) || typeof v.description !== "string") return null;
  if (!isObject(v.inputSchema) || v.inputSchema.type !== "object") return null;
  return {
    name: v.name,
    description: v.description,
    inputSchema: v.inputSchema as JsonSchemaObject,
    ...(v.strict === true ? { strict: true } : {}),
  };
}

/** The request in the protocol's shape, or null when it is not one. */
export function parseStreamRequest(raw: unknown): AssistantStreamRequest | null {
  if (!isObject(raw) || !Array.isArray(raw.messages) || !Array.isArray(raw.tools)) return null;
  if (!raw.messages.length || raw.messages.length > MAX_MESSAGES || raw.tools.length > MAX_TOOLS) return null;
  if (raw.system !== undefined && typeof raw.system !== "string") return null;
  try {
    if (JSON.stringify(raw).length > MAX_REQUEST_CHARS) return null;
  } catch {
    return null;
  }
  const messages = raw.messages.map(message);
  const tools = raw.tools.map(tool);
  if (!messages.every((m) => m) || !tools.every((t) => t)) return null;
  if (new Set(tools.map((t) => t!.name)).size !== tools.length) return null;
  return {
    ...(typeof raw.system === "string" && raw.system ? { system: raw.system } : {}),
    messages: messages as AssistantMessage[],
    tools: tools as AssistantTool[],
  };
}
