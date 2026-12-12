/**
 * W1-T13430: the ci-friction gardener reads the plan destination's catalog beside the public plan. A cause whose task
 * only the ops catalog holds is filed; a named destination whose catalog cannot be read drafts nothing that pass; a host
 * with no destination for tasks reads the public plan alone, as before.
 *
 * Real git repositories throughout: the public checkout fetches its own origin, and the destination checkout sits where
 * the host file puts it (`<config.root>/repos/<name>`, the sibling of the state directory), cloned from its own origin.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ciFrictionGardenSpec, ciFrictionOrigin, readCiFrictionPlanState, type CiFrictionGardenSources } from "#src/lib/ci-friction-gardener.js";
import type { OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { runGarden, type GardenerDeps } from "#src/lib/gardener.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const ANY_OWNER: OwnerSearch = { filesContaining: () => [{ file: "src/lib/owner.ts", hits: 1 }], fileExists: () => true };
/** The private repository's name. No row may carry it (the W1-T11768 rule). */
const PRIVATE_NAME = "secret-catalog";
const DESTINATION = { repository: `fixture/${PRIVATE_NAME}`, kinds: ["decision", "feedback", "task"] };

/** The costlier cause, filed only in the ops catalog; the cheaper one, filed nowhere. */
const OPS_FILED = ciFrictionOrigin({ kind: "check", name: "gate-ops-filed" });
const UNFILED = ciFrictionOrigin({ kind: "check", name: "gate-unfiled" });

function shard(id: string, origin: string, status = "queued"): string {
  return `- id: ${id}\n  title: "fixture remedy"\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: low\n` +
    `  status: ${status}\n  attempts: 0\n  origin: "${origin}"\n  files:\n    - src/lib/owner.ts\n` +
    `  acceptance:\n    - claim: "c"\n      proof: "unit test: t"\n`;
}

function commitShards(repo: GitRepo, shards: Record<string, string>, message: string): void {
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  for (const [name, text] of Object.entries(shards)) writeFileSync(join(repo.dir, "plan", "tasks.d", name), text);
  repo.git("add", "plan");
  repo.git("commit", "-qm", message);
}

interface Fixture {
  deps: GardenerDeps;
  sources: CiFrictionGardenSources;
  rows: Array<{ step: string; fields: Record<string, unknown> }>;
  minted: string[];
  landed: string[];
  opsAuthor: GitRepo;
  opsCheckout: string;
  inventory: () => ReturnType<ReturnType<typeof ciFrictionGardenSpec>["inventory"]>;
  pass: () => ReturnType<typeof runGarden>;
}

/** A host: a public checkout, a state directory, and (when `clone`) a destination checkout of the ops catalog. */
function host(t: TestContext, opts: { publicShards?: Record<string, string>; opsShards: Record<string, string>; clone?: boolean; hostFile?: unknown }): Fixture {
  const root = ownedFixtureDir(t, "ci-friction-host-root").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const pub = gitRepo({ scope: t, kind: "ci-friction-public" });
  if (opts.publicShards) commitShards(pub, opts.publicShards, "chore(plan): public remedies");
  pub.addRemote("origin", pub.dir);
  const opsAuthor = gitRepo({ scope: t, kind: "ci-friction-catalog-origin" });
  // An ops filing commit carries its task's trailer (hand filings on ops main do): it files the task, it builds nothing.
  commitShards(opsAuthor, opts.opsShards, "chore(plan): file ops remedies\n\nRemudero-Task: W1-T8001");
  const opsCheckout = join(root, "repos", PRIVATE_NAME);
  if (opts.clone !== false) {
    mkdirSync(join(root, "repos"), { recursive: true });
    opsAuthor.git("clone", "--quiet", opsAuthor.dir, opsCheckout);
  }
  if (opts.hostFile !== undefined) {
    writeFileSync(join(stateDir, "plan-destination.json"), typeof opts.hostFile === "string" ? opts.hostFile : JSON.stringify(opts.hostFile));
  }
  const rows: Fixture["rows"] = [];
  const minted: string[] = [];
  const landed: string[] = [];
  const deps: GardenerDeps = {
    stateDir,
    repoRoot: pub.dir,
    openWorkspace: () => ({ root: pub.dir, branch: "ci-friction-garden-1", dispose: () => {},
      land: (o) => (landed.push(...o.paths.map((p) => readFileSync(join(pub.dir, p), "utf8"))), "https://github.com/acme/remudero/pull/7") }),
    log: (step, fields) => { rows.push({ step, fields: fields ?? {} }); },
    seed: 1,
  };
  const sources: CiFrictionGardenSources = {
    ledgerRecords: () => [],
    gateFireRates: () => ({
      status: "measured", prsScanned: 9, neverFired: [], alwaysFired: [],
      gates: [
        { gate: "gate-ops-filed", prs: 6, runs: 9, redRuns: 9, refusals: 9, repaired: 9, overridden: 0, minutes: 90, redMinutes: 90, redPrs: 6 },
        { gate: "gate-unfiled", prs: 3, runs: 3, redRuns: 3, refusals: 3, repaired: 3, overridden: 0, minutes: 30, redMinutes: 30, redPrs: 3 },
      ],
    }),
    planState: () => readCiFrictionPlanState(pub.dir),
    ownerSearch: ANY_OWNER,
    mintTaskId: () => { const id = `W1-T95${String(minted.length + 1).padStart(2, "0")}`; minted.push(id); return id; },
  };
  const spec = ciFrictionGardenSpec(deps, sources);
  return { deps, sources, rows, minted, landed, opsAuthor, opsCheckout, inventory: () => spec.inventory(), pass: () => runGarden(spec, deps) };
}

