/**
 * The Assistant panel with the analysis (issue #229): a turn that edits the
 * model and runs it, F drawn from the app's result, option changes in the
 * change list, the basic tool set, the sheet image and the PDF export. The
 * provider is scripted; the analysis runs the engine in the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAppStore } from "../../store/app-store";
import { AssistantPanel } from "./AssistantPanel";
import { useAssistantStore } from "./conversation";
import type { AssistantToolCall } from "./protocol";
import { answer, installScriptedBridge, READY_SETTINGS, removeScriptedBridge, type ScriptedAnswer } from "./scripted-bridge";
import { installEngineWorker } from "./tools/engine-worker";
import { pastSteps, quickSearch, store, syntheticSlope } from "./tools/test-helpers";

const sheet = vi.hoisted(() => ({ png: "data:image/png;base64,iVBORw0KGgo=", saved: [] as string[], drawn: true, asked: 0 }));
vi.mock("../export/paper-png", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../export/paper-png")>()),
  paperPngDataUrl: vi.fn(() => sheet.png),
  // (no result canvas in the test: whether it has drawn the sheet is set here)
  paperIsDrawn: vi.fn(() => (sheet.asked++, sheet.drawn)),
}));
vi.mock("../pdf/pdf-export", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pdf/pdf-export")>()),
  renderVectorPdf: vi.fn(() => ({ save: (name: string) => sheet.saved.push(name) })),
}));

let n = 0;
const call = (name: string, input: unknown = {}): AssistantToolCall => ({ id: `toolu_${++n}`, name, input });

const WATER: [number, number][] = [
  [0, 6],
  [30, 3],
  [60, -1],
];
const LOWERED: [number, number][] = WATER.map(([x, y]) => [x, y - 1]);
const waterLine = () => store().piezometricLine.lines[0];

async function openPanel(script: ScriptedAnswer[], settings = READY_SETTINGS) {
  const scripted = installScriptedBridge(script, settings);
  useAssistantStore.getState().setOpen(true);
  render(<AssistantPanel onCollapse={() => useAssistantStore.getState().setOpen(false)} />);
  await waitFor(() => expect(useAssistantStore.getState().settings).not.toBeNull());
  return scripted;
}

async function say(text: string) {
  const user = userEvent.setup();
  await user.type(screen.getByRole("textbox", { name: "Message to the assistant" }), text);
  await user.click(screen.getByRole("button", { name: "Send" }));
  return user;
}

const turnEnded = () => waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument(), { timeout: 10_000 });
const log = () => screen.getByRole("log", { name: "Conversation" });
const toolResults = (request: { messages: { role: string }[] }) =>
  (request.messages.at(-1) as { role: "tool"; results: { id: string; content: string; images?: unknown[] }[] }).results;

let worker: ReturnType<typeof installEngineWorker>;
beforeEach(() => {
  syntheticSlope();
  store().addPiezoLine(WATER);
  quickSearch();
  worker = installEngineWorker();
  sheet.saved = [];
  sheet.drawn = true;
  sheet.asked = 0;
  useAssistantStore.getState().clear();
  useAssistantStore.setState({ open: false, settings: null });
});
afterEach(() => {
  useAssistantStore.getState().clear();
  store().cancelAnalysis();
  worker.restore();
  removeScriptedBridge();
});

describe("the assistant and the analysis", () => {
  it('"Lower the water table by 1 m and run again": edits the line, runs, and shows F from the result', async () => {
    const lower = () => call("edit_piezometric_lines", { action: "update", id: waterLine().id, points: LOWERED });
    const { requests } = await openPanel([
      answer("", [call("get_model")]),
      answer("I'll lower the water table by 1 m and run the analysis.", [lower(), call("run_analysis")]),
      // The model's text states a wrong F on purpose: the panel must not take it.
      answer("Done: F is now 9.999."),
    ]);
    await say("Lower the water table by 1 m and run again");
    await turnEnded();

    expect(waterLine().coordinates).toEqual(LOWERED);
    expect(store().runState).toBe("done");
    const fos = store().result!.minFOS;
    expect(fos).not.toBeCloseTo(9.999, 2);

    // F in the panel is the store's result.
    const result = screen.getByRole("region", { name: "Result" });
    expect(result).toHaveTextContent(`Min F ${fos.toFixed(3)}`);
    expect(result).toHaveTextContent(store().result!.method);
    expect(result).not.toHaveTextContent("9.999");
    // (the model's text is shown as it wrote it)
    expect(within(log()).getByText("Done: F is now 9.999.")).toBeInTheDocument();

    // The change is listed and one undo step; the run is none.
    const changes = screen.getByRole("region", { name: "Changes" });
    expect(within(changes).getByRole("listitem")).toHaveTextContent(/piezometric line .*set its points/);
    expect(pastSteps()).toBe(1);

    // The provider got the result's summary, F as the engine gave it; no image.
    const runResult = toolResults(requests[2]).at(-1)!;
    expect(JSON.parse(runResult.content)).toMatchObject({ ok: true, data: { minF: fos } });
    expect(runResult.images).toBeUndefined();
    expect(JSON.stringify(requests)).not.toMatch(/display/);
    expect(requests[0].tools.map((t) => t.name)).toEqual(expect.arrayContaining(["run_analysis", "get_results", "duplicate_model", "export_pdf"]));
    expect(requests[0].tools.map((t) => t.name)).not.toContain("get_sheet_image");
    expect(requests[0].system).toMatch(/Never state a factor of safety F/);
  });

  it("says that the run failed, without a result, and gives the model the engine's reason", async () => {
    worker.control.fail = "No valid slip surface was found. Check the search limits.";
    const { requests } = await openPanel([answer("", [call("run_analysis")]), answer("The run failed.")]);
    await say("Run it");
    await turnEnded();
    expect(screen.getByRole("alert")).toHaveTextContent(/^Analysis failed\.$/);
    expect(screen.queryByRole("region", { name: "Result" })).toBeNull();
    // The whole sentence is the banner's; the model gets it with the call's answer.
    expect(store().errorMessage).toBe("No valid slip surface was found. Check the search limits.");
    expect(JSON.parse(toolResults(requests[1])[0].content)).toEqual({
      ok: false,
      error: "The analysis failed: No valid slip surface was found. Check the search limits.",
      changes: [],
    });
  });

  it("lists an option it changed in the change list, as a step Undo takes back", async () => {
    await openPanel([answer("", [call("set_analysis_options", { method: "Bishop", slices: 40 }), call("run_analysis")]), answer("Done.")]);
    await say("Use Bishop with 40 slices and run");
    await turnEnded();
    const items = within(screen.getByRole("region", { name: "Changes" })).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "Changed the analysis option Method from Morgenstern-Price to Bishop.",
      "Changed the analysis option Slices from 30 to 40.",
    ]);
    expect(screen.getByRole("region", { name: "Result" })).toHaveTextContent(/Bishop/);
    await userEvent.setup().click(screen.getByRole("button", { name: "Undo" }));
    expect(store().options).toMatchObject({ method: "Morgenstern-Price", slices: 30 });
  });

  it("completes the same task with the basic tool set", async () => {
    const { requests } = await openPanel(
      [
        answer("", [call("set_water_line", { line: null, shift: -1, points: null })]),
        answer("", [call("run_analysis")]),
        answer("Lowered by 1 m and analyzed."),
      ],
      { ...READY_SETTINGS, provider: "openai-compatible", host: "localhost:11434", consentHost: "localhost:11434", hasKey: false, basicTools: true },
    );
    await say("Lower the water table by 1 m and run again");
    await turnEnded();

    expect(waterLine().coordinates).toEqual(LOWERED);
    expect(screen.getByRole("region", { name: "Result" })).toHaveTextContent(`Min F ${store().result!.minFOS.toFixed(3)}`);
    expect(within(screen.getByRole("region", { name: "Changes" })).getByRole("listitem")).toHaveTextContent(/set its points/);
    // Six tools, held to their schemas, and the model described in the prompt.
    expect(requests[0].tools.map((t) => t.name)).toEqual(["describe_model", "set_material", "set_water_line", "set_options", "run_analysis", "get_results"]);
    expect(requests[0].tools.every((t) => t.strict)).toBe(true);
    expect(requests[0].system).toContain("(0, 6) (30, 3) (60, -1)");
    // Each request describes the model as it is then.
    expect(requests[1].system).toContain("(0, 5) (30, 2) (60, -2)");
  });

  it("sends the sheet as an image only when the user turned it on", async () => {
    const { requests } = await openPanel([answer("", [call("run_analysis"), call("get_sheet_image")]), answer("It looks fine.")], {
      ...READY_SETTINGS,
      sendSheetImage: true,
    });
    await say("Run and look at the sheet");
    await turnEnded();
    expect(requests[0].tools.map((t) => t.name)).toContain("get_sheet_image");
    expect(toolResults(requests[1])[1].images).toEqual([{ mediaType: "image/png", data: "iVBORw0KGgo=" }]);
  });

  it("asks before it exports the PDF, and exports it when the user says yes", async () => {
    await openPanel([answer("", [call("run_analysis"), call("export_pdf")]), answer("Exported.")]);
    await say("Run and export the PDF");
    const question = await screen.findByRole("region", { name: /^Export the result sheet of .* as a PDF\?$/ }, { timeout: 10_000 });
    expect(sheet.saved).toEqual([]);
    await userEvent.setup().click(within(question).getByRole("button", { name: "Export" }));
    await turnEnded();
    expect(sheet.saved).toHaveLength(1);
    expect(within(question).getByText("Export approved.")).toBeInTheDocument();
  });

  it("exports the PDF only once the result view has drawn the sheet", async () => {
    await openPanel([answer("", [call("run_analysis"), call("export_pdf")]), answer("Exported.")]);
    await say("Run and export the PDF");
    const question = await screen.findByRole("region", { name: /as a PDF\?$/ }, { timeout: 10_000 });
    sheet.drawn = false;
    sheet.asked = 0;
    await userEvent.setup().click(within(question).getByRole("button", { name: "Export" }));
    // Frame after frame, the sheet is not there yet: nothing is saved.
    await waitFor(() => expect(sheet.asked).toBeGreaterThan(3));
    expect(sheet.saved).toEqual([]);
    sheet.drawn = true;
    await turnEnded();
    expect(sheet.saved).toHaveLength(1);
  });

  it("exports nothing when the user declines", async () => {
    const { requests } = await openPanel([answer("", [call("run_analysis"), call("export_pdf")]), answer("Not exported.")]);
    await say("Run and export the PDF");
    const question = await screen.findByRole("region", { name: /as a PDF\?$/ }, { timeout: 10_000 });
    await userEvent.setup().click(within(question).getByRole("button", { name: "Cancel" }));
    await turnEnded();
    expect(within(question).getByText("Canceled.")).toBeInTheDocument();
    expect(sheet.saved).toEqual([]);
    expect(JSON.stringify(toolResults(requests[1]))).toMatch(/The user declined/);
  });

  it("lists a duplicate without an Undo link, since Undo does not remove it", async () => {
    const before = store().models.length;
    await openPanel([answer("", [call("duplicate_model")]), answer("Copied.")]);
    await say("Make a copy of the model");
    await turnEnded();
    expect(store().models).toHaveLength(before + 1);
    const changes = screen.getByRole("region", { name: "Changes" });
    expect(within(changes).getByRole("listitem")).toHaveTextContent(/Undo does not remove it/);
    expect(within(changes).queryByRole("button", { name: "Undo" })).toBeNull();
    // The conversation stays: the active model did not change.
    expect(within(log()).getByText("Copied.")).toBeInTheDocument();
  });

  it("stops a running analysis when the user stops the turn", async () => {
    const { requests } = await openPanel([answer("", [call("run_analysis")]), answer("Never sent.")]);
    worker.control.hold = true;
    await say("Run it");
    await waitFor(() => expect(store().runState).toBe("running"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Stop" }));
    await turnEnded();
    expect(store().runState).toBe("idle");
    expect(within(log()).getByText("Stopped.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Result" })).toBeNull();
    expect(requests).toHaveLength(1);
    expect(useAppStore.getState().result).toBeNull();
  });
});
