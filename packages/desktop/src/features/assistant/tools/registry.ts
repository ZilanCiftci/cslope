/**
 * The assistant's tools, and one call of a tool: the input checked against
 * its schema before anything runs, and after a change the engine's
 * validation of the model, so a language model can correct itself.
 */
import { undoableState } from "../../../store/app-store";
import type { AssistantTool as ProtocolTool } from "../protocol";
import { getResultsTool, runAnalysisTool } from "./analysis";
import { BASIC_TOOLS } from "./basic";
import { editInteriorBoundariesTool } from "./boundaries";
import { editExteriorTool } from "./exterior";
import { editLoadsTool } from "./loads";
import { editMaterialTool } from "./materials";
import { validateModel } from "./model-view";
import { duplicateModelTool } from "./models";
import { setAnalysisOptionsTool, setSearchLimitsTool } from "./options";
import { getModelTool, getModelWithProjectInfoTool, validateModelTool } from "./read-tools";
import { editPilesTool, editReinforcementTool } from "./reinforcement";
import { validateInput } from "./schema";
import { exportPdfTool, getSheetImageTool, getSheetImageWithProjectInfoTool } from "./sheet";
import type { AssistantTool, ToolCallResult, ToolContext, ToolOutcome, ToolStore } from "./types";
import { unlockTool } from "./unlock";
import { editWaterTool } from "./water";

/** Every tool, in the order a language model is shown them. */
export const ASSISTANT_TOOLS: readonly AssistantTool[] = [
  getModelTool,
  validateModelTool,
  editExteriorTool,
  editMaterialTool,
  editInteriorBoundariesTool,
  editWaterTool,
  editLoadsTool,
  editReinforcementTool,
  editPilesTool,
  setSearchLimitsTool,
  setAnalysisOptionsTool,
  unlockTool,
  runAnalysisTool,
  getResultsTool,
  getSheetImageTool,
  duplicateModelTool,
  exportPdfTool,
];

/** What the tool set offered in a conversation depends on. */
export interface ToolSetOptions {
  /** The basic tool set (File › Assistant settings), for small models. */
  basic: boolean;
  /** The user turned on sending the sheet as an image. */
  sendSheetImage: boolean;
  /** The user turned on sending the project information (absent: off). */
  sendProjectInfo?: boolean;
}

/**
 * The tools offered: the full set, or the basic set for small models. The
 * sheet image is offered only when the user turned on sending it, and not
 * with the basic set (small local models mostly take no images); otherwise
 * the model does not know the tool exists. With the project information
 * turned on, get_model carries it and the sheet image shows it; the basic
 * set never sends it (its description of the model is a few lines).
 */
export function toolSet(options: ToolSetOptions): readonly AssistantTool[] {
  if (options.basic) return BASIC_TOOLS;
  const offered = options.sendSheetImage ? ASSISTANT_TOOLS : ASSISTANT_TOOLS.filter((t) => t !== getSheetImageTool);
  if (!options.sendProjectInfo) return offered;
  return offered.map((t) => (t === getModelTool ? getModelWithProjectInfoTool : t === getSheetImageTool ? getSheetImageWithProjectInfoTool : t));
}


/** A tool as a provider is given it (the shared protocol of the assistant). */
export type ToolDefinition = ProtocolTool;

/**
 * The tools as a provider is given them. The basic set's inputs are written
 * for strict mode, so they are marked `strict` (the server holds the calls
 * to the schema where it supports that).
 */
export function toolDefinitions(tools: readonly AssistantTool[] = ASSISTANT_TOOLS): ToolDefinition[] {
  const strict = tools === BASIC_TOOLS;
  return tools.map((tool) => {
    const { name, description, inputSchema } = tool;
    if (inputSchema.type !== "object") throw new Error(`The input schema of ${name} must be an object schema.`);
    if (!strict) return { name, description, inputSchema: { ...inputSchema, type: "object" } };
    // Strict mode: every key listed as required, no other keys.
    const required = Object.keys(inputSchema.properties ?? {});
    return { name, description, inputSchema: { ...inputSchema, type: "object", required, additionalProperties: false }, strict: true };
  });
}

export function findTool(name: string, tools: readonly AssistantTool[] = ASSISTANT_TOOLS): AssistantTool | undefined {
  return tools.find((t) => t.name === name);
}

