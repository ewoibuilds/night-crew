/**
 * What the night page and the crew dashboard share: the one escape, the CSP line, the stylesheet, status chips and the
 * page shell. No script and no inline style: one stylesheet beside the pages, images only as data, media only from the
 * page's own folder (the night's voice note).
 */
import { FAVICON, LOGO, MAKER, MARK, MOTTO } from "./brand.js";
import { CREW_NAME } from "./crew-name.js";

export const DASHBOARD_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src data:; media-src 'self'">`;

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
 * Categorical slots in fixed order. At most four in one chart; more fold into "other". Colour follows the entity: the
 * same agent or outcome keeps its slot on every chart. Slot 3 is merged, the one slot in the lime accent; the others are
 * cream and slate tints.
 */
export const SLOTS = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)"] as const;
export const OTHER = "var(--c0)";

/** The brand's colours: the page, the panels, the text, the one accent and the small labels. */
export const BRAND = { charcoal: "#0B0F19", graphite: "#1F2937", cream: "#F8FAF4", lime: "#C6FF00", slate: "#94A3B8" } as const;

/** Font stacks: nothing is loaded, so each falls back to the reader's own faces. */
export const FONTS = {
  display: "'Space Grotesk', 'Inter', system-ui, sans-serif",
  sans: "'Inter', system-ui, sans-serif",
  mono: "'JetBrains Mono', ui-monospace, monospace",
} as const;

/**
 * One stylesheet for both pages, in the Ewoi Builds brand: a charcoal canvas, graphite cards, cream text and one lime
 * accent. Headlines and big numbers in the display face, labels, ids and times in mono.
 */
