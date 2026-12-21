import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import { ciFrictionGardenLogPath } from "#src/lib/ci-friction-gardener.js";
import { PER_TARGET_GARDEN_NAMES, registeredGardenEnabled, registeredGardenTargetArgs } from "#src/lib/garden-registry.js";
import { gardenStatePath } from "#src/lib/gardener.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildRegisteredGarden, gardenTargetContext, parseGardenRunArgs, type GardenBuildContext } from "#test/helpers/run-task-test.js";

const name = "ci-friction";
const self = { owner: "acme", repo: "remudero", isSelf: true };
const target = { owner: "acme", repo: "consumer", isSelf: false };
const failingTest = "test/consumer.test.ts";
const changedFile = "src/owner.ts";

test("W1-T13689 criterion 1: managed ci-friction is enabled and receives the target argv", () => {
  assert.ok(PER_TARGET_GARDEN_NAMES.includes(name));
  assert.equal(registeredGardenEnabled(name, false), true);
  assert.deepEqual(registeredGardenTargetArgs(name, { ...target, planPath: "plan/tasks.yaml" }),
    ["--repo", "acme/consumer", "--plan", resolve("plan/tasks.yaml")]);
  assert.deepEqual(registeredGardenTargetArgs(name, self), []);
});

function opened(repo: string, pr: number, ts: string) {
  return { step: "pr.opened", run_id: `run-${pr}`, pr_url: `https://github.com/acme/${repo}/pull/${pr}`, ts };
}

function testFailure(pr: number, ts: string) {
  return { step: "fix.dispatch", run_id: `run-${pr}`, mode: "ci-log", round: 1, ts, elapsed_ms: 9 * 60_000,
    ci_failures: [{ check: "ci", signature: failingTest }] };
}

test("W1-T13689 criterion 2: the managed pass prices its own ledger and checkout in shadow without filing", async (t) => {
  const root = ownedFixtureDir(t, "ci-friction-managed").dir;
  const selfCheckout = gitRepo({ scope: t });
  const checkout = join(root, "repos", target.repo);
  mkdirSync(dirname(checkout), { recursive: true });
  const { origin, clone } = originWithClone(checkout, { scope: t, seed: { [changedFile]: "export {};\n" } });
  mkdirSync(join(checkout, "test"));
  // The fixture's specifier is built from variables, so this file's own text carries no location-relative import.
  writeFileSync(join(checkout, failingTest), `import ${JSON.stringify(`${".."}/${changedFile.replace(/\.ts$/, ".js")}`)};\n`);
  clone.git("add", failingTest);
  clone.git("commit", "-qm", "test: add consumer test (#11)");
  clone.git("push", "-q", "origin", "main");
  clone.git("reset", "--hard", "HEAD^");

  const now = new Date();
  t.mock.method(Date, "now", () => now.getTime());
  const at = new Date(now.getTime() - 180_000).toISOString();
  writeLedger([opened(self.repo, 99, at), testFailure(99, at)], { dir: join(selfCheckout.dir, "state"), rotations: [{ at, rows: [] }] });
  const stateDir = join(root, "state");
  const ledger = writeLedger([opened(target.repo, 11, at), testFailure(11, at), opened(target.repo, 12, at), testFailure(12, at),
    { step: "fix.base_refreshed", run_id: "run-12", matching_base_files: [changedFile], ts: now.toISOString() },
  ], { dir: stateDir });
  const events: Array<Record<string, unknown>> = [];
  const parsed = parseGardenRunArgs(["run", name, ...registeredGardenTargetArgs(name, target)]);
  assert.ok(!("error" in parsed));
  const scope = gardenTargetContext(name, parsed.repoFlag, self, root, parsed.planFlag);
  assert.equal(scope.targetRoot, checkout);
  const config = { root, claudeBin: "/bin/true" };
  const ctx: GardenBuildContext = { config, repoRoot: selfCheckout.dir, ...self, ...scope,
    log: (step, fields) => { const row = { step, ...fields }; events.push(row); ledger.append([row]); },
    raiseDuplicate: () => assert.fail("shadow escalated a cause"),
  };
  const refs = origin.git("show-ref");
  const pass = await buildRegisteredGarden(name, ctx);
  assert.equal(await pass.due?.(), true);
  await pass();
  assert.deepEqual(events, [{ step: "ci-friction.scorecard", repository: "acme/consumer", mode: "shadow", causes: 2, total_minutes: 12,
    priced: [
      { cause: { kind: "check", name: `test:${failingTest}` }, minutes: 9, rounds: 1, prs: 1 },
      { cause: { kind: "main_merge", name: changedFile }, minutes: 3, rounds: 1, prs: 1 },
    ] }]);
  assert.match(readFileSync(ledger.path, "utf8"), /"step":"ci-friction\.scorecard","repository":"acme\/consumer"/);
  assert.equal(existsSync(join(root, "worktrees")), false);
  assert.equal(existsSync(gardenStatePath(stateDir, name)), false);
  assert.equal(origin.git("show-ref"), refs);
  assert.equal(await pass.due?.(), false);
  await pass();
  assert.equal(events.length, 1);
});

