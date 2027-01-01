import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AnalysisResult } from "@cslope/engine";

vi.mock("../utils/is-electron", () => ({ isElectron: true }));

import App from "../App";
import { useAppStore } from "../store/app-store";
import { DEFAULT_MATERIAL } from "../store/defaults";

type Handler = (event: unknown, payload?: unknown) => void;
const handlers = new Map<string, Handler[]>();
const sent: { name: string; payload: unknown }[] = [];
const calls: string[] = [];

/** window.cslope stand-in: records on* handlers, send* payloads and other calls. */
function installFakeBridge() {
  (window as unknown as { cslope: unknown }).cslope = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop.startsWith("on")) {
          return (fn: Handler) => {
            handlers.set(prop, [...(handlers.get(prop) ?? []), fn]);
            return () => handlers.set(prop, (handlers.get(prop) ?? []).filter((h) => h !== fn));
          };
        }
        if (prop.startsWith("send")) return (payload: unknown) => sent.push({ name: prop, payload });
        return () => {
          calls.push(prop);
          return Promise.resolve(null);
        };
      },
    },
  );
}

function emit(name: string, payload?: unknown) {
  act(() => {
    for (const fn of handlers.get(name) ?? []) fn({}, payload);
  });
}

const lastSent = (name: string) => [...sent].reverse().find((m) => m.name === name)?.payload as Record<string, unknown>;
const sentCount = (name: string) => sent.filter((m) => m.name === name).length;
const RESULT = { minFOS: 1.5, allSurfaces: [], criticalSurface: null, criticalSlices: [] } as unknown as AnalysisResult;