export const PAGE_CSS = `
:root{color-scheme:dark;--bg:${BRAND.charcoal};--card:${BRAND.graphite};--fg:${BRAND.cream};--muted:${BRAND.slate};--accent:${BRAND.lime};
--line:rgba(248,250,244,.12);--grid:rgba(248,250,244,.07);--soft:rgba(248,250,244,.04);--zebra:rgba(248,250,244,.025);--link:${BRAND.cream};
--nav:rgba(11,15,25,.94);--hero-fg:${BRAND.cream};--hero-muted:${BRAND.slate};--hero-line:rgba(248,250,244,.12);--hero-chip:${BRAND.graphite};
--c1:${BRAND.slate};--c2:${BRAND.cream};--c3:${BRAND.lime};--c4:#C9CBBE;--c0:#64748B;--good:#6CC59A;--warning:#E2B866;--serious:#E3976F;--critical:#E07070;
--display:${FONTS.display};--sans:${FONTS.sans};--mono:${FONTS.mono};--shards:min(30vw,300px)}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{animation:none!important;transition:none!important}}
body{margin:0;background:var(--bg);color:var(--fg);font:500 15px/1.6 var(--sans);overflow-x:hidden}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px;box-shadow:0 0 0 2px var(--bg),0 0 0 7px var(--bg)}
.skip{position:absolute;left:12px;top:-80px;z-index:30;background:var(--card);color:var(--fg);padding:10px 16px;border:1px solid var(--line);border-radius:14px;font-weight:700}
.skip:focus{top:12px}
.hero{position:relative;overflow:hidden;color:var(--hero-fg);background:var(--bg);border-bottom:1px solid var(--line)}
.shards{position:absolute;top:0;right:0;width:var(--shards);height:140px;pointer-events:none}
.shard{position:absolute;top:0;width:38%;clip-path:polygon(46% 0,100% 0,54% 100%,0 100%)}
.shard.s1{right:46%;height:100%;background:var(--card)}
.shard.s2{right:22%;height:80%;background:linear-gradient(200deg,var(--accent) 10%,var(--bg) 92%)}
.shard.s3{right:-2%;height:60%;background:var(--accent)}
.hero .wrap{position:relative;max-width:1120px;margin:0 auto;padding:36px 24px 40px}
.brand{display:inline-block;padding:8px;margin:0 0 0 -8px;line-height:0}
.brand svg{display:block;width:168px;height:auto}
.hero h1{display:flex;align-items:flex-start;gap:10px;margin:16px 0 0;font:500 12px/1.5 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--hero-fg)}
.hero h1::before,.group>h2::before{content:"";flex:none;width:8px;height:8px;background:var(--accent)}
.hero h1::before{margin-top:5px}
.hero .sub{font:500 13px/1.6 var(--mono);color:var(--hero-muted);margin:8px 0 0}
.hero h1,.hero .sub{padding-right:var(--shards)}
.hero code{color:var(--hero-fg)}
.hero .muted{color:var(--hero-muted)}
.hero .headline{font:700 clamp(24px,3.2vw,38px)/1.18 var(--display);letter-spacing:-.02em;margin:28px 0 0;max-width:28em;color:var(--hero-fg)}
.hero .headline .key{color:var(--accent)}
.hero .lead{font-size:1.2rem;line-height:1.5;max-width:70ch;margin:16px 0 0;color:var(--hero-muted)}
.hero .status{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin:24px 0 0;color:var(--hero-muted);font:500 12px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase}
.hero .chip{background:var(--hero-chip);border-color:var(--hero-line);color:var(--hero-fg);font:700 14px/1 var(--sans);letter-spacing:0;text-transform:none;padding:8px 16px 8px 8px}
.hero .chip .icon{width:20px;height:20px;font-size:12px}
.figures{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:32px 0 0}
.figures>div{background:var(--card);border-radius:16px;padding:18px 20px 20px;min-width:0}
.figures dt{color:var(--hero-muted);font:500 11px/1.4 var(--mono);letter-spacing:.08em;text-transform:uppercase}
.figures dd{margin:0}
.figures .value{font:700 40px/1.1 var(--display);letter-spacing:-.02em;margin-top:12px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.figures .note{color:var(--hero-muted);font-size:13px;margin-top:6px}
.sections{position:sticky;top:0;z-index:20;background:var(--nav);border-bottom:1px solid var(--line);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}
.sections ul{list-style:none;display:flex;gap:4px;max-width:1120px;margin:0 auto;padding:0 12px;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none}
.sections li{margin:0;flex:none}
.sections a{display:flex;align-items:center;min-height:48px;min-width:44px;padding:0 12px;color:var(--fg);font:500 13px/1 var(--mono);letter-spacing:.02em;text-decoration:none;border-bottom:3px solid transparent}
.sections a:hover{border-bottom-color:var(--muted)}
.sections a:focus-visible{outline-offset:-3px;box-shadow:none}
main{max-width:1120px;margin:0 auto;padding:8px 24px 72px}
h1{font:700 30px/1.2 var(--display);margin:0;letter-spacing:-.02em}
.group{margin-top:72px;scroll-margin-top:64px}
.group>h2{display:flex;align-items:flex-start;gap:10px;font:500 12px/1.3 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin:0;padding-bottom:12px;border-bottom:1px solid var(--line)}
.group>h2::before{margin-top:4px}
.part>h3,.group>.lead+h3{font:700 24px/1.25 var(--display);letter-spacing:-.02em;margin:36px 0 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap}
h3{font:700 16px/1.35 var(--sans);margin:28px 0 10px}
h4{font:700 15px/1.4 var(--sans);margin:24px 0 10px}
.lead{color:var(--muted);margin:16px 0 0;max-width:46em}
p{margin:8px 0}
a{color:var(--link);text-decoration-color:var(--muted);text-decoration-thickness:1px;text-underline-offset:3px}
a:hover{text-decoration-color:var(--accent)}
a:focus-visible,summary:focus-visible{border-radius:4px}
code{font:500 13px/1.4 var(--mono);overflow-wrap:anywhere}
.sub{color:var(--muted);font-size:13px;margin:8px 0 0}
.headline{font-size:19px;line-height:1.5;margin:24px 0 0;max-width:46em}
.muted{color:var(--muted)}
.small{font-size:13px}
.caption{color:var(--muted);font-size:13px;margin:10px 0 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.cards .card{padding:16px 18px}
.cards.attention{align-items:start}
.attention .flag.grouped{grid-column:1/-1}
.attention .flag{border-left:4px solid var(--c0)}
.flag.critical{border-left-color:var(--critical)}.flag.serious{border-left-color:var(--serious)}.flag.warning{border-left-color:var(--warning)}.flag.good{border-left-color:var(--good)}
.calm{display:flex;gap:12px;align-items:center;border-left:4px solid var(--good)}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));gap:12px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px 18px}
.tile .label{color:var(--muted);font:500 11px/1.4 var(--mono);letter-spacing:.08em;text-transform:uppercase}
.tile .value{font:700 28px/1.2 var(--display);letter-spacing:-.02em;margin-top:8px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.tile .note{color:var(--muted);font-size:12px;margin-top:4px}
.big{display:flex;gap:40px;flex-wrap:wrap;align-items:baseline}
.big .value{font:700 44px/1.1 var(--display);letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.big .label{color:var(--muted);font:500 11px/1.4 var(--mono);letter-spacing:.08em;text-transform:uppercase}
ul{padding-left:20px;margin:8px 0}
li{margin:6px 0}
.chip{display:inline-flex;align-items:center;gap:6px;font:700 12px/1 var(--sans);padding:5px 10px 5px 6px;border-radius:999px;border:1px solid var(--line);background:var(--soft);color:var(--fg);white-space:nowrap;vertical-align:middle}
.chip .icon{display:inline-grid;place-items:center;width:16px;height:16px;border-radius:50%;font-size:10px;color:var(--bg);background:var(--c0)}
.chip.good .icon{background:var(--good)}.chip.warning .icon{background:var(--warning)}.chip.serious .icon{background:var(--serious)}.chip.critical .icon{background:var(--critical)}
.chip.on .icon{background:none;color:var(--good);font-size:14px}.chip.off .icon{background:none;color:var(--muted);font-size:14px}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.legend{display:flex;flex-wrap:wrap;gap:8px 18px;font-size:13px;color:var(--muted);margin:14px 0 0;padding:0;list-style:none}
.legend li{display:inline-flex;align-items:center;gap:6px;margin:0}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
.tablecard{overflow-x:auto;overflow-y:auto;max-height:min(75vh,720px);-webkit-overflow-scrolling:touch;background:var(--card);border:1px solid var(--line);border-radius:16px;margin-top:8px}
.tablecard table{min-width:100%}.tablecard tr:last-child td{border-bottom:0}
.tablecard thead th{position:sticky;top:0;z-index:2;background:var(--card);border-bottom:0;box-shadow:inset 0 -1px 0 var(--line)}
.tablecard thead th:first-child{z-index:3}
.tablecard.w480 table{min-width:480px}.tablecard.w560 table{min-width:560px}.tablecard.w720 table{min-width:720px}.tablecard.w880 table{min-width:880px}.tablecard.w960 table{min-width:960px}
.tablecard th:first-child,.tablecard td:first-child{position:sticky;left:0;z-index:1;background:var(--card)}
.tablecard.w720 td:first-child,.tablecard.w880 td:first-child,.tablecard.w960 td:first-child{min-width:9em}
code.id{white-space:nowrap;overflow-wrap:normal}
.wide{min-width:720px}
svg{display:block;width:100%;height:auto}
.swatch{display:inline-block;width:14px;height:14px}
svg text{fill:var(--fg);font-family:var(--sans);font-variant-numeric:tabular-nums}
svg .axis{fill:var(--muted);font-family:var(--mono)}
table{border-collapse:collapse;width:100%;font-size:14px;font-variant-numeric:tabular-nums}
th{font:500 11px/1.4 var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--muted);text-align:left;padding:10px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:10px;border-bottom:1px solid var(--line);vertical-align:top}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.tablecard tbody tr:nth-child(even) td{background:var(--zebra)}
.tablecard tbody tr:nth-child(even) td:first-child{background:var(--card)}
details{margin-top:12px}
summary{cursor:pointer;color:var(--muted);font-size:13px;min-height:24px}
.flag{display:grid;gap:6px;align-content:start;font-size:15px;line-height:1.45}
.flag .title{font-weight:700}
.flag .why{color:var(--muted);font-size:15px}
.flag .do{font-size:15px}
.flag .links{list-style:none;margin:0;padding:0;columns:3 260px;column-gap:24px;font-size:14px}
.flag .links li{margin:0 0 4px;break-inside:avoid}
.meter{display:inline-block;width:64px;height:8px;border-radius:4px;background:var(--grid);vertical-align:middle;margin-right:8px;overflow:hidden}
.cards.trends{grid-template-columns:repeat(2,minmax(0,1fr));margin-top:16px}
.card h3{margin:0 0 12px}
.card.trend svg{margin-top:4px}
.runs{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(196px,1fr));gap:12px}
.runs li{margin:0}
.run{height:100%;display:grid;gap:8px;align-content:start;background:var(--card);border:1px solid var(--line);border-top:3px solid var(--c0);border-radius:16px;padding:14px 16px}
.run.good{border-top-color:var(--good)}.run.warning{border-top-color:var(--warning)}.run.serious{border-top-color:var(--serious)}.run.critical{border-top-color:var(--critical)}
.run .when{font:500 13px/1.4 var(--mono);font-variant-numeric:tabular-nums}
.run .counts{color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums}
.run a{display:inline-flex;align-items:center;min-height:24px;font-size:13px}
details.day{margin-top:12px;background:var(--card);border:1px solid var(--line);border-radius:16px}
details.day>summary{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 12px;padding:12px 16px;min-height:48px;color:var(--fg);font-size:14px;list-style:none}
details.day>summary::-webkit-details-marker{display:none}
details.day>summary::before{content:"\\25B8";color:var(--muted);width:1em;flex:none}
details.day[open]>summary::before{content:"\\25BE"}
details.day>summary h4{display:inline;margin:0;font-size:15px}
details.day>.tablecard{margin:0 12px 12px}
figure.strip{margin:16px 0 0}
.frames{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:12px}.frames.n4{grid-template-columns:repeat(4,minmax(0,1fr))}.frames.n5{grid-template-columns:repeat(5,minmax(0,1fr))}
.frames li{margin:0;min-width:0}
.frames svg{border-radius:16px}
.frames svg text{fill:var(--fg);font-family:var(--sans)}
.frames svg text.title{font-family:var(--display);letter-spacing:-.02em}
.frames svg text.tag{fill:var(--accent);font-family:var(--mono)}
.frames svg text.note{fill:var(--muted);font-family:var(--mono)}
.briefing{display:grid;gap:6px;max-width:640px}
.briefing .length{color:var(--muted);font:500 13px/1.4 var(--mono);margin:0}
audio{width:100%;max-width:480px;margin:4px 0}
.control-room{background:var(--soft);border:1px solid var(--line);border-radius:16px;padding:14px}
.controls{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
.switch{display:grid;gap:10px;align-content:start}
.switch .label{font:500 11px/1.4 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.switch .chip{font-size:17px;padding:9px 16px 9px 10px;gap:9px}
.switch .chip .icon{width:22px;height:22px;font-size:13px}.switch .chip.on .icon,.switch .chip.off .icon{font-size:20px}
.switch .why{color:var(--muted);font-size:14px}
.cmd{margin:0;padding:10px 12px;background:var(--bg);border:1px solid var(--line);border-radius:14px}
.cmd code{white-space:pre-wrap;overflow-wrap:anywhere}
.control-room h4{margin:20px 4px 10px}
.control-room .caption{margin:14px 4px 2px}
footer{margin-top:72px;padding-top:20px;border-top:1px solid var(--line);color:var(--muted);font-size:13px}
.brand-footer{max-width:1120px;margin:0 auto;padding:28px 24px 48px;display:flex;flex-wrap:wrap;align-items:center;gap:12px 16px;border-top:1px solid var(--line);color:var(--fg);font-size:14px}
.brand-footer p{margin:0}
.brand-footer .mark{display:block;line-height:0}
.brand-footer .mark svg{display:block;width:32px;height:32px}
.brand-footer .motto{margin-left:auto;font:500 12px/1.4 var(--mono);letter-spacing:.04em;color:var(--muted)}
@media (max-width:720px){.figures{grid-template-columns:repeat(2,minmax(0,1fr))}.figures .value{font-size:30px}
.cards.trends{grid-template-columns:minmax(0,1fr)}.frames,.frames.n5{grid-template-columns:repeat(3,minmax(0,1fr))}.frames.n4{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:600px){:root{--shards:132px}.shards{height:72px}.hero h1,.hero .sub{padding-right:0}main{padding:4px 16px 56px}.hero .wrap{padding:24px 16px 32px}.brand svg{width:136px}
h1{font-size:28px}.headline{font-size:17px}.part>h3,.group>.lead+h3{font-size:20px}.tile .value{font-size:24px}.big .value{font-size:36px}.card{padding:16px}.group{margin-top:56px}.brand-footer{padding:24px 16px 40px}.brand-footer .motto{margin-left:0;flex-basis:100%}.flag .links{columns:1}}
@media (max-width:480px){.frames,.frames.n5,.frames.n4{grid-template-columns:repeat(2,minmax(0,1fr))}.runs{grid-template-columns:repeat(2,minmax(0,1fr))}.figures{gap:8px}.figures>div{padding:14px 14px 16px}.figures .value{font-size:26px}}
@media print{:root{color-scheme:light;--bg:${BRAND.cream};--fg:${BRAND.charcoal};--muted:${BRAND.graphite};--line:${BRAND.slate};--grid:${BRAND.slate};--card:${BRAND.cream};--soft:${BRAND.cream};--zebra:${BRAND.cream};--link:${BRAND.charcoal};
--nav:${BRAND.cream};--hero-fg:${BRAND.charcoal};--hero-muted:${BRAND.graphite};--hero-line:${BRAND.slate};--hero-chip:${BRAND.cream}}
.sections,.skip,.shards{display:none}.hero{background:none;border-bottom:2px solid ${BRAND.charcoal}}.hero .wrap{padding:0 0 16px;max-width:none}.hero h1,.hero .sub{padding-right:0}
.brand,.brand-footer .mark{background:${BRAND.charcoal};border-radius:8px;-webkit-print-color-adjust:exact;print-color-adjust:exact}.brand{margin:0}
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
  /** The full sentence under a short headline, in the muted lead size. */
  readonly lead?: string;
  readonly status: string;
  readonly figures: readonly HeroFigure[];
}

/** The owner's horizontal logo, inlined, with its clear space: at the top left of every page. */
export const brandLogo = (): string => (LOGO === "" ? "" : `<div class="brand">${LOGO}</div>`);

/**
 * A standalone number in escaped text: not part of a word, an entity such as `&#39;`, a time such as 00:30, a rule id or
 * a money amount.
 */
