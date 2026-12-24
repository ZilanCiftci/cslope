/**
 * The result sheet: `get_sheet_image` gives the model the sheet as a PNG
 * (offered only when the user turned on sending the sheet as an image,
 * DECISIONS.md, AI assistant), and `export_pdf` saves it as the PDF of
 * Results › Export, after the user approved it (it writes a file) and in a
 * save dialog where the user chooses the file. No file path is sent.
 */
import { useAppStore } from "../../../store/app-store";
import { isResultOutOfDate } from "../../../store/out-of-date";
import { paperIsDrawn, paperPngDataUrl } from "../../export/paper-png";
import { pdfUnderlays } from "../../drawings/pdf-underlay";
import { buildExportFilename, renderVectorPdf, PdfNoResultError } from "../../pdf/pdf-export";
import { sheetHasUnderlays, sheetPdfData } from "../../pdf/sheet-pdf";
import { defineTool, reject } from "./model-view";
import type { AssistantTool, ToolOutcome } from "./types";

/** The PNG's scale: 1.5 × the 800 px layout, about 1200 px wide (what a model reads well). */
export const SHEET_IMAGE_SCALE = 1.5;

const nextFrame = () => new Promise<void>((resolve) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => resolve()) : setTimeout(resolve, 16)));

/**
 * Shows the result view (the sheet is drawn there) and waits until its
 * canvas draws: `ready` returns true. At most about a second.
 */
async function withResultView(ready: () => boolean, signal: AbortSignal): Promise<boolean> {
  if (ready()) return true;
  if (useAppStore.getState().mode !== "result") useAppStore.getState().setMode("result");
  for (let i = 0; i < 60 && !signal.aborted; i++) {
    await nextFrame();
    if (ready()) return true;
  }
  return false;
}

const NO_RESULT = "There is no result to show on the sheet: call run_analysis first.";
const NOT_DRAWN = "The sheet could not be drawn; try again in the result view.";

/**
 * get_sheet_image. The placed drawings are never on the image; the project
 * information only with `withProjectInfo` (the user turned on "Send the
 * project information"; DECISIONS.md, AI assistant).
 */
function sheetImageTool(withProjectInfo: boolean): AssistantTool {
  return defineTool<Record<string, never>>({
    name: "get_sheet_image",
    description:
      "Returns the result sheet of the active model as an image (PNG), as Export PNG draws it: the model, the critical " +
      `surface with F, and the sheet's tables and texts, with ${withProjectInfo ? "" : "the project information and "}placed drawings left out. Use it to check how the result looks; read numbers from ` +
      "get_results, not from the image. Needs a result (run_analysis).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutates: false,
    waits: true,
    run: async (_input, store, { signal }): Promise<ToolOutcome> => {
      const s = store.getState();
      if (!s.result || s.runState === "running") return reject(NO_RESULT);
      let png: string | null = null;
      const drawn = await withResultView(
        () => (png = paperPngDataUrl({ scale: SHEET_IMAGE_SCALE, withoutProjectInfo: !withProjectInfo, withoutDrawings: true })) !== null,
        signal,
      );
      if (signal.aborted) return reject("The user stopped the turn.");
      const prefix = "data:image/png;base64,";
      if (!drawn || !png || !(png as string).startsWith(prefix)) return reject(NOT_DRAWN);
      return {
        ok: true,
        data: { image: "The sheet is attached as an image.", ...(isResultOutOfDate(s.result) ? { outOfDate: true } : {}) },
        changes: [],
        images: [{ mediaType: "image/png", data: (png as string).slice(prefix.length) }],
      };
    },
  });
}
export const getSheetImageTool = sheetImageTool(false);
export const getSheetImageWithProjectInfoTool = sheetImageTool(true);

export const exportPdfTool = defineTool<Record<string, never>>({
  name: "export_pdf",
  description:
    "Exports the result sheet of the active model as a PDF, as Results › Export › PDF does. It writes a file, so the " +
    "user is asked first; then the user chooses where to save it. Needs a result (run_analysis). Only when the user asks.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  mutates: false,
  waits: true,
  confirm: true,
  confirmation: (_input, store) => {
    const s = store.getState();
    if (!s.result || s.runState === "running") return reject(NO_RESULT);
    const name = s.models.find((m) => m.id === s.activeModelId)?.name ?? "the model";
    return { ok: true, question: `Export the result sheet of ${name} as a PDF?`, objects: [name], reason: "" };
  },
  run: async (_input, store, { signal }): Promise<ToolOutcome> => {
    const s = store.getState();
    if (!s.result || s.runState === "running") return reject(NO_RESULT);
    // The sheet's frame on screen sets what the PDF shows, as with the menu:
    // it is read once the result view has drawn the sheet, as the image is.
    const drawn = await withResultView(() => store.getState().mode === "result" && paperIsDrawn(), signal);
    if (signal.aborted) return reject("The user stopped the turn; nothing was exported.");
    if (!drawn) return reject(NOT_DRAWN);
    const state = store.getState();
    try {
      const underlays = sheetHasUnderlays(state) ? await pdfUnderlays(state.backgrounds) : [];
      const data = sheetPdfData(state, underlays);
      if (!data) return reject(NO_RESULT);
      const pdf = renderVectorPdf(data);
      // A download: the app's save dialog asks where (the path is not sent).
      pdf.save(buildExportFilename(data.projectInfo, "pdf"));
    } catch (err) {
      if (err instanceof PdfNoResultError) return reject(NO_RESULT);
      return reject(`The PDF could not be drawn: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: true, data: { exported: "The save dialog was shown; the user chose where to save the PDF, or cancelled." }, changes: [] };
  },
});