test("a managed ci-friction pass retries after its unreadable ledger is repaired", async (t) => {
  const root = ownedFixtureDir(t, "ci-friction-unreadable").dir;
  const repoRoot = gitRepo({ scope: t }).dir;
  const stateDir = join(root, "state");
  const at = new Date().toISOString();
  mkdirSync(join(stateDir, "ledger.ndjson"), { recursive: true });
  const events: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const pass = await buildRegisteredGarden(name, {
    config: { root, claudeBin: "/bin/true" }, repoRoot, ...target, targetRoot: repoRoot,
    log: (step, fields = {}) => { events.push({ step, fields }); }, raiseDuplicate: () => assert.fail("unexpected escalation"),
  });
  await pass();
  assert.deepEqual(events.map(({ step }) => step), ["ci-friction.gardener_failed"]);
  assert.equal(events[0]?.fields.repository, "acme/consumer");
  assert.match(String(events[0]?.fields.error), /unread ledger file/);
  assert.equal(await pass.due?.(), true);
  rmdirSync(join(stateDir, "ledger.ndjson"));
  writeLedger([], { dir: stateDir, rotations: [{ at, gz: true, rows: [] }] });
  await pass();
  assert.deepEqual(events[1], { step: "ci-friction.scorecard", fields: {
    repository: "acme/consumer", mode: "shadow", causes: 0, total_minutes: 0, priced: [],
  } });
});

test("W1-T13689 criterion 3: the self pass keeps its ledger, checkout and filing path", async (t) => {
  const root = ownedFixtureDir(t, "ci-friction-self").dir;
  const { clone } = originWithClone(join(root, "checkout"), { scope: t, seed: { [changedFile]: "export {};\n" } });
  const seedCycle = 2 ** 32; // Keep the garden's seed at 1 modulo 2^32 for a deterministic filing draw.
  const now = new Date(Math.floor(Date.now() / seedCycle) * seedCycle + 1);
  t.mock.method(Date, "now", () => now.getTime());
  const at = now.toISOString();
  const stateDir = join(root, "state");
  writeLedger([{ step: "fix.base_refreshed", run_id: "run-15", matching_base_files: [changedFile], ts: at }],
    { dir: stateDir, rotations: [{ at, gz: true, rows: [opened(self.repo, 15, new Date(now.getTime() - 300_000).toISOString())] }] });
  writeFileSync(join(stateDir, "ci-friction-hand-fixes.json"), JSON.stringify({
    state: "observed", repository: "acme/remudero", fixes: [], mainSha: clone.git("rev-parse", "HEAD"), asOf: at, cursor: at,
  }));
  writeFileSync(join(root, "worktrees"), "fixture refuses the filing checkout\n");
  const gh = ghShim([{ when: "actions/artifacts?name=pool-leak-findings", stdout: JSON.stringify({ artifacts: [] }) }]);
  const originalPath = process.env.PATH;
  process.env.PATH = `${gh.dir}:${originalPath}`;
  t.after(() => { process.env.PATH = originalPath; });
  const events = new Map<string, Record<string, unknown>>();
  const pass = await buildRegisteredGarden(name, {
    config: { root, claudeBin: "/bin/true" }, repoRoot: clone.dir, ...self,
    log: (step, fields = {}) => events.set(step, fields), raiseDuplicate: () => assert.fail("unexpected escalation"),
  });
  await pass();
  assert.ok([...events.values()].every((fields) => !Object.hasOwn(fields, "repository")));
  const scorecard = events.get("ci-friction.scorecard");
  assert.deepEqual(scorecard?.priced, [{ cause: { kind: "main_merge", name: changedFile }, minutes: 5, rounds: 1, prs: 1 }]);
  assert.deepEqual(scorecard?.hand_fixes, { state: "observed", count: 0 });
  assert.equal(gh.calls().length, 1, "W1-T17737: the self pass lists the leaks passed shards found");
  assert.deepEqual(scorecard?.next, { origin: `ci-friction:main_merge:${changedFile}`, rung: 1, decision: "draft" });
  assert.equal(scorecard?.actions, 1);
  assert.equal(events.get("ci-friction.garden_filing_failed")?.attempt, 1);
  assert.match(String(events.get("ci-friction.garden_filing_failed")?.reason), /worktrees/);
  assert.equal(existsSync(ciFrictionGardenLogPath(stateDir)), true);
});
