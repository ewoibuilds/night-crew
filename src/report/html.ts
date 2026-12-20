/**
 * What the night page and the crew dashboard share: the one escape, the CSP line, the stylesheet, status chips and the
 * page shell. No script, no request: inline styles only, images only as data, media only from the page's own folder (the
 * night's voice note).
 */

export const DASHBOARD_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'">`;

/** The one escape for every value that goes into a page, in text or in an attribute. */
export const escapeHtml = (value: unknown): string =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** Status levels, for flags and chips only. Each is shown with an icon and its word, never by colour alone. */
export type Level = "critical" | "serious" | "warning" | "good";

const LEVEL_ICON: Readonly<Record<Level, string>> = { critical: "&#x2715;", serious: "!", warning: "&#x25B2;", good: "&#x2713;" };

/** A status chip: an icon, then a word. The word is the crew's own; `word` defaults to the level. */
export const chip = (level: Level, word: string = level): string =>
  `<span class="chip ${level}"><span class="icon" aria-hidden="true">${LEVEL_ICON[level]}</span>${escapeHtml(word)}</span>`;

/** An on or off switch chip: a filled or an empty dot, then the word. */
export const switchChip = (on: boolean, word: string): string =>
  `<span class="chip ${on ? "on" : "off"}"><span class="icon" aria-hidden="true">${on ? "&#x25CF;" : "&#x25CB;"}</span>${escapeHtml(word)}</span>`;

/**
 * Categorical slots, light and dark, in fixed order. At most four in one chart; more fold into "other". Colour follows
 * the entity: the same agent or outcome keeps its slot on every chart.
 */
export const SLOTS = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)"] as const;
export const OTHER = "var(--c0)";

