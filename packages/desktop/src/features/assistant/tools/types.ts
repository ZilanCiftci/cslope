/**
 * The contract of the assistant's tools (issue #226).
 *
 * A tool is a named function a language model can call: a description
 * written for the model, a JSON schema of its input, and `run`, which reads
 * or changes the active model through the store's own actions (never by
 * writing state directly). `mutates` says whether it changes the model;
 * the turn runner (turn.ts) makes all changes of one turn one undo step.
 */
import type { AssistantImage, AssistantToolCall, AssistantToolResult } from "../protocol";
import type { ValidationIssue } from "@cslope/engine";
import type { AppState } from "../../../store/types";
import type { InputIssue, JsonSchema } from "./schema";

/** The store a tool works on: the app's store, or another of the same shape in a test. */
export interface ToolStore {
  getState: () => AppState;
}

/** What a tool that waits (`waits`) gets besides its input. */
export interface ToolContext {
  /** Aborted when the user stops the turn: stop waiting, and stop what the tool started. */
  signal: AbortSignal;
}

/**
 * What the panel shows of a call, besides the change list, from the app's
 * own state (never from the language model's text): the result of a run
 * (F as the store holds it), or why it failed. Not sent to the model.
 */
export type ToolDisplay =
  | { kind: "result"; fos: number; method: string; designValues: boolean }
  | { kind: "analysis-error"; message: string };

/** What a tool's `run` returns. */
export type ToolOutcome =
  | {
      ok: true;
      /** What a reading tool found (JSON). */
      data?: unknown;
      /** Each change made, as a sentence a user reads; empty when nothing changed. */
      changes: string[];
      /** Images for the model (get_sheet_image), sent with the result. */
      images?: AssistantImage[];
      /** For the panel only. */
      display?: ToolDisplay;
    }
  | {
      ok: false;
      /** Why the input was turned down, in one or two sentences; nothing was changed. */
      error: string;
      issues?: InputIssue[];
      /** For the panel only. */
      display?: ToolDisplay;
    };

export interface AssistantTool<Input = Record<string, unknown>> {
  /** snake_case, unique. */
  name: string;
  /** For the language model: what the tool does, when to use it and what it returns. */
  description: string;
  /** The input, an object schema in the subset `validateInput` checks. */
  inputSchema: JsonSchema;
  /** Changes the model (an edit); false: only reads. */
  mutates: boolean;
  /**
   * The tool waits for something (the analysis, a file): `run` returns a
   * promise, and the turn runner awaits it outside the turn's undo step.
   * Such a tool must not change the model's data (what Undo keeps).
   */
  waits?: true;
  /**
   * Runs on input that passed `inputSchema`. Checks what the schema cannot
   * (ids, indices, the engine's rules for a material model or the options)
   * before it changes anything: an input it turns down changes nothing.
   */
  run: (input: Input, store: ToolStore, context: ToolContext) => ToolOutcome | Promise<ToolOutcome>;
  /**
   * Runs only after the user said yes (the `unlock` tool): the turn runner
   * sets such a call aside as pending, with `confirmation`'s question, and
   * runs it once the user approved it (turn.ts, `AssistantTurn.resolve`).
   */
  confirm?: true;
  /**
   * For a `confirm` tool: on input that passed the schema, the question for
   * the user (sentence case, the app's names) and the objects it concerns;
   * or a rejection, given to the model at once without asking.
   */
  confirmation?: (input: Input, store: ToolStore) => ConfirmationRequest | Extract<ToolOutcome, { ok: false }>;
}

/** What a `confirm` tool asks the user. */
export interface ConfirmationRequest {
  ok: true;
  /** One sentence, e.g. 'Unlock Material boundary 1 and Water line 2? The assistant says: "…"'. */
  question: string;
  /** The objects, as the app names them. */
  objects: string[];
  /** The reason the model gave, as it wrote it. */
  reason: string;
}

/** The answer to one tool call, as it goes back to the language model. */
export interface ToolCallResult {
  tool: string;
  ok: boolean;
  /** Turned down: why. The model was not changed. */
  error?: string;
  /** Turned down: the problems with the input, by path. */
  inputIssues?: InputIssue[];
  /** A reading tool's answer. */
  data?: unknown;
  /** The changes made, as sentences a user reads. */
  changes: string[];
  /** Images sent with the answer (not in its JSON). */
  images?: AssistantImage[];
  /** What the panel shows of the call (not sent). */
  display?: ToolDisplay;
  /**
   * After a call that changed the model: the engine's validation of the
   * whole model (errors and warnings), so the language model can correct
   * itself. Paths are those of `get_model`'s definition.
   */
  validation?: ValidationIssue[];
}

/** One call a language model asked for (the shared protocol of the assistant). */
export type ToolCall = AssistantToolCall;

/**
 * The answer to a call as it goes back to the provider: `content` is the
 * `ToolCallResult` (without `tool`) as JSON (the shared protocol of the assistant).
 */
export type ToolResult = AssistantToolResult;
