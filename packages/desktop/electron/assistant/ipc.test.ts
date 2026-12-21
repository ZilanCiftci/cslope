// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantSettingsUpdate, AssistantStreamEvent, AssistantStreamRequest } from "../../src/features/assistant/protocol";
import { consentText } from "../../src/features/assistant/consent";
import { ASSISTANT_EVENT, registerAssistantIpc } from "./ipc";
import { recording, scriptedFetch, type ScriptedAnswer } from "./scripted-provider";
import { KEY_FILE, SETTINGS_FILE, type SafeStorageLike } from "./settings";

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

const anthropic = (over: Partial<AssistantSettingsUpdate> = {}): AssistantSettingsUpdate => ({
  provider: "anthropic",
  baseUrl: "",
  model: "fixture-model",
  key: KEY,
  consentHost: "api.anthropic.com",
  sendProjectInfo: false,
  sendSheetImage: false,
  basicTools: false,
  ...over,
});

/** Wait until the stream of `id` has ended (its stop or error event). */
async function ended(id: string) {
  await vi.waitFor(() => {
    const last = page.events(id).at(-1);
    if (!last || (last.type !== "stop" && last.type !== "error")) throw new Error("not ended");
  });
  return page.events(id);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cslope-assistant-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("no request without a provider and a consent naming its host", () => {
  it("refuses with no provider set up, and sends nothing", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    send("assistant:stream", { id: "a1", request: REQUEST });
    expect(await ended("a1")).toEqual([{ type: "error", message: "Set up a provider in the AI assistant settings first." }]);
    expect(script.requests).toEqual([]);
  });

  it("refuses with a provider but no consent, and sends nothing", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    expect((await invoke("assistant:saveSettings", anthropic({ consentHost: null }))).ok).toBe(true);
    send("assistant:stream", { id: "a2", request: REQUEST });
    expect(await ended("a2")).toEqual([
      { type: "error", message: "Allow sending to api.anthropic.com in the AI assistant settings first." },
    ]);
    expect(script.requests).toEqual([]);
  });

  it("does not record a consent that names another host", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    const result = await invoke("assistant:saveSettings", anthropic({ consentHost: "elsewhere.example" }));
    expect(result.settings.consentHost).toBeNull();
    send("assistant:stream", { id: "a3", request: REQUEST });
    expect((await ended("a3"))[0].type).toBe("error");
    expect(script.requests).toEqual([]);
  });

  it("needs a new consent when the host changes", async () => {
    const { script } = setup([{ body: recording("openai-text.sse") }]);
    await invoke("assistant:saveSettings", anthropic());
    // The page keeps the old consent host; it does not name the new host.
    const moved = await invoke("assistant:saveSettings", {
      ...anthropic({ provider: "openai-compatible", baseUrl: "http://localhost:11434/v1", key: undefined }),
    });
    expect(moved.settings).toMatchObject({ host: "localhost:11434", consentHost: null, hasKey: false });
    send("assistant:stream", { id: "a4", request: REQUEST });
    expect(await ended("a4")).toEqual([
      { type: "error", message: "Allow sending to localhost:11434 in the AI assistant settings first." },
    ]);
    expect(script.requests).toEqual([]);
  });

  it("refuses Anthropic without a key, and a request that is not in the protocol's shape", async () => {
    const { script } = setup();
    await invoke("assistant:saveSettings", anthropic({ key: undefined }));
    send("assistant:stream", { id: "a5", request: REQUEST });
    expect(await ended("a5")).toEqual([
      { type: "error", message: "Enter a key for api.anthropic.com in the AI assistant settings first." },
    ]);
    send("assistant:stream", { id: "a6", request: { messages: [{ role: "system", text: "x" }], tools: [] } });
    expect(await ended("a6")).toEqual([{ type: "error", message: "The assistant's request was not valid, so nothing was sent." }]);
    expect(script.requests).toEqual([]);
  });

  it("ignores every other window", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    await invoke("assistant:saveSettings", anthropic());
    const stranger = new FakeSender();
    handlers.on.get("assistant:stream")({ sender: stranger }, { id: "s1", request: REQUEST });
    expect(await handlers.handle.get("assistant:getSettings")({ sender: stranger })).toBeNull();
    expect(await handlers.handle.get("assistant:saveSettings")({ sender: stranger }, anthropic({ key: "x" }))).toBeNull();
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
    await invoke("assistant:saveSettings", anthropic());
    send("assistant:stream", { id: "i1", request: withImage() });
    expect(await ended("i1")).toEqual([
      { type: "error", message: "Sending the sheet as an image is off in the AI assistant settings, so nothing was sent." },
    ]);
    expect(script.requests).toEqual([]);
  });

  it("is sent as an image block when the user turned it on", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    await invoke("assistant:saveSettings", anthropic({ sendSheetImage: true }));
    send("assistant:stream", { id: "i2", request: withImage() });
    expect((await ended("i2")).at(-1)).toEqual({ type: "stop", reason: "end" });
    expect(JSON.stringify(script.requests[0].body)).toContain('"type":"image"');
  });

  it("must be a PNG in base64", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }]);
    await invoke("assistant:saveSettings", anthropic({ sendSheetImage: true }));
    send("assistant:stream", { id: "i3", request: withImage("not base64!") });
    expect(await ended("i3")).toEqual([{ type: "error", message: "The assistant's request was not valid, so nothing was sent." }]);
    expect(script.requests).toEqual([]);
  });
});

