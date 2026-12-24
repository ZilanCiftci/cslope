// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AssistantProviderUpdate,
  AssistantSettingsResult,
  AssistantSettingsUpdate,
  AssistantStreamEvent,
  AssistantStreamRequest,
} from "../../src/features/assistant/protocol";
import { MAX_IDLE_MS } from "./sse";
import { consentText } from "../../src/features/assistant/consent";
import { ASSISTANT_EVENT, registerAssistantIpc } from "./ipc";
import { INTERLEAVED_EVENTS, INTERLEAVED_MESSAGE, INTERLEAVED_THINKING } from "../../src/features/assistant/interleaved-answer";
import { recording, scriptedFetch, type ScriptedAnswer } from "./scripted-provider";
import { DEFAULT_MAX_TOKENS, KEYS_FILE, LEGACY_KEY_FILE, SETTINGS_FILE, THINKING_MAX_TOKENS, type SafeStorageLike } from "./settings";

const KEY_FILE = KEYS_FILE;

/* eslint-disable @typescript-eslint/no-explicit-any */

const KEY = "sk-test-0123456789-not-a-real-key";

/** A stand-in for Electron's safeStorage: reversible, and the plain text never appears in its output. */
function fakeSafeStorage(available = true, backend = "gnome_libsecret"): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (s: string) => Buffer.from(`enc:${Buffer.from(s).toString("base64").split("").reverse().join("")}`),
    decryptString: (b: Buffer) => Buffer.from(b.toString().slice(4).split("").reverse().join(""), "base64").toString(),
  };
}

class FakeSender {
  sent: [string, ...unknown[]][] = [];
  destroyed = false;
  private onDestroyed: (() => void)[] = [];
  send(channel: string, ...args: unknown[]) {
    this.sent.push([channel, ...args]);
  }
  isDestroyed() {
    return this.destroyed;
  }
  once(_event: "destroyed", fn: () => void) {
    this.onDestroyed.push(fn);
  }
  removeListener(_event: "destroyed", fn: () => void) {
    this.onDestroyed = this.onDestroyed.filter((f) => f !== fn);
  }
  get destroyedListeners() {
    return this.onDestroyed.length;
  }
  destroy() {
    this.destroyed = true;
    this.onDestroyed.forEach((fn) => fn());
  }
  events(id: string): AssistantStreamEvent[] {
    return this.sent.filter(([ch, eventId]) => ch === ASSISTANT_EVENT && eventId === id).map(([, , ev]) => ev as AssistantStreamEvent);
  }
}

let dir: string;
let page: FakeSender;
let handlers: { on: Map<string, any>; handle: Map<string, any> };

function setup(answers: (ScriptedAnswer | Error)[] = [], safe = fakeSafeStorage(), platform: NodeJS.Platform = "linux") {
  handlers = { on: new Map(), handle: new Map() };
  page = new FakeSender();
  const script = scriptedFetch(answers);
  const ipc = registerAssistantIpc({
    ipcMain: {
      on: (ch, fn) => handlers.on.set(ch, fn),
      handle: (ch, fn) => handlers.handle.set(ch, fn),
    },
    isAllowedSender: (s) => s === page,
    userDataDir: () => dir,
    safeStorage: () => safe,
    fetch: script.fetch,
    platform,
  });
  return { script, safe, ipc };
}

const invoke = (channel: string, ...args: unknown[]) => handlers.handle.get(channel)({ sender: page }, ...args);
const send = (channel: string, ...args: unknown[]) => handlers.on.get(channel)({ sender: page }, ...args);

const REQUEST: AssistantStreamRequest = {
  messages: [{ role: "user", text: "What is F?" }],
  tools: [{ name: "run_analysis", description: "Run the analysis.", inputSchema: { type: "object", properties: {} } }],
};

/** One provider of an update; `id` null: a new one. */
const providerUpdate = (over: Partial<AssistantProviderUpdate> = {}): AssistantProviderUpdate => ({
  id: null,
  kind: "anthropic",
  name: "Anthropic",
  baseUrl: "",
  key: KEY,
  models: ["fixture-model"],
  ...over,
});

/**
 * Settings with one provider, as the settings screen saves them: the
 * provider of the last save keeps its id (so its key stays with it).
 */
let lastId: string | null = null;
const anthropic = (
  over: Partial<AssistantProviderUpdate> & { consentHost?: string | null } = {},
  rest: Partial<AssistantSettingsUpdate> = {},
): AssistantSettingsUpdate => {
  const { consentHost = "api.anthropic.com", ...p } = over;
  return {
    providers: [providerUpdate({ id: lastId, ...p })],
    consentHosts: consentHost ? [consentHost] : [],
    sendProjectInfo: false,
    sendSheetImage: false,
    basicTools: false,
    ...rest,
  };
};
async function saveOne(update: AssistantSettingsUpdate): Promise<AssistantSettingsResult> {
  const result = (await invoke("assistant:saveSettings", update)) as AssistantSettingsResult;
  if (result?.ok) lastId = result.settings.providers[0]?.id ?? null;
  return result;
}

