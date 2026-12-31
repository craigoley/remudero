import assert from "node:assert/strict";
import { test } from "node:test";

import { parseTasksFromYaml } from "#src/lib/plan.js";
import { applyRedesignEdit, type RedesignEdit } from "#src/lib/redesign-gardener.js";

// 2026-12-28: W1-T9404 needed src/lib/instance-registry.ts. The Architect proposed it twice, and both drafts were refused
// because the record writes `files: [a, b]`: 76 of the 597 queued records did. The task then waited on a person.

const ID = "W1-T9404";
const REL = `plan/tasks.d/${ID}-an-allocator-canary-is-applied-and-recorded.yaml`;
const POLICY = "src/lib/daemon-memory-policy.ts";
const SUITE = "test/an-allocator-canary-is-applied-and-recorded.test.ts";
const NEEDED = "src/lib/instance-registry.ts";

const shard = (files: string): string => [
  `- id: ${ID}`, '  title: "an allocator canary"', "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: auto",
  "  risk: high", "  band_meaning: span", files, "  status: queued", "  attempts: 0",
  "  acceptance:", '    - claim: "a registry malloc_arena_max reaches the container"', '      proof: "unit test: W1-T9404 criterion 1: applied"', "",
].join("\n");

const edit = (...filesAdd: string[]): RedesignEdit => ({
  reason: "the registry's own list refuses the key", filesAdd, proofs: [], amendment: "Admit the key in the registry reader too.",
});

/** The edited record's text and its files, read back from the text the landing would write. */
function amended(files: string, ...add: string[]): { text: string; files: readonly string[] } {
  const out = applyRedesignEdit(shard(files), REL, edit(...add), "f00dfeedf00dfeed", "2026-12-28");
  assert.ok("text" in out, `the edit was refused: ${"refused" in out ? out.refused : ""}`);
  return { text: out.text, files: parseTasksFromYaml(out.text, REL)[0]!.files ?? [] };
}

test("a redesign adds a file to a record that lists its files on one line", () => {
  const out = amended(`  files: [${POLICY}, ${SUITE}]`, NEEDED);
  assert.deepEqual(out.files, [POLICY, SUITE, NEEDED]);
  assert.ok(out.text.includes(`\n  files: [${POLICY}, ${SUITE}, ${NEEDED}]\n`), "the list stays on its one line");
});

test("a one-line list keeps its comment, takes a trailing comma, and quotes a path YAML would misread", () => {
  assert.ok(amended(`  files: [${POLICY}]  # the reader`, NEEDED).text.includes(`\n  files: [${POLICY}, ${NEEDED}]  # the reader\n`));
  assert.deepEqual(amended(`  files: [${POLICY}, ]`, NEEDED).files, [POLICY, NEEDED]);
  assert.deepEqual(amended("  files: []", NEEDED).files, [NEEDED]);
  assert.deepEqual(amended('  files: ["app/[id]/page.tsx"]', "app/[slug]/page.tsx", NEEDED).files,
    ["app/[id]/page.tsx", "app/[slug]/page.tsx", NEEDED]);
});

test("a list with one path to a line takes a file as it did", () => {
  assert.deepEqual(amended(`  files:\n    - ${POLICY}\n    - ${SUITE}`, NEEDED).files, [POLICY, SUITE, NEEDED]);
});

test("a files list spread over bracketed lines is refused by name rather than edited", () => {
  const out = applyRedesignEdit(shard(`  files: [\n    ${POLICY},\n    ${SUITE}\n  ]`), REL, edit(NEEDED), "f00dfeedf00dfeed", "2026-12-28");
  assert.deepEqual(out, { refused: "the shard has no files: list, on one line or one path to a line, to add a path to" });
});
