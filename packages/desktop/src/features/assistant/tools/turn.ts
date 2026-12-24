/**
 * The turn runner: the tool calls of one assistant turn (the answer to one
 * message of the user, over as many rounds of tool calls as the language
 * model makes) on the active model, all its changes one undo step
 * (DECISIONS.md, AI assistant: edits without approval of each change, the
 * answer lists them with an Undo link).
 *
 * A turn stays on the model it began on. The undo history is not kept per
 * model: there is one history of the active model's fields, cleared when
 * another model becomes active (modelsSlice.ts, switchModel). A step that
 * spanned a switch would hold the first model's state and Undo would write
 * it into the second. So a round on another model than the turn's is
 * refused, and no tool switches models.
 *
 * A call of a tool that needs the user's approval (`confirm`, the unlock
 * tool) is not run: the round returns it as pending, with the question for
 * the user, and `resolve` runs it once the user approved (in the turn's undo
 * step, so Undo takes it back with the rest) or answers the model that the
 * user declined. The other calls of the round run in their order meanwhile;
 * a call that needed the pending one (an edit of a locked object) is turned
 * down and the model makes it again after the approval.
 *
 * A tool that waits (`waits`: the analysis, the sheet image, the PDF) runs
 * in `runAsync` and `resolveAsync`, awaited between the calls, outside the
 * undo step (it does not change the model's data). The conversation uses
 * those; `run` and `resolve` turn such a call down.
 */
import { undoableState, useAppStore } from "../../../store/app-store";
import { asOneUndoStep } from "../../../store/undo-step";
import { ASSISTANT_TOOLS, callTool, callToolAsync, findTool } from "./registry";
import { validateInput } from "./schema";
import type { AssistantTool, ConfirmationRequest, ToolCall, ToolCallResult, ToolResult } from "./types";

/** A call waiting for the user's answer (the question is shown by the assistant's panel). */
export interface PendingConfirmation {
  /** The call's id; answer it with `AssistantTurn.resolve`. */
  id: string;
  tool: string;
  /** The question for the user, e.g. "Unlock Material boundary 1?". */
  question: string;
  /** The objects it concerns, as the app names them. */
  objects: string[];
  /** Why, as the model wrote it. */
  reason: string;
}

/** What one round of calls (or one answer to a pending call) gave. */
export interface TurnRound {
  /**
   * The answers for the provider, in the order of the calls, for every call
   * except those pending; each pending call gets its answer from `resolve`.
   */
  results: ToolResult[];
  /** The same answers as objects (for the panel and tests). */
  details: ToolCallResult[];
  /** The changes made, as sentences a user reads. */
  changes: string[];
  /** The calls set aside for the user's answer. */
  pending: PendingConfirmation[];
}

/** The answer of a call as the provider gets it. */
export function toToolResult(id: string, result: ToolCallResult): ToolResult {
  // (the images go beside the JSON; what the panel shows is not sent)
  const { tool: _tool, images, display: _display, ...content } = result;
  void _tool;
  void _display;
  return { id, content: JSON.stringify(content), ...(result.ok ? {} : { isError: true }), ...(images?.length ? { images } : {}) };
}

const STOPPED = "The user stopped the turn; this call was not run.";

const QUESTION_CHANGED = "The model changed while the question waited, so the user's yes no longer covers this call. Nothing was done; read the model and ask again.";
const REPEATED_ID = "Two calls of this answer have the same id, so an answer could not be told apart; none of them was run.";

/**
 * Whether two calls of a round share an id. An answer to a question is
 * given by the call's id, so with a repeated id the user's yes to one
 * question could run another call: such a round is not run at all.
 */
export function hasRepeatedIds(calls: readonly ToolCall[]): boolean {
  return new Set(calls.map((c) => c.id)).size !== calls.length;
}

/** The item of a change list after the changes the user undid while the answer was still being written. */
export const UNDONE_DURING_TURN = "You undid the changes above during this answer.";

const OTHER_MODEL = "Another model became active since this turn began; nothing was changed. The user can ask again on this model.";

