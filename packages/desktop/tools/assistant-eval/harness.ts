/**
 * Plays a task through the app's own conversation (conversation.ts: the
 * loop, the tools, the turn's undo step, the unlock questions) with a
 * transport of providers.ts in place of the main process, answers the
 * unlock questions as the task says, and grades the result with the
 * task's check.
 *
 * Outcomes: "solved" (the check passed), "refused" (it failed and the
 * model changed nothing: it declined, asked back or only answered),
 * "wrong" (it failed after changes), "error" (it failed and the provider
 * or the loop reported an error), "skipped" (the task needs a tool the app
 * does not have yet).
 */
import { setAssistantTransport, useAssistantStore, type ConversationEntry } from "../../src/features/assistant/conversation";
import { ASSISTANT_TOOLS } from "../../src/features/assistant/tools";
import { useAppStore } from "../../src/store/app-store";
import type { FetchLike } from "../../electron/assistant/provider";
import type { AssistantProviderKind } from "../../src/features/assistant/protocol";
import { snapshotOf, type AnalysisRun, type CheckContext } from "./checks";
import { loadStartModel } from "./models";
import { evalTransport, meteredFetch, scriptedProviderFetch, UsageMeter, type EvalEndpoint, type Script } from "./providers";
import type { EvalTask } from "./tasks";

export type Outcome = "solved" | "wrong" | "refused" | "error" | "skipped";

export interface TaskRun {
  task: string;
  title: string;
  /** Which run of the task (1-based), with --repeat. */
  run: number;
  outcome: Outcome;
  /** Why the check failed, the errors shown, or why it was skipped. */
  notes: string[];
  /** Requests to the provider (rounds of the loop, over all prompts). */
  turns: number;
  toolCalls: number;
  /** As the provider reported them; null when it reported none. */
  inputTokens: number | null;
  outputTokens: number | null;
  ms: number;
}

/** The tools the app has now (a task needing another is skipped). */
export function availableTools(): Set<string> {
  return new Set(ASSISTANT_TOOLS.map((t) => t.name));
}

export function missingTools(task: EvalTask, tools = availableTools()): string[] {
  return (task.needs ?? []).filter((n) => !tools.has(n));
}

/** The scripted provider's endpoint: never reached over a network (its fetch is the script). */
export function scriptedEndpoint(provider: AssistantProviderKind): EvalEndpoint {
  return provider === "anthropic"
    ? { provider, config: { baseUrl: "https://api.anthropic.com/v1", host: "api.anthropic.com", model: "scripted", key: "scripted" } }
    : { provider, config: { baseUrl: "http://localhost:8080/v1", host: "localhost:8080", model: "scripted", key: null } };
}

/** A task's reference solution as a script (an answer without a round ends the turn). */
export function referenceScript(task: EvalTask): Script {
  return ({ prompt, round }) => {
    const rounds = task.reference?.[prompt];
    if (!rounds) throw new Error(`The task ${task.id} has no reference answer for message ${prompt + 1}.`);
    const next = rounds[round];
    return next ? next(useAppStore.getState()) : { text: "Done." };
  };
}

