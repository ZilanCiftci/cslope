/** The sheet image for the AI assistant: the project information left out. */
import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_INFO } from "../../store/defaults";
import { blankProjectInfo } from "./paper-png";

describe("blankProjectInfo", () => {
  it("empties every text of the project information and keeps the canvas size", () => {
    // Every text of the project information filled in, also one added later.
    const filled = Object.fromEntries(Object.entries(DEFAULT_PROJECT_INFO).map(([key, value]) => [key, typeof value === "string" ? `Text of ${key}` : value]));
    const info = { ...DEFAULT_PROJECT_INFO, ...filled, canvasWidth: 800, canvasHeight: 600 };
    expect(Object.values(info).filter((v) => typeof v === "string").length).toBeGreaterThan(5);
    const blank = blankProjectInfo(info);
    for (const [key, value] of Object.entries(blank)) {
      if (typeof value === "string") expect(value, key).toBe("");
    }
    expect(blank).toMatchObject({ canvasWidth: 800, canvasHeight: 600 });
  });
});
