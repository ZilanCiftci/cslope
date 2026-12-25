import { describe, expect, it } from "vitest";
import { useAppStore } from "../../store/app-store";
import { importDxf } from "./importDxf";

const dxf = (pairs: (string | number)[][]) => pairs.map(([c, v]) => `${c}\n${v}`).join("\n") + "\n";
const lw = (layer: string, closed: boolean, pts: number[][]) => [
  [0, "LWPOLYLINE"], [8, layer], [90, pts.length], [70, closed ? 1 : 0],
  ...pts.flatMap(([x, y]) => [[10, x], [20, y]]),
];

describe("importDxf", () => {
  it("adds a model with the outline, boundaries, water line and the right orientation", () => {
    useAppStore.getState().newProject();
    const before = useAppStore.getState().models.length;
    // Crest on the right: the model slides to the left.
    const text = dxf([
      [0, "SECTION"], [2, "ENTITIES"],
      ...lw("outline", true, [[0, -20], [0, -10], [20, -10], [40, 0], [60, 0], [60, -20]]),
      ...lw("layer", false, [[0, -14], [60, -12]]),
      ...lw("piezo", false, [[0, -10], [60, -4]]),
      [0, "ARC"], [8, "x"],
      [0, "ENDSEC"], [0, "EOF"],
    ]);
    const message = importDxf(text, "Profil A.dxf");
    const s = useAppStore.getState();
    expect(s.models).toHaveLength(before + 1);
    expect(s.models.find((m) => m.id === s.activeModelId)!.name).toBe("Profil A");
    expect(s.coordinates).toHaveLength(6);
    expect(s.orientation).toBe("rtl");
    expect(s.materialBoundaries).toHaveLength(1);
    expect(s.piezometricLine.lines).toHaveLength(1);
    expect(message).toContain("Not imported: 1 arc");
    expect(s.analysisLimits.enabled).toBe(false);
    // The import is one step: nothing to undo piece by piece.
    expect(useAppStore.temporal.getState().pastStates).toHaveLength(0);
  });

  // Issue #285
  it.each(["abc", "", "1e999"])("leaves out a vertex whose x is %j and says so", (bad) => {
    useAppStore.getState().newProject();
    const text = dxf([
      [0, "SECTION"], [2, "ENTITIES"],
      ...lw("outline", true, [[-10, 0], [110, 0], [110, 40], [-10, 40]]),
      ...lw("layer", false, [[-10, 10], [110, 10]]),
      [0, "LWPOLYLINE"], [8, "layer"], [70, 0], [10, 0], [20, 10], [10, bad], [20, 10], [10, 110], [20, 20],
      [0, "ENDSEC"], [0, "EOF"],
    ]);
    const message = importDxf(text, "bad.dxf");
    const s = useAppStore.getState();
    expect(s.materialBoundaries.map((b) => b.coordinates)).toEqual([[[-10, 10], [110, 10]], [[0, 10], [110, 20]]]);
    expect(s.coordinates.flat().every(Number.isFinite)).toBe(true);
    expect(message).toContain("Skipped 1 vertex on layer \"layer\" whose coordinates could not be read. Check the imported geometry.");
  });

  it("names the vertices and the lines it left out, and says nothing of them otherwise", () => {
    useAppStore.getState().newProject();
    const outline = lw("outline", true, [[-10, 0], [110, 0], [110, 40], [-10, 40]]);
    const text = dxf([
      [0, "SECTION"], [2, "ENTITIES"],
      ...outline,
      [0, "LWPOLYLINE"], [8, "layer"], [70, 0], [10, -10], [20, 10], [10, "x"], [20, 10], [10, 50], [20, ""], [10, 110], [20, 20],
      [0, "LINE"], [8, "b"], [10, -10], [20, 30], [11, 110], [21, "?"],
      [0, "ENDSEC"], [0, "EOF"],
    ]);
    expect(importDxf(text, "bad.dxf")).toContain(
      "Skipped 2 vertices and 1 line on layers \"layer\", \"b\" whose coordinates could not be read. Check the imported geometry.",
    );
    const clean = importDxf(dxf([[0, "SECTION"], [2, "ENTITIES"], ...outline, [0, "ENDSEC"], [0, "EOF"]]), "clean.dxf");
    expect(clean).not.toContain("Skipped");
  });
});
