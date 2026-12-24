// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { AssistantMessage, AssistantStreamEvent, AssistantTool } from "../../src/features/assistant/protocol";
import {
  INTERLEAVED_CALLS,
  INTERLEAVED_EVENTS,
  INTERLEAVED_MESSAGE,
  INTERLEAVED_TEXT,
  INTERLEAVED_THINKING,
} from "../../src/features/assistant/interleaved-answer";
import { ANTHROPIC_MAX_TOKENS, ANTHROPIC_VERSION, anthropicProvider, toAnthropicMessages } from "./anthropic";
import { fetchModelList } from "./models";
import { MAX_CALLS, openAiCompatibleProvider, toChatMessages } from "./openai-compatible";
import { hostGuardedFetch, type AssistantProvider, type ProviderConfig } from "./provider";
import { recording, scriptedFetch, type ScriptedAnswer } from "./scripted-provider";
import { readBodyText } from "./provider";
import { parseStreamRequest } from "./validate";
import { MAX_ANSWER_CHARS, MAX_IDLE_MS, MAX_SSE_CHARS, readSse, StreamLimitError } from "./sse";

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

  it("stops reading a line, or an event, that never ends", async () => {
    const chunk = new TextEncoder().encode("x".repeat(1_000_000));
    const endless = (prefix: string) => {
      let first = true;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(first ? new TextEncoder().encode(prefix) : chunk);
          first = false;
        },
      });
    };
    const drain = async (body: ReadableStream<Uint8Array>) => {
      for await (const _event of readSse(body)) void _event;
    };
    await expect(drain(endless("data: "))).rejects.toThrow(/too long/);
    // Many lines of one event, each short.
    const lines = new TextEncoder().encode(`data: ${"y".repeat(99_990)}\n`);
    const manyLines = new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(lines) });
    await expect(drain(manyLines)).rejects.toThrow(/too long/);
    expect(MAX_SSE_CHARS).toBeGreaterThanOrEqual(1_000_000);
  });

  it("stops reading an answer that never ends, though every event is short", async () => {
    const event = new TextEncoder().encode(`data: ${"z".repeat(990)}\n\n`);
    const endless = new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(event) });
    let events = 0;
    const drain = async () => {
      for await (const event of readSse(endless, { maxChars: 50_000 })) events += event.data ? 1 : 0;
    };
    await expect(drain()).rejects.toMatchObject({ name: "StreamLimitError", limit: "length" });
    expect(events).toBeGreaterThan(40);
    expect(events).toBeLessThanOrEqual(50);
    expect(MAX_ANSWER_CHARS).toBeGreaterThan(MAX_SSE_CHARS);
  });

  it("stops waiting for a host that holds the connection open without sending, and closes it", async () => {
    let cancelled = false;
    const silent = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode("data: first\n\n")),
      cancel: () => {
        cancelled = true;
      },
    });
    const seen: string[] = [];
    const drain = async () => {
      for await (const ev of readSse(silent, { idleMs: 30 })) seen.push(ev.data);
    };
    await expect(drain()).rejects.toBeInstanceOf(StreamLimitError);
    expect(seen).toEqual(["first"]);
    expect(cancelled).toBe(true);
    expect(MAX_IDLE_MS).toBeGreaterThanOrEqual(120_000);
  });

  it("reads a body only up to its limit", async () => {
    expect(await readBodyText(new Response("short"), 10)).toBe("short");
    expect(await readBodyText(new Response("x".repeat(11)), 10)).toBeNull();
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1000));
      },
    });
    expect(await readBodyText(new Response(endless), 5000)).toBeNull();
    expect(pulled).toBeLessThan(20);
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

