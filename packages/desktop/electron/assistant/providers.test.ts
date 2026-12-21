// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { AssistantMessage, AssistantStreamEvent, AssistantTool } from "../../src/features/assistant/protocol";
import { ANTHROPIC_VERSION, anthropicProvider, toAnthropicMessages } from "./anthropic";
import { openAiCompatibleProvider, toChatMessages } from "./openai-compatible";
import { hostGuardedFetch, type AssistantProvider, type ProviderConfig } from "./provider";
import { recording, scriptedFetch, type ScriptedAnswer } from "./scripted-provider";
import { readSse } from "./sse";

const TOOLS: AssistantTool[] = [
  {
    name: "set_material",
    description: "Change a material's strength.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, cohesion: { type: "number" } }, required: ["name"] },
  },
  { name: "run_analysis", description: "Run the analysis.", inputSchema: { type: "object", properties: {} } },
];
const ASK: AssistantMessage[] = [{ role: "user", text: "Raise the cohesion of Clay and run it." }];

const ANTHROPIC: ProviderConfig = { baseUrl: "https://api.anthropic.com/v1", host: "api.anthropic.com", model: "fixture-model", key: "test-key-not-real" };
const LOCAL: ProviderConfig = { baseUrl: "http://localhost:11434/v1", host: "localhost:11434", model: "fixture-model", key: null };

async function collect(provider: AssistantProvider, signal = new AbortController().signal, messages = ASK) {
  const events: AssistantStreamEvent[] = [];
  for await (const ev of provider.stream(messages, TOOLS, signal, "You edit slope models.")) events.push(ev);
  return events;
}

const toolUseEvents: AssistantStreamEvent[] = [
  { type: "text", text: "I'll raise" },
  { type: "text", text: " the cohesion of Clay." },
  { type: "tool_call", call: { id: "", name: "set_material", input: { name: "Clay", cohesion: 12.5 } } },
  { type: "tool_call", call: { id: "", name: "run_analysis", input: {} } },
  { type: "stop", reason: "tool_calls" },
];
const withIds = (a: string, b: string) =>
  toolUseEvents.map((ev, i) => (ev.type === "tool_call" ? { ...ev, call: { ...ev.call, id: i === 2 ? a : b } } : ev));

describe("server-sent events", () => {
  const stream = (text: string, size: number) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        const bytes = new TextEncoder().encode(text);
        for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
        c.close();
      },
    });

  it.each([1, 3, 64])("reads events split into pieces of %i bytes, with CRLF, comments and multi-line data", async (size) => {
    const text = ": a comment\r\nevent: one\r\ndata: a\r\ndata: b\r\n\r\ndata:no space\n\nevent: two\rdata: ü\r\r";
    const out = [];
    for await (const ev of readSse(stream(text, size))) out.push(ev);
    expect(out).toEqual([
      { event: "one", data: "a\nb" },
      { event: "", data: "no space" },
      { event: "two", data: "ü" },
    ]);
  });

  it("keeps a last event that has no blank line after it", async () => {
    const out = [];
    for await (const ev of readSse(stream("data: [DONE]", 4))) out.push(ev);
    expect(out).toEqual([{ event: "", data: "[DONE]" }]);
  });
});