const destinationRows = (fx: Fixture) => fx.rows.filter((r) => r.step === "ci-friction.plan_destination");
const lineOf = (inv: ReturnType<Fixture["inventory"]>, origin: string) => inv.ladder.find((l) => `ci-friction:${l.cause}` === origin);

test("W1-T13430 criterion 1: a cause whose task only the ops catalog holds reads as filed, is not drafted and reserves no id", (t) => {
  const fx = host(t, {
    // The public catalog holds W1-T8002 too: the public record is kept, and the duplicate is named, not filed.
    publicShards: { "W1-T8002-dup.yaml": shard("W1-T8002", ciFrictionOrigin({ kind: "check", name: "gate-elsewhere" }), "blocked") },
    opsShards: { "W1-T8001-ops.yaml": shard("W1-T8001", OPS_FILED), "W1-T8002-dup.yaml": shard("W1-T8002", UNFILED) },
    hostFile: DESTINATION,
  });
  const inv = fx.inventory();
  assert.equal(inv.priced.length, 2, "both causes are priced, so the ladder below compares something");
  const filed = lineOf(inv, OPS_FILED);
  assert.deepEqual([filed?.state, filed?.task], ["in_progress", "W1-T8001"],
    "the ladder line names the ops catalog's task, still open: its filing commit's trailer is not a build");
  // The public W1-T8002 names another cause, so the ops copy of that id did not file UNFILED: it is still drafted.
  assert.equal(inv.next?.origin, UNFILED);
  assert.equal(lineOf(inv, UNFILED)?.state, "draft");
  const read = destinationRows(fx);
  assert.equal(read.length, 1);
  assert.deepEqual(read[0]!.fields, { outcome: "read", tasks: 1, duplicates: ["W1-T8002"] });

  const pass = fx.pass();
  assert.equal(pass.plan?.actions[0]?.target, UNFILED);
  assert.deepEqual(fx.minted, ["W1-T9501"], "one id, reserved for the unfiled cause alone");
  assert.equal(fx.landed.length, 1);
  assert.ok(fx.landed[0]!.includes(`origin: "${UNFILED}"`), fx.landed[0]);
  assert.ok(!fx.landed.some((text) => text.includes(OPS_FILED)), "no draft of the ops-filed cause");
  const scorecard = fx.rows.find((r) => r.step === "ci-friction.scorecard")!.fields;
  // Both ops-only and public tasks count; the ops task's build is not read from the ops history.
  assert.equal(scorecard.prevention_source_unavailable, 2);
  for (const r of fx.rows) assert.ok(!JSON.stringify(r).includes(PRIVATE_NAME), `${r.step} names the private repository`);

  // A failed fetch reads the last fetched main, as the public read does, and says so without quoting git's error.
  execGit(fx.opsCheckout, ["remote", "set-url", "origin", join(fx.opsCheckout, "missing-origin")]);
  fx.rows.length = 0;
  const stale = fx.inventory();
  assert.equal(lineOf(stale, OPS_FILED)?.task, "W1-T8001");
  assert.deepEqual(destinationRows(fx).map((r) => r.fields), [
    { outcome: "read", tasks: 1, duplicates: ["W1-T8002"], degraded: "fetch failed; read the last fetched origin/main" }]);
});

