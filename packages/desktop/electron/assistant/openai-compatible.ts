/**
 * An OpenAI-compatible chat completions endpoint, streamed (POST
 * {base}/chat/completions with "stream": true), at a base URL the user
 * gives: a hosted service or a model server on this computer. Wire format
 * from the provider's API reference (developers.openai.com/api/reference:
 * "Chat", "Chat completions streaming events"), read 2026-12-21:
 *
 * - header Authorization: Bearer <key> (left out without a key, as a local
 *   server needs none); tools as {type: "function", function: {name,
 *   description, parameters}}; an assistant message carries `tool_calls`
 *   [{id, type: "function", function: {name, arguments}}] (arguments a
 *   JSON string); each result is a message {role: "tool", tool_call_id,
 *   content}.
 * - the stream: `data:` lines of chat.completion.chunk objects, ended by
 *   `data: [DONE]`; choices[0].delta has `content` text and `tool_calls`
 *   pieces {index, id?, type?, function: {name?, arguments?}}, joined by
 *   index (the id and name come first, the arguments in parts); the last
 *   chunk's finish_reason is stop, length, tool_calls or content_filter.
 *
 * The chat format has no error flag on a tool result: a failed call's
 * result is sent with "Error: " before its text. A tool message holds text
 * only, so the images of the results (the sheet) follow the tool messages
 * in a user message: a text part naming the call, then {type: "image_url",
 * image_url: {url: "data:image/png;base64,…"}} ("Images and vision"). A
 * tool marked `strict` gets the function's `strict: true` (structured
 * outputs: the arguments held to the schema); servers without it ignore it.
 *
 * Effort (issue #240): the chat completions format's `reasoning_effort`
 * (developers.openai.com/api/reference, "Create chat completion", and the
 * "Reasoning" guide, read 2026-12-21: values none … max, which ones a model
 * takes depends on the model). It is sent only when the configuration has
 * an effort, which the settings give only for a model whose list entry
 * says it takes one; an OpenAI-compatible list says nothing of the kind,
 * so today it is never set from the app. Thinking blocks of another
 * provider have no place in this format and are left out.
 */
import type {
  AssistantMessage,
  AssistantStopReason,
  AssistantStreamEvent,
  AssistantTool,
} from "../../src/features/assistant/protocol";
import { readSse } from "./sse";
import {
  endedEarly,
  parseToolInput,
  postForStream,
  unreadable,
  type AssistantProvider,
  type FetchLike,
  type ProviderConfig,
} from "./provider";

type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

type WireMessage =
  | { role: "system" | "user"; content: string }
  | { role: "user"; content: ContentPart[] }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export function toChatMessages(messages: AssistantMessage[], system?: string): WireMessage[] {
  const out: WireMessage[] = system ? [{ role: "system", content: system }] : [];
  for (const m of messages) {
    if (m.role === "user") out.push({ role: "user", content: m.text });
    else if (m.role === "assistant") {
      out.push({
        role: "assistant",
        content: m.text || null,
        ...(m.toolCalls.length
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: "function" as const,
                function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
              })),
            }
          : {}),
      });
    } else {
      for (const r of m.results) {
        out.push({ role: "tool", tool_call_id: r.id, content: r.isError ? `Error: ${r.content}` : r.content });
      }
      const withImages = m.results.filter((r) => r.images?.length);
      if (withImages.length) {
        out.push({
          role: "user",
          content: withImages.flatMap((r) => [
            { type: "text" as const, text: `The image of the result of tool call ${r.id}.` },
            ...r.images!.map((i) => ({ type: "image_url" as const, image_url: { url: `data:${i.mediaType};base64,${i.data}` } })),
          ]),
        });
      }
    }
  }
  return out;
}

export function chatRequestBody(config: ProviderConfig, messages: AssistantMessage[], tools: AssistantTool[], system?: string) {
  return {
    model: config.model,
    ...(config.effort ? { reasoning_effort: config.effort } : {}),
    messages: toChatMessages(messages, system),
    ...(tools.length
      ? {
          tools: tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.inputSchema, ...(t.strict ? { strict: true } : {}) },
          })),
        }
      : {}),
    stream: true,
  };
}

