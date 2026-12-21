/** The sheet image for the AI assistant: the project information left out. */
import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_INFO } from "../../store/defaults";
import { blankProjectInfo } from "./paper-png";

describe("blankProjectInfo", () => {
  it("empties every text of the project information and keeps the canvas size", () => {
    const info = {
      ...DEFAULT_PROJECT_INFO,
      title: "Road embankment",
      subtitle: "Section A",
      client: "A client",
      projectNumber: "1234",
      revision: "B",
      author: "AB",
      checker: "CD",
      date: "2026-12-21",
      description: "Text",
      canvasWidth: 800,
      canvasHeight: 600,
    };
    const blank = blankProjectInfo(info);
    for (const [key, value] of Object.entries(blank)) {
      if (typeof value === "string") expect(value, key).toBe("");
    }
    expect(blank).toMatchObject({ canvasWidth: 800, canvasHeight: 600 });
  });
});
