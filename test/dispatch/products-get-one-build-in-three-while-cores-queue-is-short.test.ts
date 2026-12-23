/**
 * W1-T17976 — while core has fewer than 20 open pull requests, one build in three goes to the products: core leaves its next
 * build's place while a product's ready build waits for room on the host and products have had less than that share.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { loadPolicy } from "#src/lib/policy.js";
import * as share from "#src/lib/product-build-share.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-22T21:00:00Z");
const POLICY = { share: 1 / 3, belowOpenPrs: 20 };
const temp = () => mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}build-share-`));
const iso = (ms: number) => new Date(ms).toISOString();

type Row = { step: string } & Record<string, unknown>;
/** One daemon's book in a shared directory, on a clock the test moves. */
function daemonBook(dir: string, repo: string, time: { now: number }, rows: Row[] = []) {
  const clock = { now: () => time.now, iso: () => iso(time.now), date: () => new Date(time.now) } as unknown as share.BuildShareOptions["clock"];
  return share.createBuildShareBook({ repo, root: "/unused", policy: POLICY, dir, instance: repo, clock,
    log: (step, payload) => rows.push({ step, ...payload }) });
}
const start = (book: share.BuildShareBook, count: number) => { for (let i = 0; i < count; i++) book.started(); };

test("W1-T17976 criterion 1: core leaves a place while a product waits below one build in three", () => {
  const dir = temp(), time = { now: NOW }, rows: Row[] = [];
  const core = daemonBook(dir, "remudero", time, rows), site = daemonBook(dir, "remudero-site", time), ops = daemonBook(dir, "remudero-ops", time);
  start(core, 4);
  start(ops, 9);
  start(site, 1);
  assert.equal(core.hold("dispatch", 12), undefined, "no product waits, so core uses the place");
  site.waiting(NOW);
  const hold = core.hold("dispatch", 12);
  assert.match(hold!.reason, /remudero-site has waited for room since .*, and products had 1 of the last 5 builds/);
  core.hold("dispatch", 12);
  assert.equal(rows.length, 1, "one row marks the held spell");
  assert.deepEqual(rows[0], { step: "dispatch.product_share_hold", surface: "dispatch", product: "remudero-site", waiting_since: iso(NOW),
    product_builds: 1, core_builds: 4, share: 1 / 3, open_pr_count: 12 });
  site.started();
  assert.equal(core.hold("dispatch", 12), undefined, "the product took the place");
  site.waiting(NOW);
  assert.equal(core.hold("dispatch", 12), undefined, "two of six builds is one in three");
  assert.equal(site.hold("dispatch", 0), undefined, "a product never leaves its place");
});

test("W1-T17976 criterion 2: a place no product takes goes to core after thirty minutes", () => {
  const dir = temp(), time = { now: NOW }, rows: Row[] = [];
  const core = daemonBook(dir, "remudero", time, rows), site = daemonBook(dir, "remudero-site", time);
  start(core, 4);
  for (; time.now <= NOW + 30 * MINUTE; time.now += MINUTE) {
    site.waiting(NOW);
    assert.ok(core.hold("lane-refill", 5), `held at ${iso(time.now)}`);
  }
  site.waiting(NOW);
  assert.equal(core.hold("lane-refill", 5), undefined);
  assert.equal(rows.at(-1)!.step, "dispatch.product_share_released");
  site.waiting(undefined);
  site.waiting(time.now);
  assert.ok(core.hold("lane-refill", 5), "a new wait is asked again");
  time.now += share.WAIT_ROW_FRESH_MS + 1;
  assert.equal(core.hold("lane-refill", 5), undefined, "a daemon that went quiet holds nothing");
});

test("W1-T17976 criterion 3: a restart keeps the day's count and builds older than a day leave it", () => {
  const dir = temp(), time = { now: NOW };
  start(daemonBook(dir, "remudero", time), 2);
  time.now += 23 * 60 * MINUTE;
  start(daemonBook(dir, "remudero", time), 1);
  const stored = () => (JSON.parse(readFileSync(join(dir, "remudero.json"), "utf8")) as share.BuildShareRow).startedAt.length;
  assert.equal(stored(), 3);
  time.now += 2 * 60 * MINUTE;
  start(daemonBook(dir, "remudero", time), 1);
  assert.equal(stored(), 2);
});

