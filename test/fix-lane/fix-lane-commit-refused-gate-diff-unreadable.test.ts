import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gateLooseningRefusal } from "#src/lib/fix-round-gate-loosening.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const FILE = "test/counter.test.ts";
const BEFORE = 'const EXEMPT = { existing: "receipt" };\nlet count = 0;\nfunction update() {\n}\n';
// Git adds its own '+' prefix, so this source line appears as '+++ count;' in the hunk.
const AFTER = BEFORE.replace("}\n", "++ count;\n}\n");

async function judge(t: TestContext, after: string) {
  const fixture = gitRepo({ kind: "w1-t20640" });
  t.after(() => fixture.cleanup());
  const path = join(fixture.dir, FILE);
  mkdirSync(dirname(path), { recursive: true });
  const commit = (source: string) => {
    writeFileSync(path, source);
    fixture.git("add", FILE);
    fixture.git("commit", "-m", "test: update counter");
    return fixture.git("rev-parse", "HEAD");
  };
  const roundStartSha = commit(BEFORE);
  const head = commit(after);
  return gateLooseningRefusal({ worktree: fixture.dir, roundStartSha, head, git: hostWorktreeGitAsync,
    conversation: async () => ({ body: "", instructions: [] }), grantedPaths: async () => [] });
}

test("W1-T20640: fix-lane-commit-refused-gate-diff-unreadable clears without a person", async t => {
  assert.equal(await judge(t, AFTER), undefined);
});

test("W1-T20640: fix-lane-commit-refused-gate-diff-unreadable leaves other blockers held", async t => {
  const refusal = await judge(t, AFTER.replace('existing: "receipt"', 'existing: "receipt", added: "new receipt"'));
  assert.equal(refusal?.reason, "census-map-key-added");
  assert.deepEqual(refusal?.keys, [`${FILE}#added`]);
});

test("W1-T20640: fix-lane-commit-refused-gate-diff-unreadable still refuses while its cause is real", async t => {
  const refusal = await judge(t, AFTER + "const broken = ;\n");
  assert.equal(refusal?.reason, "gate-diff-unreadable");
  assert.deepEqual(refusal?.files, [FILE]);
  assert.match(refusal?.detail ?? "", /cannot verify census maps/);
});