test("W1-T13430 criterion 2: a named destination whose catalog cannot be read writes one row, prices and reports, and drafts nothing", async (t) => {
  const cases: Array<{ name: string; reason: RegExp; setup: () => Fixture; repair: (fx: Fixture) => void }> = [
    { name: "no checkout", reason: /has no checkout on this host$/,
      setup: () => host(t, { opsShards: { "W1-T8001-ops.yaml": shard("W1-T8001", OPS_FILED) }, clone: false, hostFile: DESTINATION }),
      repair: (fx) => { mkdirSync(join(fx.opsCheckout, ".."), { recursive: true }); fx.opsAuthor.git("clone", "--quiet", fx.opsAuthor.dir, fx.opsCheckout); } },
    { name: "a failed read", reason: /could not be read at its fetched main$/,
      setup: () => {
        const fx = host(t, { opsShards: { "W1-T8001-ops.yaml": shard("W1-T8001", OPS_FILED) }, hostFile: DESTINATION });
        // The checkout is present, but its fetched main is gone and its origin is dead: no ref to read.
        execGit(fx.opsCheckout, ["remote", "set-url", "origin", join(fx.opsCheckout, "missing-origin")]);
        execGit(fx.opsCheckout, ["update-ref", "-d", "refs/remotes/origin/main"]);
        return fx;
      },
      repair: (fx) => { execGit(fx.opsCheckout, ["remote", "set-url", "origin", fx.opsAuthor.dir]); } },
    { name: "an unparseable shard set", reason: /^1 ci-friction shard\(s\) of the plan destination's catalog did not parse$/,
      setup: () => host(t, { opsShards: { "W1-T8001-ops.yaml": shard("W1-T8001", OPS_FILED),
        "W1-T8003-broken.yaml": `- id: W1-T8003\n  origin: "${UNFILED}"\n  files: [unterminated\n` }, hostFile: DESTINATION }),
      repair: (fx) => {
        fx.opsAuthor.git("rm", "-q", "plan/tasks.d/W1-T8003-broken.yaml");
        fx.opsAuthor.git("commit", "-qm", "chore(plan): drop the broken shard");
      } },
    { name: "an unreadable host file", reason: /plan-destination\.json: not valid JSON$/,
      setup: () => host(t, { opsShards: { "W1-T8001-ops.yaml": shard("W1-T8001", OPS_FILED) }, hostFile: "{ not json" }),
      repair: (fx) => { writeFileSync(join(fx.deps.stateDir, "plan-destination.json"), JSON.stringify(DESTINATION)); } },
  ];
  for (const c of cases) {
    await t.test(c.name, () => {
      const fx = c.setup();
      const pass = fx.pass();
      assert.equal(pass.ran, true, c.name);
      assert.deepEqual(fx.minted, [], `${c.name}: no id is reserved`);
      assert.deepEqual(fx.landed, [], `${c.name}: no draft lands`);
      assert.equal(pass.plan?.actions.length ?? 0, 0, `${c.name}: no action`);
      const outcome = destinationRows(fx);
      assert.equal(outcome.length, 1, `${c.name}: one row names the outcome`);
      assert.equal(outcome[0]!.fields.outcome, "unreadable");
      assert.match(String(outcome[0]!.fields.reason), c.reason);
      // Priced and reported as today: the scorecard row carries both causes and the ladder.
      const scorecard = fx.rows.find((r) => r.step === "ci-friction.scorecard")?.fields;
      assert.equal(scorecard?.causes, 2, `${c.name}: both causes priced`);
      assert.equal((scorecard?.ladder as unknown[] | undefined)?.length, 2, `${c.name}: the ladder is reported`);
      assert.equal(scorecard?.next, null);
      for (const r of fx.rows) assert.ok(!JSON.stringify(r).includes(PRIVATE_NAME), `${c.name}: ${r.step} names the private repository`);

      // The next pass reads again: nothing of the failed read is kept.
      c.repair(fx);
      fx.rows.length = 0;
      const again = fx.inventory();
      assert.deepEqual(destinationRows(fx).map((r) => r.fields.outcome), ["read"], c.name);
      assert.equal(lineOf(again, OPS_FILED)?.task, "W1-T8001", c.name);
      assert.equal(again.next?.origin, UNFILED, c.name);
    });
  }
});

test("W1-T13430 criterion 3: with no plan destination for tasks the gardener reads only the public plan and drafts as today", (t) => {
  for (const hostFile of [undefined, { repository: DESTINATION.repository, kinds: ["decision", "feedback"] }]) {
    // A destination checkout that WOULD hold the costlier cause sits where the host file would put it.
    const fx = host(t, { opsShards: { "W1-T8001-ops.yaml": shard("W1-T8001", OPS_FILED) }, hostFile });
    const before = execGit(fx.opsCheckout, ["rev-parse", "refs/remotes/origin/main"]);
    fx.opsAuthor.git("commit", "--allow-empty", "-qm", "ops main moves on");
    const inv = fx.inventory();
    assert.equal(inv.priced.length, 2);
    assert.equal(inv.next?.origin, OPS_FILED, "the costliest cause no public task holds is drafted, as on origin/main");
    assert.deepEqual(inv.ladder.map((l) => [l.cause, l.state, l.task]), [
      [OPS_FILED.slice("ci-friction:".length), "draft", undefined], [UNFILED.slice("ci-friction:".length), "draft", undefined]]);
    assert.deepEqual(destinationRows(fx), [], "no destination row");
    assert.equal(execGit(fx.opsCheckout, ["rev-parse", "refs/remotes/origin/main"]), before, "the destination checkout was not fetched");
    const steps = fx.rows.map((r) => r.step);
    assert.deepEqual(steps.filter((s) => !s.startsWith("ci-friction.stage")), [], "no other row than the stage timings");

    const pass = fx.pass();
    assert.equal(pass.plan?.actions[0]?.target, OPS_FILED);
    assert.deepEqual(fx.minted, ["W1-T9501"]);
    assert.ok(fx.landed[0]?.includes(`origin: "${OPS_FILED}"`));
  }
});

/** Plain git in an existing checkout; none of these calls commits, so no identity is needed. */
function execGit(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}
