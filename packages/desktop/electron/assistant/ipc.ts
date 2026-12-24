/**
 * The assistant's IPC in the main process. The page (main window only)
 * can read the settings without the keys, save them, remove a provider's
 * key, fetch a provider's model list, pick the active model and its
 * effort, and ask for an answer to be streamed, which it can cancel.
 * Every request goes to the provider's own host only, and only with a
 * consent that names that host (settings.ts, requestConfig and listConfig).
 *
 *   assistant:getSettings   invoke  → AssistantSettingsView
 *   assistant:saveSettings  invoke  (AssistantSettingsUpdate) → AssistantSettingsResult
 *   assistant:removeKey     invoke  (providerId) → AssistantSettingsView
 *   assistant:fetchModels   invoke  (providerId) → AssistantModelListResult
 *   assistant:select        invoke  (AssistantSelection) → AssistantSettingsResult
 *   assistant:stream        send    ({ id, request: AssistantStreamRequest })
 *   assistant:cancel        send    (id)
 *   assistant:event         to the page (id, AssistantStreamEvent); the last one of an id is "stop" or "error"
 */
import type { AssistantModelListResult, AssistantStreamEvent } from "../../src/features/assistant/protocol";
import { anthropicProvider } from "./anthropic";
import { fetchModelList } from "./models";
import { openAiCompatibleProvider } from "./openai-compatible";
import { StreamLimitError } from "./sse";
import { endedEarly, hostGuardedFetch, isAbort, type FetchLike } from "./provider";
import { AssistantSettingsStore, type SafeStorageLike } from "./settings";
import { parseStreamRequest } from "./validate";

export const ASSISTANT_EVENT = "assistant:event";

/** The parts of Electron used here (ipcMain, a WebContents), so tests can pass fakes. */
interface Sender {
  send(channel: string, ...args: unknown[]): void;
  isDestroyed(): boolean;
  once?(event: "destroyed", listener: () => void): unknown;
  removeListener?(event: "destroyed", listener: () => void): unknown;
}
type Handler = (event: { sender: Sender }, ...args: unknown[]) => unknown;
interface IpcMainLike {
  on(channel: string, listener: Handler): unknown;
  handle(channel: string, listener: Handler): unknown;
}

export interface AssistantIpcDeps {
  ipcMain: IpcMainLike;
  /** Only the main window may use the assistant. */
  isAllowedSender: (sender: unknown) => boolean;
  userDataDir: () => string;
  safeStorage: () => SafeStorageLike;
  /** The app passes Electron's net.fetch (the system's proxy and certificates); Node's fetch by default; a scripted provider in tests. */
  fetch?: FetchLike;
  platform?: NodeJS.Platform;
}

const isRequestId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);

export function registerAssistantIpc(deps: AssistantIpcDeps) {
  const store = new AssistantSettingsStore(deps.userDataDir, deps.safeStorage, deps.platform);
  const fetchFn: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const running = new Map<string, AbortController>();

  deps.ipcMain.handle("assistant:getSettings", (event) => (deps.isAllowedSender(event.sender) ? store.view() : null));
  deps.ipcMain.handle("assistant:saveSettings", (event, update) =>
    deps.isAllowedSender(event.sender) ? store.save(update) : null,
  );
  deps.ipcMain.handle("assistant:removeKey", (event, providerId) =>
    deps.isAllowedSender(event.sender) ? store.removeKey(providerId) : null,
  );
  deps.ipcMain.handle("assistant:select", (event, selection) =>
    deps.isAllowedSender(event.sender) ? store.select(selection) : null,
  );
  deps.ipcMain.handle("assistant:fetchModels", async (event, providerId): Promise<AssistantModelListResult | null> => {
    if (!deps.isAllowedSender(event.sender)) return null;
    const ready = store.listConfig(providerId);
    if (!ready.ok) return ready;
    const listed = await fetchModelList(ready.kind, ready.config, hostGuardedFetch(fetchFn, ready.config.host));
    if (!listed.ok) return listed;
    store.rememberModels(providerId as string, ready.config.host, listed.models);
    return { ok: true, models: listed.models.map((m) => ({ id: m.id, name: m.name, efforts: m.efforts })) };
  });

  deps.ipcMain.on("assistant:cancel", (event, id) => {
    if (!deps.isAllowedSender(event.sender) || !isRequestId(id)) return;
    running.get(id)?.abort();
  });

  deps.ipcMain.on("assistant:stream", (event, start) => {
    const sender = event.sender;
    const { id, request: rawRequest } = (start && typeof start === "object" ? start : {}) as { id?: unknown; request?: unknown };
    if (!deps.isAllowedSender(sender) || !isRequestId(id) || running.has(id)) return;
    const emit = (ev: AssistantStreamEvent) => {
      if (!sender.isDestroyed()) sender.send(ASSISTANT_EVENT, id, ev);
    };
    const request = parseStreamRequest(rawRequest);
    if (!request) {
      emit({ type: "error", message: "The assistant's request was not valid, so nothing was sent." });
      return;
    }
    const ready = store.requestConfig();
    if (!ready.ok) {
      emit({ type: "error", message: ready.error });
      return;
    }
    // An image goes only where the user turned on sending the sheet as an image.
    if (!ready.sendSheetImage && request.messages.some((m) => m.role === "tool" && m.results.some((r) => r.images?.length))) {
      emit({ type: "error", message: "Sending the sheet as an image is off in the assistant settings, so nothing was sent." });
      return;
    }
    const controller = new AbortController();
    running.set(id, controller);
    const onDestroyed = () => controller.abort();
    sender.once?.("destroyed", onDestroyed);
    const guarded = hostGuardedFetch(fetchFn, ready.config.host);
    const provider =
      ready.provider === "anthropic" ? anthropicProvider(ready.config, guarded) : openAiCompatibleProvider(ready.config, guarded);
    void (async () => {
      let ended = false;
      try {
        for await (const ev of provider.stream(request.messages, request.tools, controller.signal, request.system)) {
          if (controller.signal.aborted) break;
          emit(ev);
          if (ev.type === "stop" || ev.type === "error") {
            ended = true;
            break;
          }
        }
        if (!ended && controller.signal.aborted) emit({ type: "stop", reason: "cancelled" });
        else if (!ended) emit({ type: "error", message: "The answer ended without a reason. Try again." });
      } catch (err) {
        if (isAbort(err, controller.signal)) emit({ type: "stop", reason: "cancelled" });
        else if (err instanceof StreamLimitError)
          emit({
            type: "error",
            message:
              err.limit === "idle"
                ? `${ready.config.host} stopped sending before the answer was complete. Try again.`
                : `The answer from ${ready.config.host} was too long to read, so it was stopped. Ask in smaller steps.`,
          });
        // A connection lost mid-answer makes the reader throw: a TypeError from Node's fetch, a net:: error from Electron's.
        else if (err instanceof TypeError || (err instanceof Error && err.message.startsWith("net::"))) emit(endedEarly(ready.config.host));
        else emit({ type: "error", message: "The assistant stopped unexpectedly. Try again." });
      } finally {
        running.delete(id);
        if (!sender.isDestroyed()) sender.removeListener?.("destroyed", onDestroyed);
      }
    })();
  });

  return { store, running };
}
