/**
 * The owner's brand files, read as they are from `assets/brand/` beside the build: never redrawn, recoloured or changed.
 * The pages inline them, so their CSP needs no change. A file that is missing or holds anything but plain shapes gives
 * "", and the page is written without it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** `assets/brand/` of the checkout: this module runs from `dist/src/report/`. */
export const BRAND_FOLDER = fileURLToPath(new URL("../../../assets/brand/", import.meta.url));

/** Nothing that runs, links or loads. */
const ACTIVE = /<script|<foreignObject|<style|\bon[a-z]+\s*=|href|url\(|@import/iu;

/** A brand file's markup, trimmed, or "" when it cannot be read or is not a plain SVG. */
export function brandFile(name: string, folder: string = BRAND_FOLDER): string {
  let text: string;
  try {
    text = readFileSync(join(folder, name), "utf8").trim();
  } catch {
    return "";
  }
  return isWholeSvg(text) && !ACTIVE.test(text) ? text : "";
}

/** Trimmed text that opens with an `<svg` tag (then a space or `>`) and closes with `</svg>`: one whole element. */
function isWholeSvg(text: string): boolean {
  const open = "<svg";
  const close = "</svg>";
  if (!text.startsWith(open) || !text.endsWith(close) || text.length < open.length + 1 + close.length) return false;
  const next = text.charAt(open.length);
  return next === ">" || next.trim() === "";
}

/** The horizontal logo for a dark background, at the top left of every page. */
export const LOGO = brandFile("horizontal-dark.svg");
/** The mark alone for a dark background, in every page's footer. */
export const MARK = brandFile("mark-dark.svg");
/** The tab icon, as a `data:` URL in the page's head. */
export const FAVICON = brandFile("favicon.svg");

/** The maker, as the footer names it. */
export const MAKER = "Ewoi Builds";
export const MOTTO = "Learn. Build. Ship.";
