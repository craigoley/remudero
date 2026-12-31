// W1-T19863: the check that finds new exemption entries refused every repair whose diff held a test file with a
// constructor parameter property, so a conflict repair was thrown away for a file that came from main.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gateLooseningRefusal } from "#src/lib/fix-round-gate-loosening.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const FILE = "test/fixture.test.ts";
const SYNTAX = "class Ends extends Error {\n  constructor(readonly code: number) { super(String(code)); }\n}\n";
const map = (...keys: string[]) => `const EXEMPT: Readonly<Record<string, string>> = {\n${keys.map(key => `  "${key}": "reason",\n`).join("")}};\n`;

/** What the check says about a round that turns `before` into `after`. */
async function judge(t: TestContext, before: string, after: string) {
  const fixture = gitRepo({ kind: "w1-t19863" });
  t.after(() => fixture.cleanup());
  const commit = (text: string) => {
    mkdirSync(dirname(join(fixture.dir, FILE)), { recursive: true });
    writeFileSync(join(fixture.dir, FILE), text);
    fixture.git("add", ".");
    fixture.git("commit", "-m", "test: a round");
    return fixture.git("rev-parse", "HEAD");
  };
  const roundStartSha = commit(before), head = commit(after);
  return await gateLooseningRefusal({ worktree: fixture.dir, roundStartSha, head, git: hostWorktreeGitAsync,
    conversation: async () => ({ body: "", instructions: [] }), grantedPaths: async () => [] });
}

test("W1-T19863 criterion 1: a round that changes a file with a parameter property and adds no entry is not refused", async t => {
  assert.equal(await judge(t, SYNTAX + map("a"), `${SYNTAX}${map("a")}export const changed = true;\n`), undefined, "on both sides");
  assert.equal(await judge(t, map("a"), SYNTAX + map("a")), undefined, "only after the round");
  assert.equal(await judge(t, SYNTAX + map("a", "b"), map("a")), undefined, "only before it, with an entry dropped");
});

test("W1-T19863 criterion 2: an entry added in a file with a parameter property is refused by its own name", async t => {
  for (const [before, after] of [[SYNTAX, SYNTAX], ["", SYNTAX], [SYNTAX, ""]] as const) {
    const refusal = await judge(t, before + map("a"), after + map("a", "b"));
    assert.deepEqual([refusal?.reason, refusal?.keys], ["census-map-key-added", [`${FILE}#b`]]);
  }
});

test("W1-T19863 criterion 3: a file that no reader can parse still refuses the round", async t => {
  const refusal = await judge(t, map("a"), `${map("a")}const = ;\n`);
  assert.equal(refusal?.reason, "gate-diff-unreadable");
});
