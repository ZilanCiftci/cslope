/**
 * An earlier stage's material that is not valid is left out when a project
 * is opened, and named with the reason (the Rust reader says the same:
 * packages/engine-rs/crates/cslope-project/tests/earlier_stage.rs).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialModel, SlopeDefinition } from "@cslope/engine";
import { tellOpeningNotes } from "../features/project/openingNotes";
import { modelFromDefinition } from "./definition-model";
import { parseProjectData, PROJECT_FILE_VERSION } from "./persistence";

const clay: MaterialModel = { kind: "undrained", unitWeight: 18, undrainedShearStrength: 30 };
const sand: MaterialModel = { kind: "mohr-coulomb", unitWeight: 19, cohesion: 5, frictionAngle: 33 };

function definition(second: MaterialModel): SlopeDefinition {
  return {
    coordinates: [[0, 0], [0, 15], [15, 15], [35, 5], [50, 5], [50, 0]],
    materials: [{ name: "Clay", model: clay }, { name: "Sand", model: second }],
  };
}

/** The project with an earlier stage of these materials, as opened. */
function opened(second: MaterialModel, onlySecond = false) {
  const model = modelFromDefinition(definition(sand), { id: "m", name: "Section" });
  const stage = definition(second);
  if (onlySecond) stage.materials.shift();
  return parseProjectData({ version: PROJECT_FILE_VERSION, models: [{ ...model, earlierStage: stage }] });
}

describe("an earlier stage's material that is not valid", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is named with the reason", () => {
    const file = opened({ ...sand, cohesion: -5 });
    expect(file.models[0].earlierStage?.materials.map((m) => m.name)).toEqual(["Clay"]);
    expect(file.openingNotes).toHaveLength(1);
    expect(file.openingNotes![0]).toMatch(/^Model "Section": The earlier stage's material "Sand" was left out: .*ohesion/);
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    tellOpeningNotes(file);
    expect(alert).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(file.openingNotes![0]));
  });

  it("is named with the stage when nothing is left of it", () => {
    const file = opened({ ...sand, cohesion: -5 }, true);
    expect(file.models[0].earlierStage).toBeUndefined();
    expect(file.openingNotes?.[1]).toBe('Model "Section": The earlier stage was left out: it needs an exterior boundary and a valid material.');
  });

  it("gives no note when it is valid, also with unusual spatial points", () => {
    for (const m of [sand, { kind: "spatial-mohr-coulomb", unitWeight: 19, dataPoints: [[0, 0, 1, 95, 600]] } satisfies MaterialModel]) {
      const file = opened(m);
      expect(file.models[0].earlierStage?.materials).toHaveLength(2);
      expect(file.openingNotes).toBeUndefined();
      const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
      tellOpeningNotes(file);
      expect(alert).not.toHaveBeenCalled();
    }
  });
});