function stopReason(reason: unknown): AssistantStopReason {
  if (reason === "stop") return "end";
  if (reason === "tool_calls" || reason === "function_call") return "tool_calls";
  if (reason === "length") return "max_tokens";
  return "other";
}

interface ToolCallPiece {
  index?: unknown;
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown };
}

interface Chunk {
  choices?: { delta?: { content?: unknown; tool_calls?: ToolCallPiece[] }; finish_reason?: unknown }[];
  error?: { message?: unknown };
}

/** The most tool calls read from one answer (the conversation runs far fewer). */
export const MAX_CALLS = 128;

export function openAiCompatibleProvider(config: ProviderConfig, fetchFn: FetchLike): AssistantProvider {
  return {
    async *stream(messages, tools, signal, system) {
      const opened = await postForStream(
        fetchFn,
        `${config.baseUrl}/chat/completions`,
        config.key ? { authorization: `Bearer ${config.key}` } : {},
        chatRequestBody(config, messages, tools, system),
        config.host,
        signal,
      );
      if ("error" in opened) {
        yield opened.error;
        return;
      }
      const calls = new Map<number, { id: string; name: string; args: string }>();
      // Where the pieces of the server's index go. Some servers send every
      // whole call with index 0 or none: a piece with another id starts a new call.
      const slots = new Map<number, number>();
      let reason: AssistantStopReason | null = null;
      const finish = function* (): Generator<AssistantStreamEvent> {
        for (const index of [...calls.keys()].sort((a, b) => a - b)) {
          const c = calls.get(index)!;
          const parsed = parseToolInput(c.args);
          if (!parsed.ok || !c.id || !c.name) {
            // Cut off by the length limit: the call is dropped, and the stop reason says why.
            if (reason === "max_tokens") continue;
            yield unreadable(config.host);
            return;
          }
          yield { type: "tool_call", call: { id: c.id, name: c.name, input: parsed.input } };
        }
        yield { type: "stop", reason: reason ?? "other" };
      };
      for await (const sse of readSse(opened.response.body!)) {
        if (sse.data.trim() === "[DONE]") {
          yield* finish();
          return;
        }
        let chunk: Chunk;
        try {
          chunk = JSON.parse(sse.data) as Chunk;
        } catch {
          yield unreadable(config.host);
          return;
        }
        if (chunk.error) {
          const msg = typeof chunk.error.message === "string" ? chunk.error.message.replace(/\s+/g, " ").trim().replace(/\.$/, "") : "";
          yield { type: "error", message: `${config.host} stopped the answer with an error${msg ? ` (${msg.slice(0, 160)})` : ""}. Try again.` };
          return;
        }
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta;
        if (typeof delta?.content === "string" && delta.content) yield { type: "text", text: delta.content };
        for (const piece of delta?.tool_calls ?? []) {
          const given = typeof piece.index === "number" ? piece.index : 0;
          const held = calls.get(slots.get(given) ?? given);
          if (held?.id && typeof piece.id === "string" && piece.id && piece.id !== held.id) {
            slots.set(given, Math.max(...calls.keys(), given) + 1);
          }
          const index = slots.get(given) ?? given;
          // A stream that keeps opening calls is not an answer: stop reading it.
          if (!calls.has(index) && calls.size >= MAX_CALLS) {
            yield unreadable(config.host);
            return;
          }
          const call = calls.get(index) ?? { id: "", name: "", args: "" };
          if (typeof piece.id === "string" && piece.id) call.id = piece.id;
          if (typeof piece.function?.name === "string" && piece.function.name) call.name = piece.function.name;
          if (typeof piece.function?.arguments === "string") call.args += piece.function.arguments;
          calls.set(index, call);
        }
        if (choice.finish_reason != null) reason = stopReason(choice.finish_reason);
      }
      // Some servers close the stream after the last chunk without [DONE].
      if (reason) yield* finish();
      else yield endedEarly(config.host);
    },
  };
}
