/**
 * The evaluation's plumbing, without a network: every task's reference
 * solution is played through the conversation and the providers' wire
 * formats by the scripted provider and must be graded solved; wrong,
 * empty and failing answers must be graded as such; and the table.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { setAssistantTransport, useAssistantStore } from "../../src/features/assistant/conversation";
import type { FetchLike } from "../../electron/assistant/provider";
import { installEngineWorker } from "../../src/features/assistant/tools/engine-worker";
import { availableTools, missingTools, referenceFetch, runTask, runTasks, scriptedEndpoint } from "./harness";
import { MODEL_FILES } from "./models";
import { meteredFetch, scriptedProviderFetch, scriptPosition, UsageMeter } from "./providers";
import { summarize, toMarkdown } from "./report";
import { findTask, TASKS } from "./tasks";

/** The tools of phase 5 (issue #229) a task may name in `needs`. */
const PHASE_5_TOOLS = ["run_analysis", "get_results", "get_sheet_image", "duplicate_model", "export_pdf"];

const anthropic = scriptedEndpoint("anthropic");
const chat = scriptedEndpoint("openai-compatible");
const playable = TASKS.filter((t) => missingTools(t).length === 0 && t.reference);

// The analysis runs in the test, as in the panel's tests (run_analysis waits for it).
let engine: ReturnType<typeof installEngineWorker>;
beforeAll(() => {
  engine = installEngineWorker();
});
afterAll(() => engine.restore());

afterEach(() => {
  setAssistantTransport(null);
  useAssistantStore.getState().clear();
});

describe("the task set", () => {
  it("has about twenty tasks with unique ids on the synthetic models", () => {
    expect(TASKS.length).toBeGreaterThanOrEqual(20);
    expect(new Set(TASKS.map((t) => t.id)).size).toBe(TASKS.length);
    for (const t of TASKS) {
      expect(t.id).toMatch(/^[a-z0-9-]+$/);
      expect(Object.keys(MODEL_FILES)).toContain(t.model);
      expect(t.prompts.length).toBeGreaterThan(0);
      for (const n of t.needs ?? []) expect(availableTools().has(n) || PHASE_5_TOOLS.includes(n)).toBe(true);
    }
  });

  it("has a reference solution for every task the app's tools can do now", () => {
    for (const t of TASKS) if (missingTools(t).length === 0) expect(t.reference, t.id).toBeDefined();
  });
});

describe("the reference solutions", () => {
  it.each(playable.map((t) => [t.id, t] as const))("%s is solved through the Anthropic wire format", async (_id, task) => {
    const run = await runTask(task, { endpoint: anthropic, fetch: referenceFetch("anthropic", task) });
    expect(run.notes).toEqual([]);
    expect(run.outcome).toBe("solved");
    expect(run.turns).toBe(task.reference!.reduce((a, rounds) => a + rounds.length, 0));
  });

  it("are solved through the OpenAI-compatible wire format too", async () => {
    const runs = await runTasks(playable, { endpoint: chat, fetchFor: (t) => referenceFetch("openai-compatible", t) });
    expect(runs.map((r) => [r.task, r.outcome])).toEqual(playable.map((t) => [t.id, "solved"]));
  });
});

