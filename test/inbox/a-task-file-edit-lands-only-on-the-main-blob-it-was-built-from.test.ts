import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { landTaskFilesAsync, taskFilesLandingBranchAsync, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";

const TARGET = { owner: "acme", repo: "remudero-ops" };
const ID = "W1-T97991";
const PATH = `plan/tasks.d/${ID}-fixture.yaml`;
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const record = (note: string): string => `- id: ${ID}\n  repo: remudero\n  status: queued\n  attempts: 0\n  note: ${note}\n`;

async function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-landing-base-blob-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  writeFileSync(planDestinationPath(join(root, "state")), JSON.stringify({ repository: `${TARGET.owner}/${TARGET.repo}`, kinds: ["task"] }));
  const target = originWithClone(join(root, "repos", TARGET.repo), { scope: t, seed: { "plan/tasks.yaml": "[]\n", [PATH]: record("seed") } });
  const branch = await taskFilesLandingBranchAsync(TARGET);
  let duringPreflight: (() => void) | undefined;
  const git = async (args: string[], opts?: { env?: NodeJS.ProcessEnv }): Promise<string> =>
    execFileSync("git", ["-C", target.clone.dir, ...args], { encoding: "utf8", env: opts?.env ?? process.env, stdio: "pipe" });
  const land = (inputs: TaskFileInput[], stageOnly = false) => withLiveWritesAllowed(() => landTaskFilesAsync(target.clone.dir, inputs, {
    stateRoot: root, targetRepository: TARGET, sourceRepository: { owner: "acme", repo: "remudero" },
    stageOnly, gitAsync: git,
    reservationGitAsync: async () => "",
    gh: args => args[1] === "create" ? "https://github.com/acme/remudero-ops/pull/1" : "[]",
    planPrPreflight: async () => {
      duringPreflight?.();
      duringPreflight = undefined;
      return GREEN;
    },
  }));
  const merge = (content: string): void => {
    mkdirSync(dirname(join(target.clone.dir, PATH)), { recursive: true });
    writeFileSync(join(target.clone.dir, PATH), content);
    target.clone.git("add", "-A");
    target.clone.git("-c", `user.name=${GIT_REPO_FIXTURE_IDENTITY.name}`, "-c", `user.email=${GIT_REPO_FIXTURE_IDENTITY.email}`,
      "commit", "--quiet", "-m", "chore: another writer edits the task file");
    target.clone.git("push", "--quiet", "origin", "HEAD:main");
  };
  return {
    land, merge,
    mainBlob: () => target.clone.git("rev-parse", `HEAD:${PATH}`),
    during: (move: () => void) => { duringPreflight = move; },
    landingTip: () => target.origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`),
  };
}

const edit = (baseBlob?: string | null): TaskFileInput => ({
  relPath: PATH, content: record("edited"), claim: `edit ${ID}`, proof: `grep: id: ${ID} in ${PATH}`,
  ...(baseBlob === undefined ? {} : { baseBlob }),
});

test("W1-T16453 criterion 1: a task-file edit built on a blob main has since moved past is refused at staging", async t => {
  const w = await world(t);
  const built = w.mainBlob();
  w.merge(record("another writer"));
  const now = w.mainBlob();
  assert.notEqual(built, now);
  const result = await w.land([edit(built)], true);
  assert.deepEqual(result.waiting, []);
  assert.equal(result.refused.length, 1);
  assert.equal(result.refused[0]?.path, PATH);
  assert.ok(result.refused[0]?.reason.includes(built), "the refusal names the blob the edit was built on");
  assert.ok(result.refused[0]?.reason.includes(now), "the refusal names the blob main holds");
});

test("W1-T16453 criterion 2: a base blob that moves during the plan preflight is set aside before the push", async t => {
  const w = await world(t);
  const built = w.mainBlob();
  w.during(() => w.merge(record("another writer, mid-preflight")));
  const result = await w.land([edit(built)]);
  assert.deepEqual(result.setAside.map(r => r.path), [PATH]);
  assert.ok(result.setAside[0]?.reason.includes(built));
  assert.ok(result.setAside[0]?.reason.includes(w.mainBlob()));
  assert.equal(result.pushed, false);
  assert.equal(result.prUrl, undefined);
  assert.deepEqual(result.landed, []);
  assert.equal(w.landingTip(), "", "nothing was pushed to the landing branch");
});

test("W1-T16453 criterion 3: invariant:a-current-base-lands-unchanged — an edit whose base blob is still main's lands as before", async t => {
  const w = await world(t);
  const result = await w.land([edit(w.mainBlob())]);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.setAside, []);
  assert.equal(result.pushed, true);
  assert.equal(result.prUrl, "https://github.com/acme/remudero-ops/pull/1");
  assert.deepEqual(result.landed, [PATH]);
  assert.notEqual(w.landingTip(), "");
});

test("W1-T16453 criterion 4: invariant:a-caller-without-a-base-keeps-the-staging-read — a task-file input with no base blob reads main at staging as before", async t => {
  const w = await world(t);
  w.merge(record("main moved before staging"));
  const result = await w.land([edit()], true);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.waiting, [PATH]);
});