describe("main window IPC", () => {
  beforeEach(() => {
    handlers.clear();
    sent.length = 0;
    calls.length = 0;
    window.location.hash = "";
    installFakeBridge();
    useAppStore.getState().newProject();
    render(<App />);
    act(() => {
      useAppStore.setState({ runState: "done", result: RESULT });
    });
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { cslope?: unknown }).cslope;
  });

  it("starts with the Assistant panel closed and sends nothing to the assistant", () => {
    expect(screen.getByRole("button", { name: "Open assistant" })).toBeInTheDocument();
    expect(screen.queryByRole("log", { name: "Conversation" })).toBeNull();
    expect(calls.filter((c) => c.startsWith("assistant"))).toEqual([]);
    expect(sentCount("assistantStream")).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Open assistant" }));
    expect(screen.getByRole("log", { name: "Conversation" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message to the assistant" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Collapse assistant" }));
    expect(screen.queryByRole("log", { name: "Conversation" })).toBeNull();
  });

  it("tells the main process the window is ready", () => {
    expect(calls).toContain("appReady");
  });

  it("answers every dialog's state request with the current model", () => {
    const s = useAppStore.getState();
    const cases: [string, string, Record<string, unknown>][] = [
      ["onMaterialsRequestState", "sendMaterialsState", { materials: s.materials, parameters: s.parameters }],
      ["onMaterialAssignmentRequestState", "sendMaterialAssignmentState", { regionMaterials: s.regionMaterials }],
      ["onGeometryRequestState", "sendGeometryState", { coordinates: s.coordinates }],
      ["onInteriorBoundariesRequestState", "sendInteriorBoundariesState", { materialBoundaries: s.materialBoundaries }],
      ["onLoadsRequestState", "sendLoadsState", { udls: s.udls, orientation: s.orientation }],
      ["onPiezoRequestState", "sendPiezoState", { piezometricLine: s.piezometricLine }],
      ["onParametersRequestState", "sendParametersState", { parameters: s.parameters }],
      ["onAnalysisRequestState", "sendAnalysisState", { options: s.options, analysisLimits: s.analysisLimits }],
    ];
    for (const [request, response, expected] of cases) {
      emit(request);
      expect(lastSent(response), response).toMatchObject(expected);
    }
    emit("onResultsPlotRequestState");
    const plot = lastSent("sendResultsPlotState");
    expect(plot.result).toBe(RESULT);
    expect((plot.model as { name: string }).name).toBe(s.models[0].name);
  });

  it("moves boundary points with a vertex edited in the Geometry window", () => {
    const coords = useAppStore.getState().coordinates.map(([x, y]): [number, number] => [x, y]);
    const i = 1;
    const [vx, vy] = coords[i];
    act(() =>
      useAppStore.setState({
        materialBoundaries: [{ id: "b", coordinates: [[vx, vy], [vx + 5, vy - 3]] }],
      }),
    );
    coords[i] = [vx, vy + 1];
    sent.length = 0;
    emit("onGeometryChanged", { coordinates: coords, coordinateExpressions: [] });
    const s = useAppStore.getState();
    expect(s.coordinates[i]).toEqual([vx, vy + 1]);
    expect(s.materialBoundaries[0].coordinates[0]).toEqual([vx, vy + 1]);
    expect(s.result).toBeNull();
    // The change is not echoed back to the Geometry window.
    expect(sentCount("sendGeometryChanged")).toBe(0);
  });

  it("applies interior boundaries, assignments and parameters from their windows", () => {
    const coordinates = useAppStore.getState().coordinates;
    emit("onInteriorBoundariesChanged", {
      coordinates,
      materialBoundaries: [{ id: "b", coordinates: [[0, 4], [25, 4]] }],
      selectedMaterialBoundaryId: "b",
      parameters: [{ name: "H", expression: "3" }],
    });
    let s = useAppStore.getState();
    expect(s.materialBoundaries).toHaveLength(1);
    expect(s.selectedMaterialBoundaryId).toBe("b");
    expect(s.parameters).toEqual([{ name: "H", expression: "3" }]);
    expect(s.models.find((m) => m.id === s.activeModelId)!.materialBoundaries).toHaveLength(1);

    emit("onMaterialAssignmentChanged", { regionMaterials: [{ point: [1, 1], materialId: s.materials[0].id }] });
    expect(useAppStore.getState().regionMaterials).toHaveLength(1);
    // A region picked in the Assign window's list is selected (highlighted) on the canvas.
    emit("onMaterialAssignmentChanged", { regionMaterials: useAppStore.getState().regionMaterials, selectedRegionKey: "r2" });
    expect(useAppStore.getState().selectedRegionKey).toBe("r2");

    // The slice hovered in the Results plot window is marked; a malformed outline clears it.
    emit("onResultsPlotHover", [[0, 0], [1, 0], [1, -1], [0, -1]]);
    expect(useAppStore.getState().highlightedSlice).toEqual([[0, 0], [1, 0], [1, -1], [0, -1]]);
    emit("onResultsPlotHover", [[0, 0], ["x", 1]]);
    expect(useAppStore.getState().highlightedSlice).toBeNull();

    emit("onParametersChanged", { parameters: [{ name: "H", expression: "4" }] });
    s = useAppStore.getState();
    expect(s.parameters[0].expression).toBe("4");
  });

  it("takes reinforcement only from the reinforcement window and ignores malformed loads", () => {
    act(() => useAppStore.getState().addReinforcement("anchor"));
    expect(useAppStore.getState().reinforcements).toHaveLength(1);
    emit("onLoadsChanged", { udls: [], lineLoads: [{ id: "l", magnitude: 5, x: 3 }] });
    expect(useAppStore.getState().lineLoads).toHaveLength(1);
    expect(useAppStore.getState().reinforcements).toHaveLength(1);
    emit("onLoadsChanged", { udls: [], lineLoads: [], reinforcements: [], piles: [], parameters: [] });
    expect(useAppStore.getState().reinforcements).toHaveLength(0);
    emit("onLoadsChanged", { udls: "nope" });
    emit("onLoadsChanged", null);
    expect(useAppStore.getState().lineLoads).toHaveLength(0);
  });

  it("applies the water table from the piezometric window and ignores malformed payloads", () => {
    const s0 = useAppStore.getState();
    const piezometricLine = {
      ...s0.piezometricLine,
      enabled: true,
      lines: [{ id: "w", name: "W", color: "#00f", coordinates: [[0, 6], [25, 6]] }],
      activeLineId: "w",
    };
    emit("onPiezoChanged", { piezometricLine, coordinates: s0.coordinates, materials: s0.materials });
    expect(useAppStore.getState().piezometricLine.lines).toHaveLength(1);
    expect(useAppStore.getState().result).toBeNull();
    emit("onPiezoChanged", { piezometricLine: null, coordinates: [], materials: [] });
    emit("onPiezoChanged", undefined);
    expect(useAppStore.getState().piezometricLine.lines).toHaveLength(1);
  });

  it("keeps the result when the analysis window echoes unchanged settings, and invalidates on a change", () => {
    const s = useAppStore.getState();
    const payload = {
      coordinates: s.coordinates,
      orientation: s.orientation,
      analysisLimits: s.analysisLimits,
      customSearchPlanes: s.customSearchPlanes,
      customPlanesOnly: s.customPlanesOnly,
      options: s.options,
    };
    emit("onAnalysisChanged", structuredClone(payload));
    expect(useAppStore.getState().result).toBe(RESULT);
    emit("onAnalysisChanged", { ...structuredClone(payload), options: { ...s.options, slices: 12 } });
    expect(useAppStore.getState().options.slices).toBe(12);
    expect(useAppStore.getState().result).toBeNull();
  });

  it("applies rapid drawdown from the analysis window to the water lines, and sends the lines to it", () => {
    const s = useAppStore.getState();
    const payload = {
      coordinates: s.coordinates,
      orientation: s.orientation,
      analysisLimits: s.analysisLimits,
      customSearchPlanes: s.customSearchPlanes,
      customPlanesOnly: s.customPlanesOnly,
      options: s.options,
    };
    emit("onAnalysisChanged", { ...structuredClone(payload), rapidDrawdown: { waterBefore: [[0, 9], [25, 9]] } });
    expect(useAppStore.getState().piezometricLine.rapidDrawdown).toEqual({ waterBefore: [[0, 9], [25, 9]] });
    expect(useAppStore.getState().models.find((m) => m.id === useAppStore.getState().activeModelId)!.piezometricLine.rapidDrawdown).toBeDefined();
    // Without the field (an older window), the lines stay as they are.
    emit("onAnalysisChanged", structuredClone(payload));
    expect(useAppStore.getState().piezometricLine.rapidDrawdown).toBeDefined();
    emit("onAnalysisChanged", { ...structuredClone(payload), rapidDrawdown: null });
    expect(useAppStore.getState().piezometricLine).not.toHaveProperty("rapidDrawdown");
  });

  it("drops assignments of materials deleted in the Materials window", () => {
    act(() =>
      useAppStore.setState({
        materials: [{ ...DEFAULT_MATERIAL }, { ...DEFAULT_MATERIAL, id: "sand", name: "Sand" }],
        regionMaterials: [{ point: [1, 1], materialId: "sand" }],
        assigningMaterialId: "sand",
      }),
    );
    emit("onMaterialsChanged", [{ ...DEFAULT_MATERIAL }]);
    const s = useAppStore.getState();
    expect(s.materials.map((m) => m.id)).toEqual([DEFAULT_MATERIAL.id]);
    expect(s.regionMaterials).toEqual([]);
    expect(s.assigningMaterialId).toBeNull();
  });

  it("broadcasts main-window edits to the open dialogs", () => {
    // The Results plot window is open: it has asked for its state. Without
    // that nothing is sent to it, since 2027-01-01: its state holds the whole
    // result, which took most of the time of a pan with no window to show it.
    emit("onResultsPlotRequestState");
    sent.length = 0;
    act(() => useAppStore.getState().addUdl());
    expect(sentCount("sendLoadsChanged")).toBe(1);
    expect(sentCount("sendResultsPlotChanged")).toBeGreaterThan(0);
    act(() => useAppStore.getState().setParameters([{ name: "Q", expression: "1" }] as never));
    expect(lastSent("sendParametersChanged")).toEqual({ parameters: [{ name: "Q", expression: "1" }] });
  });

  describe("the Results plot window", () => {
    const changes = () => sentCount("sendResultsPlotChanged");
    const lastModel = () => lastSent("sendResultsPlotChanged").model as Record<string, unknown>;

    it("gets nothing while it is closed", () => {
      act(() => useAppStore.getState().addUdl());
      act(() => useAppStore.setState({ result: { ...RESULT } }));
      expect(changes()).toBe(0);
      expect(sentCount("sendResultsPlotState")).toBe(0);
    });

    it("gets its state at once when it opens, then every change, until it closes", () => {
      emit("onResultsPlotRequestState");
      expect(sentCount("sendResultsPlotState")).toBe(1);
      expect(lastSent("sendResultsPlotState").result).toBe(RESULT);

      const next = { ...RESULT, minFOS: 1.2 };
      act(() => useAppStore.setState({ result: next }));
      expect(changes()).toBe(1);
      expect(lastSent("sendResultsPlotChanged").result).toBe(next);

      emit("onResultsPlotClosed");
      act(() => useAppStore.setState({ result: RESULT }));
      act(() => useAppStore.getState().addUdl());
      expect(changes()).toBe(1);

      // Opened again: the state of now.
      emit("onResultsPlotRequestState");
      expect(lastSent("sendResultsPlotState").model).toMatchObject({ udls: useAppStore.getState().udls });
      act(() => useAppStore.setState({ result: next }));
      expect(changes()).toBe(2);
    });

    it("gets its state again from a reloaded main window, and the changes after it", () => {
      emit("onResultsPlotRequestState");
      cleanup();
      handlers.clear();
      sent.length = 0;
      render(<App />);
      // The new page does not know of the window until the main process,
      // told that the page is ready, asks on the window's behalf.
      act(() => useAppStore.setState({ result: { ...RESULT } }));
      expect(changes()).toBe(0);
      emit("onResultsPlotRequestState");
      expect(lastSent("sendResultsPlotState").result).toBe(useAppStore.getState().result);
      act(() => useAppStore.setState({ result: RESULT }));
      expect(lastSent("sendResultsPlotChanged").result).toBe(RESULT);
    });

    it("gets the model switched to and a new name, but not a pan of the sheet or another model's change", () => {
      const first = useAppStore.getState().activeModelId;
      act(() => useAppStore.getState().addModel("Second"));
      const second = useAppStore.getState().activeModelId;
      emit("onResultsPlotRequestState");
      act(() => useAppStore.getState().switchModel(first));
      expect(lastModel().id).toBe(first);
      act(() => useAppStore.getState().renameModel(first, "Renamed"));
      expect(lastModel().name).toBe("Renamed");

      const before = changes();
      const { resultViewSettings, models } = useAppStore.getState();
      act(() =>
        useAppStore.getState().setResultViewSettings({ paperFrame: { ...resultViewSettings.paperFrame, offsetX: 40 } }),
      );
      act(() => useAppStore.getState().renameModel(second, "Other"));
      expect(useAppStore.getState().models).not.toBe(models);
      expect(changes()).toBe(before);
    });

    it("gets a change of every part of the model that it is sent", () => {
      emit("onResultsPlotRequestState");
      const { id, name, ...parts } = lastSent("sendResultsPlotState").model as Record<string, unknown>;
      expect([id, name]).not.toContain(undefined);
      for (const key of Object.keys(parts)) {
        const before = changes();
        // (another object with the same contents, or another plain value)
        const value = parts[key];
        const other =
          key === "orientation" ? (value === "ltr" ? "rtl" : "ltr")
          : typeof value === "boolean" ? !value
          : value === undefined ? {}
          : structuredClone(value);
        act(() => useAppStore.setState({ [key]: other }));
        expect(changes(), key).toBe(before + 1);
        expect(lastModel()[key], key).toBe(other);
      }
    });
  });

  it("sends the canvas selection to the windows and takes the one a window picks", () => {
    act(() => useAppStore.getState().selectCanvasObject({ type: "exterior" }, 1));
    expect(lastSent("sendSelectionChanged")).toEqual({ object: { type: "exterior" }, point: 1 });
    // A row picked in a window selects that point here.
    emit("onSelectionChanged", { object: { type: "exterior" }, point: 2 });
    expect(useAppStore.getState().canvasSelection).toEqual({ object: { type: "exterior" }, point: 2 });
    expect(useAppStore.getState().selectedPointIndex).toBe(2);
    // A window that opens asks for it.
    const before = sentCount("sendSelectionChanged");
    emit("onSelectionRequestState");
    expect(sentCount("sendSelectionChanged")).toBe(before + 1);
    // Something that is no selection clears it.
    emit("onSelectionChanged", { object: { type: "nonsense" } });
    expect(useAppStore.getState().canvasSelection).toBeNull();
  });
});

