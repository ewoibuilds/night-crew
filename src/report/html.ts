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

/** One stylesheet for both pages: the night shift handover. A night-blue hero, then calm cards with tabular numbers. */
export const PAGE_CSS = `
:root{color-scheme:light dark;--bg:#f8f7f4;--fg:#1a1c22;--muted:#565b68;--line:#e2dfd8;--grid:#ecebe6;--card:#ffffff;--soft:#f2f0eb;--zebra:#faf9f5;--link:#1c5bb8;
--nav:rgba(248,247,244,.94);--hero:#0f1b36;--hero2:#1d3262;--hero-fg:#f4f6fb;--hero-muted:#c3cce2;--hero-line:rgba(255,255,255,.18);--hero-chip:rgba(255,255,255,.1);
--c1:#257de0;--c2:#f47230;--c3:#00b894;--c4:#f2a600;--c0:#a3a3a3;--good:#0aac23;--warning:#fbb315;--serious:#f18a59;--critical:#dc3c3d}
@media (prefers-color-scheme:dark){:root{--bg:#0e1117;--fg:#e7e9ef;--muted:#a3aab9;--line:#2a2f3a;--grid:#1f242e;--card:#151922;--soft:#1c212b;--zebra:#191d26;--link:#8fb8f6;
--nav:rgba(14,17,23,.94);--hero:#060b1a;--hero2:#122046;--hero-fg:#eef1f8;--hero-muted:#b3bdd6;--hero-line:rgba(255,255,255,.14);--hero-chip:rgba(255,255,255,.08);
--c1:#338ced;--c2:#e76624;--c3:#00a888;--c4:#d28e05;--c0:#6b6b6b}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;overflow-x:hidden}
.skip{position:absolute;left:12px;top:-80px;z-index:30;background:var(--card);color:var(--fg);padding:10px 16px;border:2px solid var(--link);border-radius:8px;font-weight:600}
.skip:focus{top:12px}
.hero{color:var(--hero-fg);background:radial-gradient(circle at 8% 22%,rgba(255,255,255,.85) 0 1px,transparent 1.6px),radial-gradient(circle at 19% 68%,rgba(255,255,255,.5) 0 1px,transparent 1.6px),radial-gradient(circle at 31% 14%,rgba(255,255,255,.7) 0 1.2px,transparent 1.8px),radial-gradient(circle at 44% 52%,rgba(255,255,255,.35) 0 1px,transparent 1.6px),radial-gradient(circle at 57% 9%,rgba(255,255,255,.6) 0 1px,transparent 1.6px),radial-gradient(circle at 66% 34%,rgba(255,255,255,.8) 0 1.3px,transparent 2px),radial-gradient(circle at 74% 78%,rgba(255,255,255,.4) 0 1px,transparent 1.6px),radial-gradient(circle at 83% 18%,rgba(255,255,255,.75) 0 1px,transparent 1.6px),radial-gradient(circle at 91% 57%,rgba(255,255,255,.55) 0 1.2px,transparent 1.8px),radial-gradient(circle at 96% 8%,rgba(255,255,255,.45) 0 1px,transparent 1.6px),radial-gradient(ellipse at 85% -20%,rgba(120,150,255,.22),transparent 60%),linear-gradient(165deg,var(--hero),var(--hero2))}
.hero .wrap{max-width:1120px;margin:0 auto;padding:44px 24px 36px}
.hero h1{font-size:15px;line-height:1.4;font-weight:650;letter-spacing:.06em;text-transform:uppercase;color:var(--hero-fg)}
.hero .sub{color:var(--hero-muted);margin-top:6px}
.hero code{color:var(--hero-fg)}
.hero .muted{color:var(--hero-muted)}
.hero .headline{font:500 clamp(22px,3.1vw,32px)/1.3 ui-serif,Georgia,Cambria,"Times New Roman",serif;margin:20px 0 0;max-width:34em;letter-spacing:-.005em}
.hero .status{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:20px 0 0;color:var(--hero-muted);font-size:13px}
.hero .chip{background:var(--hero-chip);border-color:var(--hero-line);color:var(--hero-fg);font-size:14px;padding:7px 14px 7px 8px}
.hero .chip .icon{width:20px;height:20px;font-size:12px}
.figures{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));margin:28px 0 0;border-top:1px solid var(--hero-line)}
.figures>div{padding:16px 20px 0 0;min-width:0}
.figures>div+div{border-left:1px solid var(--hero-line);padding-left:20px}
.figures dt{color:var(--hero-muted);font-size:13px}
.figures dd{margin:0}
.figures .value{font-size:34px;line-height:1.15;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.figures .note{color:var(--hero-muted);font-size:13px;margin-top:2px}
.sections{position:sticky;top:0;z-index:20;background:var(--nav);border-bottom:1px solid var(--line);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}
.sections ul{list-style:none;display:flex;gap:2px;max-width:1120px;margin:0 auto;padding:0 12px;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none}
.sections li{margin:0;flex:none}
.sections a{display:flex;align-items:center;min-height:44px;min-width:44px;padding:0 12px;color:var(--fg);font-size:14px;font-weight:550;text-decoration:none;border-bottom:2px solid transparent}
.sections a:hover,.sections a:focus-visible{color:var(--link);border-bottom-color:var(--link)}
main{max-width:1120px;margin:0 auto;padding:8px 24px 72px}
h1{font-size:30px;line-height:1.2;margin:0;font-weight:650;letter-spacing:-.01em}
.group{margin-top:56px;scroll-margin-top:60px}
.group>h2{font-size:13px;line-height:1.3;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin:0;padding-bottom:10px;border-bottom:1px solid var(--line)}
.part>h3,.group>.lead+h3{font-size:20px;line-height:1.3;font-weight:620;letter-spacing:-.005em;margin:32px 0 14px;display:flex;align-items:center;gap:12px;flex-wrap:wrap}
h3{font-size:15px;font-weight:600;margin:28px 0 10px}
h4{font-size:15px;font-weight:600;margin:24px 0 10px}
.lead{color:var(--muted);margin:14px 0 0;max-width:46em}
p{margin:8px 0}
a{color:var(--link);text-decoration-thickness:1px;text-underline-offset:2px}
a:focus-visible,summary:focus-visible{outline:2px solid var(--link);outline-offset:2px;border-radius:4px}
code{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.sub{color:var(--muted);font-size:13px;margin:8px 0 0}
.headline{font-size:19px;line-height:1.5;margin:24px 0 0;max-width:46em}
.muted{color:var(--muted)}
.small{font-size:13px}
.caption{color:var(--muted);font-size:13px;margin:10px 0 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.cards .card{padding:16px 18px}
.attention .flag{border-left:4px solid var(--c0)}
.flag.critical{border-left-color:var(--critical)}.flag.serious{border-left-color:var(--serious)}.flag.warning{border-left-color:var(--warning)}.flag.good{border-left-color:var(--good)}
.calm{display:flex;gap:12px;align-items:center;border-left:4px solid var(--good)}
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
.tablecard{overflow-x:auto;overflow-y:auto;max-height:min(75vh,720px);-webkit-overflow-scrolling:touch;background:var(--card);border:1px solid var(--line);border-radius:12px;margin-top:8px}
.tablecard table{min-width:100%}.tablecard tr:last-child td{border-bottom:0}
.tablecard thead th{position:sticky;top:0;z-index:2;background:var(--card);border-bottom:0;box-shadow:inset 0 -1px 0 var(--line)}
.tablecard thead th:first-child{z-index:3}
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
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.tablecard tbody tr:nth-child(even) td{background:var(--zebra)}
details{margin-top:12px}
summary{cursor:pointer;color:var(--muted);font-size:13px;min-height:24px}
.flag{display:grid;gap:6px;align-content:start}
.flag .title{font-weight:600}
.flag .why{color:var(--muted);font-size:14px}
.flag .do{font-size:14px}
.meter{display:inline-block;width:64px;height:8px;border-radius:4px;background:var(--grid);vertical-align:middle;margin-right:8px;overflow:hidden}
.meter span{display:block;height:8px;border-radius:4px;background:var(--c3)}
.cards.trends{grid-template-columns:repeat(2,minmax(0,1fr));margin-top:16px}
.card h3{margin:0 0 12px}
.card.trend svg{margin-top:4px}
.runs{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(196px,1fr));gap:10px}
.runs li{margin:0}
.run{height:100%;display:grid;gap:8px;align-content:start;background:var(--card);border:1px solid var(--line);border-top:3px solid var(--c0);border-radius:12px;padding:12px 14px}
.run.good{border-top-color:var(--good)}.run.warning{border-top-color:var(--warning)}.run.serious{border-top-color:var(--serious)}.run.critical{border-top-color:var(--critical)}
.run .when{font-weight:600;font-variant-numeric:tabular-nums}
.run .counts{color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums}
.run a{display:inline-flex;align-items:center;min-height:24px;font-size:13px}
details.day{margin-top:12px;background:var(--card);border:1px solid var(--line);border-radius:12px}
details.day>summary{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 12px;padding:12px 16px;min-height:48px;color:var(--fg);font-size:14px;list-style:none}
details.day>summary::-webkit-details-marker{display:none}
details.day>summary::before{content:"\\25B8";color:var(--muted);width:1em;flex:none}
details.day[open]>summary::before{content:"\\25BE"}
details.day>summary h4{display:inline;margin:0;font-size:15px}
details.day>.tablecard{margin:0 12px 12px}
figure.strip{margin:16px 0 0}
.frames{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:12px}.frames.n4{grid-template-columns:repeat(4,minmax(0,1fr))}.frames.n5{grid-template-columns:repeat(5,minmax(0,1fr))}
.frames li{margin:0;min-width:0}
.frames svg{border-radius:10px;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.frames svg text{fill:#1f1f1f}
.frames .cap{display:flex;gap:6px;color:var(--muted);font-size:12px;line-height:1.35;margin:8px 2px 0;padding-top:6px;border-top:1px solid var(--line)}
.frames .cap .n{color:var(--fg);font-weight:600;font-variant-numeric:tabular-nums}
.briefing{display:grid;gap:6px;max-width:640px}
.briefing .length{color:var(--muted);font-size:13px;margin:0}
audio{width:100%;max-width:480px;margin:4px 0}
.control-room{background:var(--soft);border:1px solid var(--line);border-radius:16px;padding:14px}
.controls{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
.switch{display:grid;gap:10px;align-content:start}
.switch .label{font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.switch .chip{font-size:17px;padding:9px 16px 9px 10px;gap:9px}
.switch .chip .icon{width:22px;height:22px;font-size:13px}.switch .chip.on .icon,.switch .chip.off .icon{font-size:20px}
.switch .why{color:var(--muted);font-size:14px}
.cmd{margin:0;padding:10px 12px;background:var(--soft);border:1px solid var(--line);border-radius:8px}
.cmd code{white-space:pre-wrap;overflow-wrap:anywhere}
.control-room h4{margin:20px 4px 10px}
.control-room .caption{margin:14px 4px 2px}
footer{margin-top:64px;padding-top:20px;border-top:1px solid var(--line);color:var(--muted);font-size:13px}
@media (max-width:720px){.figures{grid-template-columns:repeat(2,minmax(0,1fr));gap:0 16px;border-top:0}.figures>div,.figures>div+div{border-left:0;padding:14px 0 0;border-top:1px solid var(--hero-line)}.figures .value{font-size:26px}
.cards.trends{grid-template-columns:minmax(0,1fr)}.frames,.frames.n5{grid-template-columns:repeat(3,minmax(0,1fr))}.frames.n4{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:600px){main{padding:4px 16px 56px}.hero .wrap{padding:32px 16px 28px}h1{font-size:28px}.headline{font-size:17px}.part>h3,.group>.lead+h3{font-size:18px}.tile .value{font-size:22px}.big .value{font-size:36px}.card{padding:16px}.group{margin-top:44px}}
@media (max-width:480px){.frames,.frames.n5,.frames.n4{grid-template-columns:repeat(2,minmax(0,1fr))}.runs{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media print{:root{color-scheme:light;--bg:#ffffff;--fg:#191919;--muted:#555555;--line:#d9d9d9;--grid:#eeeeee;--card:#ffffff;--soft:#f6f6f6;--zebra:#ffffff;--link:#191919;
--hero-fg:#000000;--hero-muted:#333333;--hero-line:#999999;--hero-chip:#ffffff;--c1:#257de0;--c2:#f47230;--c3:#00b894;--c4:#f2a600;--c0:#a3a3a3}
.sections,.skip{display:none}.hero{background:none;color:#000000;border-bottom:2px solid #000000}.hero .wrap{padding:0 0 16px;max-width:none}
main{max-width:none;padding:0}.scroll,.tablecard{overflow:visible;max-height:none}.wide,.tablecard table{min-width:0}.tablecard th:first-child,.tablecard td:first-child,.tablecard thead th{position:static}.card,.tile,.run,table,svg{break-inside:avoid}h2,h3{break-after:avoid}}
`;