describe("Anthropic adapter, replaying recorded streams", () => {
  it("streams text and complete tool calls, and stops for the tool results", async () => {
    const script = scriptedFetch([{ body: recording("anthropic-tool-use.sse") }]);
    expect(await collect(anthropicProvider(ANTHROPIC, script.fetch))).toEqual(withIds("toolu_fixture_01", "toolu_fixture_02"));
  });

  it("sends the documented request: headers, tools with input_schema, the system prompt and stream", async () => {
    const script = scriptedFetch([{ body: recording("anthropic-text.sse") }]);
    const events = await collect(anthropicProvider(ANTHROPIC, script.fetch));
    expect(events).toEqual([
      { type: "text", text: "F is 1.32" },
      { type: "text", text: " by Morgenstern-Price." },
      { type: "stop", reason: "end" },
    ]);
    const [req] = script.requests;
    expect(req.url).toBe("https://api.anthropic.com/v1/messages");
    expect(req.init.method).toBe("POST");
    expect(req.headers["x-api-key"]).toBe("test-key-not-real");
    expect(req.headers["anthropic-version"]).toBe(ANTHROPIC_VERSION);
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.body).toMatchObject({
      model: "fixture-model",
      system: "You edit slope models.",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "Raise the cohesion of Clay and run it." }] }],
      tools: [
        { name: "set_material", description: "Change a material's strength.", input_schema: TOOLS[0].inputSchema },
        { name: "run_analysis", description: "Run the analysis.", input_schema: TOOLS[1].inputSchema },
      ],
    });
    expect((req.body as { max_tokens: number }).max_tokens).toBeGreaterThan(0);
  });

  it("sends tool calls as tool_use blocks and results as tool_result blocks first in the next user message", () => {
    expect(
      toAnthropicMessages([
        ...ASK,
        { role: "assistant", text: "Raising it.", toolCalls: [{ id: "t1", name: "set_material", input: { name: "Clay" } }] },
        { role: "tool", results: [{ id: "t1", content: "Not found: Clay", isError: true }] },
        { role: "user", text: "It is called Clay 1." },
      ]),
    ).toEqual([
      { role: "user", content: [{ type: "text", text: "Raise the cohesion of Clay and run it." }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Raising it." },
          { type: "tool_use", id: "t1", name: "set_material", input: { name: "Clay" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "Not found: Clay", is_error: true },
          { type: "text", text: "It is called Clay 1." },
        ],
      },
    ]);
  });

  it("sends the images of a result (the sheet) as image blocks in its tool_result, after its text", () => {
    const wire = toAnthropicMessages([
      ...ASK,
      { role: "assistant", text: "", toolCalls: [{ id: "t2", name: "get_sheet_image", input: {} }] },
      { role: "tool", results: [{ id: "t2", content: '{"ok":true}', images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }] }] },
    ]);
    expect(wire.at(-1)).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "t2",
          content: [
            { type: "text", text: '{"ok":true}' },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
          ],
        },
      ],
    });
  });

  it("ends with an error event when the stream reports one", async () => {
    const script = scriptedFetch([{ body: recording("anthropic-overloaded.sse") }]);
    expect(await collect(anthropicProvider(ANTHROPIC, script.fetch))).toEqual([
      { type: "error", message: "api.anthropic.com is overloaded. Try again in a moment." },
    ]);
  });

  it("says when the stream ends before message_stop", async () => {
    const full = recording("anthropic-text.sse");
    const script = scriptedFetch([{ body: full.slice(0, full.indexOf("event: message_delta")) }]);
    const events = await collect(anthropicProvider(ANTHROPIC, script.fetch));
    expect(events.at(-1)).toEqual({
      type: "error",
      message: "The connection to api.anthropic.com ended before the answer was complete. Try again.",
    });
  });
});