/** Wait until the stream of `id` has ended (its stop or error event). */
async function ended(id: string) {
  await vi.waitFor(() => {
    const last = page.events(id).at(-1);
    if (!last || (last.type !== "stop" && last.type !== "error")) throw new Error("not ended");
  });
  return page.events(id);
}

beforeEach(() => {
  lastId = null;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cslope-assistant-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("no request without a provider and a consent naming its host", () => {
  it("refuses with no provider set up, and sends nothing", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    send("assistant:stream", { id: "a1", request: REQUEST });
    expect(await ended("a1")).toEqual([{ type: "error", message: "Set up a provider in the assistant settings first." }]);
    expect(script.requests).toEqual([]);
  });

  it("refuses with a provider but no consent, and sends nothing", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    expect((await saveOne(anthropic({ consentHost: null }))).ok).toBe(true);
    send("assistant:stream", { id: "a2", request: REQUEST });
    expect(await ended("a2")).toEqual([
      { type: "error", message: "Allow sending to api.anthropic.com in the assistant settings first." },
    ]);
    expect(script.requests).toEqual([]);
  });

  it("does not record a consent that names another host", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    const result = await saveOne(anthropic({ consentHost: "elsewhere.example" }));
    expect(result.settings.consentHost).toBeNull();
    expect(result.settings.providers[0].consentHost).toBeNull();
    send("assistant:stream", { id: "a3", request: REQUEST });
    expect((await ended("a3"))[0].type).toBe("error");
    expect(script.requests).toEqual([]);
  });

  it("needs a new consent when the host changes", async () => {
    const { script } = setup([{ body: recording("openai-text.sse") }]);
    await saveOne(anthropic());
    // The page keeps the old consent host; it does not name the new host.
    const moved = await saveOne({
      ...anthropic({ kind: "openai-compatible", baseUrl: "http://localhost:11434/v1", key: undefined, consentHost: "api.anthropic.com" }),
    });
    expect(moved.settings).toMatchObject({ host: "localhost:11434", consentHost: null, hasKey: false });
    send("assistant:stream", { id: "a4", request: REQUEST });
    expect(await ended("a4")).toEqual([
      { type: "error", message: "Allow sending to localhost:11434 in the assistant settings first." },
    ]);
    expect(script.requests).toEqual([]);
  });

  it("refuses Anthropic without a key, and a request that is not in the protocol's shape", async () => {
    const { script } = setup();
    await saveOne(anthropic({ key: undefined }));
    send("assistant:stream", { id: "a5", request: REQUEST });
    expect(await ended("a5")).toEqual([
      { type: "error", message: "Enter a key for api.anthropic.com in the assistant settings first." },
    ]);
    send("assistant:stream", { id: "a6", request: { messages: [{ role: "system", text: "x" }], tools: [] } });
    expect(await ended("a6")).toEqual([{ type: "error", message: "The assistant's request was not valid, so nothing was sent." }]);
    expect(script.requests).toEqual([]);
  });

  it("ignores every other window", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    await saveOne(anthropic());
    const stranger = new FakeSender();
    handlers.on.get("assistant:stream")({ sender: stranger }, { id: "s1", request: REQUEST });
    expect(await handlers.handle.get("assistant:getSettings")({ sender: stranger })).toBeNull();
    expect(await handlers.handle.get("assistant:saveSettings")({ sender: stranger }, anthropic({ key: "x" }))).toBeNull();
    expect(await handlers.handle.get("assistant:fetchModels")({ sender: stranger }, lastId)).toBeNull();
    expect(await handlers.handle.get("assistant:select")({ sender: stranger }, { providerId: lastId, model: "fixture-model" })).toBeNull();
    expect(stranger.sent).toEqual([]);
    expect(script.requests).toEqual([]);
  });
});

