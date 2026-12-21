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
 */
import { useAppStore } from "../../../store/app-store";
import { asOneUndoStep } from "../../../store/undo-step";
import { ASSISTANT_TOOLS, callTool } from "./registry";
import type { AssistantTool, ToolCall, ToolCallResult, ToolResult } from "./types";

/** What one round of calls gave. */
export interface TurnRound {
  /** The answers for the provider, one per call, in the order of the calls. */
  results: ToolResult[];
  /** The same answers as objects (for the panel and tests). */
  details: ToolCallResult[];
  /** The changes this round made, as sentences a user reads. */
  changes: string[];
}

/** The answer of a call as the provider gets it. */
export function toToolResult(id: string, result: ToolCallResult): ToolResult {
  const { tool: _tool, ...content } = result;
  void _tool;
  return { id, content: JSON.stringify(content), ...(result.ok ? {} : { isError: true }) };
}

export class AssistantTurn {
  /** The model the turn works on (the active model when it began). */
  readonly modelId: string;
  /** Every change of the turn so far, as sentences a user reads, in order. */
  readonly changes: string[] = [];
  /** The undo step this turn pushed (the state before its first change), once it has changed something. */
  private step: unknown = null;

  private readonly tools: readonly AssistantTool[];

  constructor(tools: readonly AssistantTool[] = ASSISTANT_TOOLS) {
    this.tools = tools;
    this.modelId = useAppStore.getState().activeModelId;
  }

  /**
   * Runs one round of calls, in order. The round's changes join the turn's
   * undo step when nothing else was recorded since the turn's last round
   * (a user's edit in between keeps its own step, and the round makes one
   * after it).
   */
  run(calls: readonly ToolCall[]): TurnRound {
    if (useAppStore.getState().activeModelId !== this.modelId) {
      const details = calls.map((c): ToolCallResult => ({
        tool: c.name,
        ok: false,
        error: "Another model became active since this turn began; nothing was changed. The user can ask again on this model.",
        changes: [],
      }));
      return { results: calls.map((c, i) => toToolResult(c.id, details[i])), details, changes: [] };
    }
    const history = useAppStore.temporal;
    const pastBefore = history.getState().pastStates;
    const topBefore = pastBefore[pastBefore.length - 1];
    const details: ToolCallResult[] = [];
    asOneUndoStep(() => {
      for (const call of calls) {
        if (useAppStore.getState().activeModelId !== this.modelId) {
          details.push({ tool: call.name, ok: false, error: "A tool may not switch models; the rest of this round was not run.", changes: [] });
          continue;
        }
        details.push(callTool(call.name, call.input, useAppStore, this.tools));
      }
    });
    if (useAppStore.getState().activeModelId !== this.modelId) {
      // (no tool switches models; should one, the step just pushed holds
      // the other model's state: the history belongs to the new model)
      history.getState().clear();
      this.step = null;
    } else {
      const past = history.getState().pastStates;
      const top = past[past.length - 1];
      if (top !== topBefore && top !== undefined) {
        if (this.step !== null && past[past.length - 2] === this.step) {
          // The earlier entry already holds the state before the turn.
          history.setState({ pastStates: past.slice(0, -1) });
        } else {
          this.step = top;
        }
      }
    }
    const changes = details.flatMap((d) => d.changes);
    this.changes.push(...changes);
    return { results: calls.map((c, i) => toToolResult(c.id, details[i])), details, changes };
  }

  /** Whether Undo now takes back exactly this turn's changes (its step is the latest). */
  get undoable(): boolean {
    const past = useAppStore.temporal.getState().pastStates;
    return this.step !== null && past[past.length - 1] === this.step;
  }
}

/** A turn of one round. */
export function runTurn(calls: readonly ToolCall[], tools: readonly AssistantTool[] = ASSISTANT_TOOLS): TurnRound & { turn: AssistantTurn } {
  const turn = new AssistantTurn(tools);
  return { ...turn.run(calls), turn };
}
