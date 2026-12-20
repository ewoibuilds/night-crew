import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBlocks, MAX_ATTACHMENT_BLOCKS, MAX_BLOCKS, MAX_FIELD_CHARS, MAX_FIELDS, MAX_HEADER_CHARS, MAX_SECTION_CHARS, PALETTE, type Severity, type SlackContent } from "../../src/notify/blocks.js";
import { criticalContent, probeContent, reportContent, summaryContent, type ProbeCheck, type SummaryFacts } from "../../src/notify/messages.js";
import type { MessageKind } from "../../src/notify/routes.js";
import type { ReportFacts } from "../../src/report/morning-report.js";
import { EMPTY_CHARTS } from "../../src/report/night-charts.js";
import { createMask } from "../../src/runlog/mask.js";
import { blocksOf, type Block, type Received } from "../fakes/slack-server.js";

const SECRET = "a-secret-value-of-the-crew";
const mask = createMask([SECRET]);
const TIME = "2026-12-18T00:00:00.000Z";
const HOSTILE = `<!channel> & ${SECRET} in /home/owner/crew/state/crew.sqlite`;

const build = (kind: MessageKind, content: SlackContent, preview = false): Received["body"] =>
  JSON.parse(buildBlocks({ kind, content, runId: "run-1", time: TIME }, mask, { preview })) as Received["body"];

const attachmentOf = (body: Received["body"]): readonly Block[] => body.attachments?.[0]?.blocks ?? [];

/** Every text a reader can see: the fallback, the header, sections, fields and the context. */
const textsOf = (body: Received["body"]): string[] => [
  body.text,
  ...blocksOf({ body }).flatMap(({ text, fields, elements }) => [text?.text ?? "", ...(fields ?? []).map((field) => field.text), ...(elements ?? []).map((element) => element.text)]),
];

const said = (severity: Severity): SlackContent => ({ severity, fact: "the fact", parts: [{ type: "lines", heading: "Heading", lines: ["one", "two"] }] });

test("each message has a fallback line, a header and a coloured body closed by the run id and the UTC time", () => {
  for (const severity of ["critical", "warning", "ok", "info"] as const) {
    const body = build("summary", said(severity));
    const { color, emoji } = PALETTE[severity];
    assert.equal(body.text, `${emoji} Hourly summary: the fact`);
    assert.deepEqual(body.blocks, [{ type: "header", text: { type: "plain_text", text: `${emoji} Hourly summary`, emoji: true } }]);
    assert.equal(body.attachments?.length, 1);
    assert.equal(body.attachments?.[0]?.color, color);
    const blocks = attachmentOf(body);
    assert.deepEqual(blocks.map(({ type }) => type), ["section", "context"]);
    assert.equal(blocks[0]?.text?.text, "*Heading*\none\ntwo");
    assert.equal(blocks.at(-1)?.elements?.[0]?.text, "run run-1 at 2026-12-18 00:00:00 UTC");
  }
  assert.deepEqual(
    [PALETTE.critical, PALETTE.warning, PALETTE.ok, PALETTE.info].map(({ color, emoji }) => `${color} ${emoji}`),
    ["#E01E5A :rotating_light:", "#ECB22E :warning:", "#2EB67D :white_check_mark:", "#36C5F0 :information_source:"],
  );
});

test("parts are kept apart by dividers, and fields are two columns of at most 10", () => {
  const fields = Array.from({ length: 23 }, (_, index) => ({ label: `Figure ${index}`, value: String(index) }));
  const body = build("summary", { severity: "ok", fact: "f", parts: [{ type: "fields", heading: "At a glance", fields }, { type: "lines", lines: ["a line"] }, { type: "fix", lines: ["run this"] }] });
  const blocks = attachmentOf(body);
  assert.deepEqual(blocks.map(({ type }) => type), ["section", "section", "section", "divider", "section", "divider", "section", "context"]);
  assert.deepEqual(blocks.slice(0, 3).map((block) => block.fields?.length), [10, 10, 3]);
  assert.equal(blocks[0]?.text?.text, "*At a glance*");
  assert.equal(blocks[0]?.fields?.[1]?.text, "*Figure 1*\n1");
  assert.equal(blocks[6]?.text?.text, "*Prepared fix:*\nrun this");
});