describe("the sheet image", () => {
  const withImage = (data = "iVBORw0KGgo="): AssistantStreamRequest => ({
    messages: [
      { role: "user", text: "Look at the sheet." },
      { role: "assistant", text: "", toolCalls: [{ id: "t1", name: "get_sheet_image", input: {} }] },
      { role: "tool", results: [{ id: "t1", content: "{}", images: [{ mediaType: "image/png", data }] }] },
    ],
    tools: REQUEST.tools,
  });

  it("is refused, and nothing sent, while sending the sheet as an image is off", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    await saveOne(anthropic());
    send("assistant:stream", { id: "i1", request: withImage() });
    expect(await ended("i1")).toEqual([
      { type: "error", message: "Sending the sheet as an image is off in the assistant settings, so nothing was sent." },
    ]);
    expect(script.requests).toEqual([]);
  });

  it("is sent as an image block when the user turned it on", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    await saveOne(anthropic({}, { sendSheetImage: true }));
    send("assistant:stream", { id: "i2", request: withImage() });
    expect((await ended("i2")).at(-1)).toEqual({ type: "stop", reason: "end" });
    expect(JSON.stringify(script.requests[0].body)).toContain('"type":"image"');
  });

  it("must be a PNG in base64", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    await saveOne(anthropic({}, { sendSheetImage: true }));
    send("assistant:stream", { id: "i3", request: withImage("not base64!") });
    expect(await ended("i3")).toEqual([{ type: "error", message: "The assistant's request was not valid, so nothing was sent." }]);
    expect(script.requests).toEqual([]);
  });
});