describe("dialog windows", () => {
  beforeEach(() => {
    handlers.clear();
    sent.length = 0;
    calls.length = 0;
    installFakeBridge();
    useAppStore.getState().newProject();
  });

  afterEach(() => {
    cleanup();
    window.location.hash = "";
    vi.restoreAllMocks();
    delete (window as unknown as { cslope?: unknown }).cslope;
  });

  const DIALOGS = [
    "materials-dialog",
    "material-assignment-dialog",
    "geometry-dialog",
    "interior-boundaries-dialog",
    "udl-dialog",
    "line-loads-dialog",
    "reinforcement-dialog",
    "piezo-dialog",
    "parameters-dialog",
    "results-plot-dialog",
    "search-limits-dialog",
    "custom-search-planes-dialog",
    "options-dialog",
    "sensitivity-dialog",
    "reliability-dialog",
  ];

  it.each(DIALOGS)("renders only the dialog for #%s and asks the main window for its state", (hash) => {
    window.location.hash = `#${hash}`;
    const { container } = render(<App />);
    expect(container.querySelector("[data-testid='slope-canvas']")).toBeNull();
    expect(container.textContent.length).toBeGreaterThan(0);
    expect(calls).not.toContain("appReady");
    expect(calls.some((c) => /^request[A-Za-z]+State$/.test(c))).toBe(true);
    // The main-window sync handlers are not installed in a dialog window.
    expect(handlers.get("onMaterialsRequestState") ?? []).toHaveLength(0);
  });

  it("shows the canvas selection as the selected row, and sends a row the user picks", () => {
    window.location.hash = "#geometry-dialog";
    const { container } = render(<App />);
    expect(calls).toContain("requestSelectionState");
    // The main window's selection: the row of point 3 is the selected one.
    emit("onSelectionChanged", { object: { type: "exterior" }, point: 2 });
    const rows = () => Array.from(container.querySelectorAll("tbody tr"));
    expect(rows()[2].getAttribute("aria-selected")).toBe("true");
    // Told, not picked: nothing goes back.
    expect(sentCount("sendSelectionChanged")).toBe(0);
    // A row the user picks goes to the main window.
    act(() => (rows()[0] as HTMLElement).click());
    expect(lastSent("sendSelectionChanged")).toEqual({ object: { type: "exterior" }, point: 0 });
    // An object this window's copy of the model lacks stays selected (the
    // main window has it).
    emit("onSelectionChanged", { object: { type: "waterLine", id: "only-in-main" }, point: 1 });
    expect(useAppStore.getState().canvasSelection).toEqual({ object: { type: "waterLine", id: "only-in-main" }, point: 1 });
  });

  it("leaves the selection as it is when a window closes", () => {
    window.location.hash = "#piezo-dialog";
    const { unmount } = render(<App />);
    emit("onSelectionChanged", { object: { type: "exterior" }, point: 1 });
    unmount();
    // Closing sends nothing: the main window keeps its selection.
    expect(sentCount("sendSelectionChanged")).toBe(0);
    // The main window, for its part, has no window-closed handler that would clear it.
    window.location.hash = "";
    handlers.clear();
    render(<App />);
    act(() => useAppStore.getState().selectCanvasObject({ type: "exterior" }, 1));
    // No window-open state any more; the tool windows' closing stops their runs only.
    expect([...handlers.keys()].filter((k) => /DialogOpen/.test(k))).toEqual([]);
    for (const k of [...handlers.keys()].filter((k) => /Closed/.test(k))) emit(k);
    expect(useAppStore.getState().canvasSelection).toEqual({ object: { type: "exterior" }, point: 1 });
  });

  it("closes on Escape, also from a field, after leaving the field", () => {
    vi.useFakeTimers();
    try {
      window.location.hash = "#parameters-dialog";
      const close = vi.spyOn(window, "close").mockImplementation(() => {});
      render(<App />);
      expect(calls).not.toContain("appReady");
      const input = document.createElement("input");
      const blurred = vi.fn();
      input.addEventListener("blur", blurred);
      document.body.appendChild(input);
      input.focus();
      act(() => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      // The field is left first (it commits on blur), the window closes after.
      expect(blurred).toHaveBeenCalledTimes(1);
      expect(document.activeElement).not.toBe(input);
      act(() => {
      vi.advanceTimersByTime(200);
    });
      expect(close).toHaveBeenCalledTimes(1);
      input.remove();
      // A key the field already used (preventDefault) does not close.
      const used = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      used.preventDefault();
      act(() => {
        window.dispatchEvent(used);
        vi.advanceTimersByTime(200);
      });
      expect(close).toHaveBeenCalledTimes(1);
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
        vi.advanceTimersByTime(200);
      });
      expect(close).toHaveBeenCalledTimes(1);
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        vi.advanceTimersByTime(200);
      });
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
