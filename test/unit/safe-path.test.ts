import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { safePath } from "../../src/util/safe-path.js";
import { tempFolder } from "../support/files.js";

test("a path inside the folder is resolved, also when it does not exist yet", (t) => {
  const root = tempFolder(t, "paths");
  assert.equal(safePath(root, "a", "b.txt"), join(root, "a", "b.txt"));
  assert.equal(safePath(root, "..data"), join(root, "..data"));
});

test("a path that leaves the folder is refused", (t) => {
  const root = tempFolder(t, "paths");
  for (const path of ["..", "../other", "a/../../other", "/etc/passwd", `${root}-other/file`]) {
    assert.throws(() => safePath(root, path), /outside its allowed folder/, path);
  }
});

test("a link that points outside the folder is refused", (t) => {
  const root = join(tempFolder(t, "paths"), "root");
  mkdirSync(root);
  symlinkSync(tempFolder(t, "outside"), join(root, "link"));
  assert.throws(() => safePath(root, "link", "file.txt"), /outside its allowed folder/);
});
