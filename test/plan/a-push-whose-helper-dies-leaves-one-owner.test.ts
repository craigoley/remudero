/**
 * Claims and task-id reservations push through the spawn helper (core #24402). When the helper dies, the caller loses the
 * answer and the push may or may not have reached origin. These tests kill a real helper around a real push to a real bare
 * repository: whatever the moment, origin names one owner, the loser is told no, and nobody is told yes who does not hold it.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { dispatchClaimRef, gitClaimRunnerAsync, gitDispatchClaimReserverAsync } from "#src/lib/dispatch-claim.js";
import { installSpawnHelper, startSpawnHelper } from "#src/lib/spawn-helper.js";
import { gitRemoteRefReserverAsync, gitReservationRunnerAsync, reserveTaskIdBlockRemoteAsync, taskIdReservationRef } from "#src/lib/task-id-reservation.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type Moment = "before" | "during" | "after";
const MOMENTS: readonly Moment[] = ["before", "during", "after"];

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

interface Origin { bare: string; checkout: string; git: string; until: (file: string) => Promise<void>; file: (name: string) => string }

/** A bare origin, a checkout on a filing branch, and a git that reports a push's start and end and waits to be let on. */
function origin(t: TestContext, moment: Moment): Origin {
  const root = makeTempDir("lost-push");
  const file = (name: string): string => join(root, name);
  const { dir: bare } = gitRepo({ scope: t, bare: true });
  const repo = gitRepo({ scope: t, branch: "run-lost-push", seedCommit: false });
  const checkout = repo.dir;
  repo.git("config", "user.name", "lost push");
  repo.git("config", "user.email", "lost-push@example.invalid");
  repo.addRemote("origin", bare);
  const wrapped = file("git-that-waits");
  // `before`: the push never starts. `during`: origin is held in its update hook. `after`: origin has it, git has not exited.
  const wait = (name: string): string => `touch '${file(name)}'; while [ ! -e '${file("go")}' ]; do sleep 0.02; done`;
  writeFileSync(wrapped, `#!/bin/sh
case " $* " in *" push "*) ;; *) exec git "$@" ;; esac
echo push >> '${file("pushes")}'
${moment === "before" ? `touch '${file("reached")}'; while [ ! -e '${file("go")}' ]; do sleep 0.02; done; touch '${file("ended")}'; exit 1` : ""}
git "$@"; status=$?
${moment === "after" ? wait("reached") : ""}
touch '${file("ended")}'
exit $status
`);
  chmodSync(wrapped, 0o755);
  if (moment === "during") {
    writeFileSync(join(bare, "hooks", "update"), `#!/bin/sh\n[ -e '${file("reached")}' ] && exit 0\n${wait("reached")}\n`);
    chmodSync(join(bare, "hooks", "update"), 0o755);
  }
  const until = async (name: string): Promise<void> => {
    while (!existsSync(file(name))) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  t.after(() => { writeFileSync(file("go"), ""); installSpawnHelper(undefined); });
  return { bare, checkout, git: wrapped, until, file };
}

/** Runs `push` through a real helper, kills the helper at the moment, and lets the push finish by itself after `meanwhile`. */
async function loseTheAnswer<T>(o: Origin, push: () => T | Promise<T>, meanwhile?: () => Promise<void>): Promise<T | Error> {
  const helper = startSpawnHelper();
  installSpawnHelper(helper);
  const answer = Promise.resolve(push()).catch((error: unknown) => error as Error);
  await o.until("reached");
  process.kill(helper.pid!, "SIGKILL");
  const said = await answer;
  installSpawnHelper(undefined);
  await meanwhile?.();
  writeFileSync(o.file("go"), "");
  await o.until("ended");
  return said;
}
const at = (o: Origin, ref: string): string | undefined => git(o.bare, "for-each-ref", "--format=%(objectname)", ref) || undefined;

const claimer = (o: Origin, gitBin?: string) => gitDispatchClaimReserverAsync({ run: gitClaimRunnerAsync(o.checkout, { gitBin }) });
const reserver = (o: Origin, gitBin?: string) => gitRemoteRefReserverAsync({ run: gitReservationRunnerAsync(o.checkout, { gitBin }) });
const TASK = "W1-T9001", CLAIM = dispatchClaimRef(TASK), ID = taskIdReservationRef(TASK);

test("W1-T19180: a claim whose helper ends before, during or after its push has one owner on origin, and its run is told no", async (t) => {
  for (const moment of MOMENTS) await t.test(moment, async (t) => {
    const o = origin(t, moment), lost = claimer(o, o.git), next = claimer(o);
    const mine = await lost.mintAnchor(), theirs = git(o.checkout, "commit-tree", `${mine}^{tree}`, "-m", "another claimant");
    assert.equal(await loseTheAnswer(o, () => lost.attempt(TASK, mine)), "unreachable");
    assert.match(lost.lastAttemptStderr?.() ?? "", /helper_died_in_flight/);
    const landed = moment !== "before";
    assert.equal(at(o, CLAIM), landed ? mine : undefined);
    assert.equal(await next.attempt(TASK, theirs), landed ? "taken" : "created");
    assert.equal(at(o, CLAIM), landed ? mine : theirs);
    // Only the owner's own sha frees the claim, and then the task is free.
    const [owner, other] = landed ? [mine, theirs] : [theirs, mine];
    assert.equal(await next.drop(TASK, { expect: other }), false);
    assert.equal(at(o, CLAIM), owner);
    assert.equal(await next.drop(TASK, { expect: owner }), true);
    assert.equal(at(o, CLAIM), undefined);
  });
});

test("W1-T19180: an id whose helper ends before, during or after its push goes to one filer, and the other is refused aloud", async (t) => {
  for (const moment of MOMENTS) await t.test(moment, async (t) => {
    const o = origin(t, moment);
    const said = await loseTheAnswer(o, () => reserveTaskIdBlockRemoteAsync(9001, 1, reserver(o, o.git)));
    assert.ok(said instanceof Error);
    assert.match(said.message, /UNKNOWN push failure while reserving W1-T9001[\s\S]*helper_died_in_flight/);
    const held = at(o, ID);
    assert.equal(held === undefined, moment === "before");
    const next = (await reserveTaskIdBlockRemoteAsync(9001, 1, reserver(o))).handles[0]!;
    assert.equal(next.taskId, held === undefined ? TASK : "W1-T9002");
    assert.equal(at(o, next.ref), next.anchor);
    if (held !== undefined) assert.equal(at(o, ID), held);
  });
});

test("W1-T19180: a second claimant that wins while a lost push is still under way keeps the claim", async (t) => {
  const o = origin(t, "during"), lost = claimer(o, o.git), next = claimer(o);
  const mine = await lost.mintAnchor(), theirs = git(o.checkout, "commit-tree", `${mine}^{tree}`, "-m", "another claimant");
  const said = await loseTheAnswer(o, () => lost.attempt(TASK, mine), async () => {
    assert.equal(await next.attempt(TASK, theirs), "created");
  });
  assert.equal(said, "unreachable");
  assert.equal(at(o, CLAIM), theirs);
});

test("W1-T19180: a push whose helper ended is not started a second time", async (t) => {
  const o = origin(t, "during"), lost = claimer(o, o.git);
  const mine = await lost.mintAnchor();
  await loseTheAnswer(o, () => lost.attempt(TASK, mine));
  assert.equal(readFileSync(o.file("pushes"), "utf8"), "push\n");
});
