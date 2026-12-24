/**
 * The assistant's conversation (issue #228): what the panel shows, the
 * messages the provider gets, and the loop of one turn. The user's message
 * is sent with the tools; the model's tool calls run through the turn
 * runner (tools/turn.ts) on the active model, their results go back, and
 * this repeats until the model stops. All changes of the turn are one undo
 * step, listed after the answer with an Undo link. After a run of the
 * analysis, the panel shows F from the app's result (tools/analysis.ts),
 * never from the model's text.
 *
 * Kept in memory only, never in the project file (DECISIONS.md, AI
 * assistant); cleared when another model becomes active, since a turn
 * works on the model it began on and the undo history is that model's.
 */
import { create } from "zustand";
import { performUndo, useAppStore } from "../../store/app-store";
import { onUndoHistoryCleared } from "../../store/slices/modelsSlice";
import {
  fetchAssistantModels,
  getAssistantSettings,
  removeAssistantKey,
  saveAssistantSettings,
  selectAssistantModel,
  streamAnswer,
} from "./client";
import { MAX_CALL_ID, TOOL_NAME } from "./protocol";
import type {
  AssistantBlockOrder,
  AssistantEffort,
  AssistantMessage,
  AssistantSettingsView,
  AssistantThinking,
  AssistantToolCall,
  AssistantToolResult,
} from "./protocol";
import { systemPrompt } from "./system-prompt";
import { AssistantTurn, hasRepeatedIds, toolDefinitions, toolSet, type PendingConfirmation, type ToolCallResult, type ToolDisplay } from "./tools";

/**
 * How the conversation and the settings screen reach the main process
 * (client.ts): the settings, a provider's model list, the model picked in
 * the panel, and the stream of an answer. The design-review captures and
 * the evaluation put a scripted one in its place (main.tsx exposes
 * `setAssistantTransport`), so that the panel can be shown working without
 * a provider; the parts a stand-in leaves out go to the main process.
 */
export interface AssistantTransport {
  getSettings: typeof getAssistantSettings;
  stream: typeof streamAnswer;
  saveSettings?: typeof saveAssistantSettings;
  removeKey?: typeof removeAssistantKey;
  fetchModels?: typeof fetchAssistantModels;
  select?: typeof selectAssistantModel;
}
const MAIN_PROCESS: Required<AssistantTransport> = {
  getSettings: getAssistantSettings,
  stream: streamAnswer,
  saveSettings: saveAssistantSettings,
  removeKey: removeAssistantKey,
  fetchModels: fetchAssistantModels,
  select: selectAssistantModel,
};
let transport: AssistantTransport = MAIN_PROCESS;
export function setAssistantTransport(next: AssistantTransport | null): void {
  transport = next ?? MAIN_PROCESS;
}
/** The transport in use, every part filled in. */
export const assistantTransport = (): Required<AssistantTransport> => ({ ...MAIN_PROCESS, ...transport });

/** The most rounds of tool calls in one turn; a model that keeps calling tools is stopped there. */
export const MAX_ROUNDS = 20;
/** The most tool calls of one round that are run; a round with more is answered with an error, none of it run. */
export const MAX_CALLS_PER_ROUND = 64;
/** The most copies of the model (duplicate_model) one turn may make. */
export const MAX_COPIES_PER_TURN = 3;

export type ConversationEntry =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string }
  | {
      id: string;
      kind: "confirm";
      callId: string;
      tool: string;
      question: string;
      reason: string;
      /** null while it waits for the user. */
      answer: "approved" | "declined" | null;
    }
  /** `hasStep`: the turn changed the model's data, so Undo can take it back. */
  | {
      id: string;
      kind: "changes";
      changes: string[];
      undone: boolean;
      hasStep: boolean;
      /** The user edited during the turn, so its changes are several undo steps: the panel's Undo cannot take them back as one. */
      severalSteps?: boolean;
    }
  /** A run's outcome as the app holds it (F from the store's result). */
  | { id: string; kind: "result"; display: ToolDisplay }
  | { id: string; kind: "notice"; tone: "error" | "muted"; text: string };

