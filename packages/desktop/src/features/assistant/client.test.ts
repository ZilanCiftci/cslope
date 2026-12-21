import { afterEach, describe, expect, it, vi } from "vitest";
import { streamAnswer } from "./client";
import type { AssistantStreamEvent, AssistantStreamRequest } from "./protocol";

type Listener = (event: unknown, id: string, ev: AssistantStreamEvent) => void;

function fakeBridge() {
  const listeners = new Set<Listener>();
  const bridge = {
    assistantStream: vi.fn(),
    assistantCancel: vi.fn(),
    onAssistantEvent: vi.fn((fn: Listener) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }),
  };
  Object.defineProperty(window, "cslope", { value: bridge, configurable: true, writable: true });
  const emit = (id: string, ev: AssistantStreamEvent) => listeners.forEach((fn) => fn({}, id, ev));
  return { bridge, emit, listeners };
}

const REQUEST: AssistantStreamRequest = { messages: [{ role: "user", text: "Hi" }], tools: [] };

afterEach(() => {
  Reflect.deleteProperty(window, "cslope");
});

describe("streamAnswer", () => {
  it("passes on its own events until the stop, then unsubscribes", async () => {
    const { bridge, emit, listeners } = fakeBridge();
    const seen: AssistantStreamEvent[] = [];
    const done = streamAnswer(REQUEST, (ev) => seen.push(ev));
    const [{ id, request }] = bridge.assistantStream.mock.calls[0] as [{ id: string; request: unknown }];
    expect(request).toEqual(REQUEST);
    emit("another", { type: "text", text: "not mine" });
    emit(id, { type: "text", text: "F is 1.3" });
    emit(id, { type: "stop", reason: "end" });
    await expect(done).resolves.toEqual({ type: "stop", reason: "end" });
    expect(seen).toEqual([
      { type: "text", text: "F is 1.3" },
      { type: "stop", reason: "end" },
    ]);
    expect(listeners.size).toBe(0);
  });

  it("cancels in the main process when the signal aborts", async () => {
    const { bridge, emit } = fakeBridge();
    const controller = new AbortController();
    const done = streamAnswer(REQUEST, () => {}, controller.signal);
    const [{ id }] = bridge.assistantStream.mock.calls[0] as [{ id: string }];
    controller.abort();
    expect(bridge.assistantCancel).toHaveBeenCalledWith(id);
    emit(id, { type: "stop", reason: "cancelled" });
    await expect(done).resolves.toEqual({ type: "stop", reason: "cancelled" });
  });

  it("answers with an error outside the desktop app", async () => {
    await expect(streamAnswer(REQUEST, () => {})).resolves.toEqual({
      type: "error",
      message: "The assistant works in the desktop app only.",
    });
  });
});
