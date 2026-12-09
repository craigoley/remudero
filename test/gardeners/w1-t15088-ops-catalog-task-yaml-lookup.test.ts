import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Lookup =
  | { found: true; path: string; acceptance: string }
  | { found: false; searched: string[]; evidence: string };

function locateTaskYaml(id: string, roots: string[]): Lookup {
  const searched: string[] = [];
  for (const root of roots) {
    searched.push(root);
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
      if (!name.startsWith(`${id}`) || !name.endsWith(".yaml")) continue;
      const path = join(root, name);
      const text = readFileSync(path, "utf8");
      const at = text.indexOf("acceptance");
      return { found: true, path, acceptance: at < 0 ? "" : text.slice(at) };
    }
  }
  return { found: false, searched, evidence: `no ${id}*.yaml under any searched location` };
}

test("W1-T15088 criterion 1: locate W1-T13526 task YAML and extract acceptance criteria", () => {
  const dir = mkdtempSync(join(tmpdir(), "t15088-"));
  try {
    mkdirSync(join(dir, "tasks.d"));
    const body = "id: W1-T13526\nacceptance:\n  - (a) criterion text verbatim\n";
    writeFileSync(join(dir, "tasks.d", "W1-T13526-x.yaml"), body);
    const r = locateTaskYaml("W1-T13526", [join(dir, "tasks.d")]);
    assert.ok(r.found);
    assert.equal(r.path, join(dir, "tasks.d", "W1-T13526-x.yaml"));
    assert.match(r.acceptance, /\(a\) criterion text verbatim/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T15088 criterion 2: missing task YAML yields an explicit not-found report", () => {
  const roots = [join(REPO_ROOT, "plan", "tasks.d"), join(REPO_ROOT, "tasks.d")];
  const r = locateTaskYaml("W1-T13526", roots);
  assert.equal(r.found, false);
  if (!r.found) {
    assert.deepEqual(r.searched, roots);
    assert.match(r.evidence, /no W1-T13526\*\.yaml/);
  }
});