export class AssistantTurn {
  /** The model the turn works on (the active model when it began). */
  readonly modelId: string;
  /** Every change of the turn so far, as sentences a user reads, in order. */
  readonly changes: string[] = [];
  /** The undo step this turn pushed (the state before its first change), once it has changed something. */
  private step: unknown = null;
  /** The turn's first undo step, when the user's own edits in between gave it more than one. */
  private firstStep: unknown = null;
  private split = false;
  /** Whether the first step is still in the undo history, as far as the turn has seen. */
  private inHistory = false;
  /**
   * After an undo took the turn's changes back: the state that undo put on
   * the redo list (the model with the turn's changes). A redo that takes
   * it back brings the changes back.
   */
  private redoState: unknown = null;
  /** An undo took the turn's changes back, and no redo has brought them back. */
  private undone = false;
  /** How many of `changes` that undo took back. */
  private undoneCount = 0;
  /** The turn is recording a step of its own (those changes of the history are not the user's). */
  private stepping = false;
  private undoneInTurn: string[] = [];
  private readonly tools: readonly AssistantTool[];
  private readonly waiting = new Map<string, { call: ToolCall; request: ConfirmationRequest }>();

  constructor(tools: readonly AssistantTool[] = ASSISTANT_TOOLS) {
    this.tools = tools;
    this.modelId = useAppStore.getState().activeModelId;
  }

  /** The calls waiting for the user's answer. */
  get pending(): PendingConfirmation[] {
    return [...this.waiting.values()].map(({ call, request }) => ({
      id: call.id,
      tool: call.name,
      question: request.question,
      objects: request.objects,
      reason: request.reason,
    }));
  }

  /**
   * Runs one round of calls, in order. The round's changes join the turn's
   * undo step when nothing else was recorded since the turn's last change
   * (a user's edit in between keeps its own step, and the round makes one
   * after it).
   */
  run(calls: readonly ToolCall[]): TurnRound {
    if (this.refusesRound(calls)) return this.round(calls.map((c) => [c.id, { tool: c.name, ok: false, error: REPEATED_ID, changes: [] }]), []);
    if (!this.onTurnModel()) return this.round(calls.map((c) => [c.id, { tool: c.name, ok: false, error: OTHER_MODEL, changes: [] }]), []);
    const answered: [string, ToolCallResult][] = [];
    const pending: PendingConfirmation[] = [];
    this.inTurnStep(() => {
      for (const call of calls) {
        if (!this.onTurnModel()) {
          answered.push([call.id, { tool: call.name, ok: false, error: "A tool may not switch models; the rest of this round was not run.", changes: [] }]);
          continue;
        }
        const tool = findTool(call.name, this.tools);
        if (tool?.confirm) {
          const asked = this.ask(tool, call);
          if ("question" in asked) pending.push(asked);
          else answered.push([call.id, asked]);
          continue;
        }
        answered.push([call.id, this.made(callTool(call.name, call.input, useAppStore, this.tools))]);
      }
    });
    return this.round(answered, pending);
  }

  /**
   * The user's answer to a pending call: approved runs it (in the turn's
   * undo step), declined answers the model that the user said no and
   * changes nothing. Either way the call is no longer pending.
   */
  resolve(id: string, approved: boolean): TurnRound {
    const entry = this.waiting.get(id);
    if (!entry) throw new Error(`No call "${id}" waits for the user's answer.`);
    this.waiting.delete(id);
    const { call, request } = entry;
    if (!approved) {
      return this.round([[id, { tool: call.name, ok: false, error: `The user declined: ${request.question} Nothing was changed; leave them as they are.`, changes: [] }]], []);
    }
    if (!this.onTurnModel()) return this.round([[id, { tool: call.name, ok: false, error: OTHER_MODEL, changes: [] }]], []);
    if (!this.asksTheSame(entry)) return this.round([[id, { tool: call.name, ok: false, error: QUESTION_CHANGED, changes: [] }]], []);
    let result: ToolCallResult | undefined;
    this.inTurnStep(() => {
      result = this.made(callTool(call.name, call.input, useAppStore, this.tools, true));
    });
    return this.round([[id, result!]], []);
  }

