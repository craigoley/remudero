import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  gardenClosePr,
  gardenPrState,
  gardenStatePath,
  readGardenState,
  runGarden,
  type GardenAction,
  type GardenCheckout,
  type GardenSpec,
} from "#src/lib/gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const AT = Date.parse("2026-12-10T10:00:00Z");
const OPS_PR = "https://github.com/craigoley/remudero-ops/pull/190";
const OWN_PR = "https://github.com/craigoley/remudero/pull/190";
const OPS_PATH = "repos/craigoley/remudero-ops/pulls/190";
const OWN_PATH = "repos/craigoley/remudero/pulls/190";
const NEXT = "https://github.com/craigoley/remudero-ops/pull/191";
type Class = "refresh";

/** GitHub as the two repositories answer: the ops PR is merged; the same number in the own repo is an issue (404). */
function github(requested: string[][] = []) {
  return (args: string[]): unknown => {
    requested.push(args);
    if (args[1] === OPS_PATH) return { merged: true, state: "closed" };
    throw new Error("HTTP 404: Not Found");
  };
}

test("a pending ops PR is read in the ops repository", () => {
  const requested: string[][] = [];
  assert.equal(gardenPrState("craigoley", "remudero", OPS_PR, github(requested)), "merged");
  assert.deepEqual(requested, [["api", OPS_PATH]]);
});

function gardenFixture() {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-ops-pr-`));
  const path = gardenStatePath(dir, "ops-reader");
  writeFileSync(path, JSON.stringify({
    classes: { refresh: { alpha: 1, beta: 1 } },
    pending: { prUrl: OPS_PR, actionClass: "refresh", baseline: { trials: 0, successes: 0 } },
    pendingRecordedAt: new Date(AT - 3_600_000).toISOString(), lastCheap: "stable", lastPass: { fingerprint: "stable" },
  }));
  let cheap = "stable";
  const landed: string[] = [];
  const action: GardenAction<Class> = { class: "refresh", target: "sample", reason: "newer inputs" };
  const spec: GardenSpec<Class, null, GardenAction<Class>, GardenCheckout> = {
    name: "ops-reader", classes: ["refresh"], decision: ["refresh"],
    cheapFingerprint: () => cheap, inventory: () => null, fingerprint: () => "fp",
    candidates: () => [action], scorecard: () => ({}),
    apply: () => ({ paths: ["sample.txt"], title: "chore(test): refresh sample", body: "refresh" }),
  };
  const deps = () => ({
    stateDir: dir, repoRoot: dir, clock: fixedClock(AT), seed: 1,
    prState: (url: string) => gardenPrState("craigoley", "remudero", url, github()),
    openWorkspace: (): GardenCheckout => ({ root: dir, land: () => { landed.push(NEXT); return NEXT; }, dispose: () => {} }),
    log: () => {},
  });
  return { dir, spec, deps, landed, read: () => readGardenState(path, spec.classes), moveInputs: () => { cheap = "moved"; } };
}

test("a garden pending on a merged ops PR is credited and acts again", () => {
  const g = gardenFixture();
  try {
    runGarden(g.spec, g.deps());
    const credited = g.read();
    assert.equal(credited.pending, undefined, "the merged ops PR no longer holds the garden");
    assert.equal(credited.pendingRecordedAt, undefined);
    assert.equal(credited.classes.refresh.alpha, 2, "the merge credits the class");
    assert.deepEqual(g.landed, []);
    g.moveInputs();
    runGarden(g.spec, g.deps());
    assert.deepEqual(g.landed, [NEXT], "the pass after plans an action again");
    assert.equal(g.read().pending?.prUrl, NEXT);
  } finally { rmSync(g.dir, { recursive: true, force: true }); }
});

test("a garden close reads the PR it closes", async () => {
  const requested: string[] = [];
  const closed: string[][] = [];
  const bot = { login: "remudero[bot]", type: "Bot" };
  const fetch = (args: string[]): unknown => {
    requested.push(args[1]);
    return args[1] === OPS_PATH ? { state: "open", merged: false, user: bot } : args[1].endsWith("/pulls/190") ? { state: "closed", merged: true, user: bot } : [];
  };
  const out = await gardenClosePr("craigoley", "remudero", OPS_PR, "released", fetch, async (args) => { closed.push([...args]); });
  assert.deepEqual(out, { closed: true });
  assert.deepEqual(requested, [
    OPS_PATH,
    "repos/craigoley/remudero-ops/pulls/190/reviews?per_page=100",
    "repos/craigoley/remudero-ops/pulls/190/comments?per_page=100",
    "repos/craigoley/remudero-ops/issues/190/comments?per_page=100",
  ]);
  assert.deepEqual(closed, [["pr", "close", OPS_PR, "--comment", "released"]]);
});

test("W1-T16238 criterion 4: an own-repository URL, a URL without a number and a failed read behave as before", async () => {
  const requested: string[][] = [];
  const own = (args: string[]): unknown => { requested.push(args); return { merged: false, state: "open" }; };
  assert.equal(gardenPrState("craigoley", "remudero", OWN_PR, own), "open");
  assert.deepEqual(requested, [["api", OWN_PATH]]);
  const never = (): unknown => { throw new Error("must not be read"); };
  assert.equal(gardenPrState("craigoley", "remudero", "https://github.com/craigoley/remudero/issues/190", never), "unknown");
  assert.equal(gardenPrState("craigoley", "remudero", OPS_PR, () => { throw new Error("HTTP 502"); }), "unknown");
  // A URL that names no repository falls back to the owner and repo it is given.
  const bare: string[][] = [];
  gardenPrState("acme", "demo", "/pull/7", (args) => { bare.push(args); return { state: "open" }; });
  assert.deepEqual(bare, [["api", "repos/acme/demo/pulls/7"]]);
  assert.deepEqual(await gardenClosePr("craigoley", "remudero", "no number", "r", never), { closed: false, reason: "no PR number in the url" });
});