/** Whether requests can be sent with these settings, or what the user has to do first. */
export type Readiness = { ok: true; host: string } | { ok: false; reason: string };

export function readiness(s: AssistantSettingsView | null): Readiness {
  if (!s) return { ok: false, reason: "Reading the settings." };
  if (!s.provider || !s.host) return { ok: false, reason: "Set up a provider in File › Assistant settings to use the assistant." };
  if (!s.model) return { ok: false, reason: "Tick a model in File › Assistant settings to use the assistant." };
  if (s.consentHost !== s.host) return { ok: false, reason: `Allow sending to ${s.host} in File › Assistant settings first.` };
  if (s.provider === "anthropic" && !s.hasKey) return { ok: false, reason: `Enter a key for ${s.host} in File › Assistant settings.` };
  return { ok: true, host: s.host };
}

interface AssistantState {
  /** The panel is open (closed when the app starts). */
  open: boolean;
  /** The settings as last read (null: not read yet). */
  settings: AssistantSettingsView | null;
  entries: ConversationEntry[];
  /** A turn is running (streaming, running tools or waiting for the user). */
  running: boolean;
  setOpen: (open: boolean) => void;
  /** Read the settings again (after the settings dialog closed). */
  refreshSettings: () => Promise<AssistantSettingsView | null>;
  /**
   * Pick the model for the next request, and its effort (undefined: the
   * one remembered for it). The conversation stays: its messages are kept
   * in the app's own form and sent in the new provider's format.
   */
  selectModel: (providerId: string, model: string, effort?: AssistantEffort | null) => Promise<string | null>;
  /**
   * Send a message and run the turn that answers it; resolves when the turn
   * has ended, with false when the message was not taken (the settings no
   * longer allow sending, or an answer is running).
   */
  send: (text: string) => Promise<boolean>;
  /** Stop the running turn: the stream is cancelled and waiting confirmations are declined. */
  stop: () => void;
  /** The user's answer to a call waiting in the conversation. */
  answer: (callId: string, approved: boolean) => void;
  /** Whether Undo of a change list takes back exactly that turn (its step is the latest). */
  canUndo: (entryId: string) => boolean;
  /** Undo the turn of a change list (one undo step). */
  undoTurn: (entryId: string) => void;
  /** Forget the conversation (stops a running turn). */
  clear: () => void;
}

let nextId = 0;
const newId = () => `e${++nextId}`;

/**
 * A call as it is kept and sent back. A local model can name a tool in a
 * form the main process refuses in every later request ("functions.x", a
 * space): the name is kept in an accepted form, and the call is answered
 * with "There is no tool" so that the model can call the right one.
 */
export function usableCall(call: AssistantToolCall): AssistantToolCall {
  if (TOOL_NAME.test(call.name)) return call;
  return { ...call, name: call.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "unnamed" };
}
/** Ids the results cannot be tied to: missing, too long, or shared by two calls. */
const unusableIds = (calls: readonly AssistantToolCall[]) =>
  hasRepeatedIds(calls) || calls.some((c) => typeof c.id !== "string" || c.id.length === 0 || c.id.length > MAX_CALL_ID);

/**
 * The messages as they are sent: only the latest sheet image goes along
 * (an earlier one shows a model that has changed since, and every image
 * kept would be sent again with each request), and none once sending the
 * sheet as an image is off, which the main process would refuse.
 */
export function withLatestImageOnly(all: readonly AssistantMessage[], sendImage: boolean): AssistantMessage[] {
  let kept = !sendImage;
  const out: AssistantMessage[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i];
    if (m.role !== "tool" || !m.results.some((r) => r.images?.length)) {
      out.push(m);
      continue;
    }
    const results = [...m.results].reverse().map((r) => {
      if (!r.images?.length) return r;
      if (!kept) {
        kept = true;
        return r;
      }
      return { id: r.id, content: `${r.content} (The image is no longer attached.)`, ...(r.isError ? { isError: true } : {}) };
    });
    out.push({ role: "tool", results: results.reverse() });
  }
  return out.reverse();
}

