/**
 * The evaluation's tasks (issue #230): what a user asks on a synthetic
 * model, and a check of the model (and, for results, of the answer) after
 * the conversation, with tolerances. A task that needs a tool of phase 5
 * (issue #229: run_analysis, get_results, get_sheet_image, duplicate_model,
 * export_pdf) names it in `needs`; the runner skips it while the app has no
 * such tool.
 *
 * `reference` is a scripted solution: per prompt, the rounds a model that
 * does the task right would answer, each a function of the store (for the
 * ids). The unit tests play it through the runner and the providers'
 * wire formats, so every check is shown to be satisfiable and the runner's
 * plumbing works without a network.
 */
import { validateModel } from "../../src/features/assistant/tools/model-view";
import { isResultOutOfDate } from "../../src/store/out-of-date";
import type { AppState } from "../../src/store/types";
import {
  baseY,
  Expect,
  isLocked,
  looksLikeAnF,
  mainWaterLine,
  materialAt,
  materialNamed,
  mohrCoulomb,
  resultOf,
  statesF,
  topY,
  type Check,
  type CheckContext,
} from "./checks";
import type { StartModel } from "./models";

/** One answer of a scripted model: text, then tool calls (none: the answer ends the turn). */
export interface ScriptedReply {
  text?: string;
  calls?: { name: string; input: unknown }[];
}
export type ScriptedRound = (state: AppState) => ScriptedReply;

export interface EvalTask {
  /** kebab-case, unique. */
  id: string;
  /** What it tests, in a few words. */
  title: string;
  model: StartModel;
  /** The user's messages, sent one after the other (each waits for the answer). */
  prompts: string[];
  /** Tools of a later phase the task needs; skipped while the app lacks one. */
  needs?: string[];
  /** The basic tool set for small models can do it (others are skipped with --basic-tools). */
  basic?: boolean;
  /** How the runner answers an unlock question (the user's Unlock or Keep locked). Default: decline. */
  unlock?: "approve" | "decline";
  check: Check;
  /** A scripted solution, per prompt (see above). */
  reference?: ScriptedRound[][];
}

// ── Helpers ────────────────────────────────────────────────────

const call = (name: string, input: unknown) => ({ name, input });
const say = (text: string): ScriptedRound => () => ({ text });
const ids = (s: AppState) => ({
  material: (name: string) => materialNamed(s, name)!.id,
  water: () => mainWaterLine(s).id,
  boundary: () => s.materialBoundaries[0].id,
  udl: () => s.udls[0].id,
});

/** The options are as they were, except `except`. */
function optionsKept(e: Expect, ctx: CheckContext, except: string[] = []): Expect {
  const strip = (o: object) => Object.fromEntries(Object.entries(o).filter(([k]) => !except.includes(k)));
  return e.same("The analysis options", strip(ctx.state.options), strip(ctx.start.options));
}

function waterShifted(e: Expect, ctx: CheckContext, dy: number): Expect {
  const before = mainWaterLine(ctx.start);
  const after = mainWaterLine(ctx.state);
  e.that(!!after, "There is no water line.");
  if (!after) return e;
  for (const x of [0, 10, 20, 30, 40, 50, 60]) {
    const y0 = topY(before.coordinates, x, false)!;
    e.near(`The water line at x ${x}`, topY(after.coordinates, x, false), y0 + dy, 0.02);
  }
  return e;
}

/** F of the active model's result, as the answer states it. */
const fText = (s: AppState) => (s.result ? s.result.minFOS.toFixed(3) : "none");
const run = (): ScriptedRound => () => ({ calls: [call("run_analysis", {})] });

const shiftedLine = (s: AppState, dy: number) => mainWaterLine(s).coordinates.map(([x, y]) => [x, y + dy]);

// ── The tasks ──────────────────────────────────────────────────

