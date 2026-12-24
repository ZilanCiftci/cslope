/**
 * Tests only: an answer of the Anthropic API with thinking between its tool
 * calls (issue #267), in the three forms it takes. The recorded-style
 * stream is electron/assistant/fixtures/anthropic-interleaved-thinking.sse;
 * here are the events the adapter makes of it, and the message the page
 * keeps of them. The adapter's test holds the stream to the events, the
 * panel's test the events to the message, and the adapter's test the
 * message to the blocks of the next request: together, the blocks go back
 * in the order they came.
 */
import type { AssistantMessage, AssistantStreamEvent, AssistantThinking, AssistantToolCall } from "./protocol";

export const INTERLEAVED_THINKING: AssistantThinking[] = [
  { type: "thinking", thinking: "", signature: "fixture-signature-0011" },
  { type: "redacted_thinking", data: "fixture-redacted-0011" },
  { type: "thinking", thinking: "The model first, then the results.", signature: "fixture-signature-0012" },
];
export const INTERLEAVED_CALLS: AssistantToolCall[] = [
  { id: "toolu_fixture_21", name: "get_model", input: {} },
  { id: "toolu_fixture_22", name: "get_results", input: {} },
];
export const INTERLEAVED_TEXT = "Reading the results too.";

/** The stream's events: thinking, call, redacted thinking, thinking, text in two pieces, call. */
export const INTERLEAVED_EVENTS: AssistantStreamEvent[] = [
  { type: "thinking", block: INTERLEAVED_THINKING[0] },
  { type: "tool_call", call: INTERLEAVED_CALLS[0] },
  { type: "thinking", block: INTERLEAVED_THINKING[1] },
  { type: "thinking", block: INTERLEAVED_THINKING[2] },
  { type: "text", text: "Reading" },
  { type: "text", text: " the results too." },
  { type: "tool_call", call: INTERLEAVED_CALLS[1] },
  { type: "stop", reason: "tool_calls" },
];

/** The answer as the page keeps it and sends it back with the calls' results. */
export const INTERLEAVED_MESSAGE: Extract<AssistantMessage, { role: "assistant" }> = {
  role: "assistant",
  text: INTERLEAVED_TEXT,
  toolCalls: INTERLEAVED_CALLS,
  thinking: INTERLEAVED_THINKING,
  order: ["thinking", "call", "thinking", "thinking", { text: INTERLEAVED_TEXT.length }, "call"],
};