/**
 * The order of an answer's blocks as streamed, for the message kept of it
 * (issue #267): without the blocks that are not kept, pieces of text that
 * then meet joined into one. undefined when it is the order written
 * without one (thinking, then the text, then the calls).
 */
export function keptOrder(streamed: AssistantBlockOrder, keepThinking: boolean, keepCalls: boolean): AssistantBlockOrder | undefined {
  const out: AssistantBlockOrder = [];
  for (const entry of streamed) {
    if (entry === "thinking" ? !keepThinking : entry === "call" ? !keepCalls : false) continue;
    const last = out[out.length - 1];
    if (typeof entry === "object" && typeof last === "object") last.text += entry.text;
    else out.push(typeof entry === "object" ? { text: entry.text } : entry);
  }
  const rank = (entry: AssistantBlockOrder[number]) => (entry === "thinking" ? 0 : entry === "call" ? 2 : 1);
  return out.every((entry, i) => i === 0 || rank(out[i - 1]) <= rank(entry)) ? undefined : out;
}

/** A message without its thinking blocks; its text and calls stay in their order. */
function withoutThinking(m: AssistantMessage): AssistantMessage {
  if (m.role !== "assistant" || !m.thinking) return m;
  const order = m.order && keptOrder(m.order, false, true);
  return { role: m.role, text: m.text, toolCalls: m.toolCalls, ...(order ? { order } : {}) };
}

/** The provider's messages of the conversation (not shown; kept with it). */
let messages: AssistantMessage[] = [];
/** Notes for the model about what the user did in the panel, sent with the next message (`entry`: the change list a note is about). */
let notes: { entry?: string; text: string }[] = [];
/** The turn of each change list, for its Undo. */
const turns = new Map<string, AssistantTurn>();
/** The running turn: its cancel, and the answers it waits for. */
let current: { controller: AbortController; waiting: Map<string, (approved: boolean) => void>; turn?: AssistantTurn } | null = null;
/** Bumped by `clear`: a turn of an earlier conversation stops touching the state. */
let generation = 0;

