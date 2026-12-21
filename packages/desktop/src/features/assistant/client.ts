/**
 * The page's side of the assistant's IPC: the settings (never a key), a
 * provider's model list, the model picked in the panel,
 * and an answer streamed from the main process, which alone sends
 * requests. Only in the desktop app; in a browser there is no assistant.
 */
import type {
  AssistantModelListResult,
  AssistantSelection,
  AssistantSettingsResult,
  AssistantSettingsUpdate,
  AssistantSettingsView,
  AssistantStreamEvent,
  AssistantStreamRequest,
} from "./protocol";

/** The desktop app (the preload bridge is there); checked when asked, as tests add the bridge late. */
export const assistantAvailable = () => typeof window !== "undefined" && "cslope" in window;

export const getAssistantSettings = (): Promise<AssistantSettingsView> => window.cslope.assistantGetSettings();
export const saveAssistantSettings = (update: AssistantSettingsUpdate): Promise<AssistantSettingsResult> =>
  window.cslope.assistantSaveSettings(update);
export const removeAssistantKey = (providerId: string): Promise<AssistantSettingsView> => window.cslope.assistantRemoveKey(providerId);
export const fetchAssistantModels = (providerId: string): Promise<AssistantModelListResult> => window.cslope.assistantFetchModels(providerId);
export const selectAssistantModel = (selection: AssistantSelection): Promise<AssistantSettingsResult> =>
  window.cslope.assistantSelect(selection);

const newRequestId = () => crypto.randomUUID().replace(/-/g, "");

/**
 * Stream an answer: `onEvent` gets each event (text, tool calls, and last
 * a stop or an error), and the promise resolves with that last event.
 * Aborting `signal` cancels the answer; it then stops with "cancelled".
 */
export function streamAnswer(
  request: AssistantStreamRequest,
  onEvent: (event: AssistantStreamEvent) => void,
  signal?: AbortSignal,
): Promise<AssistantStreamEvent> {
  if (!assistantAvailable()) {
    const ev: AssistantStreamEvent = { type: "error", message: "The assistant works in the desktop app only." };
    onEvent(ev);
    return Promise.resolve(ev);
  }
  const id = newRequestId();
  return new Promise((resolve) => {
    const onAbort = () => window.cslope.assistantCancel(id);
    const off = window.cslope.onAssistantEvent((_e, eventId, ev) => {
      if (eventId !== id) return;
      onEvent(ev);
      if (ev.type === "stop" || ev.type === "error") {
        off();
        signal?.removeEventListener("abort", onAbort);
        resolve(ev);
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    window.cslope.assistantStream({ id, request });
    if (signal?.aborted) onAbort();
  });
}