/** A key figure in the hero band. Label, value and note are already escaped. */
export interface HeroFigure {
  readonly label: string;
  readonly value: string;
  readonly note?: string;
}

/** The hero band's parts, already escaped: the title, the line under it, the headline, one status chip, four figures. */
export interface HeroParts {
  readonly title: string;
  readonly sub: string;
  readonly headline: string;
  readonly status: string;
  readonly figures: readonly HeroFigure[];
}

/** The night-blue band at the top of a page: what the night was, in one sentence, one chip and four figures. */
export function hero({ title, sub, headline, status, figures }: HeroParts): string {
  const figure = ({ label, value, note }: HeroFigure): string =>
    `<div><dt>${label}</dt><dd class="value">${value}</dd>${note === undefined || note === "" ? "" : `<dd class="note">${note}</dd>`}</div>`;
  return [
    `<header class="hero"><div class="wrap">`,
    `<h1>${title}</h1><p class="sub">${sub}</p>`,
    headline === "" ? "" : `<p class="headline">${headline}</p>`,
    status === "" ? "" : `<p class="status"><span>Status</span>${status}</p>`,
    figures.length === 0 ? "" : `<dl class="figures">${figures.map(figure).join("")}</dl>`,
    `</div></header>`,
  ].join("");
}

/** One entry of the section navigation: the id of a section on the page and its heading. */
export interface NavItem {
  readonly id: string;
  readonly label: string;
}

/** The slim navigation under the hero: anchor links only, a real list, no script. */
export const sectionNav = (items: readonly NavItem[]): string =>
  `<nav class="sections" aria-label="Sections of this page"><ul>${items.map(({ id, label }) => `<li><a href="#${escapeHtml(id)}">${escapeHtml(label)}</a></li>`).join("")}</ul></nav>`;

/** A whole page: the CSP line, no script, no referrer, the shared stylesheet. `top` (the hero and the navigation) comes before `<main>`. */
export function pageShell(title: string, body: string, top = ""): string {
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
    '<body><a class="skip" href="#main">Skip to the main content</a>',
    top,
    '<main id="main">',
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
