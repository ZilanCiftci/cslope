/**
 * The assistant's providers: one interface, `stream(messages, tools,
 * signal)`, over plain fetch (no SDK). The adapters (anthropic.ts,
 * openai-compatible.ts) turn the shared protocol into a provider's wire
 * format and its streamed answer back into AssistantStreamEvents.
 */
import type {
  AssistantEffort,
  AssistantMessage,
  AssistantStreamEvent,
  AssistantThinking,
  AssistantTool,
  AssistantToolCall,
} from "../../src/features/assistant/protocol";

/** fetch, or a scripted stand-in in tests. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ProviderConfig {
  /** The endpoint's base URL, without a trailing "/". */
  baseUrl: string;
  /** Its host, the only one requests may go to. */
  host: string;
  model: string;
  /** null: no key (a local server may need none). */
  key: string | null;
  /** The effort level to ask for; only set for a model whose list entry says it takes it. */
  effort?: AssistantEffort;
  /** The Anthropic API's max_tokens (DEFAULT_MAX_TOKENS when not given). */
  maxTokens?: number;
}

export interface AssistantProvider {
  /**
   * Send the conversation and stream the answer: text, complete tool calls,
   * and then one "stop" or "error". An abort of `signal` rejects with the
   * AbortError of fetch (the caller reports the cancel).
   */
  stream(
    messages: AssistantMessage[],
    tools: AssistantTool[],
    signal: AbortSignal,
    system?: string,
  ): AsyncGenerator<AssistantStreamEvent>;
}

/**
 * fetch limited to one host: any other URL is refused before a request
 * leaves. Redirects are refused too (a redirect would carry the key's
 * header to wherever it points).
 */
export function hostGuardedFetch(fetchFn: FetchLike, host: string): FetchLike {
  return (url, init) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return Promise.reject(new Error("Invalid request address."));
    }
    if (target.host !== host) return Promise.reject(new Error(`Requests may go only to ${host}.`));
    return fetchFn(url, { ...init, redirect: "error" });
  };
}

export function isAbort(err: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (err instanceof Error && err.name === "AbortError");
}

/**
 * The text of a response's body, read up to `maxBytes`; null when it is
 * longer (the rest is not read) or cannot be read. A host cannot make the
 * app hold more than that of an error answer or a list of models.
 */
export async function readBodyText(response: Response, maxBytes: number): Promise<string | null> {
  const reader = (response.body as ReadableStream<Uint8Array> | null)?.getReader();
  if (!reader) return response.text().then((t) => (t.length > maxBytes ? null : t), () => null);
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      const value: Uint8Array = chunk.value;
      bytes += value.byteLength;
      if (bytes > maxBytes) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    reader.cancel().catch(() => {});
  }
}
/** An error answer is a sentence or two of JSON. */
const MAX_ERROR_BODY_BYTES = 64_000;

/** The provider's own message in an error body ({"error": {"message": …}}), shortened; "" if none. */
function bodyMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
    const msg =
      typeof parsed.error === "object" && typeof parsed.error?.message === "string"
        ? parsed.error.message
        : typeof parsed.error === "string"
          ? parsed.error
          : typeof parsed.message === "string"
            ? parsed.message
            : "";
    const oneLine = msg.replace(/\s+/g, " ").trim().replace(/\.$/, "");
    return oneLine.length > 160 ? `${oneLine.slice(0, 159)}…` : oneLine;
  } catch {
    return "";
  }
}

/** One sentence for an HTTP error answer, saying what to do. */
export async function httpErrorMessage(response: Response, host: string): Promise<string> {
  const status = response.status;
  // The body of these is not read: let the connection go.
  if (status === 401 || status === 403 || status === 404 || status === 429 || status >= 500) {
    await response.body?.cancel().catch(() => undefined);
  }
  if (status === 401 || status === 403) return `${host} did not accept the key. Check the key in the assistant settings.`;
  if (status === 404) return `${host} has no such endpoint or model. Check the base URL and the model name.`;
  if (status === 429) return `${host} is limiting requests. Wait a moment and try again.`;
  if (status >= 500) return `${host} could not answer (HTTP ${status}). Try again later.`;
  const detail = bodyMessage((await readBodyText(response, MAX_ERROR_BODY_BYTES)) ?? "");
  return `${host} refused the request (HTTP ${status}${detail ? `: ${detail}` : ""}). Check the model name and the settings.`;
}

/**
 * POST a JSON body and return the streaming response, or an error event
 * when the host cannot be reached or answers with an error. An abort
 * rethrows.
 */
export async function postForStream(
  fetchFn: FetchLike,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  host: string,
  signal: AbortSignal,
): Promise<{ response: Response } | { error: AssistantStreamEvent }> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", ...headers },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (isAbort(err, signal)) throw err;
    return { error: { type: "error", message: `Could not reach ${host}. Check the address and the network connection.` } };
  }
  if (!response.ok) return { error: { type: "error", message: await httpErrorMessage(response, host) } };
  if (!response.body) return { error: { type: "error", message: `${host} sent an empty answer. Try again.` } };
  return { response };
}

/** The input of a tool call from its streamed JSON text ("" is no input). */
export function parseToolInput(json: string): { ok: true; input: unknown } | { ok: false } {
  if (json.trim() === "") return { ok: true, input: {} };
  try {
    return { ok: true, input: JSON.parse(json) as unknown };
  } catch {
    return { ok: false };
  }
}

export const endedEarly = (host: string): AssistantStreamEvent => ({
  type: "error",
  message: `The connection to ${host} ended before the answer was complete. Try again.`,
});

export const unreadable = (host: string): AssistantStreamEvent => ({
  type: "error",
  message: `${host} sent an answer cSlope could not read. Check that the endpoint and the model are right.`,
});

/** A block of an assistant message, in its place among the others. */
export type AssistantPart =
  | { type: "thinking"; block: AssistantThinking }
  | { type: "text"; text: string }
  | { type: "call"; call: AssistantToolCall };

/**
 * The blocks of an assistant message in the order they came (its `order`,
 * issue #267); without one: thinking, then the text, then the calls. null
 * when the order does not name every thinking block, every call and every
 * character of the text exactly once.
 */
export function assistantParts(m: Extract<AssistantMessage, { role: "assistant" }>): AssistantPart[] | null {
  const thinking = m.thinking ?? [];
  if (!m.order) {
    return [
      ...thinking.map((block): AssistantPart => ({ type: "thinking", block })),
      ...(m.text ? [{ type: "text" as const, text: m.text }] : []),
      ...m.toolCalls.map((call): AssistantPart => ({ type: "call", call })),
    ];
  }
  const parts: AssistantPart[] = [];
  let thought = 0;
  let called = 0;
  let at = 0;
  for (const entry of m.order) {
    if (entry === "thinking") {
      if (thought >= thinking.length) return null;
      parts.push({ type: "thinking", block: thinking[thought++] });
    } else if (entry === "call") {
      if (called >= m.toolCalls.length) return null;
      parts.push({ type: "call", call: m.toolCalls[called++] });
    } else {
      const n: unknown = entry?.text;
      if (typeof n !== "number" || !Number.isInteger(n) || n <= 0 || at + n > m.text.length) return null;
      parts.push({ type: "text", text: m.text.slice(at, at + n) });
      at += n;
    }
  }
  return thought === thinking.length && called === m.toolCalls.length && at === m.text.length ? parts : null;
}
