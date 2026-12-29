import { describe, expect, it } from "vitest";
import { closestPairWarning, crackText, discardedBySizeText, equilibriumGapText, surfaceCountText } from "./result-summary";

describe("surfaceCountText", () => {
  it("adds the number of surfaces below 1.0", () => {
    expect(surfaceCountText({ allSurfaces: [{ fos: 1.2 }, { fos: 1.5 }] })).toBe("2");
    expect(surfaceCountText({ allSurfaces: [{ fos: 0.9 }, { fos: 0.99 }, { fos: 1.5 }] })).toBe("3 (2 below 1.0)");
  });
});

describe("discardedBySizeText", () => {
  it("counts the surfaces left out by the minimum slip size", () => {
    expect(discardedBySizeText(1)).toBe("1 surface smaller than the minimum slip area or depth was skipped");
    expect(discardedBySizeText(12)).toBe("12 surfaces smaller than the minimum slip area or depth were skipped");
  });
});

describe("equilibriumGapText", () => {
  it("says that only the closest pair was found, with the gap", () => {
    expect(equilibriumGapText(0.0196)).toBe("No complete equilibrium: force equilibrium met within 0.020 (closest λ)");
  });
});

describe("closestPairWarning", () => {
  it("warns from the closest-pair status, with the gap", () => {
    expect(closestPairWarning({ closestPair: true, equilibriumGap: 0.0135 })).toBe(equilibriumGapText(0.0135));
    expect(closestPairWarning({ closestPair: true })).toMatch(/^No complete equilibrium/);
    expect(closestPairWarning({})).toBeNull();
    expect(closestPairWarning(null)).toBeNull();
  });
});

describe("crackText", () => {
  const surface = (crack?: object) => ({ cx: 0, cy: 0, radius: 1, fos: 1, entryPoint: [0, 0], exitPoint: [1, 0], crack }) as unknown as Parameters<typeof crackText>[0];
  it("gives the depth, and the strength of a depth from the soil", () => {
    expect(crackText(surface({ x: 5, top: 10, bottom: 6.079, strength: "developed" }))).toBe("3.92 m (developed strength)");
    expect(crackText(surface({ x: 5, top: 10, bottom: 4.23, strength: "full" }))).toBe("5.77 m (full strength)");
    expect(crackText(surface({ x: 5, top: 10, bottom: 8 }))).toBe("2.00 m");
    expect(crackText(surface())).toBeNull();
    expect(crackText(null)).toBeNull();
  });
});
