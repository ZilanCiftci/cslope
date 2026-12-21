/**
 * Tests only: a scripted provider. It stands in for fetch, records every
 * request, and answers with a recorded stream (fixtures/*.sse, written by
 * hand from the providers' documentation), cut into small pieces at odd
 * places as a network delivers them. No request leaves the machine.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FetchLike } from "./provider";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

export const recording = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

export interface ScriptedAnswer {
  status?: number;
  /** The body, streamed in pieces of `chunk` characters. */
  body: string;
  chunk?: number;
  /** Stop after this many pieces and wait (until the request is aborted). */
  hangAfter?: number;
}

export interface RecordedRequest {
  url: string;
  init: RequestInit;
  body: unknown;
  headers: Record<string, string>;
}

export function scriptedFetch(answers: (ScriptedAnswer | Error)[]) {
  const requests: RecordedRequest[] = [];
  const queue = [...answers];
  const fetchFn: FetchLike = (url, init) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    requests.push({ url, init, headers, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
    const answer = queue.shift();
    if (!answer) return Promise.reject(new Error("The script has no answer for this request."));
    if (answer instanceof Error) return Promise.reject(answer);
    const signal = init.signal ?? undefined;
    if (signal?.aborted) return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
    const size = answer.chunk ?? 7;
    const pieces: string[] = [];
    for (let i = 0; i < answer.body.length; i += size) pieces.push(answer.body.slice(i, i + size));
    const encoder = new TextEncoder();
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (answer.hangAfter !== undefined && sent >= answer.hangAfter) {
          return new Promise<void>((resolve) => {
            const fail = () => {
              controller.error(new DOMException("The operation was aborted.", "AbortError"));
              resolve();
            };
            if (signal?.aborted) fail();
            else signal?.addEventListener("abort", fail, { once: true });
          });
        }
        const piece = pieces[sent++];
        if (piece === undefined) controller.close();
        else controller.enqueue(encoder.encode(piece));
      },
    });
    return Promise.resolve(new Response(stream, { status: answer.status ?? 200, headers: { "content-type": "text/event-stream" } }));
  };
  return { fetch: fetchFn, requests };
}
