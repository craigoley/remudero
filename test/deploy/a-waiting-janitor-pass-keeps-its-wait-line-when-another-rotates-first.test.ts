/**
 * W1-T15600: two janitor passes queued behind a lock holder can get the lock in either order. A rotation made by
 * one must leave the other's WAIT line in the live log. A gate in front of the blocking flock sets the order.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";

import { SCRIPT, fixture } from "#test/helpers/host-cleanup-fixture.js";

const MB = 1048576;
const OLD = "KEEP /old: an earlier pass\n".repeat(Math.ceil((2 * MB) / 27));

async function until(what: string, ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** A log, a held janitor lock, and passes that queue behind it and take it only when the case lets them. */
async function queue(t: TestContext, initial: string) {
  const fx = fixture();
  const logs = join(fx.root, "logs");
  const gates = join(fx.root, "gates");
  for (const d of [logs, gates]) mkdirSync(d, { recursive: true });
  const log = join(logs, "host-cleanup.log");
  writeFileSync(log, initial);
  // Only the blocking wait for the whole-pass lock (descriptor 9) is gated; every other flock call runs as is.
  const gate = join(fx.root, "gated-flock");
  writeFileSync(gate, `#!/usr/bin/env bash
if [ "$1" = -w ] && [ "\${!#}" = 9 ]; then
  : > "$GATE_DIR/$GATE_NAME.queued"
  for _ in $(seq 1200); do [ ! -e "$GATE_DIR/$GATE_NAME.go" ] || break; sleep 0.05; done
fi
exec "$REAL_FLOCK" "$@"
`, { mode: 0o755 });
  const env = {
    ...process.env, ...fx.env,
    RMD_CLEANUP_LOG_ROTATE_PATHS: log, RMD_CLEANUP_LOG_MAX_MB: "1",
  };

  const groups: number[] = [];
  t.after(() => {
    for (const pid of groups) {
      try { process.kill(-pid, "SIGKILL"); } catch (err) { assert.equal((err as NodeJS.ErrnoException).code, "ESRCH"); }
    }
  });

  const held = join(fx.root, "held");
  const release = join(fx.root, "release");
  const holder = spawn(fx.flock, [fx.env.RMD_CLEANUP_LOCK_FILE!, "bash", "-c",
    `: > '${held}'; for _ in $(seq 1200); do [ ! -e '${release}' ] || break; sleep 0.05; done`], { stdio: "ignore", detached: true });
  groups.push(holder.pid!);
  const holderDone = once(holder, "close");
  await until("the lock holder takes the lock", () => existsSync(held));

  /** Starts a pass whose output is appended to the log, as the cron line does; `wait` tells its WAIT line apart. */
  const start = async (name: string, wait: number) => {
    const fd = openSync(log, "a");
    const child = spawn("bash", [SCRIPT], {
      stdio: ["ignore", fd, fd], detached: true,
      env: { ...env, RMD_CLEANUP_FLOCK: gate, REAL_FLOCK: fx.flock, GATE_DIR: gates, GATE_NAME: name, RMD_CLEANUP_LOCK_WAIT_SECONDS: String(wait) },
    });
    closeSync(fd);
    groups.push(child.pid!);
    const done = once(child, "close");
    await until(`pass ${name} queues`, () => existsSync(join(gates, `${name}.queued`)));
    return {
      pid: child.pid!,
      finish: async () => {
        writeFileSync(join(gates, `${name}.go`), "");
        const [status] = await done;
        assert.equal(status, 0, readFileSync(log, "utf8").slice(-4000));
      },
      kill: async () => {
        process.kill(-child.pid!, "SIGKILL");
        await done;
      },
    };
  };

  return {
    log,
    start,
    unlock: async () => { writeFileSync(release, ""); await holderDone; },
    /** A pass that finds the lock free. */
    pass: () => {
      const r = spawnSync("bash", [SCRIPT], { encoding: "utf8", env });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      return r.stdout;
    },
    siblings: () => readdirSync(logs).filter(n => n.endsWith(".gz")).map(n => gunzipSync(readFileSync(join(logs, n))).toString()),
    records: () => readdirSync(fx.root).filter(n => n.startsWith("cleanup.lock.waiter.")),
  };
}

const waitLine = (seconds: number) =>
  new RegExp(`^WAIT pass: another janitor pass holds the lock; waiting up to ${seconds} s$`, "m");

/** Queues the earlier pass, then the later one, and lets them take the lock in the given order. */
async function bothQueued(t: TestContext, order: "earlier-first" | "later-first") {
  const q = await queue(t, OLD);
  const earlier = await q.start("earlier", 601);
  const later = await q.start("later", 602);
  await q.unlock();
  const [first, second] = order === "later-first" ? [later, earlier] : [earlier, later];
  await first.finish();
  await second.finish();
  return q;
}

test("a later-queued janitor pass that rotates first leaves the earlier WAIT line in the live log", async t => {
  const q = await bothQueued(t, "later-first");
  const live = readFileSync(q.log, "utf8");
  assert.match(live, waitLine(601), "the earlier pass's WAIT line stays in the live log");
  assert.deepEqual(q.siblings(), [OLD], "one rotation, holding only what was there before either pass waited");
  assert.ok(live.indexOf("waiting up to 601 s") < live.indexOf("ROTATE "), "the log was rotated after both passes queued");
});

test("both queued janitor passes keep their WAIT lines in either lock order", async t => {
  for (const order of ["later-first", "earlier-first"] as const) {
    const q = await bothQueued(t, order);
    const live = readFileSync(q.log, "utf8");
    assert.match(live, waitLine(601), `${order}: the earlier pass's WAIT line`);
    assert.match(live, waitLine(602), `${order}: the later pass's WAIT line`);
    assert.deepEqual(q.siblings(), [OLD], `${order}: the size bound still rotates the old lines, once`);
    assert.deepEqual(q.records(), [], `${order}: no waiter record is left behind`);
  }
});

test("a dead janitor waiter does not stop a later pass rotating an oversized log", async t => {
  const q = await queue(t, "");
  const waiter = await q.start("dead", 601);
  appendFileSync(q.log, OLD);
  await q.unlock();
  // While the waiter lives, nothing after its recorded offset is cut.
  q.pass();
  assert.deepEqual(q.siblings(), [], "a live waiter holds the rotation back");
  await waiter.kill();
  assert.deepEqual(q.records(), [`cleanup.lock.waiter.${waiter.pid}`], "the killed pass left its record behind");
  assert.match(q.pass(), /^ROTATE .*host-cleanup\.log: \d+ bytes to .*\.gz$/m);
  assert.equal(q.siblings().length, 1, "the later pass rotated the oversized log");
  assert.deepEqual(q.records(), [], "the dead pass's record was removed");
});