describe("OpenAI-compatible adapter, replaying recorded streams", () => {
  it("streams text and joins the tool call pieces by index", async () => {
    const script = scriptedFetch([{ body: recording("openai-tool-call.sse"), chunk: 5 }]);
    expect(await collect(openAiCompatibleProvider(LOCAL, script.fetch))).toEqual(withIds("call_fixture_01", "call_fixture_02"));
  });

  it("sends the documented request: no Authorization without a key, function tools, the system message and stream", async () => {
    const script = scriptedFetch([{ body: recording("openai-text.sse") }]);
    expect(await collect(openAiCompatibleProvider(LOCAL, script.fetch))).toEqual([
      { type: "text", text: "F is 1.32" },
      { type: "text", text: " by Morgenstern-Price." },
      { type: "stop", reason: "end" },
    ]);
    const [req] = script.requests;
    expect(req.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(req.headers.authorization).toBeUndefined();
    expect(req.body).toEqual({
      model: "fixture-model",
      messages: [
        { role: "system", content: "You edit slope models." },
        { role: "user", content: "Raise the cohesion of Clay and run it." },
      ],
      tools: TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
      stream: true,
    });
  });

  it("sends a key as a bearer token", async () => {
    const script = scriptedFetch([{ body: recording("openai-text.sse") }]);
    await collect(openAiCompatibleProvider({ ...LOCAL, key: "test-key-not-real" }, script.fetch));
    expect(script.requests[0].headers.authorization).toBe("Bearer test-key-not-real");
  });

  it("sends tool calls with JSON arguments and each result as a tool message", () => {
    expect(
      toChatMessages([
        ...ASK,
        { role: "assistant", text: "", toolCalls: [{ id: "c1", name: "set_material", input: { name: "Clay" } }] },
        { role: "tool", results: [{ id: "c1", content: "No material named Clay.", isError: true }] },
      ]),
    ).toEqual([
      { role: "user", content: "Raise the cohesion of Clay and run it." },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "set_material", arguments: '{"name":"Clay"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "Error: No material named Clay." },
    ]);
  });

  it("sends the images of results in a user message after the tool messages", () => {
    expect(
      toChatMessages([
        ...ASK,
        { role: "assistant", text: "", toolCalls: [{ id: "c2", name: "get_sheet_image", input: {} }] },
        { role: "tool", results: [{ id: "c2", content: '{"ok":true}', images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }] }] },
      ]).slice(2),
    ).toEqual([
      { role: "tool", tool_call_id: "c2", content: '{"ok":true}' },
      {
        role: "user",
        content: [
          { type: "text", text: "The image of the result of tool call c2." },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
    ]);
  });

  it("marks a strict tool (the basic set) as strict, and the others not", async () => {
    const script = scriptedFetch([{ body: recording("openai-text.sse") }]);
    const strict: AssistantTool = {
      name: "set_options",
      description: "Changes the method or the slices.",
      inputSchema: { type: "object", properties: { slices: { type: ["integer", "null"] } }, required: ["slices"], additionalProperties: false },
      strict: true,
    };
    const provider = openAiCompatibleProvider(LOCAL, script.fetch);
    for await (const ev of provider.stream(ASK, [strict, TOOLS[1]], new AbortController().signal)) void ev;
    expect((script.requests[0].body as { tools: unknown[] }).tools).toEqual([
      { type: "function", function: { name: "set_options", description: strict.description, parameters: strict.inputSchema, strict: true } },
      { type: "function", function: { name: "run_analysis", description: "Run the analysis.", parameters: TOOLS[1].inputSchema } },
    ]);
  });

  it("accepts a stream that closes after its finish_reason without [DONE]", async () => {
    const body = recording("openai-text.sse").replace("data: [DONE]\n", "");
    const script = scriptedFetch([{ body }]);
    expect((await collect(openAiCompatibleProvider(LOCAL, script.fetch))).at(-1)).toEqual({ type: "stop", reason: "end" });
  });
});

describe("errors and cancel", () => {
  it.each<[number, string]>([
    [401, "api.anthropic.com did not accept the key. Check the key in the AI assistant settings."],
    [404, "api.anthropic.com has no such endpoint or model. Check the base URL and the model name."],
    [429, "api.anthropic.com is limiting requests. Wait a moment and try again."],
    [500, "api.anthropic.com could not answer (HTTP 500). Try again later."],
    [400, "api.anthropic.com refused the request (HTTP 400: model: unknown model). Check the model name and the settings."],
  ])("HTTP %i is one sentence saying what to do", async (status, message) => {
    const body = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "model: unknown model" } });
    const script = scriptedFetch([{ status, body } satisfies ScriptedAnswer]);
    expect(await collect(anthropicProvider(ANTHROPIC, script.fetch))).toEqual([{ type: "error", message }]);
  });

  it("a host that cannot be reached is an error event", async () => {
    const script = scriptedFetch([new TypeError("fetch failed")]);
    expect(await collect(openAiCompatibleProvider(LOCAL, script.fetch))).toEqual([
      { type: "error", message: "Could not reach localhost:11434. Check the address and the network connection." },
    ]);
  });

  it("an abort while streaming rejects with the AbortError, after the events so far", async () => {
    const script = scriptedFetch([{ body: recording("openai-tool-call.sse"), chunk: 40, hangAfter: 14 }]);
    const controller = new AbortController();
    const events: AssistantStreamEvent[] = [];
    const run = (async () => {
      for await (const ev of openAiCompatibleProvider(LOCAL, script.fetch).stream(ASK, TOOLS, controller.signal)) {
        events.push(ev);
        controller.abort();
      }
    })();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(events.length).toBe(1);
  });

  it("the host guard refuses any other host and every redirect", async () => {
    const script = scriptedFetch([{ body: "" }]);
    const guarded = hostGuardedFetch(script.fetch, "api.anthropic.com");
    await expect(guarded("https://elsewhere.example/v1/messages", {})).rejects.toThrow("Requests may go only to api.anthropic.com.");
    await expect(guarded("https://api.anthropic.com.elsewhere.example/v1", {})).rejects.toThrow();
    expect(script.requests).toEqual([]);
    await guarded("https://api.anthropic.com/v1/messages", { method: "POST" });
    expect(script.requests[0].init.redirect).toBe("error");
  });
});
