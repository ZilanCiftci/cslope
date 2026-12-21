/**
 * Unlocking objects, only with the user's approval: the turn runner sets a
 * call aside as pending and runs it once the user said yes (DECISIONS.md,
 * AI assistant: the assistant may unlock only after the user approves each
 * unlock).
 */
import type { CanvasObjectRef } from "../../../store/types";
import { isLocked, LOCK_KINDS, objectName, type LockKind } from "./locks";
import { defineTool, listText, reject } from "./model-view";
import type { ToolStore } from "./types";

interface Input {
  objects: { kind: LockKind; id?: string }[];
  reason: string;
}

/** The objects of the input, or the rejection naming what is wrong. */
function resolveObjects(input: Input, store: ToolStore): { refs: CanvasObjectRef[] } | ReturnType<typeof reject> {
  const s = store.getState();
  const issues: { path: string; message: string }[] = [];
  const refs: CanvasObjectRef[] = [];
  input.objects.forEach((o, i) => {
    const type = LOCK_KINDS[o.kind];
    if (type === "exterior" || type === "searchLimits") {
      refs.push({ type });
      return;
    }
    if (!o.id) {
      issues.push({ path: `/objects/${i}/id`, message: `A ${o.kind.replace(/_/g, " ")} needs its id.` });
      return;
    }
    const ids: string[] = {
      boundary: s.materialBoundaries,
      waterLine: s.piezometricLine.lines,
      udl: s.udls,
      lineLoad: s.lineLoads,
      reinforcement: s.reinforcements,
      pile: s.piles,
    }[type].map((x) => x.id);
    if (!ids.includes(o.id)) {
      issues.push({ path: `/objects/${i}/id`, message: `There is no ${o.kind.replace(/_/g, " ")} with the id "${o.id}".` });
      return;
    }
    refs.push({ type, id: o.id });
  });
  if (issues.length > 0) return reject("Some objects to unlock do not exist; the user was not asked. Call get_model for the ids.", issues);
  const locked = refs.filter((r, i) => isLocked(s, r) && refs.findIndex((q) => JSON.stringify(q) === JSON.stringify(r)) === i);
  if (locked.length === 0) return reject("None of these objects is locked; there is nothing to unlock.");
  return { refs: locked };
}

export const unlockTool = defineTool<Input>({
  name: "unlock",
  description:
    "Asks the user to unlock locked objects (get_model `locked`), so the editing tools can change them. The user sees " +
    "the objects and your `reason` and answers yes or no; only then does this call get its answer. If the user declines, " +
    "leave the objects as they are. Ask only for objects the user's request needs to change.",
  inputSchema: {
    type: "object",
    properties: {
      objects: {
        type: "array",
        minItems: 1,
        description: "The objects to unlock.",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: Object.keys(LOCK_KINDS) },
            id: { type: "string", minLength: 1, description: "The object's id; not for exterior_boundary and search_limits." },
          },
          required: ["kind"],
          additionalProperties: false,
        },
      },
      reason: { type: "string", minLength: 1, description: "Why, in one short sentence the user reads." },
    },
    required: ["objects", "reason"],
    additionalProperties: false,
  },
  mutates: true,
  confirm: true,
  confirmation: (input, store) => {
    const found = resolveObjects(input, store);
    if ("ok" in found) return found;
    const objects = found.refs.map((r) => objectName(store.getState(), r));
    return { ok: true, question: `Unlock ${listText(objects)}?`, objects, reason: input.reason };
  },
  run: (input, store) => {
    const found = resolveObjects(input, store);
    if ("ok" in found) return found;
    const names = found.refs.map((r) => objectName(store.getState(), r));
    for (const ref of found.refs) store.getState().setObjectLocked(ref, false);
    return { ok: true, changes: names.map((n) => `Unlocked ${n}.`) };
  },
});
