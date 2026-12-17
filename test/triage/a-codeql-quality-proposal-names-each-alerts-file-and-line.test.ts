import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileCodeqlQualityProposals, codeqlSnapshot } from "#src/lib/codeql-quality-intake.js";
import { loadProposalRegistry } from "#src/lib/inbox.js";
import type { RawAlert } from "#src/lib/ops.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

function alert(id: string, path?: string, startLine?: number): RawAlert {
  return {
    source: "code-scanning", id, severity: "medium", state: "open", createdAt: "2026-12-01T00:00:00Z", summary: "misleading indentation",
    url: `https://github.com/acme/app/security/code-scanning/${id}`, ruleId: "js/misleading-indentation-after-control-statement",
    toolName: "CodeQL", ruleTags: ["maintainability", "quality"],
    ...(path ? { location: { path, ...(startLine ? { startLine } : {}) } } : {}),
  };
}

function reconcile(alerts: RawAlert[]): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17163-`));
  try {
    const registry = join(dir, "inbox-proposals.json");
    writeFileSync(registry, JSON.stringify({ proposals: [] }));
    reconcileCodeqlQualityProposals(registry, alerts, [], { ratified: [] });
    const [proposal] = loadProposalRegistry(registry);
    assert.ok(proposal);
    assert.equal(codeqlSnapshot(proposal)?.ruleId, "js/misleading-indentation-after-control-statement", "the snapshot line still parses");
    return proposal.summary;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T17163: a CodeQL quality proposal names each alert's file and line", () => {
  const summary = reconcile([alert("1443", "src/lib/daemon.ts", 10488), alert("1500", "src/lib/inbox.ts", 12), alert("1501", "src/lib/daemon.ts", 20)]);
  assert.match(summary, /^Alert locations: #1443 src\/lib\/daemon\.ts:10488, #1500 src\/lib\/inbox\.ts:12, #1501 src\/lib\/daemon\.ts:20$/m);
  assert.match(summary, /^Source files: src\/lib\/daemon\.ts, src\/lib\/inbox\.ts\. The task's files: must list each source file/m);
});

test("W1-T17163: a proposal whose alerts carry no location keeps its summary unchanged", () => {
  const summary = reconcile([alert("1443")]);
  assert.doesNotMatch(summary, /Alert locations:|Source files:/);
  assert.match(summary, /^CodeQL quality debt for rule js\/misleading-indentation-after-control-statement: 1 open alert tagged quality and maintainability \(#1443\)\./);
});