describe("streaming to the page", () => {
  it("streams a recorded answer to the page, to the configured host only", async () => {
    const { script } = setup([{ body: recording("anthropic-tool-use.sse") }]);
    await saveOne(anthropic());
    send("assistant:stream", { id: "b1", request: REQUEST });
    const events = await ended("b1");
    expect(events.filter((e) => e.type === "tool_call").map((e) => e.type === "tool_call" && e.call.name)).toEqual([
      "set_material",
      "run_analysis",
    ]);
    expect(events.at(-1)).toEqual({ type: "stop", reason: "tool_calls" });
    expect(script.requests.map((r) => new URL(r.url).host)).toEqual(["api.anthropic.com"]);
    expect(script.requests[0].init.redirect).toBe("error");
  });

  it("leaves no listener on the window after an answer ended", async () => {
    setup([{ body: recording("anthropic-text.sse") }, { body: recording("anthropic-text.sse") }]);
    await saveOne(anthropic());
    for (const id of ["l1", "l2"]) {
      send("assistant:stream", { id, request: REQUEST });
      await ended(id);
    }
    await vi.waitFor(() => expect(page.destroyedListeners).toBe(0));
  });

  it("streams from an OpenAI-compatible server on this computer, without a key", async () => {
    const { script } = setup([{ body: recording("openai-tool-call.sse") }]);
    await saveOne(
      anthropic({ kind: "openai-compatible", baseUrl: "http://localhost:11434/v1/", key: undefined, consentHost: "localhost:11434" }),
    );
    send("assistant:stream", { id: "b2", request: REQUEST });
    expect((await ended("b2")).at(-1)).toEqual({ type: "stop", reason: "tool_calls" });
    expect(script.requests[0].url).toBe("http://localhost:11434/v1/chat/completions");
  });

  it("cancels: the page asks, the request is aborted and the stream stops as cancelled", async () => {
    const { script } = setup([{ body: recording("anthropic-tool-use.sse"), chunk: 50, hangAfter: 12 }]);
    await saveOne(anthropic());
    send("assistant:stream", { id: "c1", request: REQUEST });
    await vi.waitFor(() => expect(page.events("c1").length).toBeGreaterThan(0));
    send("assistant:cancel", "c1");
    const events = await ended("c1");
    expect(events.at(-1)).toEqual({ type: "stop", reason: "cancelled" });
    expect(events.filter((e) => e.type === "stop" || e.type === "error")).toHaveLength(1);
    expect((script.requests[0].init.signal as AbortSignal).aborted).toBe(true);
  });

  it("stops an answer that goes silent, and says so", async () => {
    setup([{ body: recording("anthropic-tool-use.sse"), chunk: 50, hangAfter: 12 }]);
    await saveOne(anthropic());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      send("assistant:stream", { id: "s1", request: REQUEST });
      await vi.advanceTimersByTimeAsync(MAX_IDLE_MS - 1000);
      expect(page.events("s1").some((e) => e.type === "stop" || e.type === "error")).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      expect(page.events("s1").at(-1)).toEqual({
        type: "error",
        message: "api.anthropic.com stopped sending before the answer was complete. Try again.",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts the request when the page goes away", async () => {
    const { script, ipc } = setup([{ body: recording("anthropic-tool-use.sse"), chunk: 50, hangAfter: 12 }]);
    await saveOne(anthropic());
    send("assistant:stream", { id: "c2", request: REQUEST });
    await vi.waitFor(() => expect(page.events("c2").length).toBeGreaterThan(0));
    page.destroy();
    await vi.waitFor(() => expect(ipc.running.size).toBe(0));
    expect((script.requests[0].init.signal as AbortSignal).aborted).toBe(true);
  });
});

describe("the key", () => {
  it("never reaches the page: not in any answer, event or setting it can read", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }, { status: 401, body: '{"error":{"message":"bad key"}}' }]);
    const answers: unknown[] = [];
    answers.push(await invoke("assistant:getSettings"));
    answers.push(await saveOne(anthropic()));
    answers.push(await invoke("assistant:getSettings"));
    send("assistant:stream", { id: "k1", request: REQUEST });
    await ended("k1");
    send("assistant:stream", { id: "k2", request: REQUEST });
    await ended("k2");
    answers.push(await invoke("assistant:removeKey", lastId));
    // It was used for the requests, so it was there to leak.
    expect(script.requests[0].headers["x-api-key"]).toBe(KEY);
    const seen = JSON.stringify([answers, page.sent]);
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain(KEY.slice(3, 15));
    expect(answers[2]).toMatchObject({ hasKey: true, keyStorage: "encrypted" });
    expect(answers[3]).toMatchObject({ hasKey: false });
  });

  it("is kept encrypted in the user data folder, with the host it was given for", async () => {
    const { safe } = setup();
    await saveOne(anthropic());
    const stored = fs.readFileSync(path.join(dir, KEY_FILE));
    expect(stored.toString()).not.toContain(KEY);
    expect(JSON.parse(safe.decryptString(stored))).toEqual({ [lastId!]: { host: "api.anthropic.com", key: KEY } });
    // Written beside the file and moved into place: nothing else is left, and only the user reads it.
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    if (process.platform !== "win32") expect(fs.statSync(path.join(dir, KEY_FILE)).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(dir, SETTINGS_FILE), "utf8")).not.toContain(KEY);
    // A new session (a restart) finds it.
    setup([], safe);
    expect(await invoke("assistant:getSettings")).toMatchObject({ hasKey: true });
    // Removed from the settings screen: gone from the disk.
    await invoke("assistant:removeKey", lastId);
    expect(fs.existsSync(path.join(dir, KEY_FILE))).toBe(false);
  });

  it("is replaced by a new key, and kept when the settings are saved without one", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }, { body: recording("anthropic-text.sse") }]);
    await saveOne(anthropic({ key: "first-test-key" }));
    await saveOne(anthropic({ key: "second-test-key" }));
    send("assistant:stream", { id: "r1", request: REQUEST });
    await ended("r1");
    await saveOne(anthropic({ key: undefined, models: ["fixture-model", "fixture-model-2"] }));
    send("assistant:stream", { id: "r2", request: REQUEST });
    await ended("r2");
    expect(script.requests.map((r) => r.headers["x-api-key"])).toEqual(["second-test-key", "second-test-key"]);
  });

  it("is removed when the host changes, so it is never sent to another host", async () => {
    setup();
    await saveOne(anthropic());
    await saveOne(anthropic({ kind: "openai-compatible", baseUrl: "https://llm.example.com/v1", key: undefined }));
    expect(fs.existsSync(path.join(dir, KEY_FILE))).toBe(false);
    expect(await invoke("assistant:getSettings")).toMatchObject({ host: "llm.example.com", hasKey: false });
  });

  it.each<[string, SafeStorageLike, NodeJS.Platform]>([
    ["no key store", fakeSafeStorage(false), "linux"],
    ["Linux's plain-text fallback", fakeSafeStorage(true, "basic_text"), "linux"],
  ])("with %s, is kept for the session only, in memory", async (_name, safe, platform) => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }], safe, platform);
    const saved = await saveOne(anthropic());
    expect(saved.settings).toMatchObject({ hasKey: true, keyStorage: "session" });
    expect(fs.existsSync(path.join(dir, KEY_FILE))).toBe(false);
    expect(JSON.stringify(fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")))).not.toContain(KEY);
    send("assistant:stream", { id: "m1", request: REQUEST });
    await ended("m1");
    expect(script.requests[0].headers["x-api-key"]).toBe(KEY);
    // The next session has no key.
    setup([], safe, platform);
    expect(await invoke("assistant:getSettings")).toMatchObject({ hasKey: false, keyStorage: "session" });
  });

  it("is kept on the disk through a launch where the key store cannot be read", async () => {
    const safe = fakeSafeStorage();
    setup([], safe);
    await saveOne(anthropic());
    const stored = fs.readFileSync(path.join(dir, KEY_FILE));
    // The next launch finds no keyring: no key is shown, and saving the settings leaves the file alone.
    setup([], fakeSafeStorage(true, "basic_text"));
    expect(await invoke("assistant:getSettings")).toMatchObject({ hasKey: false, keyStorage: "session" });
    await saveOne(anthropic({ id: lastId, key: undefined, models: ["fixture-model", "fixture-model-2"] }));
    expect(fs.readFileSync(path.join(dir, KEY_FILE))).toEqual(stored);
    // With the keyring back, the key is there.
    setup([], safe);
    expect(await invoke("assistant:getSettings")).toMatchObject({ hasKey: true, keyStorage: "encrypted" });
  });
});

