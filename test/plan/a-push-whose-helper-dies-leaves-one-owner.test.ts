// W1-T19180: the spawn helper forks git on the daemon's behalf, and a helper that ends while a push is in its hands leaves
// the caller an answer lost with it, not an answer git gave. A claim (refs/rmd-dispatch/<id>) and an id reservation
// (refs/rmd-id/<id>) are both create-if-absent pushes, so what matters is who owns the ref once the push is over.
// Each test ends a REAL helper process (SIGKILL, or the helper's own exit) around a REAL push to a bare repository:
// before git starts, while origin is in its update hook, and after origin has the ref (post-receive). The push then
// finishes by itself, or never begins.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { gitClaimRunnerAsync, gitDispatchClaimReserverAsync, type DispatchClaimReserverAsync } from "#src/lib/dispatch-claim.js";
import { installSpawnHelper, keepSpawnHelper, startSpawnHelper, HELPER_SOURCE, type SpawnHelper } from "#src/lib/spawn-helper.js";
import {
  gitRemoteRefReserverAsync, gitReservationRunnerAsync, reserveTaskIdBlockRemoteAsync, TaskIdReservationError,
  type RemoteReservationBlock,
} from "#src/lib/task-id-reservation.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";

type Stage = "before" | "during" | "after";
const STAGES: readonly Stage[] = ["before", "during", "after"];
const CLAIM_TASK = "W1-T91500";
const FIRST_ID = 91000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 3000 && !predicate(); i++) await sleep(10);
  assert.ok(predicate(), `never held: ${what}`);
}

/** Whether a git receive-pack for this origin is still running (Linux; elsewhere it reads as no). */
function receivePackRunning(originDir: string): boolean {
  let pids: string[];
  try { pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name)); } catch (error) {
    void error; // Reason: no /proc here; the caller falls back to a short wait.
    return false;
  }
  return pids.some((pid) => {
    try {
      const line = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      return line.includes("receive-pack") && line.includes(originDir);
    } catch (error) {
      void error; // Reason: the process ended between the listing and the read.
      return false;
    }
  });
}

/** The real helper's program, except that it ends itself in place of starting any `git push` while `flag` exists. */
const dyingBeforePush = (flag: string): string => `(() => {
  const cp = require("node:child_process"); const run = cp.execFile;
  cp.execFile = (file, args, ...rest) => {
    if (Array.isArray(args) && args.includes("push") && require("node:fs").existsSync(${JSON.stringify(flag)})) process.exit(1);
    return run(file, args, ...rest);
  };
})();
${HELPER_SOURCE}`;

/** A bare origin with an update hook and a post-receive hook that each hold the FIRST push that finds their flag file. */
function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t19180-`));
  const ctl = join(root, "ctl");
  mkdirSync(ctl);
  const { origin, clone } = originWithClone(join(root, "clone"), { seed: { "README.md": "seed\n" } });
  clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const hold = (flag: string): string => `if [ -e '${ctl}/${flag}' ] && mkdir '${ctl}/${flag}-taken' 2>/dev/null; then
  : > '${ctl}/${flag}-entered'
  n=0; while [ ! -e '${ctl}/release' ] && [ "$n" -lt 1200 ]; do sleep 0.05; n=$((n+1)); done
  : > '${ctl}/${flag}-left'
