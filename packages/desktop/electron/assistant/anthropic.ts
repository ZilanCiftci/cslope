/**
 * The Anthropic Messages API, streamed (POST {base}/messages with
 * "stream": true). Wire format from the provider's documentation
 * (platform.claude.com/docs: "Streaming messages", "Define tools",
 * "Handle tool calls"), read 2026-12-21:
 *
 * - headers x-api-key and anthropic-version; tools as {name, description,
 *   input_schema}; a tool call is a `tool_use` block {id, name, input} in
 *   the assistant's content; its result a `tool_result` block {tool_use_id,
 *   content, is_error} first in the next user message. A result with an
 *   image (the sheet) has content blocks: its text, then {type: "image",
 *   source: {type: "base64", media_type, data}} ("Vision").
 * - the stream: message_start, then per content block content_block_start,
 *   content_block_delta (text_delta, or input_json_delta with partial JSON
 *   of a tool_use input) and content_block_stop; message_delta carries the
 *   stop_reason; message_stop ends it. ping and unknown events are
 *   ignored; an `error` event ends the answer with an error.
 *
 * Effort and thinking (issue #240), read 2026-12-21 (platform.claude.com/docs:
 * "Effort", "Thinking", "Thinking blocks", "Thinking with tool use",
 * "Prefix checks on thinking blocks"):
 *
 * - effort is `output_config: {effort}` (low, medium, high; also xhigh and
 *   max, not offered), sent only for a model whose list entry has
 *   capabilities.effort with that level; without it the model's default
 *   applies. Thinking counts toward max_tokens, so a model whose entry says
 *   it thinks gets THINKING_MAX_TOKENS (capped by its own max_tokens).
 * - a thinking block streams as content_block_start {type: "thinking",
 *   thinking: "", signature: ""}, thinking_delta pieces, one
 *   signature_delta and content_block_stop; a redacted_thinking block comes
 *   whole in content_block_start {type, data}. Both are passed on as
 *   "thinking" events and sent back in the assistant's content, unchanged
 *   and where they came among the text and the tool calls (issue #267):
 *   required when returning tool results. The page keeps only the turn in
 *   progress's blocks (conversation.ts).
 * - the order of the events is the order of the content blocks: the API
 *   streams one block at a time (a block's content_block_stop comes before
 *   the next content_block_start), text is passed on as it comes, and a
 *   thinking block and a tool call at their content_block_stop.
 */
import type {
  AssistantMessage,
  AssistantStopReason,
  AssistantThinking,
  AssistantTool,
} from "../../src/features/assistant/protocol";
import { DEFAULT_MAX_TOKENS } from "./settings";
import { readSse } from "./sse";
import {
  assistantParts,
  endedEarly,
  parseToolInput,
  postForStream,
  unreadable,
  type AssistantProvider,
  type FetchLike,
  type ProviderConfig,
} from "./provider";

/** The API version the requests are written for (the documentation's examples). */
export const ANTHROPIC_VERSION = "2026-10-21";
/** The longest answer asked for, in tokens, without thinking (the API requires a limit). */
export const ANTHROPIC_MAX_TOKENS = DEFAULT_MAX_TOKENS;

type Block =
  | AssistantThinking
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string | ResultBlock[]; is_error?: boolean };

type ResultBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

interface WireMessage {
  role: "user" | "assistant";
  content: Block[];
}

/**
 * The conversation in the API's form. Tool results are a user message;
 * one that follows them (the user's next text) joins it, after the
 * results, as the API requires.
 */
export function toAnthropicMessages(messages: AssistantMessage[]): WireMessage[] {
  const out: WireMessage[] = [];
  const push = (role: WireMessage["role"], blocks: Block[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "user") push("user", [{ type: "text", text: m.text }]);
    else if (m.role === "assistant") {
      // The blocks in the order the API sent them (issue #267), thinking
      // unchanged; a message without an order: thinking, text, calls. A
      // piece of text of only white space between two other blocks is left
      // out: the API refuses such a text block.
      const parts = assistantParts(m) ?? assistantParts({ ...m, order: undefined })!;
      push(
        "assistant",
        parts.flatMap((p): Block[] =>
          p.type === "thinking"
            ? [p.block.type === "thinking" ? { type: "thinking", thinking: p.block.thinking, signature: p.block.signature } : { type: "redacted_thinking", data: p.block.data }]
            : p.type === "text"
              ? m.order && !p.text.trim()
                ? []
                : [{ type: "text", text: p.text }]
              : [{ type: "tool_use", id: p.call.id, name: p.call.name, input: p.call.input ?? {} }],
        ),
      );
    } else {
      push(
        "user",
        m.results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.id,
          content: r.images?.length
            ? [
                { type: "text" as const, text: r.content },
                ...r.images.map((i) => ({ type: "image" as const, source: { type: "base64" as const, media_type: i.mediaType, data: i.data } })),
              ]
            : r.content,
          ...(r.isError ? { is_error: true } : {}),
        })),
      );
    }
  }
  return out;
}