/** Why a call is turned down before its tool runs, or the tool to run. */
function checkCall(name: string, input: unknown, tools: readonly AssistantTool[], confirmed: boolean): AssistantTool | ToolCallResult {
  const tool = findTool(name, tools);
  if (!tool) {
    return { tool: name, ok: false, error: `There is no tool "${name}". The tools are ${tools.map((t) => t.name).join(", ")}.`, changes: [] };
  }
  const issues = validateInput(tool.inputSchema, input ?? {});
  if (issues.length > 0) {
    return { tool: name, ok: false, error: "The input does not match the tool's schema; nothing was changed.", inputIssues: issues, changes: [] };
  }
  if (tool.confirm && !confirmed) {
    return { tool: name, ok: false, error: "This tool runs only after the user approved it; nothing was changed.", changes: [] };
  }
  return tool;
}

/** The answer of a call from its tool's outcome. */
function answerOf(tool: AssistantTool, outcome: ToolOutcome, store: ToolStore): ToolCallResult {
  const display = outcome.display ? { display: outcome.display } : {};
  if (!outcome.ok) {
    return { tool: tool.name, ok: false, error: outcome.error, ...(outcome.issues ? { inputIssues: outcome.issues } : {}), changes: [], ...display };
  }
  return {
    tool: tool.name,
    ok: true,
    ...(outcome.data !== undefined ? { data: outcome.data } : {}),
    changes: outcome.changes,
    ...(outcome.images?.length ? { images: outcome.images } : {}),
    ...display,
    ...(tool.mutates && outcome.changes.length > 0 ? { validation: validateModel(store.getState()) } : {}),
  };
}

const NO_SIGNAL: ToolContext = { signal: new AbortController().signal };

/**
 * Calls one tool: an unknown tool or an input that does not match the
 * schema is turned down before the tool runs; a tool turns down what the
 * schema cannot check (ids, the engine's rules) before it changes anything.
 * After a successful change, the answer carries the engine's validation.
 * Not an undo step of its own: the turn runner (turn.ts) makes it one. A
 * tool that needs the user's approval (`confirm`) runs only with
 * `confirmed`, which the turn runner passes once the user said yes. A tool
 * that waits (`waits`) runs only through `callToolAsync`. A tool (or the
 * validation after it) that throws is answered as a failed call.
 */
export function callTool(
  name: string,
  input: unknown,
  store: ToolStore,
  tools: readonly AssistantTool[] = ASSISTANT_TOOLS,
  confirmed = false,
): ToolCallResult {
  const tool = checkCall(name, input, tools, confirmed);
  if (!("run" in tool)) return tool;
  if (tool.waits) return { tool: name, ok: false, error: "This tool waits for its outcome; it runs only in a turn.", changes: [] };
  const before = tool.mutates ? modelData(store) : "";
  try {
    return answerOf(tool, tool.run((input ?? {}) as Record<string, unknown>, store, NO_SIGNAL) as ToolOutcome, store);
  } catch (err) {
    // The turn goes on, and what the tool changed before it failed is in
    // the turn's undo step: the change list says so.
    const changed = tool.mutates && modelData(store) !== before;
    return {
      tool: name,
      ok: false,
      error: `${failure(err)}${changed ? " It had changed the model before it failed: read the model again." : ""}`,
      changes: changed ? [`A change failed before it was complete (${name}); a part of it can be in the model.`] : [],
    };
  }
}

/** The model data the undo history keeps, to tell whether a failed tool changed it. */
const modelData = (store: ToolStore) => JSON.stringify(undoableState(store.getState()));
const failure = (err: unknown) => `The tool failed: ${err instanceof Error ? err.message : String(err)}`;

/** Calls one tool as `callTool` does, and waits for a tool that waits. */
export async function callToolAsync(
  name: string,
  input: unknown,
  store: ToolStore,
  context: ToolContext,
  tools: readonly AssistantTool[] = ASSISTANT_TOOLS,
  confirmed = false,
): Promise<ToolCallResult> {
  const tool = checkCall(name, input, tools, confirmed);
  if (!("run" in tool)) return tool;
  try {
    return answerOf(tool, await tool.run((input ?? {}) as Record<string, unknown>, store, context), store);
  } catch (err) {
    return { tool: name, ok: false, error: failure(err), changes: [] };
  }
}