describe("the settings", () => {
  it("start with no provider, nothing consented and nothing extra sent", async () => {
    setup();
    expect(await invoke("assistant:getSettings")).toEqual({
      providers: [],
      activeProviderId: null,
      provider: null,
      baseUrl: "",
      model: "",
      host: null,
      hasKey: false,
      keyStorage: "encrypted",
      consentHost: null,
      sendProjectInfo: false,
      sendSheetImage: false,
      basicTools: false,
    });
  });

  it.each([
    ["ftp://llm.example.com/v1", "The base URL must start with https:// or http://."],
    ["http://llm.example.com/v1", "Use an https:// address; plain http:// is allowed only for a server on this computer (localhost)."],
    ["https://user:pw@llm.example.com/v1", "Leave the user name and password out of the base URL; enter a key instead."],
    ["not a url", "The base URL is not a valid address. Enter it with https:// or http://."],
  ])("refuse the base URL %s", async (baseUrl, error) => {
    setup();
    expect(await saveOne(anthropic({ kind: "openai-compatible", name: "Model server", baseUrl }))).toMatchObject({
      ok: false,
      error: `Model server: ${error}`,
    });
    expect(fs.existsSync(path.join(dir, SETTINGS_FILE))).toBe(false);
  });

  it("keep what is sent as chosen", async () => {
    setup();
    const saved = await saveOne(anthropic({}, { sendProjectInfo: true }));
    expect(saved.settings).toMatchObject({ sendProjectInfo: true, sendSheetImage: false, basicTools: false });
    const basic = await saveOne(anthropic({}, { basicTools: true, sendSheetImage: true }));
    expect(basic.settings).toMatchObject({ sendSheetImage: true, basicTools: true });
  });

  it("show the decided consent text, naming the host", () => {
    expect(consentText("api.anthropic.com")).toBe(
      "The assistant sends this model (its name, geometry, materials, water, loads, reinforcement, search settings and options), its results and what you write to api.anthropic.com. The project information and the sheet as an image are sent only if you turn them on below. File paths, attachments and placed drawings are never sent. Nothing is sent until you write to the assistant.",
    );
  });
});

