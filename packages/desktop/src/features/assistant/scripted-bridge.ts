/**
 * Tests only: the preload bridge of the assistant with a scripted provider
 * behind it. Each request is answered with the next scripted answer, a list
 * of the stream events the main process sends (electron/assistant turns the
 * providers' streams into these), delivered one by one as a network would.
 * An answer can hang until it is cancelled, as a slow answer does. Nothing
 * leaves the test.
 */
import { vi } from "vitest";
import type { AssistantSettingsView, AssistantStreamEvent, AssistantStreamRequest, AssistantToolCall } from "./protocol";

export interface ScriptedAnswer {
  events: AssistantStreamEvent[];
  /** After the events, wait until the request is cancelled, then stop with "cancelled". */
  hang?: boolean;
}

/** An answer: some text, then the tool calls (stop "tool_calls"), or the end of the answer. */
export function answer(text: string, calls: AssistantToolCall[] = []): ScriptedAnswer {
  const events: AssistantStreamEvent[] = [];
  // In pieces, as it streams.
  for (let i = 0; i < text.length; i += 6) events.push({ type: "text", text: text.slice(i, i + 6) });
  for (const call of calls) events.push({ type: "tool_call", call });
  events.push({ type: "stop", reason: calls.length > 0 ? "tool_calls" : "end" });
  return { events };
}

export const READY_SETTINGS: AssistantSettingsView = {
  providers: [
    {
      id: "p1",
      kind: "anthropic",
      name: "Anthropic",
      baseUrl: "",
      host: "api.anthropic.com",
      hasKey: true,
      consentHost: "api.anthropic.com",
      models: [{ id: "fixture-model", name: "Fixture model", efforts: [], effort: null }],
    },
  ],
  activeProviderId: "p1",
  provider: "anthropic",
  baseUrl: "",
  model: "fixture-model",
  host: "api.anthropic.com",
  hasKey: true,
  keyStorage: "encrypted",
  consentHost: "api.anthropic.com",
  sendProjectInfo: false,
  sendSheetImage: false,
  basicTools: false,
};

type Listener = (event: unknown, id: string, ev: AssistantStreamEvent) => void;

export function installScriptedBridge(script: ScriptedAnswer[], settings: AssistantSettingsView = READY_SETTINGS) {
  const queue = [...script];
  const listeners = new Set<Listener>();
  const requests: AssistantStreamRequest[] = [];
  const cancelled = new Set<string>();
  const waiters = new Map<string, () => void>();
  const emit = (id: string, ev: AssistantStreamEvent) => listeners.forEach((fn) => fn({}, id, ev));
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));

  const play = async (id: string, next: ScriptedAnswer | undefined) => {
    if (!next) {
      emit(id, { type: "error", message: "The script has no answer for this request." });
      return;
    }
    for (const ev of next.events) {
      await tick();
      if (cancelled.has(id)) {
        emit(id, { type: "stop", reason: "cancelled" });
        return;
      }
      emit(id, ev);
    }
    if (next.hang) {
      if (!cancelled.has(id)) await new Promise<void>((r) => waiters.set(id, r));
      emit(id, { type: "stop", reason: "cancelled" });
    }
  };

  const bridge = {
    settings,
    assistantGetSettings: vi.fn(() => Promise.resolve(bridge.settings)),
    assistantSaveSettings: vi.fn(),
    assistantRemoveKey: vi.fn(),
    assistantFetchModels: vi.fn(),
    assistantSelect: vi.fn(),
    assistantStream: vi.fn(({ id, request }: { id: string; request: AssistantStreamRequest }) => {
      // A copy, as IPC sends one.
      requests.push(JSON.parse(JSON.stringify(request)) as AssistantStreamRequest);
      void play(id, queue.shift());
    }),
    assistantCancel: vi.fn((id: string) => {
      cancelled.add(id);
      waiters.get(id)?.();
    }),
    onAssistantEvent: vi.fn((fn: Listener) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }),
  };
  Object.defineProperty(window, "cslope", { value: bridge, configurable: true, writable: true });
  return { bridge, requests, remaining: () => queue.length };
}

export function removeScriptedBridge(): void {
  Reflect.deleteProperty(window, "cslope");
}
