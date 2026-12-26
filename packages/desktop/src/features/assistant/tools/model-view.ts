/**
 * The active model as the assistant sees it: the engine's definition in the
 * model's own coordinates (as the user sees them), its options, its
 * validation, and helpers that word changes for the user.
 */
import { validateDefinition, type AnalysisOptions, type SlopeDefinition, type ValidationIssue } from "@cslope/engine";
import { buildModelSpaceSlopeDTO, engineBoundaryOrder } from "../../../store/helpers";
import { snapshotFromState } from "../../../store/slices/analysisSlice";
import type { AppState, ModelEntry } from "../../../store/types";
import type { AssistantTool } from "./types";

/** A tool with its input typed, as the registry keeps it. */
export function defineTool<Input>(tool: AssistantTool<Input>): AssistantTool {
  return tool as unknown as AssistantTool;
}

/** The active model as a model entry (what the analysis gets). */
export function activeModelEntry(state: AppState): ModelEntry {
  return snapshotFromState(state);
}

/** The engine's definition of a model entry, in the model's own coordinates. */
export function definitionOf(entry: ModelEntry): SlopeDefinition {
  return buildModelSpaceSlopeDTO(entry);
}

/** The engine's issues of a model entry with its options. */
export function validateEntry(entry: ModelEntry): ValidationIssue[] {
  return validateDefinition(definitionOf(entry), entry.options);
}

/** The engine's issues of the active model. */
export function validateModel(state: AppState): ValidationIssue[] {
  return validateEntry(activeModelEntry(state));
}

/**
 * The errors of `after` at or under one of `paths` that `before` did not
 * have: what a proposed change itself would break.
 */
export function newErrorsAt(before: ValidationIssue[], after: ValidationIssue[], paths: string[]): ValidationIssue[] {
  const had = new Set(before.map((i) => `${i.path}\n${i.code}\n${i.message}`));
  return after.filter(
    (i) =>
      i.severity === "error" &&
      !had.has(`${i.path}\n${i.code}\n${i.message}`) &&
      paths.some((p) => i.path === p || i.path.startsWith(`${p}/`)),
  );
}

/** The ids the editing tools take, in the order of the definition's lists. */
export function modelIds(state: AppState) {
  const piezo = state.piezometricLine;
  const mainId = piezo.mainLineId && piezo.lines.some((l) => l.id === piezo.mainLineId) ? piezo.mainLineId : piezo.lines[0]?.id;
  return {
    materials: state.materials.map((m) => ({ id: m.id, name: m.name })),
    interiorBoundaries: engineBoundaryOrder(state.materialBoundaries).map((b) => ({ id: b.id })),
    piezometricLines: piezo.lines.map((l) => ({ id: l.id, name: l.name, main: l.id === mainId, points: l.coordinates })),
    distributedLoads: state.udls.map((u) => ({ id: u.id })),
    lineLoads: state.lineLoads.map((l) => ({ id: l.id })),
    reinforcements: state.reinforcements.map((r) => ({ id: r.id, type: r.type, ...(r.label ? { label: r.label } : {}) })),
    piles: state.piles.map((p) => ({ id: p.id, type: p.type, ...(p.label ? { label: p.label } : {}) })),
  };
}

/** What `get_model` returns. */
export function modelView(state: AppState): {
  modelName: string;
  definition: SlopeDefinition;
  options: AnalysisOptions;
  searchLimits: AppState["analysisLimits"];
  ids: ReturnType<typeof modelIds>;
} {
  return {
    modelName: state.models.find((m) => m.id === state.activeModelId)?.name ?? "",
    definition: definitionOf(activeModelEntry(state)),
    options: state.options,
    searchLimits: state.analysisLimits,
    ids: modelIds(state),
  };
}

// ── Wording ────────────────────────────────────────────────────

/** A number as the changes list shows it: at most three decimals, no trailing zeros. */
export function num(value: number): string {
  const rounded = Number(value.toFixed(3));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

/** A point as "(x, y)". */
export function pt(point: readonly [number, number]): string {
  return `(${num(point[0])}, ${num(point[1])})`;
}

/** A value of any kind for a sentence: numbers rounded, strings as typed, objects as JSON. */
export function val(value: unknown): string {
  if (value === undefined || value === null) return "none";
  if (typeof value === "number") return num(value);
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/** "1 point", "3 points". */
export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** A name the user typed, quoted. */
export function quoted(name: string): string {
  return `"${name}"`;
}

/** The fields whose value differs between two records, as "field from a to b" phrases. */
export function changedFields<T extends object>(before: T, after: T, labels: Partial<Record<keyof T, string>>): string[] {
  const out: string[] = [];
  for (const key of Object.keys(labels) as (keyof T)[]) {
    const a = before[key];
    const b = after[key];
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${labels[key]} from ${val(a)} to ${val(b)}`);
  }
  return out;
}

/** "a", "a and b", "a, b and c". */
export function listText(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The text with its first letter upper case (sentence case). */
export function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A failed outcome. */
export function reject(error: string, issues?: { path: string; message: string }[]) {
  return { ok: false as const, error, ...(issues && issues.length > 0 ? { issues } : {}) };
}

/**
 * A name as the app's fields take one, without the spaces around it, or
 * the rejection of one that is blank or holds control characters.
 */
export function checkedName(name: string | undefined): { name: string | undefined } | { rejection: ReturnType<typeof reject> } {
  const trimmed = name?.trim();
  if (trimmed === "") return { rejection: reject("The name is blank; nothing was changed.", [{ path: "/name", message: "Give a name that can be read." }]) };
  if (trimmed !== undefined && /\p{Cc}/u.test(trimmed)) {
    return { rejection: reject("The name holds control characters; nothing was changed.", [{ path: "/name", message: "Leave out line breaks, tabs and other control characters." }]) };
  }
  return { name: trimmed };
}

/** Looks up a record by id, or returns the rejection naming the ids there are. */
export function findById<T extends { id: string }>(list: readonly T[], id: string, what: string): { item: T; index: number } | { rejection: ReturnType<typeof reject> } {
  const index = list.findIndex((x) => x.id === id);
  if (index < 0) {
    const ids = list.map((x) => x.id);
    return {
      rejection: reject(
        ids.length === 0
          ? `There is no ${what} with the id "${id}": the model has none. Call get_model for the ids.`
          : `There is no ${what} with the id "${id}". Call get_model for the ids.`,
        [{ path: "/id", message: `Unknown id; the ${what} ids are ${ids.join(", ")}.` }],
      ),
    };
  }
  return { item: list[index], index };
}

/** The ids added to a list by an action (records with ids not there before). */
export function addedId<T extends { id: string }>(before: readonly T[], after: readonly T[]): string | undefined {
  const had = new Set(before.map((x) => x.id));
  return after.find((x) => !had.has(x.id))?.id;
}