describe("a tool call that did not arrive whole", () => {
  const UNREADABLE = (host: string) => expect.objectContaining({ type: "error", message: expect.stringContaining(`${host} sent an answer cSlope could not read`) });
  const anthropicCut = (stop: string) =>
    [
      `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_fixture_01","name":"set_material","input":{}}}`,
      `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"name\\": \\"Cl"}}`,
      `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}`,
      `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"${stop}","stop_sequence":null}}`,
      `event: message_stop\ndata: {"type":"message_stop"}`,
      "",
    ].join("\n\n");
  const chunk = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const call = (index: number | undefined, id: string, name: string, args: string) => ({
    tool_calls: [{ ...(index === undefined ? {} : { index }), id, type: "function", function: { name, arguments: args } }],
  });

  it("Anthropic: cut off by the length limit, the call is dropped and the stop says the limit", async () => {
    const script = scriptedFetch([{ body: anthropicCut("max_tokens") }]);
    expect(await collect(anthropicProvider(ANTHROPIC, script.fetch))).toEqual([{ type: "stop", reason: "max_tokens" }]);
  });

  it("Anthropic: with any other stop reason it is an answer that could not be read", async () => {
    const script = scriptedFetch([{ body: anthropicCut("tool_use") }]);
    expect(await collect(anthropicProvider(ANTHROPIC, script.fetch))).toEqual([UNREADABLE("api.anthropic.com")]);
  });

  it("OpenAI-compatible: cut off by the length limit, the whole calls are kept and the cut one dropped", async () => {
    const body =
      chunk(call(0, "call_a", "run_analysis", "{}")) + chunk(call(1, "call_b", "set_material", '{"name": "Cl')) + chunk({}, "length") + "data: [DONE]\n\n";
    const script = scriptedFetch([{ body }]);
    expect(await collect(openAiCompatibleProvider(LOCAL, script.fetch))).toEqual([
      { type: "tool_call", call: { id: "call_a", name: "run_analysis", input: {} } },
      { type: "stop", reason: "max_tokens" },
    ]);
  });

  it("OpenAI-compatible: an answer that keeps opening calls is stopped as one that could not be read", async () => {
    const calls = (n: number) =>
      Array.from({ length: n }, (_, i) => chunk(call(i, `call_${i}`, "run_analysis", "{}"))).join("") + chunk({}, "tool_calls") + "data: [DONE]\n\n";
    const most = await collect(openAiCompatibleProvider(LOCAL, scriptedFetch([{ body: calls(MAX_CALLS) }]).fetch));
    expect(most.filter((e) => e.type === "tool_call")).toHaveLength(MAX_CALLS);
    expect(most.at(-1)).toEqual({ type: "stop", reason: "tool_calls" });
    expect(await collect(openAiCompatibleProvider(LOCAL, scriptedFetch([{ body: calls(MAX_CALLS + 1) }]).fetch))).toEqual([UNREADABLE("localhost:11434")]);
  });

  it("OpenAI-compatible: with any other finish reason it is an answer that could not be read", async () => {
    const body = chunk(call(0, "call_b", "set_material", '{"name": "Cl')) + chunk({}, "tool_calls") + "data: [DONE]\n\n";
    const script = scriptedFetch([{ body }]);
    expect(await collect(openAiCompatibleProvider(LOCAL, script.fetch))).toEqual([UNREADABLE("localhost:11434")]);
  });

  it.each<[string, number | undefined]>([
    ["index 0 for each", 0],
    ["no index", undefined],
  ])("OpenAI-compatible: whole calls sent with %s are kept apart by their ids", async (_name, index) => {
    const body =
      chunk(call(index, "call_a", "set_material", '{"name": "Clay", "cohesion": 12.5}')) +
      chunk(call(index, "call_b", "run_analysis", "{}")) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n";
    const script = scriptedFetch([{ body }]);
    expect(await collect(openAiCompatibleProvider(LOCAL, script.fetch))).toEqual(withIds("call_a", "call_b").slice(2));
  });
});

