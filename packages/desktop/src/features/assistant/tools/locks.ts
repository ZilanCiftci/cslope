/**
 * Locks: the assistant leaves locked objects alone (DECISIONS.md, AI
 * assistant). An editing tool turns down a change to a locked object, also
 * one that would drag it along; the `unlock` tool unlocks only after the
 * user approved it (turn.ts).
 */
import { canvasObjectLabel, isObjectLocked } from "../../../store/canvas-selection";
import type { AppState, CanvasObjectRef } from "../../../store/types";
import { reject } from "./model-view";

/** The kinds of lockable objects the tools edit, by the names the tools use. */
export const LOCK_KINDS = {
  exterior_boundary: "exterior",
  interior_boundary: "boundary",
  piezometric_line: "waterLine",
  distributed_load: "udl",
  line_load: "lineLoad",
  reinforcement: "reinforcement",
  pile: "pile",
  search_limits: "searchLimits",
} as const satisfies Record<string, CanvasObjectRef["type"]>;

export type LockKind = keyof typeof LOCK_KINDS;

/** The kind name the tools use for an object type. */
export function lockKindOf(type: CanvasObjectRef["type"]): LockKind | undefined {
  return (Object.keys(LOCK_KINDS) as LockKind[]).find((k) => LOCK_KINDS[k] === type);
}

export function isLocked(state: AppState, ref: CanvasObjectRef): boolean {
  return isObjectLocked(state.locks, ref);
}

/** An object as the app names it ("Material boundary 2", "Exterior boundary"). */
export function objectName(state: AppState, ref: CanvasObjectRef): string {
  return canvasObjectLabel(state, ref);
}

/** The unlock tool's input for an object. */
function unlockInput(ref: CanvasObjectRef): string {
  const kind = lockKindOf(ref.type);
  return "id" in ref ? `{"kind": "${kind}", "id": "${ref.id}"}` : `{"kind": "${kind}"}`;
}

/**
 * The rejection of a change to locked objects (the first is named), or null
 * when none of `refs` is locked.
 */
export function lockedRejection(state: AppState, refs: CanvasObjectRef[], what = "change") {
  const locked = refs.filter((r) => isLocked(state, r));
  if (locked.length === 0) return null;
  const names = locked.map((r) => objectName(state, r));
  const subject = names.length === 1 ? `${names[0]} is locked` : `${names.join(", ")} are locked`;
  return reject(
    `${subject}, so this ${what} was not made. Ask the user to unlock ${locked.length === 1 ? "it" : "them"} with the unlock tool (${locked.map(unlockInput).join(", ")}), then try again.`,
    locked.map((r) => ({ path: "/", message: `${objectName(state, r)} is locked.` })),
  );
}

const same = (a: [number, number], b: [number, number]) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;

/**
 * The interior boundaries and piezometric lines that moving the exterior
 * point at `index` would drag along (as `setCoordinate` does: points on that
 * vertex, unless another exterior vertex shares it).
 */
export function draggedByExteriorMove(state: AppState, index: number): CanvasObjectRef[] {
  const old = state.coordinates[index];
  if (!old || state.coordinates.some((c, i) => i !== index && same(c, old))) return [];
  return [
    ...state.materialBoundaries.filter((b) => b.coordinates.some((p) => same(p, old))).map((b) => ({ type: "boundary" as const, id: b.id })),
    ...state.piezometricLine.lines.filter((l) => l.coordinates.some((p) => same(p, old))).map((l) => ({ type: "waterLine" as const, id: l.id })),
  ];
}

/** What get_model reports: the locked objects, by the kinds and ids the tools take. */
export function lockedObjects(state: AppState): { kind: LockKind; id?: string; name: string }[] {
  const refs: CanvasObjectRef[] = [
    { type: "exterior" },
    ...state.materialBoundaries.map((b) => ({ type: "boundary" as const, id: b.id })),
    ...state.piezometricLine.lines.map((l) => ({ type: "waterLine" as const, id: l.id })),
    ...state.udls.map((u) => ({ type: "udl" as const, id: u.id })),
    ...state.lineLoads.map((l) => ({ type: "lineLoad" as const, id: l.id })),
    ...state.reinforcements.map((r) => ({ type: "reinforcement" as const, id: r.id })),
    ...state.piles.map((p) => ({ type: "pile" as const, id: p.id })),
    { type: "searchLimits" },
  ];
  return refs
    .filter((r) => isLocked(state, r))
    .map((r) => ({ kind: lockKindOf(r.type)!, ...("id" in r ? { id: r.id } : {}), name: objectName(state, r) }));
}
