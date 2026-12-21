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

export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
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
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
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
