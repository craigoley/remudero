import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

type Located =
  | { found: true; path: string; criteria: string[] }
  | { found: false; searched: string; evidence: string };

/** Locate `<taskId>-*.yaml` under `<catalog>/plan/tasks.d` and pull its acceptance claim/proof lines verbatim. */
function locateTaskCriteria(catalog: string, taskId: string): Located {
  const dir = join(catalog, "plan", "tasks.d");
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch (err) {
    return { found: false, searched: dir, evidence: `directory unreadable: ${(err as Error).message}` };
  }
  const hits = names.filter((n) => n.startsWith(`${taskId}-`) && n.endsWith(".yaml"));
  if (hits.length === 0) {
    return { found: false, searched: dir, evidence: `0 of ${names.length} entries match ${taskId}-*.yaml` };
  }
  const path = join(dir, hits[0]);
  const lines = readFileSync(path, "utf8").split("\n");
  const start = lines.findIndex((l) => l === "  acceptance:");
  const criteria: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^    (- claim|  proof):/.test(l)) criteria.push(l.trim().replace(/^- /, ""));
    else if (!/^    /.test(l)) break;
  }
  return { found: true, path, criteria };
}

function fixtureCatalog(): string {
  const root = mkdtempSync(join(tmpdir(), "ops-catalog-"));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  return root;
}

test("locate W1-T13526 task YAML and extract acceptance criteria", () => {
  const root = fixtureCatalog();
  try {
    const file = "W1-T13526-example.yaml";
    writeFileSync(
      join(root, "plan", "tasks.d", file),
      [
        "- id: W1-T13526",
        "  acceptance:",
        '    - claim: "first claim"',
        '      proof: "grep: first proof"',
        '    - claim: "second claim"',
        '      proof: "grep: second proof"',
        "  status: merged",
        "",
      ].join("\n"),
    );
    const r = locateTaskCriteria(root, "W1-T13526");
    assert.ok(r.found);
    assert.equal(r.path, join(root, "plan", "tasks.d", file));
    assert.deepEqual(r.criteria, [
      'claim: "first claim"',
      'proof: "grep: first proof"',
      'claim: "second claim"',
      'proof: "grep: second proof"',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing task YAML yields an explicit not-found report", () => {
  const root = fixtureCatalog();
  try {
    writeFileSync(join(root, "plan", "tasks.d", "W1-T1-other.yaml"), "- id: W1-T1\n");
    const r = locateTaskCriteria(root, "W1-T13526");
    assert.equal(r.found, false);
    if (r.found) return;
    assert.equal(r.searched, join(root, "plan", "tasks.d"));
    assert.match(r.evidence, /0 of 1 entries match W1-T13526-\*\.yaml/);
    const none = locateTaskCriteria(join(root, "absent"), "W1-T13526");
    assert.equal(none.found, false);
    if (!none.found) assert.match(none.evidence, /directory unreadable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
