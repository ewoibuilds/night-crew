import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTONOMY, kindOf } from "../../src/config/autonomy.js";

test("the kind of a change comes from the path of its file", () => {
  const kinds: readonly (readonly [string, string])[] = [
    ["tests/test_arrow.py", "tests"],
    ["tests/helpers.py", "tests"],
    ["arrow/tests/data.json", "tests"],
    ["arrow/test_parser.py", "tests"],
    ["arrow/parser.py", "library"],
    ["arrow/test_parser.txt", "other"],
    ["docs/index.rst", "docs"],
    ["docs/conf.py", "docs"],
    ["README.md", "docs"],
    ["guide/usage.rst", "docs"],
    ["setup.cfg", "other"],
    [".github/workflows/x.yml", "other"],
    ["Makefile", "other"],
    ["mytests/x.py", "library"],
  ];
  for (const [file, kind] of kinds) assert.equal(kindOf(file), kind, file);
});

test("the default table merges tests, docs and library changes and holds every other change for a person", () => {
  assert.deepEqual(AUTONOMY, { tests: "automerge", docs: "automerge", library: "automerge", other: "pr-only" });
});
