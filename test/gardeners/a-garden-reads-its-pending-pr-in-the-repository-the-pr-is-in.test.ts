import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  gardenClosePr,
  gardenPrRepository,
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
const NEXT = "https://github.com/craigoley/remudero-ops/pull/191";
const BOT = { login: "remudero-fleet[bot]", type: "Bot" };
const INSTANCE = { owner: "craigoley", repo: "remudero" };

/** A reader that answers only the paths it is given and fails every other like a 404. */
function reader(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const fetch = (args: string[]): unknown => {
    asked.push(args[1]);
    if (!(args[1] in answers)) throw new Error(`gh: Not Found (HTTP 404) ${args[1]}`);
    return answers[args[1]];
  };
  return { fetch, asked };
}

test("gardenPrRepository names the repository a pull request url names and falls back for a url that names none", () => {
  assert.deepEqual(gardenPrRepository(OPS_PR, INSTANCE), { owner: "craigoley", repo: "remudero-ops" });
  assert.deepEqual(gardenPrRepository("https://ghe.example/pull/7", INSTANCE), INSTANCE);
  assert.deepEqual(gardenPrRepository("https://github.com/craigoley/remudero-ops/pulls", INSTANCE), INSTANCE);
});

test("gardenPrRepository keeps the slug gardenPrState reads for every url shape", async () => {
  const cases = [
    [OPS_PR, { owner: "craigoley", repo: "remudero-ops" }, "190"],
    ["https://github.com/pull/123/pull/0456/files?x=1", { owner: "pull", repo: "123" }, "0456"],
    ["https://github.com/Other/Repo/pull/7suffix", { owner: "Other", repo: "Repo" }, "7"],
    ["https://GitHub.com/Other/Repo/pull/7", INSTANCE, "7"],
    ["https://ghe.example/Other/Repo/pull/7", INSTANCE, "7"],
    ["/pull/7", INSTANCE, "7"],
    ["https://github.com/Other/Repo/pulls", INSTANCE, undefined],
  ] as const;

  for (const [url, expected, number] of cases) {
    assert.deepEqual(gardenPrRepository(url, INSTANCE), expected, url);
    const path = `repos/${expected.owner}/${expected.repo}/pulls/${number}`;
    const state = reader({ [path]: { state: "closed" } });
    assert.equal(gardenPrState(INSTANCE.owner, INSTANCE.repo, url, state.fetch), number === undefined ? "unknown" : "closed", url);
    assert.deepEqual(state.asked, number === undefined ? [] : [path], url);
    const close = reader({ [path]: { state: "closed" } });
    await gardenClosePr(INSTANCE.owner, INSTANCE.repo, url, "released", close.fetch, async () => assert.fail("a closed PR cannot be closed again"));
    assert.deepEqual(close.asked, number === undefined ? [] : [path], url);
  }
});

test("gardenPrRepository keeps an own-repository pull request on the instance repository", () => {
  assert.deepEqual(gardenPrRepository(OWN_PR, INSTANCE), INSTANCE);
});

test("W1-T16238 criterion 1: a pending ops PR is read in the ops repository", () => {
  const ops = reader({ "repos/craigoley/remudero-ops/pulls/190": { state: "closed", merged: true } });
  assert.equal(gardenPrState("craigoley", "remudero", OPS_PR, ops.fetch), "merged");
  assert.deepEqual(ops.asked, ["repos/craigoley/remudero-ops/pulls/190"]);
  // The instance repository's PR of that number is an issue there: the 404 is unknown, never a guess.
  const own = reader({});
  assert.equal(gardenPrState("craigoley", "remudero-ops", "https://github.com/craigoley/remudero/pull/190", own.fetch), "unknown");
  assert.deepEqual(own.asked, ["repos/craigoley/remudero/pulls/190"]);
});

