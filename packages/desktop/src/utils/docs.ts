import { isElectron } from "./is-electron";

/** The online documentation (the website's /docs pages). */
export const DOCS_URL = "https://cslope.com/docs";

/** The source code repository (also fixed in electron/main.ts). */
export const SOURCE_URL = "https://github.com/ZilanCiftci/cslope";

/** The third-party notices in the repository (the app opens its installed copy). */
const NOTICES_URL = `${SOURCE_URL}/blob/main/packages/desktop/THIRD-PARTY-NOTICES.txt`;

/**
 * Open the documentation in the browser: its first page, or `page` (a path
 * under /docs with an optional heading, such as "analysis#method").
 */
export function openDocumentation(page?: string): void {
  if (isElectron) window.cslope.openDocumentation(page);
  else window.open(page ? `${DOCS_URL}/${page}` : DOCS_URL, "_blank", "noopener");
}

/** The forms for reporting a bug or a wrong result (also fixed in electron/main.ts). */
const REPORT_URL = `${SOURCE_URL}/issues/new/choose`;

/** The forum for questions and ideas (also fixed in electron/main.ts). */
const DISCUSSIONS_URL = `${SOURCE_URL}/discussions`;

const ABOUT_URLS = { licenses: NOTICES_URL, source: SOURCE_URL, report: REPORT_URL, discussions: DISCUSSIONS_URL };

/** Help › About's links: the third-party licenses, the source code, the report forms, or the forum. */
export function openAboutLink(target: keyof typeof ABOUT_URLS): void {
  if (isElectron) window.cslope.openAboutLink(target);
  else window.open(ABOUT_URLS[target], "_blank", "noopener");
}