describe("errors and cancel", () => {
  it.each<[number, string]>([
    [401, "api.anthropic.com did not accept the key. Check the key in the assistant settings."],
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

describe("effort and thinking (issue #240)", () => {
  const THOUGHT = [
    { type: "thinking" as const, thinking: "", signature: "fixture-signature-0001" },
    { type: "redacted_thinking" as const, data: "fixture-redacted-0001" },
  ];

  it("passes thinking blocks on, whole and in order, before the tool call", async () => {
    const script = scriptedFetch([{ body: recording("anthropic-thinking-tool-use.sse"), chunk: 9 }]);
    expect(await collect(anthropicProvider(ANTHROPIC, script.fetch))).toEqual([
      { type: "thinking", block: THOUGHT[0] },
      { type: "thinking", block: THOUGHT[1] },
      { type: "tool_call", call: { id: "toolu_fixture_09", name: "run_analysis", input: {} } },
      { type: "stop", reason: "tool_calls" },
    ]);
  });

  it("sends thinking blocks back first in the assistant's content, unchanged; the chat format leaves them out", () => {
    const messages: AssistantMessage[] = [
      ...ASK,
      { role: "assistant", text: "Running it.", toolCalls: [{ id: "t1", name: "run_analysis", input: {} }], thinking: THOUGHT },
      { role: "tool", results: [{ id: "t1", content: "F = 1.32" }] },
    ];
    expect(toAnthropicMessages(messages)[1]).toEqual({
      role: "assistant",
      content: [...THOUGHT, { type: "text", text: "Running it." }, { type: "tool_use", id: "t1", name: "run_analysis", input: {} }],
    });
    expect(JSON.stringify(toChatMessages(messages))).not.toContain("fixture-signature");
  });

  it("asks the Anthropic API for an effort and room for thinking only when the configuration has them", async () => {
    const script = scriptedFetch([{ body: recording("anthropic-text.sse") }, { body: recording("anthropic-text.sse") }]);
    await collect(anthropicProvider({ ...ANTHROPIC, effort: "high", maxTokens: 32000 }, script.fetch));
    await collect(anthropicProvider(ANTHROPIC, script.fetch));
    expect(script.requests[0].body).toMatchObject({ output_config: { effort: "high" }, max_tokens: 32000 });
    expect(script.requests[1].body).not.toHaveProperty("output_config");
    expect(script.requests[1].body).toMatchObject({ max_tokens: ANTHROPIC_MAX_TOKENS });
  });

  it("sends reasoning_effort to an OpenAI-compatible endpoint only when the configuration has an effort", async () => {
    const script = scriptedFetch([{ body: recording("openai-text.sse") }, { body: recording("openai-text.sse") }]);
    await collect(openAiCompatibleProvider({ ...LOCAL, effort: "low" }, script.fetch));
    await collect(openAiCompatibleProvider(LOCAL, script.fetch));
    expect(script.requests[0].body).toMatchObject({ reasoning_effort: "low" });
    expect(script.requests[1].body).not.toHaveProperty("reasoning_effort");
  });
});

describe("model lists (issue #240)", () => {
  it("reads the Anthropic list: names, effort levels from the capabilities, thinking and the model's max_tokens, over pages", async () => {
    const page1 = {
      data: [
        {
          type: "model",
          id: "fixture-large",
          display_name: "Fixture large",
          max_tokens: 64000,
          capabilities: {
            effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, max: { supported: true }, xhigh: null },
            thinking: { supported: true, types: { adaptive: { supported: true } } },
          },
        },
        { type: "model", id: "fixture-small", display_name: "Fixture small", max_tokens: 8192, capabilities: { effort: { supported: false }, thinking: { supported: false } } },
      ],
      has_more: true,
      last_id: "fixture-small",
    };
    const page2 = { data: [{ type: "model", id: "fixture-old", display_name: "Fixture old", capabilities: null }, { id: 7 }], has_more: false, last_id: "fixture-old" };
    const script = scriptedFetch([{ body: JSON.stringify(page1) }, { body: JSON.stringify(page2) }]);
    const listed = await fetchModelList("anthropic", ANTHROPIC, hostGuardedFetch(script.fetch, ANTHROPIC.host));
    expect(listed).toEqual({
      ok: true,
      models: [
        { id: "fixture-large", name: "Fixture large", efforts: ["low", "medium", "high"], thinking: true, maxTokens: 64000 },
        { id: "fixture-small", name: "Fixture small", efforts: [], thinking: false, maxTokens: 8192 },
        { id: "fixture-old", name: "Fixture old", efforts: [], thinking: false, maxTokens: null },
      ],
    });
    expect(script.requests.map((r) => r.url)).toEqual([
      "https://api.anthropic.com/v1/models?limit=1000",
      "https://api.anthropic.com/v1/models?limit=1000&after_id=fixture-small",
    ]);
    expect(script.requests[0].init.method).toBe("GET");
    expect(script.requests[0].headers["x-api-key"]).toBe("test-key-not-real");
    expect(script.requests[0].headers["anthropic-version"]).toBe(ANTHROPIC_VERSION);
    expect(script.requests[0].init.redirect).toBe("error");
  });

  it("reads an OpenAI-compatible list (ids only, no effort), without a key when none is set", async () => {
    const body = { object: "list", data: [{ id: "local-model", object: "model", created: 0, owned_by: "me" }, { id: "local-coder", object: "model" }] };
    const script = scriptedFetch([{ body: JSON.stringify(body) }]);
    expect(await fetchModelList("openai-compatible", LOCAL, script.fetch)).toEqual({
      ok: true,
      models: [
        { id: "local-model", name: "local-model", efforts: [], thinking: false, maxTokens: null },
        { id: "local-coder", name: "local-coder", efforts: [], thinking: false, maxTokens: null },
      ],
    });
    expect(script.requests[0].url).toBe("http://localhost:11434/v1/models");
    expect(script.requests[0].headers.authorization).toBeUndefined();
  });

  it.each<[string, ScriptedAnswer | Error, string]>([
    ["no list", { status: 404, body: "not found" }, "localhost:11434 did not send a list of models (HTTP 404). Type the model's name instead."],
    ["a refused key", { status: 401, body: "{}" }, "localhost:11434 did not accept the key. Check the key."],
    ["an unreadable list", { body: "<html>" }, "localhost:11434 sent a list of models cSlope could not read. Type the model's name instead."],
    ["an empty list", { body: '{"data":[]}' }, "localhost:11434 lists no models. Type the model's name instead."],
    ["no server", new TypeError("fetch failed"), "Could not reach localhost:11434. Check the address and the network connection, or type the model's name."],
  ])("says what to do after %s: type the model's name", async (_name, answer, error) => {
    const script = scriptedFetch([answer]);
    expect(await fetchModelList("openai-compatible", LOCAL, script.fetch)).toEqual({ ok: false, error });
  });
});

describe("the order of an answer's blocks (issue #267)", () => {
  // The answer of fixtures/anthropic-interleaved-thinking.sse (see interleaved-answer.ts).
  const [T1, REDACTED, T2] = INTERLEAVED_THINKING;
  const [CALL1, CALL2] = INTERLEAVED_CALLS;
  const TEXT = INTERLEAVED_TEXT;
  const KEPT = INTERLEAVED_MESSAGE;
  const RESULTS: AssistantMessage = { role: "tool", results: [{ id: CALL1.id, content: "{}" }, { id: CALL2.id, content: "F = 1.32" }] };
  const UNORDERED: AssistantMessage = { role: "assistant", text: KEPT.text, toolCalls: KEPT.toolCalls, thinking: KEPT.thinking };
  const request = (assistant: unknown) => ({ messages: [...ASK, assistant, RESULTS], tools: TOOLS });

  it("passes the events on in the order of the content blocks", async () => {
    const script = scriptedFetch([{ body: recording("anthropic-interleaved-thinking.sse"), chunk: 11 }]);
    expect(await collect(anthropicProvider(ANTHROPIC, script.fetch))).toEqual(INTERLEAVED_EVENTS);
    expect(INTERLEAVED_EVENTS.map((e) => e.type)).toEqual(["thinking", "tool_call", "thinking", "thinking", "text", "text", "tool_call", "stop"]);
  });

  it("writes the blocks back in the order they came, the thinking blocks unchanged", () => {
    const content = toAnthropicMessages([...ASK, KEPT, RESULTS])[1].content;
    expect(content).toEqual([
      T1,
      { type: "tool_use", ...CALL1 },
      REDACTED,
      T2,
      { type: "text", text: TEXT },
      { type: "tool_use", ...CALL2 },
    ]);
    expect([content[0], content[2], content[3]].map((b) => JSON.stringify(b))).toEqual([T1, REDACTED, T2].map((b) => JSON.stringify(b)));
  });

  it("writes text split by another block as two text blocks, and leaves out a piece of only white space", () => {
    const split: AssistantMessage = {
      role: "assistant",
      text: "First.\n\nThen.",
      toolCalls: [CALL1],
      thinking: [T1, T2],
      order: [{ text: 6 }, "thinking", { text: 2 }, "thinking", { text: 5 }, "call"],
    };
    expect(toAnthropicMessages([...ASK, split])[1].content).toEqual([
      { type: "text", text: "First." },
      T1,
      T2,
      { type: "text", text: "Then." },
      { type: "tool_use", ...CALL1 },
    ]);
  });

  it("writes a message without an order as before: thinking, text, calls", () => {
    const before = [T1, REDACTED, T2, { type: "text", text: TEXT }, { type: "tool_use", ...CALL1 }, { type: "tool_use", ...CALL2 }];
    expect(toAnthropicMessages([...ASK, UNORDERED, RESULTS])[1].content).toEqual(before);
    // An order that does not fit the message (never from the page: validate.ts refuses it) is not followed.
    expect(toAnthropicMessages([...ASK, { ...KEPT, order: ["call", "thinking"] }, RESULTS])[1].content).toEqual(before);
  });

  it("sends the same chat completions messages with or without an order", () => {
    const wire = toChatMessages([...ASK, KEPT, RESULTS]);
    expect(wire).toEqual(toChatMessages([...ASK, UNORDERED, RESULTS]));
    expect(wire[1]).toEqual({
      role: "assistant",
      content: TEXT,
      tool_calls: [
        { id: CALL1.id, type: "function", function: { name: "get_model", arguments: "{}" } },
        { id: CALL2.id, type: "function", function: { name: "get_results", arguments: "{}" } },
      ],
    });
    expect(JSON.stringify(wire)).not.toContain("fixture-signature");
  });

  it("accepts a request with an order that names every block once, and one without", () => {
    expect(parseStreamRequest(request(KEPT))?.messages[1]).toEqual(KEPT);
    expect(parseStreamRequest(request(UNORDERED))?.messages[1]).toEqual(UNORDERED);
    // Only the protocol's fields are passed on.
    expect(parseStreamRequest(request({ ...KEPT, order: ["thinking", "call", "thinking", "thinking", { text: TEXT.length, extra: 1 }, "call"] }))?.messages[1]).toEqual(KEPT);
  });

  it.each([
    ["not a list", "thinking"],
    ["an unknown entry", ["thinking", "call", "thinking", "thinking", { text: TEXT.length }, "call", "image"]],
    ["a thinking block left out", ["thinking", "call", "thinking", { text: TEXT.length }, "call"]],
    ["a call too many", ["thinking", "call", "thinking", "thinking", { text: TEXT.length }, "call", "call"]],
    ["text left over", ["thinking", "call", "thinking", "thinking", { text: TEXT.length - 1 }, "call"]],
    ["text past the end", ["thinking", "call", "thinking", "thinking", { text: TEXT.length + 1 }, "call"]],
    ["an empty piece of text", ["thinking", "call", "thinking", "thinking", { text: 0 }, { text: TEXT.length }, "call"]],
    ["a length that is not a whole number", ["thinking", "call", "thinking", "thinking", { text: 1.5 }, { text: TEXT.length - 1.5 }, "call"]],
    ["a length that is not a number", ["thinking", "call", "thinking", "thinking", { text: String(TEXT.length) }, "call"]],
    ["too many entries", Array.from({ length: 2000 }, () => "call")],
  ])("refuses a request whose order is malformed: %s", (_what, order) => {
    expect(parseStreamRequest(request({ ...KEPT, order }))).toBeNull();
  });
});