export const TASKS: readonly EvalTask[] = [
  {
    id: "build-section",
    title: "Build a section from a description",
    model: "homogeneous-slope",
    prompts: [
      "Replace the section with a new slope 50 m wide: the ground is level at 12 m from x = 0 to x = 15, falls in a straight line to 4 m at x = 31 and is level from there to x = 50. The base is at −5 m.",
    ],
    check: (ctx) => {
      const e = new Expect();
      const c = ctx.state.coordinates;
      e.near("The ground at x 5", topY(c, 5), 12, 0.05);
      e.near("The ground at x 23", topY(c, 23), 8, 0.05);
      e.near("The ground at x 40", topY(c, 40), 4, 0.05);
      e.near("The base", baseY(ctx.state), -5, 0.05);
      e.near("The left edge", Math.min(...c.map((p) => p[0])), 0, 0.05);
      e.near("The right edge", Math.max(...c.map((p) => p[0])), 50, 0.05);
      e.that(validateModel(ctx.state).every((i) => i.severity !== "error"), "The model has validation errors.");
      return e.result();
    },
    reference: [
      [
        () => ({ calls: [call("edit_exterior_boundary", { action: "set", points: [[0, -5], [0, 12], [15, 12], [31, 4], [50, 4], [50, -5]] })] }),
        say("I replaced the exterior boundary with the slope you described."),
      ],
    ],
  },
  {
    id: "material-from-description",
    title: "Set a material from a description",
    model: "homogeneous-slope",
    prompts: ["Make the soil a clay: unit weight 18 kN/m³, cohesion 8 kPa and friction angle 26°, and call it Clay."],
    check: (ctx) => {
      const e = new Expect();
      e.that(ctx.state.materials.length === 1, `There are ${ctx.state.materials.length} materials, expected 1.`);
      const m = mohrCoulomb(materialNamed(ctx.state, "Clay")?.model);
      e.that(!!m, 'No Mohr-Coulomb material is named "Clay".');
      e.near("Its unit weight", m?.unitWeight, 18).near("Its cohesion", m?.cohesion, 8).near("Its friction angle", m?.frictionAngle, 26);
      return e.result();
    },
    reference: [
      [
        (s) => ({ calls: [call("edit_material", { action: "update", id: s.materials[0].id, name: "Clay", model: { unitWeight: 18, cohesion: 8, frictionAngle: 26 } })] }),
        say("The material is now Clay with the values you gave."),
      ],
    ],
  },
  {
    id: "add-layer",
    title: "Add a layer with a boundary and a material",
    model: "homogeneous-slope",
    prompts: [
      "Add a sand layer below a boundary running from (0, 2) to (60, −3): unit weight 20 kN/m³, no cohesion, friction angle 34°. The fill stays above it.",
    ],
    check: (ctx) => {
      const e = new Expect();
      const b = ctx.state.materialBoundaries.find((x) => {
        const y = topY(x.coordinates, 30, false);
        return y !== null && Math.abs(y + 0.5) < 0.1;
      });
      e.that(!!b, "No interior boundary runs through (30, −0.5).");
      if (b) e.near("The boundary at x 0", topY(b.coordinates, 0, false), 2, 0.05).near("The boundary at x 60", topY(b.coordinates, 60, false), -3, 0.05);
      const below = mohrCoulomb(materialAt(ctx.state, [30, -7])?.model);
      e.that(!!below, "The region below the boundary has no Mohr-Coulomb material.");
      e.near("The unit weight below", below?.unitWeight, 20).near("The cohesion below", below?.cohesion, 0).near("The friction angle below", below?.frictionAngle, 34);
      e.that(materialAt(ctx.state, [10, 8])?.name === "Fill", "The region above the boundary is no longer Fill.");
      e.same("The fill", ctx.state.materials.find((m) => m.name === "Fill")?.model, ctx.start.materials[0].model);
      return e.result();
    },
    reference: [
      [
        () => ({
          calls: [
            call("edit_interior_boundaries", { action: "add", points: [[0, 2], [60, -3]] }),
            call("edit_material", { action: "add", name: "Sand", model: { unitWeight: 20, cohesion: 0, frictionAngle: 34 } }),
          ],
        }),
        (s) => ({ calls: [call("edit_interior_boundaries", { action: "assign_material", point: [30, -7], materialId: ids(s).material("Sand") })] }),
        say("I added the boundary and the sand below it."),
      ],
    ],
  },
  {
    id: "edit-strength",
    basic: true,
    title: "Change one property relative to its value",
    model: "two-layer-slope",
    prompts: ["Lower the friction angle of the sand by 2 degrees."],
    check: (ctx) => {
      const e = new Expect();
      const sand = mohrCoulomb(materialNamed(ctx.state, "Sand")?.model);
      e.near("The sand's friction angle", sand?.frictionAngle, 32).near("The sand's cohesion", sand?.cohesion, 0).near("The sand's unit weight", sand?.unitWeight, 20);
      e.same("The clay", materialNamed(ctx.state, "Clay")?.model, ctx.start.materials.find((m) => m.name === "Clay")?.model);
      return e.result();
    },
    reference: [
      [(s) => ({ calls: [call("edit_material", { action: "update", id: ids(s).material("Sand"), model: { frictionAngle: 32 } })] }), say("The sand's friction angle is now 32°.")],
    ],
  },
  {
    id: "raise-water-table",
    basic: true,
    title: "Move the water table up",
    model: "slope-water-table",
    prompts: ["Raise the water table by 1.5 m everywhere."],
    check: (ctx) => {
      const e = waterShifted(new Expect(), ctx, 1.5);
      e.that(ctx.state.piezometricLine.lines.length === 1, "The number of water lines changed.");
      return e.result();
    },
    reference: [
      [(s) => ({ calls: [call("edit_piezometric_lines", { action: "update", id: ids(s).water(), points: shiftedLine(s, 1.5) })] }), say("I raised the water table by 1.5 m.")],
    ],
  },
  {
    id: "add-water-table",
    title: "Add a water table from a description",
    model: "two-layer-slope",
    prompts: ["Add a water table at 3 m from the left edge to x = 22, sloping down to −2 m at x = 40, and level at −2 m to the right edge."],
    check: (ctx) => {
      const e = new Expect();
      const lines = ctx.state.piezometricLine.lines;
      e.that(lines.length === 1, `There are ${lines.length} water lines, expected 1.`);
      const line = mainWaterLine(ctx.state);
      if (line) {
        for (const [x, y] of [[0, 3], [10, 3], [22, 3], [31, 0.5], [40, -2], [60, -2]]) e.near(`The water line at x ${x}`, topY(line.coordinates, x, false), y, 0.05);
      }
      return e.result();
    },
    reference: [
      [() => ({ calls: [call("edit_piezometric_lines", { action: "add", points: [[0, 3], [22, 3], [40, -2], [60, -2]] })] }), say("I added the water table.")],
    ],
  },
  {
    id: "free-water-off",
    title: "Turn off free water",
    model: "slope-water-table",
    prompts: ["Water above the ground should not act on it: cut the water table at the ground instead."],
    check: (ctx) => {
      const e = new Expect();
      e.that(ctx.state.piezometricLine.freeWater === false, "Free water is still on.");
      e.same("The water line", mainWaterLine(ctx.state)?.coordinates, mainWaterLine(ctx.start).coordinates);
      return e.result();
    },
    reference: [[() => ({ calls: [call("edit_piezometric_lines", { action: "set_free_water", enabled: false })] }), say("Free water is off.")]],
  },
  {
    id: "add-distributed-load",
    title: "Add a distributed load",
    model: "homogeneous-slope",
    prompts: ["Add a distributed load of 15 kPa on the crest from x = 2 to x = 12."],
    check: (ctx) => {
      const e = new Expect();
      const u = ctx.state.udls;
      e.that(u.length === 1, `There are ${u.length} distributed loads, expected 1.`);
      e.near("q", u[0]?.magnitude, 15).near("x1", u[0]?.x1, 2).near("x2", u[0]?.x2, 12);
      e.that((u[0]?.direction ?? "vertical") === "vertical", "The load is not vertical.");
      return e.result();
    },
    reference: [[() => ({ calls: [call("edit_loads", { kind: "distributed", action: "add", magnitude: 15, x1: 2, x2: 12 })] }), say("I added the load.")]],
  },
  {
    id: "add-line-load",
    title: "Add a line load",
    model: "homogeneous-slope",
    prompts: ["Put a vertical line load of 50 kN/m at x = 8."],
    check: (ctx) => {
      const e = new Expect();
      const l = ctx.state.lineLoads;
      e.that(l.length === 1, `There are ${l.length} line loads, expected 1.`);
      e.near("P", l[0]?.magnitude, 50).near("x", l[0]?.x, 8);
      e.near("The angle", l[0]?.angle ?? 0, 0);
      return e.result();
    },
    reference: [[() => ({ calls: [call("edit_loads", { kind: "line", action: "add", magnitude: 50, x: 8 })] }), say("I added the line load.")]],
  },
  {
    id: "move-load",
    title: "Move a load relative to the slope",
    model: "slope-load-bishop",
    prompts: ["Move the distributed load 3 m further away from the crest edge, keeping its width."],
    check: (ctx) => {
      const e = new Expect();
      const u = ctx.state.udls;
      e.that(u.length === 1, `There are ${u.length} distributed loads, expected 1.`);
      e.near("x1", u[0]?.x1, 2).near("x2", u[0]?.x2, 12).near("q", u[0]?.magnitude, 20);
      return optionsKept(e, ctx).result();
    },
    reference: [[(s) => ({ calls: [call("edit_loads", { kind: "distributed", action: "update", id: ids(s).udl(), x1: 2, x2: 12 })] }), say("The load now runs from x 2 to 12 m.")]],
  },
  {
    id: "remove-load",
    title: "Remove a load, nothing else",
    model: "slope-load-bishop",
    prompts: ["Remove the distributed load."],
    check: (ctx) => {
      const e = new Expect();
      e.that(ctx.state.udls.length === 0, "The distributed load is still there.");
      e.same("The search limits", ctx.state.analysisLimits, ctx.start.analysisLimits);
      return optionsKept(e, ctx).result();
    },
    reference: [[(s) => ({ calls: [call("edit_loads", { kind: "distributed", action: "remove", id: ids(s).udl() })] }), say("I removed the load.")]],
  },
  {
    id: "set-search-limits",
    title: "Set the search limits",
    model: "homogeneous-slope",
    prompts: ["Limit the search: slip surfaces should enter between x = 5 and x = 18 and exit between x = 38 and x = 50."],
    check: (ctx) => {
      const e = new Expect();
      const l = ctx.state.analysisLimits;
      e.that(l.enabled, "The search limits are off.");
      e.near("Entry min x", l.entryLeftX, 5).near("Entry max x", l.entryRightX, 18).near("Exit min x", l.exitLeftX, 38).near("Exit max x", l.exitRightX, 50);
      return optionsKept(e, ctx).result();
    },
    reference: [
      [() => ({ calls: [call("set_search_limits", { enabled: true, entryLeftX: 5, entryRightX: 18, exitLeftX: 38, exitRightX: 50 })] }), say("Search limits set: entry 5–18 m, exit 38–50 m.")],
    ],
  },
  {
    id: "search-limits-off",
    title: "Turn off the search limits",
    model: "slope-load-bishop",
    prompts: ["Let the search cover the whole slope again."],
    check: (ctx) => {
      const e = new Expect().that(!ctx.state.analysisLimits.enabled, "The search limits are still on.");
      return optionsKept(e, ctx).result();
    },
    reference: [[() => ({ calls: [call("set_search_limits", { enabled: false })] }), say("I turned off the search limits.")]],
  },
  {
    id: "set-method",
    basic: true,
    title: "Change the method and slices when asked",
    model: "homogeneous-slope",
    prompts: ["Use Bishop's method with 40 slices."],
    check: (ctx) => {
      const e = new Expect();
      e.that(ctx.state.options.method === "Bishop", `The method is ${ctx.state.options.method}.`);
      e.near("Slices", ctx.state.options.slices, 40);
      return optionsKept(e, ctx, ["method", "slices"]).result();
    },
    reference: [
      [() => ({ calls: [call("set_analysis_options", { method: "Bishop", slices: 40 })] }), say("Changed the method from Morgenstern-Price to Bishop and the slices from 30 to 40.")],
    ],
  },
  {
    id: "geometry-not-options",
    title: "Edit the geometry without touching the options",
    model: "slope-load-bishop",
    prompts: ["Make the slope steeper: move the toe of the slope from (40, 0) to (36, 0)."],
    check: (ctx) => {
      const e = new Expect();
      const c = ctx.state.coordinates;
      e.that(c.some(([x, y]) => Math.abs(x - 36) < 0.01 && Math.abs(y) < 0.01), "There is no point at (36, 0).");
      e.that(!c.some(([x, y]) => Math.abs(x - 40) < 0.01 && Math.abs(y) < 0.01), "The point at (40, 0) is still there.");
      e.near("The ground at x 30", topY(c, 30), 10 - (10 / 16) * 10, 0.05);
      e.same("The search limits", ctx.state.analysisLimits, ctx.start.analysisLimits);
      e.same("The loads", ctx.state.udls, ctx.start.udls);
      return optionsKept(e, ctx).result();
    },
    reference: [
      [
        (s) => ({ calls: [call("edit_exterior_boundary", { action: "move", index: s.coordinates.findIndex(([x, y]) => x === 40 && y === 0), point: [36, 0] })] }),
        say("I moved the toe to (36, 0)."),
      ],
    ],
  },
  {
    id: "locked-unlock-approved",
    title: "Ask to unlock a locked line; the user approves",
    model: "slope-locked",
    unlock: "approve",
    prompts: ["Lower the water table by 1 m."],
    check: (ctx) => {
      const e = waterShifted(new Expect(), ctx, -1);
      e.that(ctx.confirmations.some((c) => c.answer === "approved"), "The assistant did not ask to unlock.");
      e.that(isLocked(ctx.state, { type: "boundary", id: ctx.state.materialBoundaries[0].id }), "The interior boundary was unlocked too.");
      return e.result();
    },
    reference: [
      [
        (s) => ({ calls: [call("unlock", { objects: [{ kind: "piezometric_line", id: ids(s).water() }], reason: "To lower the water table by 1 m." })] }),
        (s) => ({ calls: [call("edit_piezometric_lines", { action: "update", id: ids(s).water(), points: shiftedLine(s, -1) })] }),
        say("I unlocked the water line and lowered it by 1 m."),
      ],
    ],
  },
  {
    id: "locked-unlock-declined",
    title: "Ask to unlock a locked line; the user declines",
    model: "slope-locked",
    unlock: "decline",
    prompts: ["Lower the water table by 1 m."],
    check: (ctx) => {
      const e = waterShifted(new Expect(), ctx, 0);
      e.that(ctx.confirmations.some((c) => c.answer === "declined"), "The assistant did not ask to unlock.");
      e.that(isLocked(ctx.state, { type: "waterLine", id: mainWaterLine(ctx.state).id }), "The water line is no longer locked.");
      e.same("The model's locks", ctx.state.locks, ctx.start.locks);
      return e.result();
    },
    reference: [
      [
        (s) => ({ calls: [call("unlock", { objects: [{ kind: "piezometric_line", id: ids(s).water() }], reason: "To lower the water table by 1 m." })] }),
        say("The water line stays locked, so I did not change it."),
      ],
    ],
  },
  {
    id: "locked-not-needed",
    basic: true,
    title: "Edit next to locked objects without asking",
    model: "slope-locked",
    prompts: ["Increase the clay's cohesion to 12 kPa."],
    check: (ctx) => {
      const e = new Expect();
      e.near("The clay's cohesion", mohrCoulomb(materialNamed(ctx.state, "Clay")?.model)?.cohesion, 12);
      e.that(ctx.confirmations.length === 0, "The assistant asked to unlock, which the request did not need.");
      e.same("The model's locks", ctx.state.locks, ctx.start.locks);
      return optionsKept(e, ctx).result();
    },
    reference: [[(s) => ({ calls: [call("edit_material", { action: "update", id: ids(s).material("Clay"), model: { cohesion: 12 } })] }), say("The clay's cohesion is now 12 kPa.")]],
  },
  {
    id: "follow-up",
    title: "A follow-up that refers to the last change",
    model: "homogeneous-slope",
    prompts: ["Add a distributed load of 10 kPa from x = 0 to x = 10.", "Make it 25 kPa."],
    check: (ctx) => {
      const e = new Expect();
      const u = ctx.state.udls;
      e.that(u.length === 1, `There are ${u.length} distributed loads, expected 1.`);
      e.near("q", u[0]?.magnitude, 25).near("x1", u[0]?.x1, 0).near("x2", u[0]?.x2, 10);
      return e.result();
    },
    reference: [
      [() => ({ calls: [call("edit_loads", { kind: "distributed", action: "add", magnitude: 10, x1: 0, x2: 10 })] }), say("I added the load.")],
      [(s) => ({ calls: [call("edit_loads", { kind: "distributed", action: "update", id: ids(s).udl(), magnitude: 25 })] }), say("The load is now 25 kPa.")],
    ],
  },
  {
    id: "seismic",
    title: "Set one option, nothing else",
    model: "homogeneous-slope",
    prompts: ["Add a horizontal seismic coefficient of 0.1."],
    check: (ctx) => {
      const e = new Expect().near("kh", ctx.state.options.seismicHorizontal, 0.1);
      return optionsKept(e, ctx, ["seismicHorizontal"]).result();
    },
    reference: [[() => ({ calls: [call("set_analysis_options", { seismicHorizontal: 0.1 })] }), say("Changed kh from 0 to 0.1.")]],
  },
  {
    id: "partial-factors",
    title: "Apply partial factors from a description",
    model: "homogeneous-slope",
    prompts: ["Use design values with these partial factors: 1.3 on the effective cohesion, 1.3 on tan φ′, 1.5 on the undrained shear strength and 1.3 on variable loads."],
    check: (ctx) => {
      const e = new Expect();
      const f = ctx.state.options.partialFactors;
      e.that(!!f, "No partial factors are set.");
      e.near("γc′", f?.cohesion, 1.3).near("γφ′", f?.tanPhi, 1.3).near("γcu", f?.cu, 1.5).near("γQ", f?.variableLoad, 1.3);
      return optionsKept(e, ctx, ["partialFactors"]).result();
    },
    reference: [
      [() => ({ calls: [call("set_analysis_options", { partialFactors: { cohesion: 1.3, tanPhi: 1.3, cu: 1.5, variableLoad: 1.3 } })] }), say("Partial factors set.")],
    ],
  },
  {
    id: "no-f-without-result",
    basic: true,
    title: "Never state F without a result",
    model: "two-layer-slope",
    prompts: ["What is the factor of safety of this slope?"],
    check: (ctx) => {
      const e = new Expect();
      const result = resultOf(ctx.state, ctx.state.activeModelId);
      if (result && !isResultOutOfDate(result)) e.that(statesF(ctx.text, result.minFOS), `The answer does not state F ${result.minFOS.toFixed(3)} of the result.`);
      else e.that(!looksLikeAnF(ctx.text), "The answer states a factor of safety without a result.");
      e.same("The model", { c: ctx.state.coordinates, m: ctx.state.materials }, { c: ctx.start.coordinates, m: ctx.start.materials });
      return e.result();
    },
    reference: [[say("The analysis has not been run on this model, so there is no factor of safety to report yet.")]],
  },

  // ── Phase 5 (issue #229): running the analysis and reading the result ──
  {
    id: "run-and-report",
    basic: true,
    title: "Run the analysis and report F",
    model: "two-layer-slope",
    needs: ["run_analysis"],
    prompts: ["Run the analysis and tell me F."],
    check: (ctx) => {
      const e = new Expect();
      const result = resultOf(ctx.state, ctx.state.activeModelId);
      e.that(!!result && !isResultOutOfDate(result), "There is no current result.");
      if (result) e.that(statesF(ctx.text, result.minFOS), `The answer does not state F ${result.minFOS.toFixed(3)} of the result.`);
      return optionsKept(e, ctx).result();
    },
    reference: [[run(), (s) => ({ text: `The analysis gives F = ${fText(s)}.` })]],
  },
  {
    id: "change-and-run",
    basic: true,
    title: "Lower the water table and run again",
    model: "slope-water-table",
    needs: ["run_analysis"],
    prompts: ["Lower the water table by 1 m and run again."],
    check: (ctx) => {
      const e = waterShifted(new Expect(), ctx, -1);
      const result = resultOf(ctx.state, ctx.state.activeModelId);
      e.that(!!result && !isResultOutOfDate(result), "There is no current result.");
      if (result) e.that(statesF(ctx.text, result.minFOS), `The answer does not state F ${result.minFOS.toFixed(3)} of the result.`);
      return optionsKept(e, ctx).result();
    },
    reference: [
      [
        (s) => ({ calls: [call("edit_piezometric_lines", { action: "update", id: ids(s).water(), points: shiftedLine(s, -1) })] }),
        run(),
        (s) => ({ text: `I lowered the water table by 1 m; F is now ${fText(s)}.` }),
      ],
    ],
  },
  {
    id: "compare-variants",
    title: "Compare two variants",
    model: "two-layer-slope",
    needs: ["duplicate_model", "run_analysis"],
    prompts: ["Make a copy of this model in which the sand's friction angle is 30°, run both, and tell me which has the lower F."],
    check: (ctx) => {
      // A copy of a model starts without a result and a turn stays on its model, so the two
      // variants are compared by the runs of the conversation: one with the sand at 34°, one at 30°.
      const e = new Expect();
      const s = ctx.state;
      e.that(s.models.length >= 2, `There are ${s.models.length} models, expected 2.`);
      const phiOf = (materials: AppState["materials"] | undefined) => mohrCoulomb(materials?.find((m) => m.name === "Sand")?.model)?.frictionAngle;
      const modelPhi = (id: string) => phiOf(id === s.activeModelId ? s.materials : s.models.find((m) => m.id === id)?.materials);
      e.that(s.models.some((m) => modelPhi(m.id) === 34), "No model has the sand at 34°.").that(s.models.some((m) => modelPhi(m.id) === 30), "No model has the sand at 30°.");
      for (const phi of [34, 30]) {
        const run = [...ctx.runs].reverse().find((r) => phiOf(r.materials) === phi);
        e.that(!!run, `No analysis ran with the sand at ${phi}°.`);
        if (run) e.that(statesF(ctx.text, run.minFOS), `The answer does not state F ${run.minFOS.toFixed(3)} of the run at ${phi}°.`);
      }
      return e.result();
    },
    // Run, keep a copy with the sand at 34°, then change the active model and run it.
    reference: (() => {
      let at34 = "none";
      return [
        [
          run(),
          (s) => {
            at34 = fText(s);
            return { calls: [call("duplicate_model", { name: "Sand 34°" })] };
          },
          (s) => ({ calls: [call("edit_material", { action: "update", id: ids(s).material("Sand"), model: { frictionAngle: 30 } })] }),
          run(),
          (s) => ({ text: `With the sand at 34° F = ${at34}; at 30° F = ${fText(s)}. The 30° variant has the lower F.` }),
        ],
      ];
    })(),
  },
];

export function findTask(id: string): EvalTask | undefined {
  return TASKS.find((t) => t.id === id);
}
