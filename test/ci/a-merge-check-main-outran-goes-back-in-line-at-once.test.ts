/** W1-T19461: from 2026-12-24 to 12-27 main outran 43 passed merge checks, and each head then had no place in line until a later
 *  sweep pass asked again: 2.6 min p50, 64 at most. Real git; the type check is a stand-in that counts its runs. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import * as check from "#src/lib/merged-head-check.js";
import { mergedHeadTypechecks } from "#src/lib/merge-probe.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const PR = 7;
const text = (first: string, last: string): string => `${first}\n${"-\n".repeat(12)}${last}\n`;

/** An origin whose main and pull request both edit shared.txt. `advance` moves main over that file, `onCheck` runs in each type check. */
function world(t: TestContext) {
  const root = makeTempDir("t19461");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = gitRepo({ kind: "t19461-origin" });
  t.after(() => origin.cleanup());
  const commit = (files: Record<string, string>, subject: string): string => {
    for (const [path, body] of Object.entries(files)) writeFileSync(join(origin.dir, path), body);
    origin.git("add", "--", ...Object.keys(files));
    origin.git("commit", "-qm", subject);
    return origin.git("rev-parse", "HEAD");
  };
  const base = commit({ "shared.txt": text("a", "a"), "package.json": "{}\n", "package-lock.json": "{}\n" }, "base");
  const clone = gitRepo({ cloneFrom: origin.dir, kind: "t19461-clone" });
  t.after(() => clone.cleanup());
  mkdirSync(join(clone.dir, "node_modules"));
  origin.git("checkout", "-q", "-b", "pr", base);
  const headSha = commit({ "shared.txt": text("pr", "a") }, "pr");
  origin.git("update-ref", `refs/pull/${PR}/head`, headSha);
  origin.git("checkout", "-q", "main");
  commit({ "shared.txt": text("a", "main") }, "main moved");
  let moves = 0;
  const w = { runs: 0, onCheck: (): void => {}, lock: join(root, "check.lock"), clone: clone.dir,
    target: { prNumber: PR, baseRef: "main", headSha },
    advance: (): void => { commit({ "shared.txt": text("a", `main ${++moves}`) }, "main moved again"); },
    ask: (wait: boolean) => check.judgeMergedHead(clone.dir, w.target, w.lock, wait) };
  check.registerMergedTreeTypecheck(async () => { w.runs++; w.onCheck(); return { outcome: "passes" } as Awaited<ReturnType<check.MergedTreeTypecheck>>; });
  t.after(() => check.registerMergedTreeTypecheck(mergedHeadTypechecks));
  return w;
}
type World = ReturnType<typeof world>;

/** Waits, without asking for a check, until `runs` type checks have run and the lock is free; false when that never comes. */
async function settled(w: World, runs: number): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    if (w.runs >= runs && !existsSync(w.lock)) return true;
    await new Promise((done) => setTimeout(done, 25));
  }
  return false;
}

test("W1-T19461 criterion 1: a head whose passed check main outran is checked again with nobody asking", async (t) => {
  await t.test("main moved while the check ran", async (sub) => {
    const w = world(sub);
    w.onCheck = () => { if (w.runs === 1) w.advance(); };
    assert.equal((await w.ask(false)).verdict, "running");
    assert.equal(await settled(w, 1), true);
    const outran = await w.ask(false);
    assert.deepEqual([outran.verdict, /^main moved from .*, changing shared\.txt$/.test(outran.reason!)], ["running", true], outran.reason);
    assert.equal(await settled(w, 2), true, "the second check ran by itself");
    assert.equal((await w.ask(false)).verdict, "pass");
    assert.equal(w.runs, 2);
  });
  await t.test("main moved between the answer and the merge", async (sub) => {
    const w = world(sub);
    const heard: string[] = [];
    sub.after(check.watchMergedHeadPasses((head) => { heard.push(head); }));
    await w.ask(false);
    assert.equal(await settled(w, 1), true);
    const passed = await w.ask(false);
    assert.equal(passed.verdict, "pass", passed.reason);
    w.advance();
    assert.equal((await check.mergedHeadMoved(w.clone, w.target, passed.mainSha))?.again, true);
    assert.equal(await settled(w, 2), true, "the second check ran by itself");
    assert.equal((await w.ask(false)).verdict, "pass");
    assert.deepEqual(heard, [w.target.headSha, w.target.headSha], "the merge is woken by the second pass too");
  });
});

test("W1-T19461 criterion 2: invariant:a-second-loss-still-updates-the-branch — a head main outruns twice is not checked a third time", async (t) => {
  const w = world(t);
  w.onCheck = () => w.advance();
  await w.ask(false);
  assert.equal(await settled(w, 1), true);
  assert.equal((await w.ask(false)).verdict, "running");
  await w.ask(false);
  assert.equal(await settled(w, 2), true);
  const second = await w.ask(true);
  assert.deepEqual([second.verdict, w.runs], ["cannot-run", 2], second.reason);
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual([w.runs, existsSync(w.lock)], [2, false]);
});

test("W1-T19461 criterion 3: invariant:a-waiting-caller-starts-no-check-of-its-own — a caller that waited is told and nothing runs behind it", async (t) => {
  const w = world(t);
  w.onCheck = () => w.advance();
  const told = await w.ask(true);
  assert.equal(told.verdict, "running", told.reason);
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual([w.runs, existsSync(w.lock)], [1, false]);
});
