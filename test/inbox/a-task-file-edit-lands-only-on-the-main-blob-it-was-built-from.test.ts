import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { landTaskFilesAsync, taskFilesLandingBranchAsync, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";

const TARGET = { owner: "acme", repo: "remudero-ops" };
const ID = "W1-T97991";
const PATH = `plan/tasks.d/${ID}-fixture.yaml`;
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const record = (note: string): string => `- id: ${ID}\n  repo: remudero\n  status: queued\n  attempts: 0\n  note: ${note}\n`;

async function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-landing-base-blob-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = originWithClone(join(root, "repos", TARGET.repo), { scope: t, seed: { "plan/tasks.yaml": "[]\n", [PATH]: record("seed") } });
  const writer = gitRepo({ scope: t, cloneFrom: target.origin.dir });
  const branch = await taskFilesLandingBranchAsync(TARGET);
  let duringPreflight: (() => void) | undefined;
  const land = (inputs: TaskFileInput[], stageOnly = false) => withLiveWritesAllowed(() => landTaskFilesAsync(target.clone.dir, inputs, {
    stateRoot: root, targetRepository: TARGET, sourceRepository: { owner: "acme", repo: "remudero" },
    stageOnly, targetIsPlanDestination: true,
    gh: args => args[1] === "create" ? "https://github.com/acme/remudero-ops/pull/1" : "[]",
    planPrPreflight: async () => {
      duringPreflight?.();
      duringPreflight = undefined;
      return GREEN;
    },
  }));
  const merge = (content: string | null, path = PATH): void => {
    if (content === null) rmSync(join(writer.dir, path));
    else writeFileSync(join(writer.dir, path), content);
    writer.git("add", "--", path);
    writer.git("commit", "--quiet", "-m", "chore: another writer lands an edit");
    writer.git("push", "--quiet", "origin", "HEAD:main");
  };
  return {
    land, merge,
    mainBlob: () => target.origin.git("rev-parse", `main:${PATH}`),
    remoteMain: () => target.origin.git("rev-parse", "main"),
    fetchedMain: () => target.clone.git("rev-parse", "origin/main"),
    during: (move: () => void) => { duringPreflight = move; },
    landingTip: () => target.origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`),
    landedText: () => target.origin.git("show", `${branch}:${PATH}`),
  };
}

const edit = (baseBlob?: string | null, note = "edited"): TaskFileInput => ({
  relPath: PATH, content: record(note), claim: `edit ${ID}`, proof: `grep: id: ${ID} in ${PATH}`,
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
  const staged = await w.land([edit(built)], true);
  assert.deepEqual(staged.waiting, [PATH]);
  // Give the batch a new tree so it runs its preflight instead of reusing staging's green verdict.
  w.merge("# main between staging and landing\n", "README.md");
  w.during(() => w.merge(record("another writer, mid-preflight")));
  const result = await w.land([]);
  assert.deepEqual(result.setAside.map(r => r.path), [PATH], result.error);
  assert.ok(result.setAside[0]?.reason.includes(built));
  assert.ok(result.setAside[0]?.reason.includes(w.mainBlob()));
  assert.equal(result.pushed, false);
  assert.equal(result.prUrl, undefined);
  assert.deepEqual(result.landed, []);
  assert.deepEqual(result.waiting, []);
  assert.equal(w.landingTip(), "", "nothing was pushed to the landing branch");
});

test("W1-T16453 criterion 3: invariant:a-current-base-lands-unchanged — an edit whose base blob is still main's lands as before", async t => {
  const w = await world(t);
  const input = edit(w.mainBlob(), "edited on the current blob");
  const staged = await w.land([input], true);
  assert.deepEqual(staged.waiting, [PATH]);
  w.merge("# main between staging and landing\n", "README.md");
  const beforePreflight = w.remoteMain();
  w.during(() => w.merge("# unrelated change\n", "README.md"));
  const result = await w.land([]);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.setAside, []);
  assert.equal(result.pushed, true);
  assert.equal(result.prUrl, "https://github.com/acme/remudero-ops/pull/1");
  assert.deepEqual(result.landed, [PATH]);
  assert.equal(w.landedText(), input.content.trimEnd());
  assert.notEqual(w.remoteMain(), beforePreflight, "the batch preflight moved main");
  assert.equal(w.fetchedMain(), w.remoteMain(), "the final fetch observes the unrelated commit");
});

test("W1-T16453 criterion 4: invariant:a-caller-without-a-base-keeps-the-staging-read — a task-file input with no base blob reads main at staging as before", async t => {
  const w = await world(t);
  w.merge(record("main moved before staging"));
  const stagingBase = w.mainBlob();
  const result = await w.land([edit(undefined, "edited without a supplied base")], true);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.waiting, [PATH]);
  w.merge("# main between staging and landing\n", "README.md");
  w.during(() => w.merge(null));
  const flushed = await w.land([]);
  assert.deepEqual(flushed.setAside.map(r => r.path), [PATH], flushed.error);
  assert.ok(flushed.setAside[0]?.reason.includes(stagingBase));
  assert.equal(flushed.pushed, false);
});

test("staging names the old blob when main removed the path, including for an atomic landing", async t => {
  const w = await world(t);
  const built = w.mainBlob();
  w.merge(null);
  for (const input of [edit(built), { ...edit(built), atomicGroup: ID }]) {
    const result = await w.land([input], true);
    assert.deepEqual(result.waiting, []);
    assert.deepEqual(result.refused.map(r => r.path), [PATH]);
    assert.ok(result.refused[0]?.reason.includes(built));
    assert.ok(result.refused[0]?.reason.includes("main holds no file"));
  }
});

test("staging refuses an explicit new-file base when main already holds a blob", async t => {
  const w = await world(t);
  const result = await w.land([{ ...edit(null), newFile: true }], true);
  assert.deepEqual(result.waiting, []);
  assert.deepEqual(result.refused.map(r => r.path), [PATH]);
  assert.ok(result.refused[0]?.reason.includes("built on no file"));
  assert.ok(result.refused[0]?.reason.includes(w.mainBlob()));
});

test("a base that moves during preflight sets aside the whole atomic landing", async t => {
  const w = await world(t);
  const child = "W1-T97992";
  const childPath = `plan/tasks.d/${child}-fixture.yaml`;
  const staged = await w.land([
    { ...edit(w.mainBlob(), "split parent"), atomicGroup: ID },
    { relPath: childPath, content: record("split child").replace(ID, child), newFile: true, baseBlob: null, atomicGroup: ID,
      claim: `file ${child}`, proof: `grep: id: ${child} in ${childPath}` },
  ], true);
  assert.deepEqual(staged.waiting, [PATH, childPath]);
  w.merge("# main between staging and landing\n", "README.md");
  w.during(() => w.merge(record("another writer edits the parent")));
  const result = await w.land([]);
  assert.deepEqual(result.setAside.map(r => r.path), [PATH, childPath], result.error);
  assert.deepEqual(result.waiting, []);
  assert.equal(w.landingTip(), "");
});