  /**
   * Runs one round of calls, in order, as `run` does, and awaits each tool
   * that waits. Aborting `signal` (the user stopped the turn) stops a
   * waiting tool, and the calls after it are not run.
   */
  async runAsync(calls: readonly ToolCall[], signal: AbortSignal): Promise<TurnRound> {
    if (this.refusesRound(calls)) return this.round(calls.map((c) => [c.id, { tool: c.name, ok: false, error: REPEATED_ID, changes: [] }]), []);
    const answered: [string, ToolCallResult][] = [];
    const pending: PendingConfirmation[] = [];
    for (const call of calls) {
      if (signal.aborted) {
        answered.push([call.id, { tool: call.name, ok: false, error: STOPPED, changes: [] }]);
        continue;
      }
      if (!this.onTurnModel()) {
        answered.push([call.id, { tool: call.name, ok: false, error: OTHER_MODEL, changes: [] }]);
        continue;
      }
      const tool = findTool(call.name, this.tools);
      if (tool?.confirm) {
        const asked = this.ask(tool, call);
        if ("question" in asked) pending.push(asked);
        else answered.push([call.id, asked]);
      } else if (tool?.waits) {
        answered.push([call.id, this.made(await callToolAsync(call.name, call.input, useAppStore, { signal }, this.tools))]);
      } else {
        this.inTurnStep(() => answered.push([call.id, this.made(callTool(call.name, call.input, useAppStore, this.tools))]));
      }
    }
    return this.round(answered, pending);
  }

  /** The user's answer to a pending call, as `resolve`, awaiting a tool that waits. */
  async resolveAsync(id: string, approved: boolean, signal: AbortSignal): Promise<TurnRound> {
    const entry = this.waiting.get(id);
    const tool = entry && findTool(entry.call.name, this.tools);
    if (!entry || !approved || !tool?.waits) return this.resolve(id, approved);
    this.waiting.delete(id);
    const { call } = entry;
    if (!this.onTurnModel()) return this.round([[id, { tool: call.name, ok: false, error: OTHER_MODEL, changes: [] }]], []);
    if (signal.aborted) return this.round([[id, { tool: call.name, ok: false, error: STOPPED, changes: [] }]], []);
    if (!this.asksTheSame(entry)) return this.round([[id, { tool: call.name, ok: false, error: QUESTION_CHANGED, changes: [] }]], []);
    return this.round([[id, this.made(await callToolAsync(call.name, call.input, useAppStore, { signal }, this.tools, true))]], []);
  }

  /** Whether the turn has an undo step of its own (it changed the model's data). */
  get hasStep(): boolean {
    return this.step !== null;
  }

  /** Whether the turn's changes are more than one undo step (the user edited in between): one Undo does not take them all back. */
  get inSeveralSteps(): boolean {
    return this.split;
  }

  /**
   * Called at every change of the undo history, with whether the change
   * was an undo: whether that undo took back the turn's changes (its first
   * step left the history). A step that leaves any other way (it fell off
   * the end of a full history, or the history was cleared) is only noted,
   * so that a later undo is not taken for this turn's.
   */
  leftHistoryBy(past: readonly unknown[], undo: boolean): boolean {
    if (!this.inHistory || past.includes(this.firstStep)) return false;
    this.inHistory = false;
    return undo;
  }

  /**
   * Called at every change of the undo history, with whether the change
   * was an undo: what it did to the turn's changes. "undone": an undo took
   * them back (`leftHistoryBy`). "redone": a redo brought them back; the
   * step that redo recorded is the turn's from then on, so Undo takes
   * them back again.
   */
  historyChanged(history: { pastStates: readonly unknown[]; futureStates: readonly unknown[] }, undo: boolean): "undone" | "redone" | null {
    if (this.stepping) return null;
    const { pastStates: past, futureStates: future } = history;
    if (this.redoState !== null && !future.includes(this.redoState)) {
      // The state left the redo list. A redo put it into the store as it
      // is (the same objects); an edit or a cleared history dropped it.
      const taken = this.redoState as Record<string, unknown>;
      const now = undoableState(useAppStore.getState()) as unknown as Record<string, unknown>;
      const redone = past.length > 0 && Object.keys(now).every((key) => now[key] === taken[key]);
      this.redoState = null;
      if (!redone) return null;
      const top = past[past.length - 1];
      this.firstStep = top;
      if (!this.split) this.step = top;
      this.inHistory = true;
      this.undone = false;
      return "redone";
    }
    if (!this.leftHistoryBy(past, undo)) return null;
    this.redoState = future[future.length - 1] ?? null;
    this.undone = true;
    this.undoneCount = this.changes.length;
    return "undone";
  }

  /** Whether an undo took the turn's changes back and no redo has brought them back. */
  get takenBack(): boolean {
    return this.undone;
  }

  /**
   * The changes the user undid while the turn was still running, when the
   * turn changed the model again after that (they are marked in `changes`).
   */
  get undoneDuringTurn(): readonly string[] {
    return this.undoneInTurn;
  }

  /** Whether Undo now takes back exactly this turn's changes (its one step is the latest). */
  get undoable(): boolean {
    const past = useAppStore.temporal.getState().pastStates;
    return this.step !== null && !this.split && past[past.length - 1] === this.step;
  }