fi
exit 0
`;
  const hook = (name: string, body: string): void => {
    const path = join(origin.dir, "hooks", name);
    writeFileSync(path, `#!/bin/sh\n${body}`);
    chmodSync(path, 0o755);
  };
  hook("update", `echo "$3 $1" >> '${ctl}/updates'\n${hold("hold-update")}`);
  hook("post-receive", hold("hold-post"));
  const helpers: SpawnHelper[] = [];
  const flag = join(ctl, "die-on-push");
  const w = {
    ctl,
    origin,
    clone,
    flag,
    /** An orphan commit, distinct per label: what one claimant pushes. */
    anchor: (label: string): string => clone.git("commit-tree", clone.git("hash-object", "-t", "tree", "/dev/null"), "-m", `w1-t19180 ${label}`),
    claimant(label: string): { anchor: string; reserver: DispatchClaimReserverAsync } {
      const anchor = w.anchor(label);
      return { anchor, reserver: gitDispatchClaimReserverAsync({ run: gitClaimRunnerAsync(clone.dir), anchor: () => anchor }) };
    },
    /** The helper every routed git call of this test goes through. */
    install(helper: SpawnHelper): SpawnHelper {
      helpers.push(helper);
      installSpawnHelper(helper);
      return helper;
    },
    /** Every `<sha> <ref>` pair origin's update hook has been asked to accept, in order. */
    updates: (): string[] => (existsSync(join(ctl, "updates")) ? readFileSync(join(ctl, "updates"), "utf8").trim().split("\n") : []),
    refs: (prefix: string): string[] => origin.git("for-each-ref", "--format=%(objectname) %(refname)", prefix).split("\n").filter(Boolean),
    /**
     * Run `push` with the helper ending around it at `stage`, and return what it answered once the helper is gone. The
     * hook for `during` and `after` holds origin's side of the push, so the helper's end lands exactly there.
     */
    async losingTheHelper<T>(stage: Stage, helper: () => SpawnHelper, push: () => T | Promise<T>): Promise<T> {
      if (stage === "before") writeFileSync(flag, "");
      if (stage === "during") writeFileSync(join(ctl, "hold-update"), "");
      if (stage === "after") writeFileSync(join(ctl, "hold-post"), "");
      const lost = Promise.resolve(push());
      if (stage === "before") return lost;
      await until(() => existsSync(join(ctl, `hold-${stage === "during" ? "update" : "post"}-entered`)), `origin held the push (${stage})`);
      const pid = helper().pid;
      assert.ok(pid, "the helper has a process");
      process.kill(pid, "SIGKILL");
      return lost;
    },
    /** Let origin's side of the push finish by itself, and wait until it has. */
    async finish(stage: Stage): Promise<void> {
      writeFileSync(join(ctl, "release"), "");
      if (stage !== "before") await until(() => existsSync(join(ctl, `hold-${stage === "during" ? "update" : "post"}-left`)), "the hook left");
      if (existsSync("/proc")) await until(() => !receivePackRunning(origin.dir), "origin's receive-pack ended");
      else await sleep(300);
    },
    close(): void {
      if (!existsSync(root)) return;
      writeFileSync(join(ctl, "release"), "");
      for (const helper of helpers) helper.stop();
      installSpawnHelper(undefined);
      origin.cleanup();
      rmSync(root, { recursive: true, force: true });
    },
  };
  t.after(() => { w.close(); });
  return w;
}

test("W1-T19180: a claim whose helper ends before, during or after its push has one owner on origin and the run is told no", async (t) => {
  for (const stage of STAGES) {
    const w = world(t);
    try {
      const a = w.claimant("A");
      const b = w.claimant("B");
      const helper = w.install(startSpawnHelper({ source: dyingBeforePush(w.flag) }));
      const outcomeA = await w.losingTheHelper(stage, () => helper, () => a.reserver.attempt(CLAIM_TASK, a.anchor));
      assert.equal(outcomeA, "unreachable", `${stage}: a claim whose answer was lost is not created`);
      assert.match(a.reserver.lastAttemptStderr?.() ?? "", /helper_died_in_flight/, `${stage}: the run is told why`);
      await w.finish(stage);
      rmSync(w.flag, { force: true });

      const outcomeB = await b.reserver.attempt(CLAIM_TASK, b.anchor);
      const refs = w.refs("refs/rmd-dispatch");
      if (stage === "before") {
        // The push never began: the ref is free, and the second claimant owns it alone.
        assert.equal(outcomeB, "created");
        assert.deepEqual(refs, [`${b.anchor} refs/rmd-dispatch/${CLAIM_TASK}`]);
      } else {
        // The push landed though its answer was lost: origin names the first claimant, and the second is refused.
        assert.equal(outcomeB, "taken", `${stage}: the second claimant is told the claim is held`);
        assert.deepEqual(refs, [`${a.anchor} refs/rmd-dispatch/${CLAIM_TASK}`]);
      }
    } finally {
      w.close();
    }
  }
});

test("W1-T19180: an id whose helper ends before, during or after its push goes to one filer, and the other is refused aloud", async (t) => {
  for (const stage of STAGES) {
    const w = world(t);
    try {
      const filing = (branch: string) => gitRemoteRefReserverAsync({ run: gitReservationRunnerAsync(w.clone.dir), filingBranch: branch });
      const helper = w.install(startSpawnHelper({ source: dyingBeforePush(w.flag) }));
      const first = await w.losingTheHelper(stage, () => helper, () =>
        reserveTaskIdBlockRemoteAsync(FIRST_ID, 1, filing("run-w1-t19180-a")).then(
          (block): { block: RemoteReservationBlock } => ({ block }), (error: unknown) => ({ error })));
      assert.ok("error" in first, `${stage}: the filer whose answer was lost is refused, not handed the id`);
      assert.ok(first.error instanceof TaskIdReservationError, "the refusal is the reservation's own, raised aloud");
      assert.equal(first.error.outcome, "unknown");
      assert.match(first.error.message, new RegExp(`UNKNOWN push failure while reserving W1-T${FIRST_ID}[\\s\\S]*helper_died_in_flight`));
      await w.finish(stage);
      rmSync(w.flag, { force: true });

      const second = await reserveTaskIdBlockRemoteAsync(FIRST_ID, 1, filing("run-w1-t19180-b"));
      const held = w.refs("refs/rmd-id");
      const secondRef = `${second.handles[0]?.anchor} refs/rmd-id/${second.taskIds[0]}`;
      if (stage === "before") {
        // Nothing was pushed, so the id is still free and the second filer is the one owner of it.
        assert.deepEqual(second.taskIds, [`W1-T${FIRST_ID}`]);
        assert.deepEqual(held, [secondRef]);
      } else {
        // The first filer's push landed: origin names it for that id, so the second filer gets the next one.
        assert.deepEqual(second.taskIds, [`W1-T${FIRST_ID + 1}`]);
        assert.equal(held.length, 2);
        assert.ok(held.includes(secondRef));
        assert.equal(held.filter((line) => line.endsWith(`refs/rmd-id/W1-T${FIRST_ID}`)).length, 1, "one owner for the first id");
        assert.ok(!held.some((line) => line.startsWith(`${second.handles[0]?.anchor} `) && line.endsWith(`W1-T${FIRST_ID}`)),
          "the second filer does not own the first id");
      }
    } finally {
      w.close();
    }
  }
});

