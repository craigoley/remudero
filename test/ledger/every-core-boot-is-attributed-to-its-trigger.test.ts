import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { classifyCoreBoots } from "#scripts/core-boot-causes.mjs";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const start = "2026-10-17T00:00:00.000Z";
const kick = "2026-10-17T00:17:00.000Z";
const next = "2026-10-17T00:25:00.000Z";

const boot = (ts: string, host: string, run: string) => ({ ts, host, run_id: run, step: "daemon.boot" });
const outgoing = (step: string, ts: string, fields: Record<string, unknown> = {}) =>
  ({ step, ts, host: "first", run_id: "before", ...fields });
const first = boot(start, "first", "before");
const second = boot(next, "second", "after");

test("W1-T10055: a boot in a new container after a deploy kickstart is attributed to that recycle", () => {
  const handoff = outgoing("deploy.drain_handoff", kick, { backend: "recycle-container", recycle: "image" });
  const kickstart = outgoing("deploy.kickstart", kick, { backend: "recycle-container" });
  const before = classifyCoreBoots([second, first, handoff, kickstart]);
  assert.deepEqual(before[1], { at: next, previousBootAt: start, containerChanged: true,
    cause: "deploy-kickstart", supportingRowAt: kick, recycleKind: "image", underThirtyMinutes: true, latchDrainOpen: false });
});

test("W1-T10055: a new container with no recycle row is reported unattributed", () => {
  const exit = outgoing("daemon.freshness_exit", kick);
  assert.equal(classifyCoreBoots([first, exit, second])[1]?.cause, "new-container-unattributed");
  assert.equal(classifyCoreBoots([first, exit, boot(next, "first", "after")])[1]?.cause, "freshness");
  assert.equal(classifyCoreBoots([second])[0]?.cause, "unknown-predecessor");
});

test("W1-T10055: a recycle after a latched freshness restart reports the restart it could absorb", () => {
  const decision = outgoing("daemon.freshness_decision", kick, { action: "restart", reason: "upper_age" });
  const drain = outgoing("daemon.freshness_drain.started", kick, { started_at: "latch" });
  const placement = { step: "recycle.checkout_placement", container: "remudero-daemon", ts: kick };
  const record = classifyCoreBoots([first, decision, drain, placement, second])[1]!;
  assert.equal(record.cause, "checkout-placement");
  assert.equal(record.latchDrainOpen, true);
  assert.equal(record.lastFreshnessDecision?.reason, "upper_age");
  const completed = outgoing("daemon.freshness_drain.completed", kick);
  assert.equal(classifyCoreBoots([first, decision, drain, completed, placement, second])[1]?.latchDrainOpen, false);
});

test("the boot report reads every ledger form and keeps the predecessor outside the report window", (t) => {
  const placement = { step: "recycle.checkout_placement", container: "remudero-daemon", ts: kick };
  const ledger = writeLedger([second], { scope: t, rotations: [
    { at: "2026-10-17T00:09:00.000Z", rows: [first], gz: true },
    { at: "2026-10-17T00:20:00.000Z", rows: [first, placement] },
  ] });
  const raw = execFileSync(process.execPath, ["--import", "tsx", "scripts/core-boot-causes.mts",
    "--state", ledger.dir, "--since", next, "--through", next], { cwd: REPO_ROOT, encoding: "utf8" });
  const result = JSON.parse(raw);
  assert.deepEqual(result.forms, { gzip: 1, plain: 1, live: 1 });
  assert.equal(result.newestRelevantRow, next);
  assert.equal(result.boots.length, 1);
  assert.equal(result.boots[0].previousBootAt, start);
  assert.deepEqual(result.perDay, { "2026-10-17": { "checkout-placement": 1 } });
});