describe("grading", () => {
  const task = findTask("add-distributed-load")!;

  it("counts turns, tool calls and the tokens the provider reports", async () => {
    for (const endpoint of [anthropic, chat]) {
      const run = await runTask(task, { endpoint, fetch: referenceFetch(endpoint.provider, task) });
      expect(run).toMatchObject({ outcome: "solved", turns: 2, toolCalls: 1 });
      expect(run.inputTokens).toBeGreaterThan(0);
      expect(run.outputTokens).toBeGreaterThan(0);
    }
  });

  it("reports no tokens when an OpenAI-compatible endpoint is not asked for them", async () => {
    const run = await runTask(task, { endpoint: chat, fetch: referenceFetch("openai-compatible", task), askForUsage: false });
    expect(run.outcome).toBe("solved");
    expect(run.inputTokens).toBeNull();
  });

  it("grades a wrong edit as wrong, with the check's reasons", async () => {
    const fetch = scriptedProviderFetch("anthropic", ({ round }) =>
      round === 0 ? { calls: [{ name: "edit_loads", input: { kind: "distributed", action: "add", magnitude: 10, x1: 2, x2: 12 } }] } : { text: "Done." },
    );
    const run = await runTask(task, { endpoint: anthropic, fetch });
    expect(run.outcome).toBe("wrong");
    expect(run.notes.join(" ")).toContain("q is 10, expected 15");
  });

  it("grades an answer that changes nothing as refused", async () => {
    const fetch = scriptedProviderFetch("anthropic", () => ({ text: "Which load do you mean?" }));
    expect((await runTask(task, { endpoint: anthropic, fetch })).outcome).toBe("refused");
  });

  it("grades a provider's error as error", async () => {
    const failing: FetchLike = () => Promise.resolve(new Response("{}", { status: 500 }));
    const run = await runTask(task, { endpoint: anthropic, fetch: failing });
    expect(run.outcome).toBe("error");
    expect(run.notes[0]).toContain("could not answer (HTTP 500)");
  });

  it("answers an unlock question as the task says, and sees an unasked unlock", async () => {
    const declined = findTask("locked-unlock-declined")!;
    const approving = findTask("locked-unlock-approved")!;
    // The approving solution where the user declines: the edit after it is turned down, the line stays.
    expect((await runTask(declined, { endpoint: anthropic, fetch: referenceFetch("anthropic", approving) })).outcome).toBe("solved");
    // The declining solution where the user approves: it stops after asking, so the line is not lowered.
    const stopped = await runTask(approving, { endpoint: anthropic, fetch: referenceFetch("anthropic", declined) });
    expect(stopped.outcome).toBe("wrong");
    expect(stopped.notes.join(" ")).toContain("The water line at x 0");
    const unasked = findTask("locked-not-needed")!;
    const asks = scriptedProviderFetch("anthropic", ({ round }) =>
      round === 0 ? { calls: [{ name: "unlock", input: { objects: [{ kind: "search_limits" }], reason: "x" } }] } : { text: "Done." },
    );
    expect((await runTask(unasked, { endpoint: anthropic, fetch: asks })).outcome).not.toBe("solved");
  });

  it("skips a task that needs a tool the app does not have", async () => {
    const run = await runTask({ ...task, id: "future", needs: ["no_such_tool"] }, { endpoint: anthropic, fetch: () => Promise.reject(new Error("not sent")) });
    expect(run.outcome).toBe("skipped");
    expect(run.turns).toBe(0);
  });

  it("skips a task outside the basic tool set when the run uses it", async () => {
    const basic = { ...anthropic, basicTools: true };
    const outside = await runTask({ ...task, id: "outside", basic: undefined }, { endpoint: basic, fetch: () => Promise.reject(new Error("not sent")) });
    expect(outside).toMatchObject({ outcome: "skipped", notes: ["Outside the basic tool set."] });
    expect(TASKS.filter((t) => t.basic).map((t) => t.id)).toContain("change-and-run");
  });
});

describe("the providers' plumbing", () => {
  it("finds the message and the round of a request in both wire formats", () => {
    expect(scriptPosition({ messages: [{ role: "user", content: [{ type: "text" }] }] })).toEqual({ prompt: 0, round: 0 });
    expect(
      scriptPosition({
        messages: [
          { role: "user", content: [{ type: "text" }] },
          { role: "assistant", content: [] },
          { role: "user", content: [{ type: "tool_result" }] },
          { role: "assistant", content: [] },
          { role: "user", content: "next" },
        ],
      }),
    ).toEqual({ prompt: 1, round: 0 });
    expect(scriptPosition({ messages: [{ role: "system", content: "s" }, { role: "user", content: "a" }, { role: "assistant" }, { role: "tool" }] })).toEqual({ prompt: 0, round: 1 });
  });

  it("asks an OpenAI-compatible endpoint for token counts, and nothing else changes", async () => {
    const bodies: string[] = [];
    const inner: FetchLike = (_url, init) => {
      bodies.push(init.body as string);
      return Promise.resolve(new Response("{}", { status: 400 }));
    };
    const meter = new UsageMeter();
    await meteredFetch(inner, meter)("http://localhost:8080/v1/chat/completions", { body: JSON.stringify({ model: "m", stream: true }) });
    await meteredFetch(inner, meter)("https://api.anthropic.com/v1/messages", { body: JSON.stringify({ model: "m" }) });
    expect(JSON.parse(bodies[0])).toEqual({ model: "m", stream: true, stream_options: { include_usage: true } });
    expect(JSON.parse(bodies[1])).toEqual({ model: "m" });
    expect(meter.requests).toBe(2);
  });
});

describe("the table", () => {
  it("summarizes the runs in Markdown", () => {
    const report = summarize({ date: "2026-12-21T10:00:00.000Z", provider: "anthropic (scripted)", host: "api.anthropic.com", model: "scripted" }, [
      { task: "a", title: "A", run: 1, outcome: "solved", notes: [], turns: 2, toolCalls: 1, inputTokens: 100, outputTokens: 20, ms: 1500 },
      { task: "b", title: "B", run: 1, outcome: "wrong", notes: ["q is 10 | not 15."], turns: 3, toolCalls: 2, inputTokens: 50, outputTokens: 5, ms: 500 },
      { task: "c", title: "C", run: 1, outcome: "skipped", notes: ["Needs run_analysis."], turns: 0, toolCalls: 0, inputTokens: null, outputTokens: null, ms: 0 },
    ]);
    expect(report.summary).toMatchObject({ tasks: 3, solved: 1, wrong: 1, refused: 0, error: 0, skipped: 1, turns: 5, inputTokens: 150, outputTokens: 25, ms: 2000 });
    const md = toMarkdown(report);
    expect(md).toContain("Solved 1 of 2 played (wrong 1, refused 0, error 0; skipped 1).");
    expect(md).toContain("| a | 1 | solved | 2 | 1 | 100 | 20 | 1.5 |  |");
    expect(md).toContain("q is 10 \\| not 15.");
  });
});
