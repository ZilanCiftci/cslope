/**
 * How the evaluation reaches a model: the app's own provider adapters
 * (electron/assistant) behind the conversation's transport, as the main
 * process drives them (ipc.ts): the request checked by `parseStreamRequest`,
 * fetch limited to the one host, the stream passed on event by event.
 *
 * Two fetches go under the adapters: the network (only with a provider the
 * user gave at run time, config.ts) or a scripted provider that answers in
 * the provider's wire format from a task's reference solution, so the unit
 * tests cover the same path without a network. A meter reads the token
 * counts from the streamed answers on the way.
 */
import { anthropicProvider } from "../../electron/assistant/anthropic";
import { openAiCompatibleProvider } from "../../electron/assistant/openai-compatible";
import { hostGuardedFetch, isAbort, type FetchLike, type ProviderConfig } from "../../electron/assistant/provider";
import { readSse } from "../../electron/assistant/sse";
import { parseStreamRequest } from "../../electron/assistant/validate";
import type { AssistantTransport } from "../../src/features/assistant/conversation";
import type {
  AssistantProviderKind,
  AssistantSettingsView,
  AssistantStreamEvent,
  AssistantToolCall,
} from "../../src/features/assistant/protocol";
import type { ScriptedReply } from "./tasks";

// ── Token meter ────────────────────────────────────────────────

/** Requests sent and tokens counted (as the provider reported them; 0 when it reports none). */
export class UsageMeter {
  requests = 0;
  inputTokens = 0;
  outputTokens = 0;
  /** Whether any answer carried token counts. */
  reported = false;
  private readonly pending: Promise<void>[] = [];

  track(reading: Promise<void>): void {
    this.pending.push(reading.catch(() => undefined));
  }

  /** Waits for the answers still being read. */
  async settle(): Promise<void> {
    await Promise.all(this.pending.splice(0));
  }

  add(input: number | undefined, output: number | undefined): void {
    if (typeof input === "number") {
      this.inputTokens += input;
      this.reported = true;
    }
    if (typeof output === "number") {
      this.outputTokens += output;
      this.reported = true;
    }
  }
}

interface UsageData {
  type?: string;
  message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
  usage?: { output_tokens?: number; prompt_tokens?: number; completion_tokens?: number } | null;
}

/** Reads the token counts of one streamed answer (both providers' forms). */
async function readUsage(body: ReadableStream<Uint8Array>, meter: UsageMeter): Promise<void> {
  for await (const sse of readSse(body)) {
    if (sse.data.trim() === "[DONE]") continue;
    let data: UsageData;
    try {
      data = JSON.parse(sse.data) as UsageData;
    } catch {
      continue;
    }
    const type = data.type ?? sse.event;
    if (type === "message_start" && data.message?.usage) {
      const u = data.message.usage;
      meter.add((u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), undefined);
    } else if (type === "message_delta" && data.usage) meter.add(undefined, data.usage.output_tokens);
    else if (data.usage && (data.usage.prompt_tokens !== undefined || data.usage.completion_tokens !== undefined)) {
      meter.add(data.usage.prompt_tokens, data.usage.completion_tokens);
    }
  }
}

/**
 * fetch with the meter: counts each request and reads the token counts
 * from a copy of the answer. For an OpenAI-compatible endpoint it asks for
 * the counts (`stream_options.include_usage`, which the app does not send)
 * unless `askForUsage` is off.
 */
