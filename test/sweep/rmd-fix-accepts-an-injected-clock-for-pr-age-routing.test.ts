// W1-T15751: `rmd fix` judged PR age on the wall clock with no way to inject one, so a fixture stamped with a fixed
// date turned stale as real time passed it.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { DEFAULT_SWEEP_POLICY, deriveDisposition, type OpenPrView } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { fixCommand, routeFix } from "#src/run-task.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PR_NUMBER = 9001;

/** Drive `rmd fix` over one red PR last touched at `updatedAt`, through the real `routeFix` with faked effects. */
async function fixRedPr(updatedAt: number, now?: number) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}fix-injected-clock-`));
  mkdirSync(join(root, "state"));
  const shim = ghShim([{ when: "", stdout: "{}" }], { kind: "fix-command-gh" });
  const oldPath = process.env.PATH;
  const dispatched: number[] = [];
  let view: OpenPrView | undefined;
  let routed: { outcome: string; reason: string } | undefined;
  let routedNow: unknown;
  try {
    process.env.PATH = `${shim.dir}:${oldPath}`;
    const code = await fixCommand([String(PR_NUMBER)], {
      config: { root, claudeBin: "/bin/true" } as Config,
      self: { owner: "acme", repo: "scratch-w15751" },
      now,
      fetch: (args) => /\/pulls\/9001$/.test(args[1]!)
        ? { number: PR_NUMBER, html_url: "https://github.com/acme/scratch-w15751/pull/9001", state: "open",
          merged: false, body: "Remudero-Task: W1-T500\n", updated_at: new Date(updatedAt).toISOString(),
          head: { ref: "run-W1-T500-1792000000000", sha: "a".repeat(40) }, auto_merge: null }
        : /\/check-runs\?/.test(args[1]!)
          ? { check_runs: [{ id: 2, name: "ci-gate", status: "completed", conclusion: "failure" }] }
          : { statuses: [] },
      readRequiredContexts: () => ["ci-gate"],
      contributorAdmission: async () => undefined as never,
      route: async (state, pr, effects, policy) => {
        view = pr;
        routedNow = effects.now;
        routed = await routeFix(state, pr, { ...effects,
          dispatchFix: (target) => { dispatched.push(target.prNumber); return true; },
          escalate: () => assert.fail("a fresh red PR is dispatched, never escalated") }, policy);
        return routed as Awaited<ReturnType<typeof routeFix>>;
      },
    });
    assert.ok(view && routed, "rmd fix must reach the route");
    const runIds = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { run_id?: unknown; step?: unknown })
      .filter((row) => String(row.step).startsWith("fix.")).map((row) => row.run_id);
    return { code, view, routed, routedNow, dispatched, runIds };
  } finally {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
    rmSync(shim.dir, { recursive: true, force: true });
  }
}

test("rmd fix judges a PR age on the injected now and not the wall clock", async () => {
  const injectedNow = Date.parse("2026-01-10T00:00:00Z");

  const run = await fixRedPr(injectedNow - 3 * DAY_MS, injectedNow);

  const onInjected = deriveDisposition(run.view, DEFAULT_SWEEP_POLICY, injectedNow);
  const onWallClock = deriveDisposition(run.view, DEFAULT_SWEEP_POLICY);
  assert.equal(onInjected.disposition, "blocked-fixable");
  assert.equal(onWallClock.disposition, "stale", "the fixture must be one the two clocks route differently");
  assert.deepEqual(run.routed, { outcome: "fixed", reason: onInjected.reason });
  assert.deepEqual(run.dispatched, [PR_NUMBER]);
  assert.equal(run.code, 0);
  assert.equal(run.routedNow, injectedNow);
  assert.ok(run.runIds.includes(`FIX-${injectedNow}`), "the run id is stamped from the same clock");
});

test("rmd fix with no injected now still judges a PR age on the wall clock", async () => {
  const fresh = await fixRedPr(Date.now() - DAY_MS);

  assert.equal(fresh.routedNow, undefined);
  assert.equal(fresh.routed.outcome, "fixed");
  assert.deepEqual(fresh.dispatched, [PR_NUMBER]);

  const old = await fixRedPr(Date.now() - (DEFAULT_SWEEP_POLICY.staleDays + 1) * DAY_MS);

  assert.equal(old.routed.outcome, "refused", "an idle PR is still judged stale against the wall clock");
  assert.match(old.routed.reason, /^abandoned — no activity in /);
  assert.deepEqual(old.dispatched, []);
  assert.equal(old.code, 1);
});
