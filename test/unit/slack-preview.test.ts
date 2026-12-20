import assert from "node:assert/strict";
import { test } from "node:test";
import { PREVIEW_GAP_MS, slackPreview } from "../../src/notify/preview.js";
import { MESSAGE_KINDS } from "../../src/notify/routes.js";
import { createMask } from "../../src/runlog/mask.js";
import { FakeSlack, sectionOf } from "../fakes/slack-server.js";
import { ManualClock } from "../support/clock.js";

const kinds = Object.keys(MESSAGE_KINDS);

test("slack-preview sends one sample of every kind to the report route, marked PREVIEW, and none to critical", async (t) => {
  const slack = await FakeSlack.start(t);
  const clock = new ManualClock();
  const { lines, exitCode } = await slackPreview({ webhook: slack.webhooks().report ?? "", mask: createMask(), clock, signal: new AbortController().signal, allowPlainHttp: true });
  assert.equal(exitCode, 0, lines.join("\n"));
  assert.deepEqual(lines, [...kinds.map((kind) => `OK     ${kind}`), `All ${kinds.length} previews were sent to the report route.`]);
  const received = slack.received();
  assert.equal(received.length, kinds.length);
  assert.ok(received.every(({ route }) => route === "report"), "never the critical route");
  for (const { body } of received) {
    assert.match(body.blocks[0]?.text?.text ?? "", /^:[a-z_]+: PREVIEW /u);
    assert.match(body.text, /^:[a-z_]+: PREVIEW /u, "no <!here> before it");
    assert.ok(!JSON.stringify(body).includes("<!"), "no mention at all");
    assert.equal(body.attachments?.length, 1);
  }
  const titles = received.map(({ body }) => body.blocks[0]?.text?.text ?? "");
  assert.ok(titles.some((title) => title.endsWith(" PREVIEW Ewoibuilds Night Crew: Morning Report")));
  assert.ok(titles.some((title) => title.endsWith(" PREVIEW Ewoibuilds Night Crew probe")));
  // Critical issues over the limits are shown grouped: the count, 10 lines and the rest counted.
  const grouped = received[kinds.indexOf("critical_over_limits")]?.body;
  assert.equal(grouped?.blocks[0]?.text?.text, ":rotating_light: PREVIEW 12 critical issues are over the limits");
  const [heading, ...issues] = sectionOf({ body: grouped ?? { text: "", blocks: [] } }).split("\n");
  assert.equal(heading, "*12 critical issues are over the limits.*");
  assert.equal(issues.length, 11, issues.join("\n"));
  assert.equal(issues[0], "BLOCKER python:S5754 in library/module_1.py");
  assert.equal(issues.at(-1), "and 2 more");
  assert.equal(clock.monoMs(), (kinds.length - 1) * PREVIEW_GAP_MS, "one message at a time, paced");
});

test("slack-preview fails loudly when Slack does not take the messages", async (t) => {
  const slack = await FakeSlack.start(t, "fail");
  const { lines, exitCode } = await slackPreview({ webhook: slack.webhooks().report ?? "", mask: createMask(), clock: new ManualClock(), signal: new AbortController().signal, allowPlainHttp: true, timeoutMs: 500 });
  assert.equal(exitCode, 1);
  assert.match(lines[0] ?? "", /^FAILED critical_over_limits: .*500/u);
  assert.equal(lines.at(-1), `FAILED: ${kinds.length} of ${kinds.length} previews were not sent.`);
  assert.ok(lines.every((line) => !line.includes("/services/")), "the webhook is never printed");
});
