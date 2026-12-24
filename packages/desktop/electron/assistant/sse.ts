/**
 * A reader of server-sent events (the HTML standard's text/event-stream):
 * lines of "field: value", an event ending at a blank line; "data" lines
 * are joined with "\n"; lines starting with ":" are comments. Both
 * providers stream their answers this way.
 */
export interface SseEvent {
  /** The "event" field ("" when the event has none, as in the OpenAI-compatible stream). */
  event: string;
  data: string;
}

/**
 * The longest line, and the most data of one event, that is read: far above
 * what a provider sends in one event, and a bound on what a host that never
 * ends a line can make the app hold.
 */
export const MAX_SSE_CHARS = 4_000_000;

/**
 * The most characters of one answer that are read, and the longest silence
 * within it: a host that never stops sending, or that holds the connection
 * open without sending, cannot keep the app reading. Far above a real
 * answer (a long one is some hundred thousand characters; a model that
 * thinks can be silent for a minute or two).
 */
export const MAX_ANSWER_CHARS = 32_000_000;
export const MAX_IDLE_MS = 180_000;

/** The stream went past a limit above: "length" or "idle". */
export class StreamLimitError extends Error {
  constructor(readonly limit: "length" | "idle") {
    super(limit === "length" ? "The stream is too long." : "The stream went silent.");
    this.name = "StreamLimitError";
  }
}

export interface SseLimits {
  maxChars?: number;
  idleMs?: number;
}

export async function* readSse(body: ReadableStream<Uint8Array>, limits: SseLimits = {}): AsyncGenerator<SseEvent> {
  const maxChars = limits.maxChars ?? MAX_ANSWER_CHARS;
  const idleMs = limits.idleMs ?? MAX_IDLE_MS;
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let total = 0;
  // The next piece, or a StreamLimitError when none comes within the time.
  const read = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new StreamLimitError("idle")), idleMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let held = 0;
  const takeLine = (line: string): SseEvent | null => {
    if (line === "") {
      const done = data.length ? { event, data: data.join("\n") } : null;
      event = "";
      data = [];
      held = 0;
      return done;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") {
      held += value.length;
      if (held > MAX_SSE_CHARS) throw new Error("The stream's event is too long.");
      data.push(value);
    }
    return null;
  };
  try {
    for (;;) {
      const { done, value } = await read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      total += text.length;
      if (total > maxChars) throw new StreamLimitError("length");
      buffer += text;
      // Lines end with \r\n, \n or \r; a lone \r at the end may be half of a \r\n.
      let match: RegExpExecArray | null;
      const lineEnd = /\r\n|\n|\r(?!$)/g;
      let start = 0;
      while ((match = lineEnd.exec(buffer))) {
        const out = takeLine(buffer.slice(start, match.index));
        start = match.index + match[0].length;
        if (out) yield out;
      }
      buffer = buffer.slice(start);
      if (buffer.length > MAX_SSE_CHARS) throw new Error("The stream's line is too long.");
      if (done) {
        if (buffer.endsWith("\r")) buffer = buffer.slice(0, -1);
        // A last event without its blank line still counts.
        const last = (buffer ? takeLine(buffer) : null) ?? takeLine("");
        if (last) yield last;
        return;
      }
    }
  } finally {
    // Stopped early (cancelled, or the provider's answer was complete): close the connection.
    reader.cancel().catch(() => {});
  }
}