describe("several providers (issue #240)", () => {
  const ANTHROPIC_LIST = JSON.stringify({
    data: [
      {
        type: "model",
        id: "fixture-thinker",
        display_name: "Fixture thinker",
        max_tokens: 64000,
        capabilities: {
          effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true } },
          thinking: { supported: true },
        },
      },
      { type: "model", id: "fixture-plain", display_name: "Fixture plain", max_tokens: 4096, capabilities: { effort: { supported: false } } },
    ],
    has_more: false,
    last_id: "fixture-plain",
  });
  const LOCAL_LIST = JSON.stringify({ object: "list", data: [{ id: "local-a", object: "model" }, { id: "local-b", object: "model" }] });
  const SECOND_KEY = "second-test-key-for-the-other-host";

  /** An Anthropic provider and a hosted OpenAI-compatible one, each with its own key and consent. */
  async function twoProviders() {
    const result = await saveOne({
      providers: [
        providerUpdate({ models: ["fixture-model"] }),
        providerUpdate({ kind: "openai-compatible", name: "Hosted", baseUrl: "https://llm.example.com/v1", key: SECOND_KEY, models: ["hosted-model"] }),
      ],
      consentHosts: ["api.anthropic.com", "llm.example.com"],
      sendProjectInfo: false,
      sendSheetImage: false,
      basicTools: false,
    });
    expect(result.ok).toBe(true);
    return result.settings.providers.map((p) => p.id);
  }

  it("keep each key with its own provider and host, and never show one to the page", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }, { body: recording("openai-text.sse") }]);
    const [a, b] = await twoProviders();
    const view = await invoke("assistant:getSettings");
    expect(view.providers).toMatchObject([
      { id: a, kind: "anthropic", host: "api.anthropic.com", hasKey: true, consentHost: "api.anthropic.com" },
      { id: b, kind: "openai-compatible", name: "Hosted", host: "llm.example.com", hasKey: true, consentHost: "llm.example.com" },
    ]);
    send("assistant:stream", { id: "t1", request: REQUEST });
    await ended("t1");
    expect((await invoke("assistant:select", { providerId: b, model: "hosted-model" })).ok).toBe(true);
    send("assistant:stream", { id: "t2", request: REQUEST });
    await ended("t2");
    expect(script.requests.map((r) => [new URL(r.url).host, r.headers["x-api-key"] ?? r.headers.authorization])).toEqual([
      ["api.anthropic.com", KEY],
      ["llm.example.com", `Bearer ${SECOND_KEY}`],
    ]);
    const seen = JSON.stringify([view, page.sent, await invoke("assistant:getSettings")]);
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain(SECOND_KEY);
    // Removing one provider's key leaves the other's.
    await invoke("assistant:removeKey", a);
    expect((await invoke("assistant:getSettings")).providers.map((p: { hasKey: boolean }) => p.hasKey)).toEqual([false, true]);
  });

  it("drop the key of a removed provider", async () => {
    const { safe } = setup();
    const [, b] = await twoProviders();
    await saveOne({
      providers: [providerUpdate({ id: b, kind: "openai-compatible", name: "Hosted", baseUrl: "https://llm.example.com/v1", key: undefined, models: ["hosted-model"] })],
      consentHosts: ["llm.example.com"],
      sendProjectInfo: false,
      sendSheetImage: false,
      basicTools: false,
    });
    expect(JSON.parse(safe.decryptString(fs.readFileSync(path.join(dir, KEY_FILE))))).toEqual({
      [b]: { host: "llm.example.com", key: SECOND_KEY },
    });
  });

  it("open the one-provider settings as the first provider, with its key, and drop values that are not valid", async () => {
    const safe = fakeSafeStorage();
    fs.writeFileSync(
      path.join(dir, SETTINGS_FILE),
      JSON.stringify({ provider: "anthropic", baseUrl: 7, model: "fixture-model", consentHost: "api.anthropic.com", sendProjectInfo: "yes", basicTools: true }),
    );
    fs.writeFileSync(path.join(dir, LEGACY_KEY_FILE), safe.encryptString(JSON.stringify({ host: "api.anthropic.com", key: KEY })));
    const { script } = setup([{ body: recording("anthropic-text.sse") }], safe);
    const view = await invoke("assistant:getSettings");
    expect(view).toMatchObject({
      provider: "anthropic",
      model: "fixture-model",
      host: "api.anthropic.com",
      hasKey: true,
      consentHost: "api.anthropic.com",
      sendProjectInfo: false,
      basicTools: true,
    });
    expect(view.providers).toEqual([
      {
        id: "p1",
        kind: "anthropic",
        name: "Anthropic",
        baseUrl: "",
        host: "api.anthropic.com",
        hasKey: true,
        consentHost: "api.anthropic.com",
        models: [{ id: "fixture-model", name: "fixture-model", efforts: [], effort: null }],
      },
    ]);
    send("assistant:stream", { id: "m1", request: REQUEST });
    await ended("m1");
    expect(script.requests[0].headers["x-api-key"]).toBe(KEY);
    expect(script.requests[0].body).toMatchObject({ model: "fixture-model", max_tokens: DEFAULT_MAX_TOKENS });
    // Saved once: the keys move to the new file, the old one is removed.
    lastId = "p1";
    await saveOne(anthropic({ key: undefined }));
    expect(fs.existsSync(path.join(dir, LEGACY_KEY_FILE))).toBe(false);
    expect(JSON.parse(safe.decryptString(fs.readFileSync(path.join(dir, KEY_FILE))))).toEqual({ p1: { host: "api.anthropic.com", key: KEY } });
  });

  it("read a broken settings file as no settings, without an error", async () => {
    fs.writeFileSync(path.join(dir, SETTINGS_FILE), "{not json");
    setup();
    expect(await invoke("assistant:getSettings")).toMatchObject({ providers: [], provider: null });
    fs.writeFileSync(path.join(dir, SETTINGS_FILE), JSON.stringify({ version: 2, providers: [{ id: "BAD ID", kind: "anthropic" }, { id: "p2", kind: "other" }, { id: "p3", kind: "anthropic", models: [{ id: "" }, { id: "m", efforts: ["high", "extreme"], effort: "low" }] }], active: { providerId: "p3", model: "m" } }));
    const view = await invoke("assistant:getSettings");
    expect(view.providers.map((p: { id: string }) => p.id)).toEqual(["p3"]);
    expect(view.providers[0].models).toEqual([{ id: "m", name: "m", efforts: ["high"], effort: null }]);
    expect(view.model).toBe("m");
  });

  it("fetch the Anthropic list from its host with the key, and keep only the ticked models, with what the list says", async () => {
    const { script } = setup([{ body: ANTHROPIC_LIST }]);
    await saveOne(anthropic({ models: [] }));
    const listed = await invoke("assistant:fetchModels", lastId);
    expect(listed).toEqual({
      ok: true,
      models: [
        { id: "fixture-thinker", name: "Fixture thinker", efforts: ["low", "medium", "high"] },
        { id: "fixture-plain", name: "Fixture plain", efforts: [] },
      ],
    });
    expect(script.requests[0]).toMatchObject({ url: "https://api.anthropic.com/v1/models?limit=1000" });
    expect(script.requests[0].headers["x-api-key"]).toBe(KEY);
    const saved = await saveOne(anthropic({ key: undefined, models: ["fixture-thinker"] }));
    expect(saved.settings.providers[0].models).toEqual([{ id: "fixture-thinker", name: "Fixture thinker", efforts: ["low", "medium", "high"], effort: null }]);
    expect(saved.settings.model).toBe("fixture-thinker");
  });

  it("fetch an OpenAI-compatible list, and need the consent for its host first", async () => {
    const { script } = setup([{ body: LOCAL_LIST }]);
    await saveOne(anthropic({ kind: "openai-compatible", baseUrl: "http://localhost:11434/v1", key: undefined, models: [], consentHost: null }));
    expect(await invoke("assistant:fetchModels", lastId)).toEqual({ ok: false, error: "Allow sending to localhost:11434 first." });
    expect(script.requests).toEqual([]);
    await saveOne(anthropic({ kind: "openai-compatible", baseUrl: "http://localhost:11434/v1", key: undefined, models: [], consentHost: "localhost:11434" }));
    expect(await invoke("assistant:fetchModels", lastId)).toMatchObject({ ok: true, models: [{ id: "local-a" }, { id: "local-b" }] });
    expect(script.requests.map((r) => r.url)).toEqual(["http://localhost:11434/v1/models"]);
    expect(await invoke("assistant:fetchModels", "nope")).toEqual({ ok: false, error: "Save the provider first." });
  });

  it("fall back to a typed model's name when the list cannot be fetched", async () => {
    const { script } = setup([{ status: 404, body: "" }, { body: recording("openai-text.sse") }]);
    await saveOne(anthropic({ kind: "openai-compatible", baseUrl: "http://localhost:11434/v1", key: undefined, models: [], consentHost: "localhost:11434" }));
    expect(await invoke("assistant:fetchModels", lastId)).toEqual({
      ok: false,
      error: "localhost:11434 did not send a list of models (HTTP 404). Type the model's name instead.",
    });
    await saveOne(anthropic({ kind: "openai-compatible", baseUrl: "http://localhost:11434/v1", key: undefined, models: ["typed-model"], consentHost: "localhost:11434" }));
    send("assistant:stream", { id: "f1", request: REQUEST });
    await ended("f1");
    expect(script.requests[1].body).toMatchObject({ model: "typed-model" });
    expect(script.requests[1].body).not.toHaveProperty("reasoning_effort");
  });

  it("send the picked model and its effort in the next request, and an effort only to a model that takes it", async () => {
    const { script } = setup([
      { body: ANTHROPIC_LIST },
      { body: recording("anthropic-text.sse") },
      { body: recording("anthropic-text.sse") },
      { body: recording("anthropic-text.sse") },
    ]);
    await saveOne(anthropic({ models: [] }));
    await invoke("assistant:fetchModels", lastId);
    await saveOne(anthropic({ key: undefined, models: ["fixture-plain", "fixture-thinker"] }));
    const picked = await invoke("assistant:select", { providerId: lastId, model: "fixture-thinker", effort: "high" });
    expect(picked.settings).toMatchObject({ model: "fixture-thinker" });
    expect(picked.settings.providers[0].models[1]).toMatchObject({ effort: "high" });
    send("assistant:stream", { id: "e1", request: REQUEST });
    await ended("e1");
    expect(script.requests[1].body).toMatchObject({ model: "fixture-thinker", output_config: { effort: "high" }, max_tokens: THINKING_MAX_TOKENS });
    // A model that takes no effort: none can be picked, none is sent.
    expect(await invoke("assistant:select", { providerId: lastId, model: "fixture-plain", effort: "high" })).toMatchObject({
      ok: false,
      error: "Fixture plain does not take that effort level.",
    });
    await invoke("assistant:select", { providerId: lastId, model: "fixture-plain" });
    send("assistant:stream", { id: "e2", request: REQUEST });
    await ended("e2");
    // The listed limit of the model (4096) is below the app's default: more would be refused.
    expect(script.requests[2].body).toMatchObject({ model: "fixture-plain", max_tokens: 4096 });
    expect(script.requests[2].body).not.toHaveProperty("output_config");
    // The effort is remembered per model.
    await invoke("assistant:select", { providerId: lastId, model: "fixture-thinker" });
    send("assistant:stream", { id: "e3", request: REQUEST });
    await ended("e3");
    expect(script.requests[3].body).toMatchObject({ output_config: { effort: "high" } });
    // The settings survive a save that keeps the models.
    const resaved = await saveOne(anthropic({ key: undefined, models: ["fixture-plain", "fixture-thinker"] }));
    expect(resaved.settings.providers[0].models[1]).toMatchObject({ id: "fixture-thinker", effort: "high", efforts: ["low", "medium", "high"] });
  });

  it("refuse a model that is not ticked", async () => {
    setup();
    await saveOne(anthropic());
    expect(await invoke("assistant:select", { providerId: lastId, model: "other-model" })).toMatchObject({
      ok: false,
      error: "That model is not in the list. Tick it in File › Assistant settings.",
    });
  });

  it("send thinking blocks back as the page passes them, checked", async () => {
    const { script } = setup([{ body: recording("anthropic-thinking-tool-use.sse") }, { body: recording("anthropic-text.sse") }]);
    await saveOne(anthropic());
    send("assistant:stream", { id: "h1", request: REQUEST });
    const events = await ended("h1");
    const thinking = events.filter((e) => e.type === "thinking").map((e) => e.type === "thinking" && e.block);
    expect(thinking).toHaveLength(2);
    const next: AssistantStreamRequest = {
      messages: [
        ...REQUEST.messages,
        { role: "assistant", text: "", toolCalls: [{ id: "toolu_fixture_09", name: "run_analysis", input: {} }], thinking: thinking as never },
        { role: "tool", results: [{ id: "toolu_fixture_09", content: "F = 1.32" }] },
      ],
      tools: REQUEST.tools,
    };
    send("assistant:stream", { id: "h2", request: next });
    await ended("h2");
    expect((script.requests[1].body as { messages: { content: { type: string }[] }[] }).messages[1].content.map((b) => b.type)).toEqual([
      "thinking",
      "redacted_thinking",
      "tool_use",
    ]);
    send("assistant:stream", { id: "h3", request: { ...next, messages: [next.messages[0], { role: "assistant", text: "", toolCalls: [], thinking: [{ type: "thinking", thinking: "" }] }] } });
    expect(await ended("h3")).toEqual([{ type: "error", message: "The assistant's request was not valid, so nothing was sent." }]);
  });

  it("send an answer's blocks back in the order they came, thinking byte for byte (issue #267)", async () => {
    const { script } = setup([{ body: recording("anthropic-interleaved-thinking.sse") }, { body: recording("anthropic-text.sse") }]);
    await saveOne(anthropic());
    send("assistant:stream", { id: "o1", request: REQUEST });
    // What the page receives; it keeps INTERLEAVED_MESSAGE of it (ModelSelector.test.tsx).
    expect(await ended("o1")).toEqual(INTERLEAVED_EVENTS);
    const next: AssistantStreamRequest = {
      messages: [...REQUEST.messages, INTERLEAVED_MESSAGE, { role: "tool", results: INTERLEAVED_MESSAGE.toolCalls.map((c) => ({ id: c.id, content: "{}" })) }],
      tools: REQUEST.tools,
    };
    send("assistant:stream", { id: "o2", request: next });
    await ended("o2");
    const [T1, REDACTED, T2] = INTERLEAVED_THINKING;
    const [CALL1, CALL2] = INTERLEAVED_MESSAGE.toolCalls;
    expect((script.requests[1].body as { messages: { content: unknown[] }[] }).messages[1].content).toEqual([
      T1,
      { type: "tool_use", ...CALL1 },
      REDACTED,
      T2,
      { type: "text", text: INTERLEAVED_MESSAGE.text },
      { type: "tool_use", ...CALL2 },
    ]);
    // In the request's own text: each thinking block as the stream gave it, in the same order.
    const body = script.requests[1].init.body as string;
    const at = [
      '{"type":"thinking","thinking":"","signature":"fixture-signature-0011"}',
      '{"type":"redacted_thinking","data":"fixture-redacted-0011"}',
      '{"type":"thinking","thinking":"The model first, then the results.","signature":"fixture-signature-0012"}',
    ].map((block) => body.indexOf(block));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // An order that does not fit the message's blocks: nothing is sent.
    send("assistant:stream", { id: "o3", request: { ...next, messages: [next.messages[0], { ...INTERLEAVED_MESSAGE, order: ["call", "thinking"] }, next.messages[2]] } });
    expect(await ended("o3")).toEqual([{ type: "error", message: "The assistant's request was not valid, so nothing was sent." }]);
    expect(script.requests).toHaveLength(2);
  });
});