  /** A round with a repeated id, or with the id of a call that still waits for the user, is not run. */
  private refusesRound(calls: readonly ToolCall[]): boolean {
    return hasRepeatedIds(calls) || calls.some((c) => this.waiting.has(c.id));
  }

  /**
   * Whether the call would still ask what the user said yes to: the model
   * can have changed while the question waited (an object deleted, another
   * one in its place), and the yes covers only what the question named.
   */
  private asksTheSame(entry: { call: ToolCall; request: ConfirmationRequest }): boolean {
    const tool = findTool(entry.call.name, this.tools);
    const now = tool?.confirmation?.((entry.call.input ?? {}) as Record<string, unknown>, useAppStore);
    return !!now && now.ok && entry.request.ok && now.question === entry.request.question;
  }

  private onTurnModel(): boolean {
    return useAppStore.getState().activeModelId === this.modelId;
  }

  /** A pending call with its question, or the answer that turns it down at once. */
  private ask(tool: AssistantTool, call: ToolCall): PendingConfirmation | ToolCallResult {
    const issues = validateInput(tool.inputSchema, call.input ?? {});
    if (issues.length > 0) return { tool: call.name, ok: false, error: "The input does not match the tool's schema; the user was not asked.", inputIssues: issues, changes: [] };
    const request = tool.confirmation?.((call.input ?? {}) as Record<string, unknown>, useAppStore);
    if (!request) return { tool: call.name, ok: false, error: "This tool cannot ask the user.", changes: [] };
    if (!request.ok) return { tool: call.name, ok: false, error: request.error, ...(request.issues ? { inputIssues: request.issues } : {}), changes: [] };
    this.waiting.set(call.id, { call, request });
    return { id: call.id, tool: call.name, question: request.question, objects: request.objects, reason: request.reason };
  }

  /** Runs changes as one undo step, joined to the turn's step when that is still the latest. */
  private inTurnStep(change: () => void): void {
    const history = useAppStore.temporal;
    const pastBefore = history.getState().pastStates;
    const topBefore = pastBefore[pastBefore.length - 1];
    this.stepping = true;
    try {
      asOneUndoStep(change);
    } finally {
      // (also when `change` threw: what it changed before that is a step)
      try {
        this.keepStep(topBefore);
      } finally {
        this.stepping = false;
      }
    }
  }

  private keepStep(topBefore: unknown): void {
    const history = useAppStore.temporal;
    if (!this.onTurnModel()) {
      // (no tool switches models; should one, the step just pushed holds
      // the other model's state: the history belongs to the new model)
      history.getState().clear();
      this.step = null;
      return;
    }
    const past = history.getState().pastStates;
    const top = past[past.length - 1];
    if (top !== topBefore && top !== undefined) {
      if (this.undone) {
        // The user undid the turn's changes so far while it ran, and it
        // changed the model again: those are gone for good (the redo list
        // is empty now), and the turn starts over with this step.
        this.undoneInTurn.push(...this.changes.slice(0, this.undoneCount));
        this.changes.splice(this.undoneCount, 0, UNDONE_DURING_TURN);
        this.redoState = null;
        this.undone = false;
        this.step = null;
        this.split = false;
      }
      if (this.step !== null && past[past.length - 2] === this.step) {
        // The earlier entry already holds the state before the turn.
        history.setState({ pastStates: past.slice(0, -1) });
      } else {
        // A second step: the user edited (or undid) between two of the turn's changes.
        if (this.step !== null) this.split = true;
        else {
          this.firstStep = top;
          this.inHistory = true;
        }
        this.step = top;
      }
    }
  }

  /** Notes the changes of a call that ran, in the turn's list. */
  private made(result: ToolCallResult): ToolCallResult {
    this.changes.push(...result.changes);
    return result;
  }

  private round(answered: [string, ToolCallResult][], pending: PendingConfirmation[]): TurnRound {
    const details = answered.map(([, d]) => d);
    const changes = details.flatMap((d) => d.changes);
    return { results: answered.map(([id, d]) => toToolResult(id, d)), details, changes, pending };
  }
}

/** A turn of one round. */
export function runTurn(calls: readonly ToolCall[], tools: readonly AssistantTool[] = ASSISTANT_TOOLS): TurnRound & { turn: AssistantTurn } {
  const turn = new AssistantTurn(tools);
  return { ...turn.run(calls), turn };
}
