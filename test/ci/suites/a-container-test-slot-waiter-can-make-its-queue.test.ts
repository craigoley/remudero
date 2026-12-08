/**
 * W1-T14483 — a test-slot waiter inside a fleet container can make its arrival queue.
 *
 * src/lib/test-slot-queue.ts keeps a waiter's ticket in the sibling `<slot dir>.queue`, deliberately
 * outside the slot dir. deploy/scratch-mounts.sh bound only the slot dir into each container, and the
 * container's /home/node/rmd-scratch is root-owned, so a container waiter's mkdir of the queue failed
 * with EACCES and it polled unqueued (observed 2026-11-23 on core #20479 and #20464). The plan now
 * binds the host's queue sibling at the slot destination's `.queue`, opened like the slot dir.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { testSlotQueueDir } from "#src/lib/test-slot-queue.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const LIB = join(REPO_ROOT, "deploy", "scratch-mounts.sh");
const SLOT_DEST = "/home/node/rmd-scratch/test-slots";

function scratch(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}test-slot-queue-bind-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scratchRoot = join(root, "mnt", "scratch");
  mkdirSync(scratchRoot, { recursive: true });
  mkdirSync(join(root, "rmd-state2", "state"), { recursive: true });
  writeFileSync(join(root, "mounts"), `/dev/nvme1n1 ${scratchRoot} ext4 rw,noatime 0 0\n`);
  const env = {
    ...process.env, NODE_TEST_CONTEXT: undefined,
    RMD_SCRATCH: "on", RMD_SCRATCH_ROOT: scratchRoot, RMD_SCRATCH_MOUNTS_FILE: join(root, "mounts"),
  };
  return { root, scratchRoot, env };
}

/** scratch_plan, then scratch_prepare, for the core daemon: its docker args. */
function plan(env: NodeJS.ProcessEnv, state: string): string[] {
  const script = `. "${LIB}"; scratch_plan "$1" remudero-daemon && scratch_prepare; ` +
    `printf '%s\\n' "\${SCRATCH_ARGS[@]+"\${SCRATCH_ARGS[@]}"}"`;
  const r = spawnSync("bash", ["-c", script, "plan", state], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split("\n");
}

const bindOf = (args: string[], spec: string) => {
  const at = args.indexOf(spec);
  return at > 0 && args[at - 1] === "-v";
};

test("W1-T14483 criterion 1: the planned container mounts bind the host queue dir at the slot destination's .queue sibling", (t) => {
  const h = scratch(t);
  const hostSlots = join(h.scratchRoot, "rmd", "test-slots");
  const args = plan(h.env, join(h.root, "rmd-state2"));
  // The container side is exactly where test-slot-queue.ts looks for the queue of RMD_TEST_SLOT_DIR.
  assert.equal(testSlotQueueDir(SLOT_DEST), `${SLOT_DEST}.queue`);
  assert.ok(bindOf(args, `${hostSlots}.queue:${testSlotQueueDir(SLOT_DEST)}`), `queue bind planned: ${args.join(" ")}`);
  // Prepared like the slot dir: present and world-writable, so every container uid can file a ticket.
  assert.equal(statSync(`${hostSlots}.queue`).mode & 0o777, 0o777, "the host queue dir is opened 0777");
  assert.equal(statSync(`${hostSlots}.queue`).mode & 0o1000, 0, "and not sticky, like the slot dir");
});

test("W1-T14483 criterion 2: the slot dir bind and RMD_TEST_SLOT_DIR are unchanged", (t) => {
  const h = scratch(t);
  const hostSlots = join(h.scratchRoot, "rmd", "test-slots");
  const args = plan(h.env, join(h.root, "rmd-state2"));
  assert.ok(bindOf(args, `${hostSlots}:${SLOT_DEST}`), `slot bind unchanged: ${args.join(" ")}`);
  assert.ok(args.includes(`RMD_TEST_SLOT_DIR=${SLOT_DEST}`), "the env var still names the slot dir's container side");
  assert.equal(args.filter((a) => a.startsWith("RMD_TEST_SLOT_DIR=")).length, 1, "one slot dir, no queue env var");
});