export function anthropicRequestBody(config: ProviderConfig, messages: AssistantMessage[], tools: AssistantTool[], system?: string) {
  return {
    model: config.model,
    max_tokens: config.maxTokens ?? ANTHROPIC_MAX_TOKENS,
    ...(config.effort ? { output_config: { effort: config.effort } } : {}),
    ...(system ? { system } : {}),
    messages: toAnthropicMessages(messages),
    ...(tools.length
      ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) }
      : {}),
    stream: true,
  };
}

function stopReason(reason: unknown): AssistantStopReason {
  if (reason === "end_turn" || reason === "stop_sequence") return "end";
  if (reason === "tool_use") return "tool_calls";
  if (reason === "max_tokens") return "max_tokens";
  return "other";
}

interface StreamData {
  type?: string;
  index?: number;
  content_block?: { type?: string; id?: unknown; name?: unknown; data?: unknown };
  delta?: { type?: string; text?: unknown; partial_json?: unknown; thinking?: unknown; signature?: unknown; stop_reason?: unknown };
  error?: { type?: unknown; message?: unknown };
}

export function anthropicProvider(config: ProviderConfig, fetchFn: FetchLike): AssistantProvider {
  return {
    async *stream(messages, tools, signal, system) {
      const opened = await postForStream(
        fetchFn,
        `${config.baseUrl}/messages`,
        { "x-api-key": config.key ?? "", "anthropic-version": ANTHROPIC_VERSION },
        anthropicRequestBody(config, messages, tools, system),
        config.host,
        signal,
      );
      if ("error" in opened) {
        yield opened.error;
        return;
      }
      const toolBlocks = new Map<number, { id: string; name: string; json: string }>();
      const thinkingBlocks = new Map<number, AssistantThinking>();
      let reason: AssistantStopReason | null = null;
      // A tool call whose input did not parse: cut off by the length limit
      // (the stop reason, which comes after it, says so) or an unreadable answer.
      let brokenCall = false;
      for await (const sse of readSse(opened.response.body!)) {
        let data: StreamData;
        try {
          data = JSON.parse(sse.data) as StreamData;
        } catch {
          yield unreadable(config.host);
          return;
        }
        const type = data.type ?? sse.event;
        if (type === "content_block_start" && data.content_block?.type === "tool_use") {
          const { id, name } = data.content_block;
          if (typeof id !== "string" || typeof name !== "string" || typeof data.index !== "number") {
            yield unreadable(config.host);
            return;
          }
          toolBlocks.set(data.index, { id, name, json: "" });
        } else if (type === "content_block_start" && typeof data.index === "number" && data.content_block?.type === "thinking") {
          thinkingBlocks.set(data.index, { type: "thinking", thinking: "", signature: "" });
        } else if (type === "content_block_start" && typeof data.index === "number" && data.content_block?.type === "redacted_thinking") {
          if (typeof data.content_block.data !== "string") {
            yield unreadable(config.host);
            return;
          }
          thinkingBlocks.set(data.index, { type: "redacted_thinking", data: data.content_block.data });
        } else if (type === "content_block_delta") {
          const thinking = typeof data.index === "number" ? thinkingBlocks.get(data.index) : undefined;
          if (thinking?.type === "thinking" && data.delta?.type === "thinking_delta" && typeof data.delta.thinking === "string") {
            thinking.thinking += data.delta.thinking;
          } else if (thinking?.type === "thinking" && data.delta?.type === "signature_delta" && typeof data.delta.signature === "string") {
            thinking.signature += data.delta.signature;
          } else if (data.delta?.type === "text_delta" && typeof data.delta.text === "string") {
            if (data.delta.text) yield { type: "text", text: data.delta.text };
          } else if (data.delta?.type === "input_json_delta" && typeof data.delta.partial_json === "string") {
            const block = typeof data.index === "number" ? toolBlocks.get(data.index) : undefined;
            if (block) block.json += data.delta.partial_json;
          }
        } else if (type === "content_block_stop" && typeof data.index === "number" && thinkingBlocks.has(data.index)) {
          const block = thinkingBlocks.get(data.index)!;
          thinkingBlocks.delete(data.index);
          yield { type: "thinking", block };
        } else if (type === "content_block_stop" && typeof data.index === "number") {
          const block = toolBlocks.get(data.index);
          if (!block) continue;
          toolBlocks.delete(data.index);
          const parsed = parseToolInput(block.json);
          if (!parsed.ok) {
            brokenCall = true;
            continue;
          }
          yield { type: "tool_call", call: { id: block.id, name: block.name, input: parsed.input } };
        } else if (type === "message_delta" && data.delta && "stop_reason" in data.delta && data.delta.stop_reason != null) {
          reason = stopReason(data.delta.stop_reason);
        } else if (type === "message_stop") {
          if (brokenCall && reason !== "max_tokens") yield unreadable(config.host);
          else yield { type: "stop", reason: reason ?? "other" };
          return;
        } else if (type === "error") {
          const kind = typeof data.error?.type === "string" ? data.error.type : "";
          yield {
            type: "error",
            message:
              kind === "overloaded_error"
                ? `${config.host} is overloaded. Try again in a moment.`
                : `${config.host} stopped the answer with an error${kind ? ` (${kind})` : ""}. Try again.`,
          };
          return;
        }
        // ping, message_start and events added later: nothing to do.
      }
      yield brokenCall ? unreadable(config.host) : endedEarly(config.host);
    },
  };
}
