/** Distributed loads and line loads. */
import type { AppState, LineLoadRow, UdlRow } from "../../../store/types";
import { addedId, changedFields, defineTool, findById, listText, num, reject, sentence } from "./model-view";
import { lockedRejection } from "./locks";
import { idSchema } from "./schema";

interface Input {
  kind: "distributed" | "line";
  action: "add" | "update" | "remove";
  id?: string;
  magnitude?: number;
  x1?: number;
  x2?: number;
  direction?: "vertical" | "normal";
  x?: number;
  angle?: number;
  y?: number | null;
}

const UDL_LABELS = { magnitude: "q (kPa)", x1: "x1 (m)", x2: "x2 (m)", direction: "direction" } as const;
const LINE_LABELS = { magnitude: "P (kN/m)", x: "x (m)", angle: "angle (°)", y: "y (m)" } as const;
const UDL_FIELDS = Object.keys(UDL_LABELS) as (keyof typeof UDL_LABELS)[];
const LINE_FIELDS = Object.keys(LINE_LABELS) as (keyof typeof LINE_LABELS)[];

/** The given fields of one kind of load; the names of fields of the other kind given by mistake. */
function fieldsOf<K extends string>(input: Input, fields: readonly K[]): { patch: Partial<Record<K, unknown>>; given: string[] } {
  const record = input as unknown as Record<string, unknown>;
  const patch: Partial<Record<K, unknown>> = {};
  for (const f of fields) if (record[f] !== undefined) patch[f] = record[f];
  return { patch, given: Object.keys(patch) };
}

function wrongFields(input: Input): string[] {
  const other = input.kind === "distributed" ? LINE_FIELDS.filter((f) => !(UDL_FIELDS as string[]).includes(f)) : UDL_FIELDS.filter((f) => !(LINE_FIELDS as string[]).includes(f));
  const record = input as unknown as Record<string, unknown>;
  return other.filter((f) => record[f] !== undefined);
}

/** The expressions of the fields not given (a typed value replaces an expression). */
function keptExpressions<E extends object>(expressions: E | undefined, given: string[]): E | undefined {
  if (!expressions) return undefined;
  return Object.fromEntries(Object.entries(expressions).filter(([k]) => !given.includes(k))) as E;
}

export const editLoadsTool = defineTool<Input>({
  name: "edit_loads",
  description:
    'Adds, changes or removes a load. `kind` "distributed": a distributed load of `magnitude` q (kPa) on the ground from ' +
    "`x1` to `x2` (m), `direction` \"vertical\" (default) or \"normal\" to the ground; `kind` \"line\": a line load of " +
    "`magnitude` P (kN per meter of slope) at `x` (m), inclined `angle` (°) from the downward vertical, positive towards +x, " +
    "and with a non-zero angle optionally at elevation `y` (m; null: the ground at x). \"add\" creates a load (the app's " +
    'defaults, then the given fields) and returns its id; "update" changes the given fields of load `id`; "remove" deletes it.',
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["distributed", "line"] },
      action: { type: "string", enum: ["add", "update", "remove"] },
      id: idSchema('For "update" and "remove": the load\'s id (get_model ids.distributedLoads or ids.lineLoads).'),
      magnitude: { type: "number", description: "q (kPa) or P (kN/m)." },
      x1: { type: "number", description: "Distributed: start x (m)." },
      x2: { type: "number", description: "Distributed: end x (m)." },
      direction: { type: "string", enum: ["vertical", "normal"], description: "Distributed: vertical, or normal to the ground." },
      x: { type: "number", description: "Line: x (m)." },
      angle: { type: "number", minimum: -90, maximum: 90, description: "Line: inclination from the downward vertical (°)." },
      y: { type: ["number", "null"], description: "Line: elevation of the load point (m), with a non-zero angle; null: the ground." },
    },
    required: ["kind", "action"],
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store) => {
    const wrong = wrongFields(input);
    if (wrong.length > 0) {
      return reject(`A ${input.kind} load has no ${listText(wrong)}.`, wrong.map((f) => ({ path: `/${f}`, message: `Not a field of a ${input.kind} load.` })));
    }
    const s = store.getState();
    const distributed = input.kind === "distributed";
    const what = distributed ? "distributed load" : "line load";
    const list: readonly { id: string }[] = distributed ? s.udls : s.lineLoads;
    const { patch, given } = distributed ? fieldsOf(input, UDL_FIELDS) : fieldsOf(input, LINE_FIELDS);
    if (input.action === "add") {
      if (distributed) s.addUdl();
      else s.addLineLoad();
      const after = distributed ? store.getState().udls : store.getState().lineLoads;
      const id = addedId(list, after)!;
      apply(store.getState, distributed, id, patch, given);
      const row = (distributed ? store.getState().udls : store.getState().lineLoads).find((l) => l.id === id)!;
      const text = distributed
        ? `Added a distributed load of ${num(row.magnitude)} kPa from x ${num((row as UdlRow).x1)} to ${num((row as UdlRow).x2)} m.`
        : `Added a line load of ${num(row.magnitude)} kN/m at x ${num((row as LineLoadRow).x)} m.`;
      return { ok: true, data: { id }, changes: [text] };
    }
    if (!input.id) return reject(`"${input.action}" needs \`id\`.`, [{ path: "/id", message: "Missing a string." }]);
    const found = findById(list, input.id, what);
    if ("rejection" in found) return found.rejection;
    const number = found.index + 1;
    const locked = lockedRejection(s, [{ type: distributed ? "udl" : "lineLoad", id: found.item.id }]);
    if (locked) return locked;
    if (input.action === "remove") {
      if (distributed) s.removeUdl(found.item.id);
      else s.removeLineLoad(found.item.id);
      return { ok: true, changes: [`Removed ${what} ${number}.`] };
    }
    const before = found.item as UdlRow | LineLoadRow;
    apply(store.getState, distributed, before.id, patch, given);
    const after = (distributed ? store.getState().udls : store.getState().lineLoads).find((l) => l.id === before.id)!;
    const parts = distributed
      ? changedFields(before as UdlRow, after as UdlRow, UDL_LABELS)
      : changedFields(before as LineLoadRow, after as LineLoadRow, LINE_LABELS);
    if (parts.length === 0) return { ok: true, changes: [] };
    return { ok: true, changes: [sentence(`changed ${what} ${number}: ${listText(parts)}.`)] };
  },
});

function apply(get: () => AppState, distributed: boolean, id: string, patch: Record<string, unknown>, given: string[]): void {
  if (given.length === 0) return;
  const s = get();
  if (distributed) {
    const row = s.udls.find((u) => u.id === id)!;
    s.updateUdl(id, { ...(patch as Partial<UdlRow>), expressions: keptExpressions(row.expressions, given) });
  } else {
    const row = s.lineLoads.find((l) => l.id === id)!;
    const next: Partial<LineLoadRow> = { ...(patch as Partial<LineLoadRow>), expressions: keptExpressions(row.expressions, given) };
    if (patch.y === null) next.y = undefined;
    s.updateLineLoad(id, next);
  }
}
