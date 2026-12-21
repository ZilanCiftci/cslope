/**
 * The assistant's tools, and one call of a tool: the input checked against
 * its schema before anything runs, and after a change the engine's
 * validation of the model, so a language model can correct itself.
 */
import type { AssistantTool as ProtocolTool } from "../protocol";
import { editInteriorBoundariesTool } from "./boundaries";
import { editExteriorTool } from "./exterior";
import { editLoadsTool } from "./loads";
import { editMaterialTool } from "./materials";
import { validateModel } from "./model-view";
import { setAnalysisOptionsTool, setSearchLimitsTool } from "./options";
import { getModelTool, validateModelTool } from "./read-tools";
import { editPilesTool, editReinforcementTool } from "./reinforcement";
import { validateInput } from "./schema";
import type { AssistantTool, ToolCallResult, ToolStore } from "./types";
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
];

/** A tool as a provider is given it (the shared protocol of the assistant). */
export type ToolDefinition = ProtocolTool;

/** The tools as a provider is given them. */
export function toolDefinitions(tools: readonly AssistantTool[] = ASSISTANT_TOOLS): ToolDefinition[] {
  return tools.map(({ name, description, inputSchema }) => {
    if (inputSchema.type !== "object") throw new Error(`The input schema of ${name} must be an object schema.`);
    return { name, description, inputSchema: { ...inputSchema, type: "object" } };
  });
}

export function findTool(name: string, tools: readonly AssistantTool[] = ASSISTANT_TOOLS): AssistantTool | undefined {
  return tools.find((t) => t.name === name);
}

/**
 * Calls one tool: an unknown tool or an input that does not match the
 * schema is turned down before the tool runs; a tool turns down what the
 * schema cannot check (ids, the engine's rules) before it changes anything.
 * After a successful change, the answer carries the engine's validation.
 * Not an undo step of its own: the turn runner (turn.ts) makes it one. A
 * tool that needs the user's approval (`confirm`) runs only with
 * `confirmed`, which the turn runner passes once the user said yes.
 */
export function callTool(
  name: string,
  input: unknown,
  store: ToolStore,
  tools: readonly AssistantTool[] = ASSISTANT_TOOLS,
  confirmed = false,
): ToolCallResult {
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
  const outcome = tool.run((input ?? {}) as Record<string, unknown>, store);
  if (!outcome.ok) {
    return { tool: name, ok: false, error: outcome.error, ...(outcome.issues ? { inputIssues: outcome.issues } : {}), changes: [] };
  }
  return {
    tool: name,
    ok: true,
    ...(outcome.data !== undefined ? { data: outcome.data } : {}),
    changes: outcome.changes,
    ...(tool.mutates && outcome.changes.length > 0 ? { validation: validateModel(store.getState()) } : {}),
  };
}
