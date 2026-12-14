import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import {
  ciFrictionGardenSpec, ciFrictionShadowJournalName, gitCiFrictionOwnerSearch, type CiFrictionGardenAction,
  type CiFrictionGardenSources, type CiFrictionGit,
} from "#src/lib/ci-friction-gardener.js";
import { ciFrictionShadowPass } from "#src/lib/garden-registry.js";
import { gardenUnitJournalPath, type GardenerDeps, type GardenPlan } from "#src/lib/gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SUITES = ["a", "b", "c"];

/** W1-T16902: the one per-file read the journal exists to spare — a full-history walk naming a single test file. */
const perFileWalk = (args: readonly string[]): string | undefined =>
  args[0] === "log" && args[1] === "--diff-filter=A" && args[2] === "--format=%s" ? args.at(-1) : undefined;

function rounds(now: string): LedgerRecord[] {
  return SUITES.flatMap((name, index) => [
    { step: "sweep.disposed", run_id: "daemon-1", pr_number: index + 1, head_sha: name, ts: now },
    { step: "fix.dispatch", run_id: "daemon-1", round: "journal", mode: "ci-log", head_sha: name, elapsed_ms: 600_000, ts: now,
      ci_failures: [{ check: "ci-shard (1/8)", signature: `test/${name}.test.ts` }] },
  ]);
}

function addSuites(git: (...args: string[]) => string, dir: string): void {
  mkdirSync(join(dir, "test"), { recursive: true });
  for (const name of SUITES) {
    writeFileSync(join(dir, "test", `${name}.test.ts`), "");
    git("add", ".");
    git("commit", "-qm", `test(garden): add suite ${name} (#${name.charCodeAt(0) - 96})`);
  }
}

test("W1-T16902: the filing step reads each test's adding pull request from the unit journal the inventory wrote", async (t: TestContext) => {
  const repo = gitRepo({ scope: t, kind: "ci-friction-journal" });
  addSuites(repo.git, repo.dir);
  const stateDir = ownedFixtureDir(t, "ci-friction-journal-state").dir;
  const now = Date.parse("2026-12-14T12:20:00Z");
  const walked: string[] = [];
  const deps: GardenerDeps = {
    stateDir, repoRoot: repo.dir, clock: clockFromMillisFn(() => now), seed: 1,
    log: () => {},
    escalate: () => "https://github.com/acme/remudero/issues/1",
    openWorkspace: () => { throw new Error("no filing in this fixture"); },
  };
  const spec = ciFrictionGardenSpec(deps, {
    ledgerRecords: () => rounds(new Date(now).toISOString()),
    planState: () => ({ tasks: [] }),
    ownerSearch: gitCiFrictionOwnerSearch((args) => {
      const file = perFileWalk(args);
      if (file) walked.push(file);
      return repo.git(...args);
    }, "HEAD"),
    mintTaskId: () => "W1-T9001",
    draftShard: () => { throw new Error("drafted after the own-red read"); },
    awaitReleases: true,
  } satisfies CiFrictionGardenSources);
  await spec.inventoryAsync!();
  assert.deepEqual(walked.splice(0), ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"], "the inventory computes each unit once");

  const action = {
    price: { cause: { kind: "check", name: "test:test/a.test.ts" }, minutes: 10, rounds: 1, prs: 1 },
    origin: "ci-friction:check:test:test/a.test.ts", rung: 1,
    decision: { kind: "draft", owner: { files: ["src/owner.ts"], why: ["src/owner.ts: fixture owner"] } },
  } as unknown as CiFrictionGardenAction;
  const plan = { actions: [action] } as unknown as GardenPlan<string, CiFrictionGardenAction>;
  const ws = { root: repo.dir, branch: "ci-friction-journal" } as unknown as Parameters<typeof spec.apply>[0];
  await assert.rejects(async () => spec.apply(ws, plan as never, undefined as never, ["W1-T9001"]), /drafted after the own-red read/);
  assert.deepEqual(walked, [], "the filing step walks no test file's history the journal already holds");
});

test("W1-T16902: a managed target's shadow pass reuses its own journal after main moves", async (t: TestContext) => {
  const root = ownedFixtureDir(t, "ci-friction-shadow-journal").dir;
  const { clone } = originWithClone(join(root, "consumer"), { scope: t, seed: { "src/owner.ts": "export {};\n" } });
  addSuites(clone.git, clone.dir);
  clone.git("push", "-q", "origin", "main");
  clone.git("fetch", "-q", "origin");
  const stateDir = join(root, "state");
  writeLedger(rounds(new Date().toISOString()), { dir: stateDir });
  const walked: string[] = [];
  const git: CiFrictionGit = (args) => {
    const file = perFileWalk(args);
    if (file) walked.push(file);
    return execFileSync("git", ["-C", clone.dir, ...args], { encoding: "utf8" });
  };
  const events: string[] = [];
  const pass = ciFrictionShadowPass(stateDir, clone.dir, "acme/consumer", (step) => { events.push(step); }, git);
  await pass();
  assert.deepEqual(events, ["ci-friction.scorecard"]);
  assert.deepEqual(walked.splice(0), ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]);
  assert.equal(existsSync(gardenUnitJournalPath(stateDir, ciFrictionShadowJournalName("acme/consumer"))), true);

  // An unrelated merge moves origin/main, so the pass is due again; no commit since added a test file.
  writeFileSync(join(clone.dir, "src", "other.ts"), "export {};\n");
  clone.git("add", ".");
  clone.git("commit", "-qm", "feat: unrelated (#40)");
  clone.git("push", "-q", "origin", "main");
  clone.git("fetch", "-q", "origin");
  assert.equal(pass.due(), true);
  await pass();
  assert.deepEqual(events, ["ci-friction.scorecard", "ci-friction.scorecard"]);
  assert.deepEqual(walked, [], "the second pass answers every test from the journal");
});

test("W1-T16902: a shadow pass for another repository never reads this repository's units", async (t: TestContext) => {
  const root = ownedFixtureDir(t, "ci-friction-shadow-separate").dir;
  const { clone } = originWithClone(join(root, "consumer"), { scope: t, seed: { "src/owner.ts": "export {};\n" } });
  addSuites(clone.git, clone.dir);
  clone.git("push", "-q", "origin", "main");
  clone.git("fetch", "-q", "origin");
  const stateDir = join(root, "state");
  writeLedger(rounds(new Date().toISOString()), { dir: stateDir });
  const walked: string[] = [];
  const git: CiFrictionGit = (args) => {
    const file = perFileWalk(args);
    if (file) walked.push(file);
    return execFileSync("git", ["-C", clone.dir, ...args], { encoding: "utf8" });
  };
  await ciFrictionShadowPass(stateDir, clone.dir, "acme/consumer", () => {}, git)();
  assert.equal(walked.splice(0).length, 3);
  await ciFrictionShadowPass(stateDir, clone.dir, "acme/other", () => {}, git)();
  assert.deepEqual(walked, ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"], "a second repository computes its own units");
  assert.notEqual(ciFrictionShadowJournalName("acme/consumer"), ciFrictionShadowJournalName("acme/other"));
  // Names whose readable slugs fold together still keep separate journals; GitHub's names ignore case.
  assert.notEqual(ciFrictionShadowJournalName("acme-tools/app"), ciFrictionShadowJournalName("acme/tools-app"));
  assert.notEqual(ciFrictionShadowJournalName("acme/app.web"), ciFrictionShadowJournalName("acme/app-web"));
  assert.equal(ciFrictionShadowJournalName("Acme/Consumer"), ciFrictionShadowJournalName("acme/consumer"));
});