/** One stylesheet for both pages: calm, quiet, with tabular numbers. */
export const PAGE_CSS = `
:root{color-scheme:light dark;--bg:#ffffff;--fg:#191919;--muted:#666666;--line:#e5e5e5;--grid:#eeeeee;--card:#ffffff;--soft:#f6f6f6;--link:#1d6fcf;
--c1:#257de0;--c2:#f47230;--c3:#00b894;--c4:#f2a600;--c0:#a3a3a3;--good:#0aac23;--warning:#fbb315;--serious:#f18a59;--critical:#dc3c3d}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--fg:#efefef;--muted:#9c9c9c;--line:#333333;--grid:#2a2a2a;--card:#1e1e1e;--soft:#242424;--link:#6aa8f0;
--c1:#338ced;--c2:#e76624;--c3:#00a888;--c4:#d28e05;--c0:#6b6b6b}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{max-width:1120px;margin:0 auto;padding:48px 24px 72px}
h1{font-size:30px;line-height:1.2;margin:0;font-weight:650;letter-spacing:-.01em}
h2{font-size:18px;line-height:1.3;font-weight:600;margin:56px 0 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap}
h3{font-size:15px;font-weight:600;margin:28px 0 10px}
p{margin:8px 0}
a{color:var(--link);text-decoration-thickness:1px;text-underline-offset:2px}
code{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.sub{color:var(--muted);font-size:13px;margin:8px 0 0}
.headline{font-size:19px;line-height:1.5;margin:24px 0 0;max-width:46em}
.muted{color:var(--muted)}
.small{font-size:13px}
.caption{color:var(--muted);font-size:13px;margin:10px 0 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.cards .card{padding:16px 18px}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));gap:12px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px}
.tile .label{color:var(--muted);font-size:13px}
.tile .value{font-size:26px;line-height:1.25;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tile .note{color:var(--muted);font-size:12px;margin-top:2px}
.big{display:flex;gap:40px;flex-wrap:wrap;align-items:baseline}
.big .value{font-size:44px;font-weight:600;line-height:1.1;font-variant-numeric:tabular-nums}
.big .label{color:var(--muted);font-size:13px}
ul{padding-left:20px;margin:8px 0}
li{margin:6px 0}
.chip{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;line-height:1;padding:5px 10px 5px 6px;border-radius:999px;border:1px solid var(--line);background:var(--soft);color:var(--fg);white-space:nowrap;vertical-align:middle}
.chip .icon{display:inline-grid;place-items:center;width:16px;height:16px;border-radius:50%;font-size:10px;color:#ffffff;background:var(--c0)}
.chip.good .icon{background:var(--good)}.chip.warning .icon{background:var(--warning);color:#191919}.chip.serious .icon{background:var(--serious);color:#191919}.chip.critical .icon{background:var(--critical)}
.chip.on .icon{background:none;color:var(--good);font-size:14px}.chip.off .icon{background:none;color:var(--muted);font-size:14px}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.legend{display:flex;flex-wrap:wrap;gap:8px 18px;font-size:13px;color:var(--muted);margin:14px 0 0;padding:0;list-style:none}
.legend li{display:inline-flex;align-items:center;gap:6px;margin:0}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
.tablecard{overflow-x:auto;-webkit-overflow-scrolling:touch;background:var(--card);border:1px solid var(--line);border-radius:12px;margin-top:8px}
.tablecard table{min-width:100%}.tablecard tr:last-child td{border-bottom:0}
.tablecard.w480 table{min-width:480px}.tablecard.w560 table{min-width:560px}.tablecard.w720 table{min-width:720px}.tablecard.w880 table{min-width:880px}.tablecard.w960 table{min-width:960px}
.tablecard th:first-child,.tablecard td:first-child{position:sticky;left:0;z-index:1;background:var(--card)}
.tablecard.w720 td:first-child,.tablecard.w880 td:first-child,.tablecard.w960 td:first-child{min-width:9em}
code.id{white-space:nowrap;overflow-wrap:normal}
.wide{min-width:720px}
svg{display:block;width:100%;height:auto}
svg text{fill:var(--fg);font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-variant-numeric:tabular-nums}
svg .axis{fill:var(--muted)}
table{border-collapse:collapse;width:100%;font-size:14px;font-variant-numeric:tabular-nums}
th{font-weight:600;color:var(--muted);font-size:12px;text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:10px;border-bottom:1px solid var(--line);vertical-align:top}
td.num,th.num{text-align:right}
details{margin-top:12px}
summary{cursor:pointer;color:var(--muted);font-size:13px}
.flag{display:grid;gap:6px;align-content:start}
.flag .title{font-weight:600}
.flag .why{color:var(--muted);font-size:14px}
.flag .do{font-size:14px}
.meter{display:inline-block;width:64px;height:8px;border-radius:4px;background:var(--grid);vertical-align:middle;margin-right:8px;overflow:hidden}
.meter span{display:block;height:8px;border-radius:4px;background:var(--c3)}
.trends{grid-template-columns:repeat(auto-fill,minmax(340px,1fr))}
.card h3{margin:0 0 12px}
.day{margin-top:40px}
.day h3{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;margin:0 0 6px}
figure.strip{margin:24px 0 0}
.comic{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px}.comic.n4{grid-template-columns:repeat(4,minmax(0,1fr))}.comic.n5{grid-template-columns:repeat(5,minmax(0,1fr))}
.comic svg text{fill:#1f1f1f}
audio{width:100%;max-width:480px;margin:4px 0}
@media (max-width:720px){.comic,.comic.n5{grid-template-columns:repeat(3,minmax(0,1fr))}.comic.n4{grid-template-columns:repeat(2,minmax(0,1fr))}}
footer{margin-top:64px;padding-top:20px;border-top:1px solid var(--line);color:var(--muted);font-size:13px}
@media (max-width:600px){main{padding:28px 16px 56px}h1{font-size:28px}.headline{font-size:17px}.tile .value{font-size:22px}.big .value{font-size:36px}.card{padding:16px}}
@media print{:root{color-scheme:light;--bg:#ffffff;--fg:#191919;--muted:#555555;--line:#d9d9d9;--grid:#eeeeee;--card:#ffffff;--soft:#f6f6f6;--link:#191919;
--c1:#257de0;--c2:#f47230;--c3:#00b894;--c4:#f2a600;--c0:#a3a3a3}
main{max-width:none;padding:0}.scroll,.tablecard{overflow:visible}.wide,.tablecard table{min-width:0}.tablecard th:first-child,.tablecard td:first-child{position:static}.card,.tile,table,svg{break-inside:avoid}h2{break-after:avoid}details>summary{display:none}}
`;

/** A whole page: the CSP line, no script, no referrer, the shared stylesheet. */
export function pageShell(title: string, body: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    DASHBOARD_CSP,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${title}</title>`,
    `<style>${PAGE_CSS}</style>`,
    "</head>",
    "<body><main>",
    body,
    "</main></body>",
    "</html>",
    "",
  ].join("\n");
}

/** Minimum table widths, in CSS pixels, so a wide table scrolls sideways on a phone instead of crushing its columns. */
export type TableWidth = 0 | 480 | 560 | 720 | 880 | 960;

/** A table in a card that scrolls sideways, with its first column kept in view. */
export const tableCard = (table: string, width: TableWidth): string => `<div class="scroll tablecard${width === 0 ? "" : ` w${width}`}">${table}</div>`;

/** The last 6 characters of a run id, such as `fd055c`: the full id goes in the title. */
export const shortId = (id: string): string => [...id].slice(-6).join("");

/** A `<details>` table under a chart, so no number is in colour or hover only. Cells are already escaped. */
export function numbersTable(head: readonly string[], rows: readonly (readonly string[])[], numeric: ReadonlySet<number> = new Set()): string {
  const cls = (index: number): string => (numeric.has(index) ? ' class="num"' : "");
  const header = head.map((name, index) => `<th scope="col"${cls(index)}>${name}</th>`).join("");
  const body = rows.map((row) => `<tr>${row.map((cell, index) => `<td${cls(index)}>${cell}</td>`).join("")}</tr>`).join("");
  return `<details><summary>Show the numbers</summary>${tableCard(`<table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>`, head.length >= 4 ? 480 : 0)}</details>`;
}
