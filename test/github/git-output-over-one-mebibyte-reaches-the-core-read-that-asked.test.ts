/**
 * W1-T18064: Node ends a child whose output passes 1 MiB, and plan/tasks.yaml and the remote's ref list both outgrew
 * that. The host git leaf now names its own limit, so a read whose caller set none still gets the whole answer.
 *
 * FIXTURES ONLY: a gitRepo() temp repository and real git.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { attestLearningOrigin, type LearningEntry } from "#src/lib/learnings.js";
import { planStateAgreementGarden } from "#src/lib/plan-gardener.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { gitRepo } from "#test/helpers/git-repo.js";

/** Past Node's 1 MiB default, and small enough to stay quick. */
const COMMENT_BYTES = 1_200_000;

/** A committed plan whose monolith is mostly comments, as core's is. */
function largePlanFixture(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "git-output-over-one-mebibyte" });
  const line = `# ${"x".repeat(98)}\n`;
  const plan = `${line.repeat(Math.ceil(COMMENT_BYTES / line.length))}[]\n`;
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(repo.dir, "state"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), plan);
  writeFileSync(join(repo.dir, "plan", "tasks.d", "W1-T1-test.yaml"), ["- id: W1-T1", "  title: test task", "  repo: remudero",
    "  depends_on: []", "  type: implement", "  status: queued", "  files: [src/lib/example.ts]", ""].join("\n"));
  repo.git("add", "plan");
  repo.git("commit", "-qm", "file a large plan");
  return { dir: repo.dir, plan, line, sha: repo.git("rev-parse", "HEAD") };
}

test("W1-T18064 criterion 1: every form of the host git leaf returns more than 1 MiB when its caller names no limit", async (t) => {
  const { dir, plan } = largePlanFixture(t);
  assert.ok(plan.length > 1024 * 1024, "control: the file is over Node's default");
  const args = ["show", "HEAD:plan/tasks.yaml"];
  assert.equal(hostWorktreeGit(dir, args), plan);
  assert.equal(await hostWorktreeGitAsync(dir, args), plan);
  assert.equal(await hostWorktreeGitAsync(dir, args, { processGroup: true }), plan);
});

test("W1-T18064 criterion 2: the daily plan check counts a plan file larger than 1 MiB", async (t) => {
  const { dir, sha } = largePlanFixture(t);
  const rows: Record<string, unknown>[] = [];
  await planStateAgreementGarden({ repoRoot: dir, stateDir: join(dir, "state"), clock: fixedClock(Date.parse("2026-01-10T12:00:00Z")) },
    async () => ({ outcome: "off" }), () => ({ isMerged: () => false, depsUnobservable: () => undefined }), (row) => rows.push(row)).run();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.plan_sha, rows[0]!.status, rows[0]!.reason], [sha, undefined, undefined]);
  assert.deepEqual(rows[0]!.counts, { agree: 1, open_but_credited: 0, closed_but_uncredited: 0, unobservable: 0 });
});

test("W1-T18064 criterion 3: a lesson whose source file is larger than 1 MiB is checked, not reported unresolvable", (t) => {
  const { dir, line, sha } = largePlanFixture(t);
  const origin = { kind: "git", rev: sha, path: "plan/tasks.yaml", startLine: 1, endLine: 1,
    lineSha256: createHash("sha256").update(line).digest("hex") };
  assert.deepEqual(attestLearningOrigin({ origin } as unknown as LearningEntry, dir), { status: "match" });
});

test("W1-T18064 criterion 4: a caller's own smaller limit still stops the read", async (t) => {
  const { dir } = largePlanFixture(t);
  const args = ["show", "HEAD:plan/tasks.yaml"];
  assert.throws(() => hostWorktreeGit(dir, args, { maxBuffer: 1024 }), { code: "ENOBUFS" });
  await assert.rejects(hostWorktreeGitAsync(dir, args, { maxBuffer: 1024 }), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
});
