// W1-T15478: a static stage admitted while the daemon's host projection is fresh is judged on that projection.
// OBSERVED 2026-12-01 08:58Z on the fleet host: a merge-probe typecheck waited with headroom 10046 MiB, need 33792 MiB and
// projected 3941 MiB, beside eight admitted typecheck:npm records from other pid namespaces that no live process held.
// The projection charges an admitted record its peak less its tree's resident memory (nothing for a holder it cannot
// see); the old rule charged each at its full peak again against raw headroom. Every reading here is injected.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { admitStaticWork, publishStaticWorkProjection, type StaticAdmission, type TestSlotHolder, type TestSlotOptions } from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MiB = 1024 ** 2;
const WAITER_NS = "pid:[4026531836]";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type StaticRecord = TestSlotHolder & { admittedAt?: string };
/** A typecheck:npm record from a sandbox pid namespace on this boot, as the eight on the host were. */
const ghost = (extra: Partial<StaticRecord> = {}): StaticRecord => ({
  pid: 15, host: "fleet-container", bootId: "boot", pidNs: `pid:[40265${Math.floor(Math.random() * 1e5)}]`, processStart: "proc:100",
  startedAt: ago(60_000), heartbeatAt: ago(60_000), admittedAt: ago(60_000), label: "typecheck:npm", memoryBytes: 3328 * MiB, ...extra,
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15478-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows: Record<string, unknown>[] = [];
  const plant = (held: StaticRecord) => writeFileSync(join(dir, `static-${randomUUID()}.json`), JSON.stringify(held), { mode: 0o644 });
  let sleeps = 0;
  const admit = (extra: Partial<TestSlotOptions> = {}): StaticAdmission => {
    const admission = admitStaticWork("typecheck:merge-probe", {
      dir, platform: "linux", memoryBytes: 3584 * MiB, memoryHeadroom: () => 10046 * MiB, waitBoundMs: 0,
      sleep: () => { sleeps += 1; },
      hostname: () => "waiter-host", bootId: () => "boot", pidNamespace: () => WAITER_NS, isPidAlive: () => true,
      // The daemon's container is not the initial pid namespace: no scan can prove a sandbox writer ended.
      processStartScan: () => ({ complete: false, reason: "waiter is not in the initial pid namespace" }),
      log: line => rows.push(JSON.parse(line)), ...extra,
    });
    t.after(() => admission.release());
    return admission;
  };
  return { dir, rows, plant, admit, sleeps: () => sleeps };
}

test("W1-T15478 criterion 1: eight admitted records the projection already charged do not hold a stage the projection fits", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 8; i += 1) f.plant(ghost());
  publishStaticWorkProjection(3941, Date.now(), f.dir);
  const admission = f.admit();
  assert.equal(admission.outcome, "admitted", admission.note);
  assert.match(admission.note, /static admission by projection: 3941 MiB holds 3584 MiB for this stage and 0 MiB the projection has not charged/);
  assert.equal(f.sleeps(), 0);
});

test("W1-T15478 criterion 1: the same records with no projection still wait, as today", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 8; i += 1) f.plant(ghost());
  const admission = f.admit();
  assert.equal(admission.outcome, "wait_bound_exceeded", admission.note);
  assert.match(admission.note, /headroom 10046 MiB < 30208 MiB/);
});

test("W1-T15478 criterion 2: an earlier waiting stage the projection has not charged is added at its full peak", (t) => {
  const f = fixture(t);
  f.plant(ghost({ admittedAt: undefined, startedAt: ago(120_000), label: "typecheck:earlier", memoryBytes: 1000 * MiB }));
  publishStaticWorkProjection(3941, Date.now(), f.dir);
  const admission = f.admit();
  assert.equal(admission.outcome, "wait_bound_exceeded", admission.note);
  assert.match(admission.note, /projection 3941 MiB after the workers' claims, 4584 MiB needed of it/);
});

test("W1-T15478 criterion 2: a stage admitted after the projection was cut is added at its full peak", (t) => {
  const f = fixture(t);
  publishStaticWorkProjection(3941, Date.now() - 30_000, f.dir);
  f.plant(ghost({ admittedAt: ago(1_000), memoryBytes: 1000 * MiB }));
  const admission = f.admit();
  assert.equal(admission.outcome, "wait_bound_exceeded", admission.note);
  assert.match(admission.note, /projection 3941 MiB after the workers' claims, 4584 MiB needed of it/);
});

test("W1-T15478 criterion 2: a live slot holder is added at its full peak", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, "slot-1.json"), JSON.stringify({ pid: process.pid, host: "waiter-host", bootId: "boot", pidNs: WAITER_NS,
    startedAt: ago(1_000), heartbeatAt: ago(1_000), label: "suite", memoryBytes: 1000 * MiB }), { mode: 0o644 });
  publishStaticWorkProjection(3941, Date.now(), f.dir);
  const admission = f.admit();
  assert.equal(admission.outcome, "wait_bound_exceeded", admission.note);
  assert.match(admission.note, /projection 3941 MiB after the workers' claims, 4584 MiB needed of it/);
});

test("W1-T15478 criterion 2: raw headroom must still hold the stage's own peak", (t) => {
  const f = fixture(t);
  publishStaticWorkProjection(3941, Date.now(), f.dir);
  const admission = f.admit({ memoryHeadroom: () => 3000 * MiB });
  assert.equal(admission.outcome, "wait_bound_exceeded", admission.note);
});
