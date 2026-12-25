// W1-T15751: `rmd fix` judged PR age on the wall clock with no way to inject one, so a fixture stamped with a fixed
// date turned stale as real time passed it.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixCommand, type FixCommandHost } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { DEFAULT_SWEEP_POLICY, deriveDisposition, type OpenPrView } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PR_NUMBER = 9001;

/** Drive `rmd fix` over one red PR last touched at `updatedAt`, through its default route with faked effects. */
async function fixRedPr(updatedAt: number, now?: number) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}fix-injected-clock-`));
  mkdirSync(join(root, "state"));
  const shim = ghShim([{ when: "", stdout: "{}" }], { kind: "fix-command-gh" });
  const oldPath = process.env.PATH;
  const dispatched: OpenPrView[] = [];
  // Only what `rmd fix` reads off its host on the way to a dispatch.
  const host = {
    USAGE: "",
    workerBoundaryStack: {},
    buildSweepEffects: () => ({
      dispatchFix: (pr: OpenPrView) => { dispatched.push(pr); return true; },
      escalate: () => assert.fail("a fresh red PR is dispatched, never escalated"),
    }),
  } as unknown as FixCommandHost;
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
    }, host);
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { run_id?: string; step?: string; reason?: string });
    const routed = rows.find((row) => row.step === "fix.disposed" || row.step === "fix.refused");
    assert.ok(routed, "rmd fix must record what it routed");
    return { code, routed, dispatched };
  } finally {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
    rmSync(shim.dir, { recursive: true, force: true });
  }
}

test("rmd fix judges a PR age on the injected now and not the wall clock", async () => {
  const injectedNow = Date.parse("2026-01-10T00:00:00Z");

  const run = await fixRedPr(injectedNow - 3 * DAY_MS, injectedNow);

  assert.equal(run.routed.step, "fix.disposed", run.routed.reason);
  assert.equal(run.code, 0);
  assert.deepEqual(run.dispatched.map((pr) => pr.prNumber), [PR_NUMBER]);
  const view = run.dispatched[0]!;
  const onInjected = deriveDisposition(view, DEFAULT_SWEEP_POLICY, injectedNow);
  assert.equal(onInjected.disposition, "blocked-fixable");
  assert.equal(deriveDisposition(view, DEFAULT_SWEEP_POLICY).disposition, "stale",
    "the fixture must be one the two clocks route differently");
  assert.equal(run.routed.reason, onInjected.reason);
  assert.equal(run.routed.run_id, `FIX-${injectedNow}`, "the run id is stamped from the same clock");
});

test("rmd fix with no injected now still judges a PR age on the wall clock", async () => {
  const fresh = await fixRedPr(Date.now() - DAY_MS);

  assert.equal(fresh.routed.step, "fix.disposed", fresh.routed.reason);
  assert.equal(fresh.dispatched.length, 1);

  const old = await fixRedPr(Date.now() - (DEFAULT_SWEEP_POLICY.staleDays + 1) * DAY_MS);

  assert.equal(old.routed.step, "fix.refused", "an idle PR is still judged stale against the wall clock");
  assert.match(old.routed.reason!, /^abandoned — no activity in /);
  assert.deepEqual(old.dispatched, []);
  assert.equal(old.code, 1);
});
