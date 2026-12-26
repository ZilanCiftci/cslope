import type { ProjectFile } from "../../store/persistence";

/** Says what the reading of a project just opened left out, if anything. */
export function tellOpeningNotes(file: ProjectFile): void {
  if (!file.openingNotes?.length) return;
  window.alert(`The project was opened without some of its content:\n\n${file.openingNotes.join("\n")}`);
}