const KEY_NUMBER = /(?<![\w&#.:$/-])\d+(?:\.\d+)?(?![\w:]|[.,]\d)/u;

/** The headline with its first standalone number marked as the key figure, shown in the accent. The words stay as they are. */
export const markKeyNumber = (headline: string): string => headline.replace(KEY_NUMBER, (number) => `<span class="key">${number}</span>`);

/** The band at the top of a page: the logo, what the night was, in one sentence, one chip and four figures. */
export function hero({ title, sub, headline, lead, status, figures }: HeroParts): string {
  const figure = ({ label, value, note }: HeroFigure): string =>
    `<div><dt>${label}</dt><dd class="value">${value}</dd>${note === undefined || note === "" ? "" : `<dd class="note">${note}</dd>`}</div>`;
  return [
    `<header class="hero"><div class="shards" aria-hidden="true"><span class="shard s1"></span><span class="shard s2"></span><span class="shard s3"></span></div><div class="wrap">`,
    brandLogo(),
    `<h1>${title}</h1><p class="sub">${sub}</p>`,
    headline === "" ? "" : `<p class="headline">${markKeyNumber(headline)}</p>`,
    lead === undefined || lead === "" ? "" : `<p class="lead">${lead}</p>`,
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

const CSS_ID = /^[a-z][a-z0-9-]*$/u;

/**
 * The active tab's lime underline, without script: the tab of the section in the address's fragment, else the first tab.
 * One rule for every page in the shared stylesheet, so `items` holds the sections of all of them. A browser without
 * `:has()` drops the rule and shows no marker.
 */
export function activeTabCss(items: readonly NavItem[]): string {
  const ids = [...new Set(items.map(({ id }) => id).filter((id) => CSS_ID.test(id)))];
  if (ids.length === 0) return "";
  const selectors = ["body:not(:has(.group:target)) .sections li:first-child>a", ...ids.map((id) => `body:has(#${id}:target) .sections a[href='#${id}']`)];
  return `${selectors.join(",")}{border-bottom-color:var(--accent)}\n`;
}

/** The tab icon as a `data:` URL, which the CSP's `img-src data:` allows; none when the file is missing. */
export const faviconLink = (): string => (FAVICON === "" ? "" : `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(FAVICON)}">`);

/** Every page's last line: the mark, the product and its maker, and the motto. */
export const brandFooter = (): string =>
  `<footer class="brand-footer">${MARK === "" ? "" : `<span class="mark" aria-hidden="true">${MARK}</span>`}<p>${escapeHtml(CREW_NAME)}, by ${escapeHtml(MAKER)}</p><p class="motto">${escapeHtml(MOTTO)}</p></footer>`;

/**
 * A whole page: the CSP line, no script, no referrer, a link to the shared stylesheet. `top` (the hero and the
 * navigation) comes before `<main>`; `stylesheet` is the stylesheet's address relative to the page.
 */
export function pageShell(title: string, body: string, top: string, stylesheet: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    DASHBOARD_CSP,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${title}</title>`,
    faviconLink(),
    `<link rel="stylesheet" href="${escapeHtml(stylesheet)}">`,
    "</head>",
    '<body><a class="skip" href="#main">Skip to the main content</a>',
    top,
    '<main id="main">',
    body,
    "</main>",
    brandFooter(),
    "</body>",
    "</html>",
    "",
  ]
    .filter((line, index, lines) => line !== "" || index === lines.length - 1)
    .join("\n");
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
