import assert from "node:assert/strict";
import { test } from "node:test";
import { createMask, MASKED, maskValues } from "../../src/runlog/mask.js";

// Built from parts, so the secret scanner does not take these for real ones.
const join = (...parts: string[]): string => parts.join("");
const SHAPES = {
  github: join("gh", "p_", "A1b2".repeat(9)),
  githubFineGrained: join("github", "_pat_", "A1b2".repeat(9)),
  sonar: join("sq", "p_", "a1b2".repeat(10)),
  slack: join("https://hooks.", "slack.com/services/", "T000/B000/abcdef"),
  jwt: join("ey", "Jhbg.", "eyJzdWI.", "c2lnbmF0dXJl"),
};

test("known secret values are hidden wherever they appear", () => {
  const mask = createMask(["correct-horse-battery", undefined, "short"]);
  assert.equal(mask("a correct-horse-battery b correct-horse-battery"), `a ${MASKED} b ${MASKED}`);
  assert.equal(mask("a short word stays"), "a short word stays");
});

test("a secret that contains another secret is hidden as a whole", () => {
  const mask = createMask(["abcdefgh", "abcdefgh-ijklmnop"]);
  assert.equal(mask("x abcdefgh-ijklmnop y"), `x ${MASKED} y`);
});

for (const [name, value] of Object.entries(SHAPES)) {
  test(`a value with the shape of a ${name} secret is hidden`, () => {
    const masked = createMask()(`before ${value} after`);
    assert.ok(!masked.includes(value));
    assert.match(masked, /^before .*\[masked\] after$/);
  });
}

test("assignments and headers keep their name and lose their value", () => {
  const mask = createMask();
  const value = join("abc1", "23de", "f456");
  assert.equal(mask(`API_TOKEN=${value} next`), `API_TOKEN=${MASKED} next`);
  assert.equal(mask(`Authorization: Bearer ${value}`), `Authorization: Bearer ${MASKED}`);
});

test("a megabyte of test output is masked quickly", () => {
  const startedAt = performance.now();
  createMask(["hidden-value"])("a".repeat(1024 * 1024));
  assert.ok(performance.now() - startedAt < 2_000);
});

test("ordinary text, commit ids and numbers are left alone", () => {
  const text = "Fixed python:S1481 in core.py at 3f786850e387550fdab836ed7e6dc881de23001b, 12 tests passed";
  assert.equal(createMask()(text), text);
});

test("nested values are masked and other types are kept", () => {
  const mask = createMask(["hidden-value"]);
  assert.deepEqual(maskValues({ a: ["hidden-value", 1], b: { c: "x hidden-value" }, d: null, e: true }, mask), {
    a: [MASKED, 1],
    b: { c: `x ${MASKED}` },
    d: null,
    e: true,
  });
});
