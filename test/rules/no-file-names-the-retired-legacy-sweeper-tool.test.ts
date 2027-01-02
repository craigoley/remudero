// @source-text-subject: file names and contents under deploy/ and test/.
// @census-reads: deploy/ test/ — either tree can name the retired tool.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T13761 no file under deploy or test names the retired legacy sweeper tool", () => {
  const retired = "retire-legacy-sweeper.py";
  const mentions: string[] = [];
  for (const directory of ["deploy", "test"]) {
    const files = readdirSync(join(REPO_ROOT, directory), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile());
    assert.ok(files.length > 0, `${directory}/ must contain files to check`);
    for (const file of files) {
      const path = join(file.parentPath, file.name);
      if (path === import.meta.filename) continue;
      if (file.name.includes(retired) || readFileSync(path, "utf8").includes(retired)) {
        mentions.push(relative(REPO_ROOT, path));
      }
    }
  }
  assert.deepEqual(mentions.sort(), []);
});