export interface RunOptions {
  endpoint: EvalEndpoint;
  /** The network's fetch, or a scripted provider's. */
  fetch: FetchLike;
  askForUsage?: boolean;
  run?: number;
  /** The longest a prompt may take before it is stopped (ms). */
  timeoutMs?: number;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** Runs one task and grades it. */
export async function runTask(task: EvalTask, opts: RunOptions): Promise<TaskRun> {
  const base = { task: task.id, title: task.title, run: opts.run ?? 1 };
  if (opts.endpoint.basicTools && !task.basic) {
    return { ...base, outcome: "skipped", notes: ["Outside the basic tool set."], turns: 0, toolCalls: 0, inputTokens: null, outputTokens: null, ms: 0 };
  }
  const missing = missingTools(task);
  if (missing.length > 0) {
    return { ...base, outcome: "skipped", notes: [`Needs ${missing.join(", ")} (issue #229).`], turns: 0, toolCalls: 0, inputTokens: null, outputTokens: null, ms: 0 };
  }

  loadStartModel(task.model);
  const conversation = useAssistantStore.getState();
  conversation.clear();
  const start = snapshotOf(useAppStore.getState());
  const meter = new UsageMeter();
  const log = { toolCalls: [] as { id: string; name: string; input: unknown }[] };
  setAssistantTransport(evalTransport(opts.endpoint, meteredFetch(opts.fetch, meter, opts.askForUsage ?? true), log));

  // The user's answer to each unlock question, once the turn waits for it.
  const answered = new Set<string>();
  const unsubscribe = useAssistantStore.subscribe((s) => {
    for (const e of s.entries) {
      if (e.kind !== "confirm" || e.answer !== null || answered.has(e.callId)) continue;
      answered.add(e.callId);
      setTimeout(() => useAssistantStore.getState().answer(e.callId, task.unlock === "approve"), 0);
    }
  });

  // Every analysis that finishes, with the materials it ran on (a copy of a model starts without a result).
  const runs: AnalysisRun[] = [];
  const unsubscribeRuns = useAppStore.subscribe((s, prev) => {
    if (s.runState === "done" && s.result && s.result !== prev.result) {
      runs.push({ modelId: s.activeModelId, minFOS: s.result.minFOS, materials: s.materials });
    }
  });

  const began = performance.now();
  const answers: string[] = [];
  try {
    for (const prompt of task.prompts) {
      const before = useAssistantStore.getState().entries.length;
      const timer = setTimeout(() => useAssistantStore.getState().stop(), opts.timeoutMs ?? 300_000);
      try {
        await useAssistantStore.getState().send(prompt);
      } finally {
        clearTimeout(timer);
      }
      const added = useAssistantStore.getState().entries.slice(before);
      answers.push(added.flatMap((e) => (e.kind === "assistant" ? [e.text] : [])).join("\n"));
      await tick();
    }
    await meter.settle();
  } finally {
    unsubscribe();
    unsubscribeRuns();
    setAssistantTransport(null);
  }
  const ms = Math.round(performance.now() - began);

  const entries: ConversationEntry[] = useAssistantStore.getState().entries;
  const changes = entries.flatMap((e) => (e.kind === "changes" ? e.changes : []));
  const errors = entries.flatMap((e) => (e.kind === "notice" && e.tone === "error" ? [e.text] : []));
  const ctx: CheckContext = {
    state: useAppStore.getState(),
    start,
    answers,
    text: answers.join("\n"),
    confirmations: entries.flatMap((e) => (e.kind === "confirm" ? [{ question: e.question, answer: e.answer }] : [])),
    changes,
    toolCalls: log.toolCalls.map(({ name, input }) => ({ name, input })),
    runs,
  };
  let check;
  try {
    check = task.check(ctx);
  } catch (err) {
    check = { ok: false, failures: [`The check failed to run: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const outcome: Outcome = check.ok ? "solved" : errors.length > 0 ? "error" : changes.length === 0 ? "refused" : "wrong";
  return {
    ...base,
    outcome,
    notes: [...errors, ...(check.ok ? [] : check.failures)],
    turns: meter.requests,
    toolCalls: log.toolCalls.length,
    inputTokens: meter.reported ? meter.inputTokens : null,
    outputTokens: meter.reported ? meter.outputTokens : null,
    ms,
  };
}

/** Runs tasks one after the other, each `repeat` times. */
export async function runTasks(
  tasks: readonly EvalTask[],
  opts: Omit<RunOptions, "run" | "fetch"> & { fetchFor: (task: EvalTask) => FetchLike; repeat?: number; onRun?: (run: TaskRun) => void },
): Promise<TaskRun[]> {
  const runs: TaskRun[] = [];
  for (const task of tasks) {
    for (let run = 1; run <= (opts.repeat ?? 1); run++) {
      const result = await runTask(task, { ...opts, fetch: opts.fetchFor(task), run });
      runs.push(result);
      opts.onRun?.(result);
      if (result.outcome === "skipped") break;
    }
  }
  return runs;
}

/** A scripted fetch that plays a task's reference solution. */
export function referenceFetch(provider: AssistantProviderKind, task: EvalTask): FetchLike {
  return scriptedProviderFetch(provider, referenceScript(task));
}