test("W1-T16238 criterion 2: a garden pending on a merged ops PR is credited and acts again", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-ops-pr-`));
  try {
    const path = gardenStatePath(dir, "ops-read");
    const classes = { refresh: { alpha: 100, beta: 1 } };
    writeFileSync(path, JSON.stringify({ classes, pending: { prUrl: OPS_PR, actionClass: "refresh", baseline: { trials: 0, successes: 0 } },
      pendingRecordedAt: new Date(AT).toISOString(), lastCheap: "stable", lastPass: { fingerprint: "stable" } }));
    let version = "stable";
    let landed = 0;
    const action: GardenAction<"refresh"> = { class: "refresh", target: "sample", reason: "newer recorded inputs" };
    const spec: GardenSpec<"refresh", null, GardenAction<"refresh">, GardenCheckout> = {
      name: "ops-read", classes: ["refresh"], decision: ["refresh"],
      cheapFingerprint: () => version, inventory: () => null, fingerprint: () => version,
      candidates: () => [action], scorecard: () => ({}),
      apply: () => ({ paths: ["test/fixtures/ops-read/sample.ndjson"], title: "chore(test): refresh recorded inputs", body: "refresh" }),
    };
    const ops = reader({ "repos/craigoley/remudero-ops/pulls/190": { state: "closed", merged: true } });
    const deps = () => ({
      stateDir: dir, repoRoot: dir, clock: fixedClock(AT + 60_000), seed: 1,
      prState: (url: string) => gardenPrState("craigoley", "remudero", url, ops.fetch),
      openWorkspace: (): GardenCheckout => ({ root: dir, land: () => { landed++; return NEXT; }, dispose: () => {} }),
      log: () => {},
    });
    runGarden(spec, deps());
    const credited = readGardenState(path, spec.classes);
    assert.equal(credited.pending, undefined, "the merged ops PR is judged");
    assert.equal(credited.pendingRecordedAt, undefined);
    assert.equal(credited.classes.refresh.alpha, 101, "and credited");
    assert.equal(landed, 0);
    version = "newer";
    assert.equal(runGarden(spec, deps()).prUrl, NEXT, "the pass after plans actions again");
    assert.equal(landed, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("W1-T16238 criterion 3: a garden close reads the PR it closes", async () => {
  const base = "repos/craigoley/remudero-ops";
  const ops = reader({
    [`${base}/pulls/190`]: { state: "open", merged: false, user: BOT },
    [`${base}/pulls/190/reviews?per_page=100`]: [{ user: BOT }],
    [`${base}/pulls/190/comments?per_page=100`]: [],
    [`${base}/issues/190/comments?per_page=100`]: [{ user: BOT }],
  });
  const runs: string[][] = [];
  assert.deepEqual(await gardenClosePr("craigoley", "remudero", OPS_PR, "released", ops.fetch, async (args) => { runs.push([...args]); }), { closed: true });
  assert.equal(ops.asked.length, 4);
  assert.ok(ops.asked.every((p) => p.startsWith(`${base}/`)), `every read is in the ops repository: ${ops.asked.join(", ")}`);
  assert.deepEqual(runs, [["pr", "close", OPS_PR, "--comment", "released"]]);
});

test("W1-T16238 criterion 4: an own-repository url, a url without a number and a failed read behave as before", async () => {
  const own = reader({ "repos/craigoley/remudero/pulls/190": { state: "open", merged: false } });
  assert.equal(gardenPrState("craigoley", "remudero", OWN_PR, own.fetch), "open");
  assert.deepEqual(own.asked, ["repos/craigoley/remudero/pulls/190"]);

  const none = reader({});
  assert.equal(gardenPrState("craigoley", "remudero", "https://github.com/craigoley/remudero-ops/pulls", none.fetch), "unknown");
  assert.deepEqual(none.asked, [], "no number: nothing is read");

  assert.equal(gardenPrState("craigoley", "remudero", OPS_PR, none.fetch), "unknown", "a failed read is unknown");

  // A url that names no repository falls back to the owner and repo it was given.
  const fallback = reader({ "repos/acme/demo/pulls/7": { state: "closed", merged: false } });
  assert.equal(gardenPrState("acme", "demo", "https://ghe.example/pull/7", fallback.fetch), "closed");
  assert.deepEqual(fallback.asked, ["repos/acme/demo/pulls/7"]);

  assert.deepEqual(await gardenClosePr("acme", "demo", "https://github.com/acme/demo/pulls", "r", none.fetch, async () => {}),
    { closed: false, reason: "no PR number in the url" });
});
