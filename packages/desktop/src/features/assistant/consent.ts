/**
 * The consent the user gives before the assistant sends anything, word
 * for word as decided (DECISIONS.md, "An optional AI assistant ...",
 * 2026-12-21), with the host filled in.
 */
export function consentText(host: string): string {
  return (
    `The assistant sends this model (its name, geometry, materials, water, loads, reinforcement, search settings and options), ` +
    `its results and what you write to ${host}. The project information and the sheet as an image are sent only if you ` +
    `turn them on below. File paths, attachments and placed drawings are never sent. Nothing is sent until you write to the assistant.`
  );
}

/** Shown in the panel and in the settings: the assistant is experimental until the evaluation says otherwise (issue #230). */
export const EXPERIMENTAL_NOTE =
  "The assistant is experimental: check every change it makes to the model, and its answers, before you rely on them.";