/** A core daemon with four ready builds on two lanes; the book decides each start. One build of a batch ends first, so its lane asks for more. */
async function coreDaemon(over: Partial<DaemonDeps>, extra = "") {
  const path = join(temp(), "tasks.yaml");
  writeFileSync(path, ["A", "B", "C", "D"].map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n${extra}`).join(""));
  let nowMs = NOW, sleeps = 0;
  const done = new Map<string, number>();
  await runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(), refreshMerged: () => (id) => done.has(id),
    runOne: async (taskId) => {
      const at = nowMs;
      await new Promise((resolve) => setTimeout(resolve, taskId === "A" ? 5 : 60));
      done.set(taskId, at);
      return { taskId, runId: `${taskId}-run`, merged: true, costUsd: 0, verdict: "merged" };
    },
    now: () => new Date(nowMs), sleep: async () => { nowMs += MINUTE; sleeps++; await new Promise((resolve) => setTimeout(resolve, 2)); },
    checkStop: () => (done.size === 4 || sleeps > 600 ? "replayed" : undefined),
    readLedgerLines: () => [], log: () => {}, boardOpenPrCount: () => 7, ...over,
  }, { laneCount: 2, pollIntervalMs: MINUTE });
  return [...done.values()].map((at) => (at - NOW) / MINUTE);
}

test("W1-T17976 criterion 4: the daemon asks before a batch and before a refill, and reports its starts and waits", async () => {
  let started = 0;
  const asked: string[] = [], waits: Array<number | undefined> = [], held = new Set(["dispatch"]);
  const book = (free: (surface: string) => boolean): share.BuildShareBook => ({
    started: () => { started++; }, waiting: (since) => { waits.push(since); },
    hold: (surface, openPrs) => { asked.push(`${surface}:${openPrs}`); return free(surface) ? undefined
      : { reason: "product share hold", waiting: { repo: "remudero-site", since: iso(NOW) }, productBuilds: 0, coreBuilds: 3 }; },
  });
  let asks = 0;
  const times = await coreDaemon({ buildShare: book((surface) => !held.has(surface) || ++asks > 3) });
  assert.equal(times.length, 4);
  assert.ok(Math.min(...times) >= 3, "the first build waited while the hold stood");
  assert.equal(started, 4);
  assert.ok(waits.includes(undefined));
  assert.ok(asked.includes("dispatch:7") && asked.includes("lane-refill:7"), asked.join());
  held.clear();
  held.add("lane-refill");
  assert.equal((await coreDaemon({ buildShare: book((surface) => !held.has(surface)) })).length, 4, "a held refill is decided again by the next batch");
  const expedited = await coreDaemon({ buildShare: book(() => assert.fail("an expedited build is never asked")) }, "  origin: operator\n  expedite: true\n");
  assert.equal(expedited.length, 4);
});

test("W1-T17976 invariant: at 20 open pull requests, or with a count or a file that cannot be read, core builds as before", () => {
  const dir = temp(), time = { now: NOW }, rows: Row[] = [];
  const core = daemonBook(dir, "remudero", time, rows), site = daemonBook(dir, "remudero-site", time);
  start(core, 4);
  site.waiting(NOW);
  assert.ok(core.hold("dispatch", 19));
  assert.equal(core.hold("dispatch", 20), undefined);
  assert.equal(core.hold("dispatch", undefined), undefined);
  writeFileSync(join(dir, "remudero-site.json"), "{}");
  assert.equal(core.hold("dispatch", 19), undefined);
  writeFileSync(join(dir, "remudero-site.json"), "{");
  assert.equal(core.hold("dispatch", 19), undefined);
  assert.deepEqual(rows.filter((row) => row.step === "dispatch.product_share_error").map((row) => row.op), ["parse", "read"]);
  const missing: Row[] = [];
  const lone = daemonBook(join(dir, "none"), "remudero", time, missing);
  assert.equal(lone.hold("dispatch", 1), undefined);
  assert.deepEqual(missing, [], "a host with no file yet is no fault");
  const blocked: Row[] = [];
  const unwritable = daemonBook(join(dir, "remudero.json"), "remudero", time, blocked);
  unwritable.started();
  assert.equal(unwritable.hold("dispatch", 1), undefined);
  assert.ok(blocked.some((row) => row.op === "publish"));
});

test("W1-T17976 the shipped policy is one in three below 20 open pull requests", () => {
  const { productBuildShare } = loadPolicy(join(REPO_ROOT, "plan", "policy.yaml")).values.sweep;
  assert.ok(Math.abs(productBuildShare.share - 1 / 3) < 0.001);
  assert.equal(productBuildShare.belowOpenPrs, 20);
});