test("service text is masked, path-hidden and escaped in every place, and only the critical route says @here", () => {
  const content: SlackContent = {
    severity: "warning",
    title: `Title ${SECRET} /home/owner/x.txt`,
    fact: HOSTILE,
    parts: [
      { type: "fields", fields: [{ label: "Figure", value: HOSTILE }] },
      { type: "lines", heading: "Heading", lines: [HOSTILE, { emoji: ":x:", bold: "Check", text: HOSTILE }] },
      { type: "fix", lines: [HOSTILE] },
    ],
  };
  for (const [kind, preview, here] of [["summary", false, 0], ["crew_stop", false, 2], ["crew_stop", true, 0]] as const) {
    const body = build(kind, content, preview);
    const json = JSON.stringify(body);
    assert.ok(!json.includes(SECRET), "masked");
    assert.ok(!json.includes("/home/owner"), "path hidden");
    assert.ok(!json.includes("<!channel>"), "no mention");
    assert.equal((json.match(/<!here>/gu) ?? []).length, here, `${kind} ${String(preview)}`);
    assert.equal((json.match(/<[!@#]/gu) ?? []).length, here, "nothing else can mention or link");
    const texts = textsOf(body).filter((text) => text.includes("channel"));
    // The fallback, the field, the section with both lines, and the fix.
    assert.equal(texts.length, 4);
    for (const text of texts) assert.ok(text.includes("&lt;!channel&gt; &amp; [masked] in [path]"), text);
    assert.match(body.blocks[0]?.text?.text ?? "", /Title \[masked\] \[path\]$/u);
    assert.ok(attachmentOf(body).some(({ text }) => text?.text.includes(":x: *Check*  &lt;!channel&gt;") === true), "a value never goes inside the bold");
  }
  assert.match(build("crew_stop", content).text, /^<!here> :warning: /u);
  assert.ok(build("crew_stop", content, true).blocks[0]?.text?.text.startsWith(":warning: PREVIEW Title"));
});

const parkedLine = (index: number): string => `PARKED(conflict) python:S${1000 + index} in library/module_${index}.py: ${"a long reason ".repeat(12)}${index}`;

function longReport(parked: number): ReportFacts {
  return {
    runId: "night-1",
    fixed: 30,
    held: 2,
    parked,
    critical: 3,
    headline: "Critical first: three critical items.",
    tone: "critical",
    needsYou: { empty: false, items: [] },
    wentWrong: { empty: false, items: [] },
    wentWell: { empty: true, items: [] },
    alsoHappened: [],
    changes: [],
    signOffs: [],
    crew: {},
    followUps: { empty: true, items: [] },
    timeline: [],
    cost: "not reported",
    costPerFix: "not recorded",
    charts: EMPTY_CHARTS,
    spend: { tokens: 0, runs: 0, runsWithoutTokens: 0, usdMicros: 0, runsWithUsd: 0, merged: 0 },
    glance: [{ label: "Issues fixed", value: "30" }],
    sections: [
      {
        id: "needs",
        title: "Needs you",
        lines: [...Array.from({ length: 3 }, (_, index) => `• critical item ${index}`), "• Held for a person by policy, other changes are pr-only: pull requests 31, 32"],
      },
      { id: "wrong", title: "What went wrong", lines: Array.from({ length: parked }, (_, index) => `• ${parkedLine(index)}`) },
      { id: "done", title: "Done", lines: Array.from({ length: 30 }, (_, index) => `• python:S${index} in library/done_${index}.py, merged in pull request ${index}`) },
      { id: "health", title: "Night health", lines: ["• stopped at 19:39 EAT, picked up at 19:59 EAT from step 9 of 15 (review) in round 2", "Rounds: 4."] },
      { id: "tokens", title: "Tokens and value", lines: Array.from({ length: 40 }, (_, index) => `• tokens line ${index} ${"x".repeat(150)}`) },
      { id: "sonar", title: "SonarQube before and after", lines: ["• Before: 40 open issues", "• After: 10 open issues"] },
    ],
  };
}

function assertWithinLimits(body: Received["body"]): void {
  const blocks = blocksOf({ body });
  assert.ok(blocks.length <= MAX_BLOCKS);
  assert.ok(attachmentOf(body).length <= MAX_ATTACHMENT_BLOCKS, `${attachmentOf(body).length} blocks`);
  assert.ok([...(body.blocks[0]?.text?.text ?? "")].length <= MAX_HEADER_CHARS);
  for (const block of blocks.filter(({ type }) => type === "section")) {
    assert.ok([...(block.text?.text ?? "")].length <= MAX_SECTION_CHARS);
    assert.ok((block.fields ?? []).length <= MAX_FIELDS);
    for (const field of block.fields ?? []) assert.ok([...field.text].length <= MAX_FIELD_CHARS);
  }
}

const REPORT_FILE = "2026-12-18/morning-report-night-1.md";

test("a long report is cut at whole lines, the oldest What went wrong lines first, and says where the full report is", () => {
  const facts = longReport(300);
  const body = build("morning_report", reportContent(facts, "window_closed", REPORT_FILE));
  assertWithinLimits(body);
  const blocks = attachmentOf(body);
  assert.equal(blocks.at(-2)?.text?.text, `Cut to fit Slack: the full report is in runs/${REPORT_FILE}.`);
  const shown = blocks.flatMap(({ text }) => (text?.text ?? "").split("\n"));
  for (const id of ["needs", "done", "health"]) {
    for (const line of facts.sections.find((section) => section.id === id)?.lines ?? []) {
      const text = typeof line === "string" ? line : line.text;
      assert.ok(shown.includes(text), `${id} in full: ${text}`);
    }
  }
  const parked = shown.filter((line) => line.startsWith("• PARKED"));
  assert.ok(parked.length > 0 && parked.length < 300);
  const wrongSection = facts.sections.find(({ id }) => id === "wrong");
  for (const line of parked) assert.ok(wrongSection?.lines.includes(line), `a whole line: ${line}`);
  assert.equal(parked.at(-1), `• ${parkedLine(299)}`, "the newest lines stay");
  assert.ok(shown.includes(`${300 - parked.length} older lines are not shown [cut]`));
});

test("a report that fits is not cut", () => {
  const body = build("morning_report", reportContent(longReport(2), "window_closed", REPORT_FILE));
  assertWithinLimits(body);
  assert.ok(!JSON.stringify(body).includes("[cut]"));
});

test("a message that cannot fit at all is cut at the hard limit, and still says so", () => {
  const lines = Array.from({ length: 200 }, (_, index) => `${index} ${"y".repeat(400)}`);
  const body = build("crew_stop", criticalContent("The crew stopped: fatal.", "fatal", lines));
  assertWithinLimits(body);
  assert.match(attachmentOf(body).at(-2)?.text?.text ?? "", /^Cut to fit Slack/u);
});

const check = (name: string, ok: boolean, credential = false): ProbeCheck => ({ name, ok, text: ok ? "fine" : "refused", credential });

test("the probe message: ok when all pass, critical for a credential, a warning otherwise, and a count", () => {
  const passing = [check("SonarQube", true), check("Admin reads", true, true), check("Slack", true)];
  const ok = probeContent(passing);
  assert.equal(ok.severity, "ok");
  assert.equal(ok.fact, "All 3 checks passed");
  const warning = probeContent([check("SonarQube", false), ...passing.slice(1)]);
  assert.equal(warning.severity, "warning");
  assert.equal(warning.fact, "1 of 3 checks failed");
  const critical = probeContent([check("SonarQube", false), check("Admin reads", false, true), check("Slack", true)]);
  assert.equal(critical.severity, "critical");
  const body = build("probe", critical);
  assert.equal(body.text, ":rotating_light: Ewoibuilds Night Crew probe: 2 of 3 checks failed");
  assert.deepEqual(
    attachmentOf(body).flatMap(({ text }) => (text === undefined ? [] : [text.text])).slice(0, 2),
    [":x: *SonarQube*  refused\n:x: *Admin reads*  refused\n:white_check_mark: *Slack*  fine", "2 of 3 checks failed: SonarQube, Admin reads"],
  );
});

test("the hourly summary is a fields section, coloured by what the hour held", () => {
  const facts: SummaryFacts = { round: 2, jobs: { MERGED: 1 }, pullRequests: 1, merges: 1, usedUp: [], criticalLines: 0, backlog: 0, heldBack: 0, mergesHeld: 0 };
  const labels = (content: SlackContent): string[] => (content.parts[0]?.type === "fields" ? content.parts[0].fields.map(({ label }) => label) : []);
  assert.deepEqual(labels(summaryContent(facts)), ["Round", "Jobs by state", "Pull requests", "Merges", "Limits used up", "Critical lines this hour", "Slack backlog"]);
  assert.equal(summaryContent(facts).severity, "ok");
  assert.equal(summaryContent({ ...facts, jobs: { PARKED: 1 } }).severity, "warning");
  assert.equal(summaryContent({ ...facts, usedUp: ["merges"] }).severity, "warning");
  assert.equal(summaryContent({ ...facts, criticalLines: 1 }).severity, "critical");
  // A held job is neither a failure nor a warning, and a parked one still outranks it.
  assert.equal(summaryContent({ ...facts, jobs: { HELD_FOR_PERSON: 1 } }).severity, "info");
  assert.equal(summaryContent({ ...facts, jobs: { HELD_FOR_PERSON: 1, PARKED: 1 } }).severity, "warning");
  const held = summaryContent({ ...facts, jobs: { HELD_FOR_PERSON: 2 }, mergesHeld: 2 });
  assert.ok(held.parts[0]?.type === "fields" && held.parts[0].fields.some(({ label, value }) => label === "Merges held" && value === "2 (switch on)"));
  assert.equal(build("summary", summaryContent(facts)).text, ":white_check_mark: Hourly summary: round 2, 1 merged, 0 parked, 0 critical lines");
});

test("the hourly summary names the issues that already had a pull request only when there are some, and they colour nothing", () => {
  const facts: SummaryFacts = { round: 2, jobs: {}, pullRequests: 0, merges: 0, usedUp: [], criticalLines: 0, backlog: 0, heldBack: 0, mergesHeld: 0 };
  const fields = (content: SlackContent) => (content.parts[0]?.type === "fields" ? content.parts[0].fields : []);
  assert.ok(!fields(summaryContent({ ...facts, alreadyHadPr: 0 })).some(({ label }) => label === "Already had a pull request"));
  const some = summaryContent({ ...facts, alreadyHadPr: 2 });
  assert.deepEqual(fields(some).find(({ label }) => label === "Already had a pull request")?.value, "2");
  assert.equal(some.severity, "ok", "neither parked nor failed");
});