test("W1-T19180: a second claimant that wins while a lost push is still under way keeps the claim", async (t) => {
  const w = world(t);
  try {
    const a = w.claimant("A");
    const b = w.claimant("B");
    const helper = w.install(startSpawnHelper({ source: HELPER_SOURCE }));
    const outcomeA = await w.losingTheHelper("during", () => helper, () => a.reserver.attempt(CLAIM_TASK, a.anchor));
    assert.equal(outcomeA, "unreachable");
    // The first push is still inside origin's update hook, with no ref there yet; the helper that sent it is gone.
    assert.equal(existsSync(join(w.ctl, "hold-update-left")), false, "the lost push is still under way");
    assert.deepEqual(w.refs("refs/rmd-dispatch"), []);

    assert.equal(await b.reserver.attempt(CLAIM_TASK, b.anchor), "created", "the second claimant wins while the first is held");
    await w.finish("during");

    // The first push resumed, met a held ref, and lost: it did not take the claim back.
    assert.deepEqual(w.updates(), [`${a.anchor} refs/rmd-dispatch/${CLAIM_TASK}`, `${b.anchor} refs/rmd-dispatch/${CLAIM_TASK}`],
      "both pushes reached origin, the lost one first");
    assert.deepEqual(w.refs("refs/rmd-dispatch"), [`${b.anchor} refs/rmd-dispatch/${CLAIM_TASK}`]);
    assert.equal(await b.reserver.holder(CLAIM_TASK), b.anchor);
    assert.equal(await a.reserver.holder(CLAIM_TASK), b.anchor, "every claimant reads the second as the owner");
  } finally {
    w.close();
  }
});

test("W1-T19180: a push whose helper ended is not started a second time", async (t) => {
  for (const stage of STAGES) {
    const w = world(t);
    try {
      const a = w.claimant("A");
      const b = w.claimant("B");
      let ms = 0;
      const rows: Array<Record<string, unknown> & { step: string }> = [];
      const kept = w.install(keepSpawnHelper("claim.helper", {
        source: dyingBeforePush(w.flag), clock: clockFromMillisFn(() => ms),
        log: (step, extra = {}) => { rows.push({ step, ...extra }); },
      }));
      const firstPid = kept.pid;
      const outcomeA = await w.losingTheHelper(stage, () => kept, () => a.reserver.attempt(CLAIM_TASK, a.anchor));
      assert.equal(outcomeA, "unreachable");
      await w.finish(stage);
      rmSync(w.flag, { force: true });
      const ended = rows.filter((row) => row.step === "claim.helper_ended");
      assert.deepEqual(ended.map((row) => row.in_flight), [1], `${stage}: the helper's end names the one request it lost`);

      // Past the restart wait the next request starts a new helper; none of the traffic after that runs the lost push.
      ms += 120_000;
      const outcomeB = await b.reserver.attempt(CLAIM_TASK, b.anchor);
      assert.equal(await b.reserver.holder(CLAIM_TASK), stage === "before" ? b.anchor : a.anchor);
      assert.deepEqual(rows.filter((row) => row.step === "claim.helper").map((row) => row.started), [true], `${stage}: a new helper started`);
      assert.notEqual(kept.pid, firstPid, "the helper is a new process");
      await sleep(200);
      if (stage === "before") {
        assert.equal(outcomeB, "created");
        assert.deepEqual(w.updates(), [`${b.anchor} refs/rmd-dispatch/${CLAIM_TASK}`], "only the second claimant's push ever reached origin");
        assert.equal(w.refs("refs/rmd-dispatch")[0], `${b.anchor} refs/rmd-dispatch/${CLAIM_TASK}`);
      } else {
        assert.equal(outcomeB, "taken");
        assert.deepEqual(w.updates(), [`${a.anchor} refs/rmd-dispatch/${CLAIM_TASK}`], "the lost push reached origin once, and was not sent again");
        assert.equal(w.refs("refs/rmd-dispatch")[0], `${a.anchor} refs/rmd-dispatch/${CLAIM_TASK}`);
      }
    } finally {
      w.close();
    }
  }
});