export function meteredFetch(inner: FetchLike, meter: UsageMeter, askForUsage = true): FetchLike {
  return async (url, init) => {
    let body = init.body;
    if (askForUsage && url.endsWith("/chat/completions") && typeof body === "string") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      body = JSON.stringify({ ...parsed, stream_options: { include_usage: true } });
    }
    meter.requests++;
    const response = await inner(url, { ...init, body });
    if (!response.ok || !response.body) return response;
    const [forAdapter, forMeter] = response.body.tee();
    meter.track(readUsage(forMeter, meter));
    return new Response(forAdapter, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

// ── The transport ──────────────────────────────────────────────

export interface EvalEndpoint {
  provider: AssistantProviderKind;
  config: ProviderConfig;
  /** The basic tool set for small models (File › Assistant settings › Basic tool set). */
  basicTools?: boolean;
}

/** What the conversation reads as the settings: this provider, with the consent given for its host. */
export function settingsView(endpoint: EvalEndpoint): AssistantSettingsView {
  const effort = endpoint.config.effort ?? null;
  return {
    providers: [
      {
        id: "eval",
        kind: endpoint.provider,
        name: endpoint.provider === "anthropic" ? "Anthropic" : "OpenAI-compatible",
        baseUrl: endpoint.provider === "anthropic" ? "" : endpoint.config.baseUrl,
        host: endpoint.config.host,
        hasKey: !!endpoint.config.key,
        consentHost: endpoint.config.host,
        models: [{ id: endpoint.config.model, name: endpoint.config.model, efforts: effort ? [effort] : [], effort }],
      },
    ],
    activeProviderId: "eval",
    provider: endpoint.provider,
    baseUrl: endpoint.provider === "anthropic" ? "" : endpoint.config.baseUrl,
    model: endpoint.config.model,
    host: endpoint.config.host,
    hasKey: !!endpoint.config.key,
    keyStorage: "session",
    consentHost: endpoint.config.host,
    sendProjectInfo: false,
    sendSheetImage: false,
    basicTools: !!endpoint.basicTools,
  };
}

export interface TransportLog {
  /** The tool calls the model made, in order. */
  toolCalls: AssistantToolCall[];
}

/** The conversation's transport over a provider adapter, as the main process runs it. */
export function evalTransport(endpoint: EvalEndpoint, fetchFn: FetchLike, log: TransportLog): AssistantTransport {
  const guarded = hostGuardedFetch(fetchFn, endpoint.config.host);
  const provider = endpoint.provider === "anthropic" ? anthropicProvider(endpoint.config, guarded) : openAiCompatibleProvider(endpoint.config, guarded);
  return {
    getSettings: () => Promise.resolve(settingsView(endpoint)),
    stream: async (rawRequest, onEvent, signal) => {
      const finish = (ev: AssistantStreamEvent) => {
        onEvent(ev);
        return ev;
      };
      // The same check as the main process: only the protocol's shapes are sent.
      const request = parseStreamRequest(JSON.parse(JSON.stringify(rawRequest)));
      if (!request) return finish({ type: "error", message: "The assistant's request was not valid, so nothing was sent." });
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      try {
        for await (const ev of provider.stream(request.messages, request.tools, controller.signal, request.system)) {
          if (controller.signal.aborted) break;
          if (ev.type === "tool_call") log.toolCalls.push(ev.call);
          if (ev.type === "stop" || ev.type === "error") return finish(ev);
          onEvent(ev);
        }
        return finish(controller.signal.aborted ? { type: "stop", reason: "cancelled" } : { type: "error", message: "The answer ended without a reason. Try again." });
      } catch (err) {
        if (isAbort(err, controller.signal)) return finish({ type: "stop", reason: "cancelled" });
        return finish({ type: "error", message: `The assistant stopped unexpectedly: ${err instanceof Error ? err.message : String(err)}` });
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    },
  };
}

// ── The scripted provider ──────────────────────────────────────

/** Where in the conversation a request is: the user's message (0-based) and the round of tool calls since it. */
export interface ScriptPosition {
  prompt: number;
  round: number;
}

/** A scripted model: the answer to a request at a position. */
export type Script = (position: ScriptPosition) => ScriptedReply;

/** Tokens the scripted provider reports: the request's and the answer's characters / 4. */
const tokens = (text: string) => Math.ceil(text.length / 4);

interface WireBody {
  messages?: { role?: string; content?: unknown }[];
}

/** The position of a request from its wire body (both providers' forms). */
export function scriptPosition(body: WireBody): ScriptPosition {
  const messages = body.messages ?? [];
  // A user's own message: text (OpenAI-compatible), or an Anthropic user
  // message with a text block that is not only tool results.
  const isPrompt = (m: { role?: string; content?: unknown }) =>
    m.role === "user" &&
    (typeof m.content === "string" || (Array.isArray(m.content) && m.content.some((b: { type?: string }) => b.type === "text")));
  const prompts = messages.map((m, i) => (isPrompt(m) ? i : -1)).filter((i) => i >= 0);
  const last = prompts[prompts.length - 1] ?? 0;
  const round = messages.slice(last + 1).filter((m) => m.role === "assistant").length;
  return { prompt: Math.max(0, prompts.length - 1), round };
}

function anthropicStream(reply: ScriptedReply, inputTokens: number, callId: (i: number) => string): string {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const calls = reply.calls ?? [];
  let out = ev("message_start", { message: { usage: { input_tokens: inputTokens, output_tokens: 1 } } });
  let index = 0;
  if (reply.text) {
    out += ev("content_block_start", { index, content_block: { type: "text", text: "" } });
    out += ev("content_block_delta", { index, delta: { type: "text_delta", text: reply.text } });
    out += ev("content_block_stop", { index });
    index++;
  }
  calls.forEach((c, i) => {
    out += ev("content_block_start", { index, content_block: { type: "tool_use", id: callId(i), name: c.name, input: {} } });
    out += ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(c.input) } });
    out += ev("content_block_stop", { index });
    index++;
  });
  const output = tokens((reply.text ?? "") + JSON.stringify(calls));
  out += ev("message_delta", { delta: { stop_reason: calls.length ? "tool_use" : "end_turn" }, usage: { output_tokens: output } });
  out += ev("message_stop", {});
  return out;
}

