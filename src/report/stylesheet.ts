import { writeFileAtomic } from "../util/atomic-file.js";
import { safePath } from "../util/safe-path.js";
import { activeTabCss, PAGE_CSS } from "./html.js";
import { CREW_SECTIONS, NIGHT_SECTIONS } from "./sections.js";

/** The one stylesheet of a runs folder, beside `index.html`: every page links it, none carries its own CSS. */
export const STYLESHEET_FILE = "report.css";

/** The stylesheet as a night page in `<runs folder>/<date>/` links it. */
export const NIGHT_STYLESHEET_HREF = `../${STYLESHEET_FILE}`;

/** The stylesheet as `index.html` in the runs folder links it. */
export const CREW_STYLESHEET_HREF = STYLESHEET_FILE;

/** The page stylesheet with the active tab's rule for every section id the pages use. */
export const REPORT_CSS = `${PAGE_CSS.trimStart()}${activeTabCss([...NIGHT_SECTIONS, ...CREW_SECTIONS])}`;

/** Writes `report.css` into the runs folder, atomic. Returns its name below the folder. */
export function writeStylesheet(runsFolder: string): string {
  writeFileAtomic(safePath(runsFolder, STYLESHEET_FILE), REPORT_CSS);
  return STYLESHEET_FILE;
}
