/**
 * W1-T19671: core fetches one clone from several processes. Two at the same moment race for a tracking ref, and the loser
 * ends with "cannot lock ref". On 2026-12-28 that lost core 25066 an approved change to its task. These tests hold the
 * ref with git's own lock file, so every git and its error are real; only `gh` is faked.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  landingIdentity, queuedFeedbackDir, sweepFeedbackLanding, sweepFeedbackLandingAsync, type LandingRepository,
} from "#src/lib/feedback-landing.js";
import { retryFetchRefLock, retryFetchRefLockAsync } from "#src/lib/git-fetch-retry.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TARGET: LandingRepository = { owner: "o", repo: "r" };
const BRANCH = landingIdentity({ family: "feedback", targetRepository: TARGET, landingOwner: "fixture" }).branch;
const record = (id: string): string => `id: ${id}\nstatus: new\nraw: ${id} body\n`;

/** One queued record, and a clone whose main has moved on the remote while another process holds its tracking ref. */
function heldRef(t: TestContext) {
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const push = (id: string): void => {
    put(join(seed.dir, "plan/feedback", `${id}.yaml`), record(id));
    seed.git("add", "-A");
    seed.git("commit", "--quiet", "-m", id);
    seed.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
  };
  seed.addRemote("origin", origin.dir);
  push("fb-first");
  const root = gitRepo({ cloneFrom: origin.dir, scope: t }).dir;
  push("fb-second");
  const stateRoot = join(root, "landing-state");
  put(join(queuedFeedbackDir(stateRoot), "fb-queued.yaml"), record("fb-queued"));
  const lock = join(root, ".git/refs/remotes/origin/main.lock");
  put(lock, "");
  const opts = {
    stateRoot, targetRepository: TARGET, sourceRepository: TARGET, landingOwner: "fixture",
    planPrPreflight: () => ({ ok: true, failures: [], unreadable: [] }),
  };
  const gh = (args: string[]): string => (args[1] === "list" ? "[]" : "https://github.com/o/r/pull/1\n");
  const landed = (): string[] => origin.git("ls-tree", "-r", "--name-only", BRANCH).trim().split("\n");
  return { lock, landed, sweep: () => withLiveWritesAllowed(() => sweepFeedbackLanding(root, { ...opts, gh })),
    sweepAsync: () => withLiveWritesAllowed(() => sweepFeedbackLandingAsync(root, { ...opts, ghAsync: async (args) => gh(args) })) };
}

const LANDED = ["plan/feedback/fb-first.yaml", "plan/feedback/fb-queued.yaml", "plan/feedback/fb-second.yaml"];

test("W1-T19671 criterion 1: the daemon's landing lands its record in the same pass when the held ref is let go", async (t) => {
  const f = heldRef(t);
  const letGo = setTimeout(() => rmSync(f.lock), 500);
  t.after(() => clearTimeout(letGo));
  const result = await f.sweepAsync();
  assert.equal(existsSync(f.lock), false, "positive control: the ref was held when the landing began");
  assert.equal(result.landed, true, JSON.stringify(result));
  assert.deepEqual(f.landed(), LANDED);
});

test("W1-T19671 criterion 2: the one-shot landing does the same", async (t) => {
  const f = heldRef(t);
  // The landing blocks this process, so another one lets the ref go.
  const other = spawn(process.execPath, ["-e", `setTimeout(() => require("node:fs").rmSync(${JSON.stringify(f.lock)}), 500)`], { stdio: "ignore" });
  t.after(() => other.kill());
  const result = f.sweep();
  assert.equal(result.landed, true, JSON.stringify(result));
  assert.deepEqual(f.landed(), LANDED);
});

const FETCH = ["fetch", "origin", "--quiet"];
const HELD = Object.assign(new Error("Command failed"), {
  stderr: "error: cannot lock ref 'refs/remotes/origin/main': is at 1111 but expected 2222",
});

test("W1-T19671 criterion 3: a ref that stays held fails after three tries with git's own error", async () => {
  const waits: number[] = [];
  let tries = 0;
  const run = (): never => { tries += 1; throw HELD; };
  assert.throws(() => retryFetchRefLock(FETCH, run, (ms) => { waits.push(ms); }), (error) => error === HELD);
  assert.deepEqual([tries, waits], [3, [1_000, 2_000]]);
  await assert.rejects(retryFetchRefLockAsync(FETCH, async () => run(), async (ms) => { waits.push(ms); }), (error) => error === HELD);
  assert.deepEqual([tries, waits], [6, [1_000, 2_000, 1_000, 2_000]]);
});

test("W1-T19671 criterion 4: another failure of a fetch, and a push that meets a held ref, are not tried again", async () => {
  const offline = new Error("fatal: unable to access the remote");
  for (const [args, error] of [[FETCH, offline], [["push", "origin", "HEAD:refs/heads/x"], HELD]] as const) {
    let tries = 0;
    const run = (): never => { tries += 1; throw error; };
    const noWait = (): never => assert.fail("nothing to wait for");
    assert.throws(() => retryFetchRefLock(args, run, noWait), (seen) => seen === error);
    await assert.rejects(retryFetchRefLockAsync(args, async () => run(), noWait), (seen) => seen === error);
    assert.equal(tries, 2);
  }
});