function chatStream(reply: ScriptedReply, inputTokens: number, callId: (i: number) => string, withUsage: boolean): string {
  const data = (obj: object) => `data: ${JSON.stringify(obj)}\n\n`;
  const calls = reply.calls ?? [];
  let out = "";
  if (reply.text) out += data({ choices: [{ index: 0, delta: { role: "assistant", content: reply.text } }] });
  calls.forEach((c, i) => {
    out += data({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: callId(i), type: "function", function: { name: c.name, arguments: JSON.stringify(c.input) } }] } }] });
  });
  out += data({ choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] });
  if (withUsage) out += data({ choices: [], usage: { prompt_tokens: inputTokens, completion_tokens: tokens((reply.text ?? "") + JSON.stringify(calls)) } });
  return out + "data: [DONE]\n\n";
}

/**
 * fetch for a scripted model: answers each request in the provider's wire
 * format, streamed in small pieces. No request leaves the process.
 */
export function scriptedProviderFetch(provider: AssistantProviderKind, script: Script): FetchLike {
  let calls = 0;
  return (_url, init) => {
    if (init.signal?.aborted) return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
    const text = typeof init.body === "string" ? init.body : "{}";
    const body = JSON.parse(text) as WireBody & { stream_options?: { include_usage?: boolean } };
    let reply: ScriptedReply;
    try {
      reply = script(scriptPosition(body));
    } catch (err) {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }), { status: 400 }));
    }
    const base = calls;
    calls += (reply.calls ?? []).length;
    const callId = (i: number) => `call_${base + i + 1}`;
    const sse =
      provider === "anthropic"
        ? anthropicStream(reply, tokens(text), callId)
        : chatStream(reply, tokens(text), callId, body.stream_options?.include_usage === true);
    const encoder = new TextEncoder();
    const pieces: string[] = [];
    for (let i = 0; i < sse.length; i += 97) pieces.push(sse.slice(i, i + 97));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const piece = pieces.shift();
        if (piece === undefined) controller.close();
        else controller.enqueue(encoder.encode(piece));
      },
    });
    return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
  };
}
