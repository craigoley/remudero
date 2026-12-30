import { test } from "node:test";
import assert from "node:assert/strict";
import { scanDocsDrift } from "#src/lib/docs-gardener.js";
const sources: Record<string, string> = {
  "docs/": "docs/a.md\ndocs/b.md",
  "docs/README.md": "[a](a.md)",
  "docs/a.md": "sweep.enabled default `false`",
  "docs/b.md": "",
  "plan/policy.yaml": "sweep:\n  enabled:\n    value: true",
  "docs/operator-guide.md": "| `rmd scan` | scan |",
  "src/run-task.ts": 'name: "scan", syntax: "rmd scan [--extra]"',
};
const scan = () => scanDocsDrift(p => { if (!(p in sources)) throw new Error(p); return sources[p]; });
test("W1-T14534 criterion 1: only unlinked docs are unmapped", () => {
  assert.deepEqual(scan().findings.filter(f => f.kind === "unmapped_doc").map(f => f.path), ["docs/b.md"]);
});
test("W1-T14534 criterion 2: changed boolean defaults are stale", () => {
  assert.equal(scan().findings.filter(f => f.kind === "stale_policy_value").length, 1);
});
test("W1-T14534 criterion 3: accepted flags missing from guide are reported", () => {
  assert.equal(scan().findings.find(f => f.kind === "undocumented_flag")?.detail, "scan --extra");
});
test("W1-T14534 criterion 4: unreadable scan inputs propagate rather than count zero", () => {
  assert.throws(() => scanDocsDrift(() => { throw new Error("unreadable"); }), /unreadable/);
});
