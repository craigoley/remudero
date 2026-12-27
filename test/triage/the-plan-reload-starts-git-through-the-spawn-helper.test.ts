/**
 * The daemon asks git on every tick whether main's plan moved. It awaited that child, but it started it itself, and a
 * start copies the daemon's own memory map on its loop.
 *
 * OBSERVED 2026-12-27 on core: this one call held the daemon's main thread for 22.9 s in about 90 minutes.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { installSpawnHelper, startSpawnHelper } from "#src/lib/spawn-helper.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { dedicatedTargetPlanReloader, planReloader } from "#test/helpers/run-task-test.js";

const task = (id: string): string => `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n`;

/** A published plan and a clone of it, with the spawn helper installed; `routed` holds each git command the helper started. */
function publishedPlan(t: TestContext) {
  const origin = gitRepo({ bare: true, kind: "plan-reload-origin", scope: t });
  const work = gitRepo({ kind: "plan-reload-work", scope: t });
  work.addRemote("origin", origin.dir);
  mkdirSync(join(work.dir, "plan"), { recursive: true });
  const publish = (...ids: string[]): void => {
    writeFileSync(join(work.dir, "plan", "tasks.yaml"), ids.map(task).join(""));
    work.git("add", "-A");
    work.git("commit", "-qm", "file tasks");
    work.git("push", "-q", "origin", "main");
  };
  publish("A");
  const clone = gitRepo({ cloneFrom: origin.dir, kind: "plan-reload-clone", scope: t });
  const routed: unknown[] = [];
  const helper = startSpawnHelper({ log: (step, extra) => { if (step === "spawn.routed" && extra?.via === "helper") routed.push(extra.command); } });
  installSpawnHelper(helper);
  t.after(() => { installSpawnHelper(undefined); helper.stop(); });
  return { publish, clone, planPath: join(clone.dir, "plan", "tasks.yaml"), routed };
}

test("the plan check on every tick starts git through the installed helper", async (t) => {
  const { publish, clone, planPath, routed } = publishedPlan(t);
  const reload = planReloader({ isSelf: true, planPath }, false, () => {})!;
  assert.equal(await reload(), null, "the first tick records the plan it booted with");
  assert.equal(await reload(), null, "an unchanged plan reloads nothing");
  assert.deepEqual(routed, ["git", "git"], "one start a tick, each through the helper");
  publish("A", "B");
  clone.git("fetch", "-q", "origin");
  assert.deepEqual((await reload())?.tasks.map((one) => one.id), ["A", "B"]);
});

test("a dedicated target's fetch and plan check start git through the installed helper", async (t) => {
  const { publish, planPath, routed } = publishedPlan(t);
  const reload = dedicatedTargetPlanReloader({ isSelf: false, planPath }, () => {})!;
  assert.equal(await reload(), null);
  assert.deepEqual(routed, ["git", "git"], "the fetch and the listing");
  publish("A", "B");
  assert.deepEqual((await reload())?.tasks.map((one) => one.id), ["A", "B"], "the routed fetch saw the push");
});