describe("streaming to the page", () => {
  it("streams a recorded answer to the page, to the configured host only", async () => {
    const { script } = setup([{ body: recording("anthropic-tool-use.sse") }]);
    await invoke("assistant:saveSettings", anthropic());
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

  it("streams from an OpenAI-compatible server on this computer, without a key", async () => {
    const { script } = setup([{ body: recording("openai-tool-call.sse") }]);
    await invoke(
      "assistant:saveSettings",
      anthropic({ provider: "openai-compatible", baseUrl: "http://localhost:11434/v1/", key: undefined, consentHost: "localhost:11434" }),
    );
    send("assistant:stream", { id: "b2", request: REQUEST });
    expect((await ended("b2")).at(-1)).toEqual({ type: "stop", reason: "tool_calls" });
    expect(script.requests[0].url).toBe("http://localhost:11434/v1/chat/completions");
  });

  it("cancels: the page asks, the request is aborted and the stream stops as cancelled", async () => {
    const { script } = setup([{ body: recording("anthropic-tool-use.sse"), chunk: 50, hangAfter: 12 }]);
    await invoke("assistant:saveSettings", anthropic());
    send("assistant:stream", { id: "c1", request: REQUEST });
    await vi.waitFor(() => expect(page.events("c1").length).toBeGreaterThan(0));
    send("assistant:cancel", "c1");
    const events = await ended("c1");
    expect(events.at(-1)).toEqual({ type: "stop", reason: "cancelled" });
    expect(events.filter((e) => e.type === "stop" || e.type === "error")).toHaveLength(1);
    expect((script.requests[0].init.signal as AbortSignal).aborted).toBe(true);
  });

  it("aborts the request when the page goes away", async () => {
    const { script, ipc } = setup([{ body: recording("anthropic-tool-use.sse"), chunk: 50, hangAfter: 12 }]);
    await invoke("assistant:saveSettings", anthropic());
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
    answers.push(await invoke("assistant:saveSettings", anthropic()));
    answers.push(await invoke("assistant:getSettings"));
    send("assistant:stream", { id: "k1", request: REQUEST });
    await ended("k1");
    send("assistant:stream", { id: "k2", request: REQUEST });
    await ended("k2");
    answers.push(await invoke("assistant:removeKey"));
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
    await invoke("assistant:saveSettings", anthropic());
    const stored = fs.readFileSync(path.join(dir, KEY_FILE));
    expect(stored.toString()).not.toContain(KEY);
    expect(JSON.parse(safe.decryptString(stored))).toEqual({ host: "api.anthropic.com", key: KEY });
    expect(fs.readFileSync(path.join(dir, SETTINGS_FILE), "utf8")).not.toContain(KEY);
    // A new session (a restart) finds it.
    setup([], safe);
    expect(await invoke("assistant:getSettings")).toMatchObject({ hasKey: true });
    // Removed from the settings screen: gone from the disk.
    await invoke("assistant:removeKey");
    expect(fs.existsSync(path.join(dir, KEY_FILE))).toBe(false);
  });

  it("is replaced by a new key, and kept when the settings are saved without one", async () => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }, { body: recording("anthropic-text.sse") }]);
    await invoke("assistant:saveSettings", anthropic({ key: "first-test-key" }));
    await invoke("assistant:saveSettings", anthropic({ key: "second-test-key" }));
    send("assistant:stream", { id: "r1", request: REQUEST });
    await ended("r1");
    await invoke("assistant:saveSettings", anthropic({ key: undefined, model: "fixture-model-2" }));
    send("assistant:stream", { id: "r2", request: REQUEST });
    await ended("r2");
    expect(script.requests.map((r) => r.headers["x-api-key"])).toEqual(["second-test-key", "second-test-key"]);
  });

  it("is removed when the host changes, so it is never sent to another host", async () => {
    setup();
    await invoke("assistant:saveSettings", anthropic());
    await invoke("assistant:saveSettings", anthropic({ provider: "openai-compatible", baseUrl: "https://llm.example.com/v1", key: undefined }));
    expect(fs.existsSync(path.join(dir, KEY_FILE))).toBe(false);
    expect(await invoke("assistant:getSettings")).toMatchObject({ host: "llm.example.com", hasKey: false });
  });

  it.each<[string, SafeStorageLike, NodeJS.Platform]>([
    ["no key store", fakeSafeStorage(false), "linux"],
    ["Linux's plain-text fallback", fakeSafeStorage(true, "basic_text"), "linux"],
  ])("with %s, is kept for the session only, in memory", async (_name, safe, platform) => {
    const { script } = setup([{ body: recording("anthropic-text.sse") }], safe, platform);
    const saved = await invoke("assistant:saveSettings", anthropic());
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
});

describe("the settings", () => {
  it("start with no provider, nothing consented and nothing extra sent", async () => {
    setup();
    expect(await invoke("assistant:getSettings")).toEqual({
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
    expect(await invoke("assistant:saveSettings", anthropic({ provider: "openai-compatible", baseUrl }))).toMatchObject({ ok: false, error });
    expect(fs.existsSync(path.join(dir, SETTINGS_FILE))).toBe(false);
  });

  it("keep what is sent as chosen", async () => {
    setup();
    const saved = await invoke("assistant:saveSettings", anthropic({ sendProjectInfo: true }));
    expect(saved.settings).toMatchObject({ sendProjectInfo: true, sendSheetImage: false, basicTools: false });
    const basic = await invoke("assistant:saveSettings", anthropic({ basicTools: true, sendSheetImage: true }));
    expect(basic.settings).toMatchObject({ sendSheetImage: true, basicTools: true });
  });

  it("show the decided consent text, naming the host", () => {
    expect(consentText("api.anthropic.com")).toBe(
      "The assistant sends this model (its name, geometry, materials, water, loads, reinforcement, search settings and options), its results and what you write to api.anthropic.com. The project information and the sheet as an image are sent only if you turn them on below. File paths, attachments and placed drawings are never sent. Nothing is sent until you write to the assistant.",
    );
  });
});
