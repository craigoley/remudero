import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { isExportReachable } from "#src/lib/reachability.js";

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t18229-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const DEF = "export function wireMe(): number { return 1; }\n";
// Built from a variable, so this file's own text carries no location-relative specifier (W1-T9864).
const UTIL = "../lib/util";
const CALLER = `import { wireMe } from '${UTIL}';\nwireMe();\n`;

test("W1-T18229: an export called from a components folder is reached", () => {
  const dir = repo({ "lib/util.ts": DEF, "components/Button.tsx": CALLER });
  try {
    assert.equal(isExportReachable("wireMe", "lib/util.ts", dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T18229: an export called from a folder no list names is reached", () => {
  const dir = repo({ "lib/util.ts": DEF, "zebra-widgets/x.ts": CALLER });
  try {
    assert.equal(isExportReachable("wireMe", "lib/util.ts", dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T18229: a mention in a plan record, a document or a __tests__ helper is not a caller", () => {
  const dir = repo({
    "src/util.ts": DEF,
    "plan/tasks.d/t.yaml": "title: wireMe\n",
    "docs/readme.md": "call wireMe()\n",
    "app/__tests__/helper.ts": "wireMe();\n",
    ".next/build.js": "wireMe();\n",
  });
  try {
    assert.equal(isExportReachable("wireMe", "src/util.ts", dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