export const useAssistantStore = create<AssistantState>((set, get) => {
  const add = (entry: ConversationEntry) => set((s) => ({ entries: [...s.entries, entry] }));
  const patch = (id: string, change: Partial<ConversationEntry>) =>
    set((s) => ({ entries: s.entries.map((e) => (e.id === id ? ({ ...e, ...change } as ConversationEntry) : e)) }));

  /** Waits until the user answered every pending call, or the turn was stopped (then the rest are declined). */
  const waitForAnswers = (pending: PendingConfirmation[], run: NonNullable<typeof current>) =>
    new Map(
      pending.map((p) => [
        p.id,
        new Promise<boolean>((resolve) => {
          if (run.controller.signal.aborted) return resolve(false);
          run.waiting.set(p.id, resolve);
          run.controller.signal.addEventListener("abort", () => resolve(false), { once: true });
        }),
      ]),
    );

  async function runTurn(text: string): Promise<void> {
    const gen = generation;
    const live = () => gen === generation;
    const run: NonNullable<typeof current> = { controller: new AbortController(), waiting: new Map<string, (approved: boolean) => void>() };
    current = run;
    const signal = run.controller.signal;
    const settings = get().settings;
    const basic = !!settings?.basicTools;
    const offered = toolSet({ basic, sendSheetImage: !!settings?.sendSheetImage, sendProjectInfo: !!settings?.sendProjectInfo });
    const turn = new AssistantTurn(offered);
    // (the turn hears of an undo of its changes while it runs, below)
    run.turn = turn;
    const userText = notes.length ? `${notes.map((n) => n.text).join(" ")}\n\n${text}` : text;
    notes = [];
    // Thinking blocks are sent back only within the turn that made them
    // (required with its tool results): an earlier turn's blocks are tied
    // to the system prompt and tools of that turn (DECISIONS.md, #240).
    messages = messages.map(withoutThinking);
    messages.push({ role: "user", text: userText });
    const tools = toolDefinitions(offered);
    const showDisplays = (details: ToolCallResult[]) => {
      for (const d of details) if (d.display && live()) add({ id: newId(), kind: "result", display: d.display });
    };
    /** The duplicate_model calls of the turn so far. */
    let copies = 0;
    try {
      for (let round = 0; ; round++) {
        if (round >= MAX_ROUNDS) {
          add({ id: newId(), kind: "notice", tone: "error", text: "The assistant kept calling tools, so the turn was stopped. Ask again in smaller steps." });
          break;
        }
        let answerText = "";
        let entryId: string | null = null;
        const calls: AssistantToolCall[] = [];
        const thinking: AssistantThinking[] = [];
        const order: AssistantBlockOrder = [];
        // The basic set's system prompt changes with the model on every
        // request, which would leave the blocks tied to an old one: none sent.
        const sent = withLatestImageOnly(
          basic ? messages.map(withoutThinking) : messages,
          !!get().settings?.sendSheetImage,
        );
        const end = await transport.stream(
          { system: systemPrompt(basic, useAppStore.getState()), messages: sent, tools },
          (ev) => {
            if (!live()) return;
            if (ev.type === "text") {
              answerText += ev.text;
              const last = order[order.length - 1];
              if (typeof last === "object") last.text += ev.text.length;
              else if (ev.text) order.push({ text: ev.text.length });
              if (entryId === null) {
                entryId = newId();
                add({ id: entryId, kind: "assistant", text: answerText });
              } else patch(entryId, { text: answerText });
            } else if (ev.type === "tool_call") {
              calls.push(usableCall(ev.call));
              order.push("call");
            } else if (ev.type === "thinking") {
              thinking.push(ev.block);
              order.push("thinking");
            }
          },
          signal,
        );
        if (!live()) return;
        const cancelled = signal.aborted || (end.type === "stop" && end.reason === "cancelled");
        // The user answers a question by the call's id, and a result names it: an
        // answer whose calls share an id, or have none that can be sent back,
        // is not run and not kept.
        if (!cancelled && end.type === "stop" && unusableIds(calls)) {
          add({ id: newId(), kind: "notice", tone: "error", text: "The provider's answer could not be used: its tool calls have no ids that tell them apart. Nothing was run. Ask again, or choose another model." });
          break;
        }
        const runCalls = !cancelled && end.type === "stop" && end.reason !== "max_tokens" && calls.length > 0;
        if (answerText || runCalls) {
          const keepThinking = thinking.length > 0 && !cancelled && end.type === "stop";
          const kept = keptOrder(order, keepThinking, runCalls);
          messages.push({
            role: "assistant",
            text: answerText,
            toolCalls: runCalls ? calls : [],
            ...(keepThinking ? { thinking } : {}),
            ...(kept ? { order: kept } : {}),
          });
        }
        if (cancelled) {
          add({ id: newId(), kind: "notice", tone: "muted", text: "Stopped." });
          break;
        }
        if (end.type === "error") {
          add({ id: newId(), kind: "notice", tone: "error", text: end.message });
          break;
        }
        if (end.type === "stop" && end.reason === "max_tokens") {
          add({ id: newId(), kind: "notice", tone: "error", text: "The answer reached the provider's length limit and was cut off. Ask for the rest, or ask in smaller steps." });
          break;
        }
        if (!runCalls) {
          // Only thinking came, or the provider ended the answer without a word.
          if (!answerText) add({ id: newId(), kind: "notice", tone: "muted", text: "The assistant gave no answer." });
          break;
        }

        // A model led astray (by a text in the model, a tool's result) is held to a
        // bounded amount of work: a round over a limit is answered, none of it run.
        // (a refused round's copies were not made, so they are not counted; a later round without a copy runs)
        const copying = calls.filter((c) => c.name === "duplicate_model").length;
        const refusal =
          calls.length > MAX_CALLS_PER_ROUND
            ? `Not run: an answer may call at most ${MAX_CALLS_PER_ROUND} tools at a time. Call fewer.`
            : copying > 0 && copies + copying > MAX_COPIES_PER_TURN
              ? `Not run: one answer may copy the model at most ${MAX_COPIES_PER_TURN} times.`
              : null;
        if (refusal) {
          messages.push({ role: "tool", results: calls.map((c) => ({ id: c.id, content: refusal, isError: true })) });
          continue;
        }
        copies += copying;

        const result = await turn.runAsync(calls, signal);
        if (!live()) return;
        showDisplays(result.details);
        const answers = new Map<string, AssistantToolResult>(result.results.map((r) => [r.id, r]));
        if (result.pending.length > 0) {
          const entryOf = new Map<string, string>();
          for (const p of result.pending) {
            const id = newId();
            entryOf.set(p.id, id);
            add({ id, kind: "confirm", callId: p.id, tool: p.tool, question: p.question, reason: p.reason, answer: null });
          }
          const decided = waitForAnswers(result.pending, run);
          for (const p of result.pending) {
            const approved = await decided.get(p.id)!;
            if (!live()) return;
            patch(entryOf.get(p.id)!, { answer: approved ? "approved" : "declined" });
            const resolved = await turn.resolveAsync(p.id, approved, signal);
            if (!live()) return;
            answers.set(p.id, resolved.results[0]);
            showDisplays(resolved.details);
          }
          run.waiting.clear();
        }
        messages.push({ role: "tool", results: calls.map((c) => answers.get(c.id)!) });
        if (signal.aborted) {
          add({ id: newId(), kind: "notice", tone: "muted", text: "Stopped." });
          break;
        }
      }
    } catch (err) {
      // Calls already kept without their results would make the provider
      // refuse every later request of the conversation.
      const last = live() ? messages[messages.length - 1] : undefined;
      if (last?.role === "assistant" && last.toolCalls.length > 0) {
        messages.push({ role: "tool", results: last.toolCalls.map((call) => ({ id: call.id, content: "The call was not completed: the app stopped the turn.", isError: true })) });
      }
      if (live()) {
        const message = (err instanceof Error ? err.message : String(err)).trim();
        add({ id: newId(), kind: "notice", tone: "error", text: `The assistant stopped unexpectedly: ${message}${/[.!?]$/.test(message) ? "" : "."} Send the message again.` });
      }
    } finally {
      if (live()) {
        if (turn.changes.length > 0) {
          const id = newId();
          turns.set(id, turn);
          // An undo while the turn ran: of all its changes (the list says "Undone."), or of those before it changed more (marked in the list).
          const undone = turn.takenBack;
          add({ id, kind: "changes", changes: [...turn.changes], undone, hasStep: turn.hasStep, ...(turn.inSeveralSteps ? { severalSteps: true } : {}) });
          if (undone) notes.push({ entry: id, text: undoNote(turn.changes) });
          else if (turn.undoneDuringTurn.length > 0) notes.push({ text: `(While the last answer was written, the user undid these of its changes with Undo: ${turn.undoneDuringTurn.join(" ")})` });
        }
        if (current === run) current = null;
        set({ running: false });
      }
    }
  }

  return {
    open: false,
    settings: null,
    entries: [],
    running: false,
    setOpen: (open) => {
      set({ open });
      if (open) void get().refreshSettings();
    },
    refreshSettings: async () => {
      try {
        const settings = await transport.getSettings();
        set({ settings });
        return settings;
      } catch {
        return get().settings;
      }
    },
    selectModel: async (providerId, model, effort) => {
      if (get().running) return "Wait until the answer is complete, then choose another model.";
      try {
        const result = await assistantTransport().select({ providerId, model, ...(effort !== undefined ? { effort } : {}) });
        set({ settings: result.settings });
        return result.ok ? null : result.error;
      } catch (err) {
        return `Unable to choose the model: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
    send: async (text) => {
      const message = text.trim();
      if (!message || get().running) return false;
      set({ running: true });
      const gen = generation;
      const ready = readiness(await get().refreshSettings());
      // Cleared meanwhile (another model or project, New conversation): the message belonged to that one.
      if (gen !== generation) return true;
      if (!ready.ok) {
        // (the panel keeps the message in its box and says what to set up)
        set({ running: false });
        return false;
      }
      add({ id: newId(), kind: "user", text: message });
      await runTurn(message);
      return true;
    },
    stop: () => current?.controller.abort(),
    answer: (callId, approved) => {
      const resolve = current?.waiting.get(callId);
      if (!resolve) return;
      current!.waiting.delete(callId);
      resolve(approved);
    },
    canUndo: (entryId) => {
      const entry = get().entries.find((e) => e.id === entryId);
      return !!entry && entry.kind === "changes" && !entry.undone && !!turns.get(entryId)?.undoable;
    },
    undoTurn: (entryId) => {
      const entry = get().entries.find((e) => e.id === entryId);
      if (!entry || entry.kind !== "changes" || !get().canUndo(entryId)) return;
      // The list is marked, and the model told, where every undo is seen (below).
      performUndo();
    },
    clear: () => {
      generation++;
      current?.controller.abort();
      current = null;
      messages = [];
      notes = [];
      turns.clear();
      set({ entries: [], running: false });
    },
  };
});

// Another active model (a model switch, a new or opened project): the
// conversation was about the previous one, and its turns cannot be undone
// on this one. An opened project can carry the same model id as the one
// before it (every project starts from the same starter model), so the
// dropped undo history is the signal for those.
useAppStore.subscribe((s, prev) => {
  if (s.activeModelId !== prev.activeModelId) useAssistantStore.getState().clear();
});
onUndoHistoryCleared(() => useAssistantStore.getState().clear());

const undoNote = (changes: readonly string[]) => `(The user undid these changes of an earlier answer with Undo: ${changes.join(" ")})`;

// A turn's changes taken back, by the panel's Undo or by Undo on the toolbar: its
// list says so, and the model is told with the next message. Brought back
// by Redo: the list is as before the undo and offers Undo again,
// and the note is dropped (or, when it was sent, the model is told).
let redoSteps = 0;
useAppStore.temporal.subscribe((history) => {
  // (an undo moves a step to the redo list; an edit or a cleared history empties that list)
  const undo = history.futureStates.length > redoSteps;
  redoSteps = history.futureStates.length;
  // The running turn has no list yet: it keeps what happened to its changes (runTurn's end).
  current?.turn?.historyChanged(history, undo);
  const state = useAssistantStore.getState();
  const moved = new Map<string, boolean>();
  for (const e of state.entries) {
    if (e.kind !== "changes") continue;
    const turn = turns.get(e.id);
    if (!turn || turn === current?.turn) continue;
    const what = turn.historyChanged(history, undo);
    if (what === "undone" && !e.undone) {
      moved.set(e.id, true);
      notes.push({ entry: e.id, text: undoNote(e.changes) });
    } else if (what === "redone" && e.undone) {
      moved.set(e.id, false);
      const queued = notes.findIndex((n) => n.entry === e.id);
      if (queued >= 0) notes.splice(queued, 1);
      else notes.push({ text: `(The user brought these changes of an earlier answer back with Redo: ${e.changes.join(" ")})` });
    }
  }
  if (moved.size === 0) return;
  useAssistantStore.setState({ entries: state.entries.map((e) => (moved.has(e.id) ? ({ ...e, undone: moved.get(e.id)! } as ConversationEntry) : e)) });
});
