/**
 * The ci-friction gardener's filing PRs must pass the lint-plan job they open against. #10428 let a
 * check resolve to the workflow job that declares it, so #10434 and #10446 filed shards owned by
 * `.github/workflows/ci.yml` — and both went red on lint-plan's machine-filing admission, because the
 * gardener's own pre-landing lint never ran that check. These tests run the gardener's real ladder and
 * emitter, then lint the shard it wrote with the repo's plan linter exactly as lint-plan --base does.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { runGarden, type GardenCheckout, type GardenerDeps } from "#src/lib/gardener.js";
import { ciFrictionGardenSpec, ciFrictionShardStem, type CiFrictionGardenSources } from "#src/lib/ci-friction-gardener.js";
import type { OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { lintTask } from "#src/lib/task-linter.js";
import { gitRepo } from "#test/helpers/git-repo.js";

function fixture(kind: string, ownerFile: string, gate = "gate") {
  const repo = gitRepo({ kind });
  mkdirSync(join(repo.dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo.dir, ".github", "workflows", "ci.yml"), "name: ci\non: [pull_request]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/gate-check.mjs\n");
  mkdirSync(join(repo.dir, "scripts"), { recursive: true });
  writeFileSync(join(repo.dir, "scripts", "gate-check.mjs"), "export const gate = 1;\n");
  mkdirSync(join(repo.dir, "notes"), { recursive: true });
  writeFileSync(join(repo.dir, "notes", "friction.md"), "notes\n");
  repo.git("add", ".github/workflows/ci.yml", "notes/friction.md", "scripts/gate-check.mjs");
  repo.git("commit", "-q", "-m", "seed owners");
  const stateDir = join(repo.dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const landed: string[][] = [];
  const events: string[] = [];
  const rows: { step: string; extra?: Record<string, unknown> }[] = [];
  const land: GardenCheckout["land"] = (opts) => (landed.push(opts.paths), "https://github.com/acme/remudero/pull/1");
  const deps: GardenerDeps = {
    stateDir,
    repoRoot: repo.dir,
    openWorkspace: () => ({ root: repo.dir, branch: "ci-friction-garden-1", land, dispose: () => {} }),
    log: (step, extra) => { events.push(step); rows.push({ step, extra }); },
    seed: 1,
  };
  // No source file names the cause; only the workflow search resolves it — the #10446 shape.
  const ownerSearch: OwnerSearch = {
    filesContaining: () => [],
    fileExists: (file) => existsSync(join(repo.dir, file)),
    readSource: (file) => readFileSync(join(repo.dir, file), "utf8"),
    workflowOwner: () => ({ files: [ownerFile], why: [`${ownerFile}: declares job gate for ${gate}`] }),
  };
  const sources: CiFrictionGardenSources = {
    ledgerRecords: () => [],
    gateFireRates: () => ({
      status: "measured", prsScanned: 9, neverFired: [], alwaysFired: [],
      gates: [{ gate, prs: 9, runs: 12, redRuns: 12, refusals: 12, repaired: 12, overridden: 0, minutes: 300, redMinutes: 300, redPrs: 9 }],
    }),
    planState: () => ({ tasks: [] }),
    ownerSearch,
    mintTaskId: () => "W1-T99990",
  };
  return { repo, landed, events, rows, pass: () => runGarden(ciFrictionGardenSpec(deps, sources), deps) };
}

test("a workflow-owned ci-friction draft files a shard lint-plan's machine-filing admission passes", () => {
  const fx = fixture("ci-friction-workflow-draft", ".github/workflows/ci.yml");
  const pass = fx.pass();
  assert.equal(pass.prUrl, "https://github.com/acme/remudero/pull/1", `the draft landed (events: ${fx.events.join(", ")})`);
  assert.equal(fx.landed.length, 1);
  const [path] = fx.landed[0]!;
  const plan = loadPlanFromYaml(readFileSync(join(fx.repo.dir, path!), "utf8"), path!);
  const task = plan.tasks[0]!;
  assert.equal(task.files?.[0], "scripts/gate-check.mjs", "the shard names the script the owning workflow's job runs, never the workflow");
  assert.deepEqual(task.files?.filter((file) => file.startsWith(".github/workflows/")), []);
  const lint = lintTask(task, {
    duplicateSlug: ciFrictionShardStem(task.origin!.slice("ci-friction:".length)),
    machineFilingAdmission: { plan, releasedIds: new Set(), pathExists: (p) => existsSync(join(fx.repo.dir, p)) },
  });
  assert.deepEqual(lint.violations.filter((v) => v.severity === "block").map((v) => `${v.check}: ${v.message}`), []);
});

test("the ci-friction gardener refuses to land a draft machine-filing admission would refuse", () => {
  const fx = fixture("ci-friction-unadmissible-draft", "notes/friction.md");
  const pass = fx.pass();
  assert.equal(pass.prUrl, undefined, "no PR opens for a shard lint-plan would turn red");
  assert.deepEqual(fx.landed, []);
  assert.ok(fx.events.includes("ci-friction.garden_filing_failed"), `the refusal is a recorded filing failure (events: ${fx.events.join(", ")})`);
});

function admittedNewDraft(gate: string) {
  const fx = fixture("ci-friction-rule-word-draft", ".github/workflows/ci.yml", gate);
  assert.equal(fx.pass().prUrl, "https://github.com/acme/remudero/pull/1");
  const path = fx.landed[0]![0]!;
  const plan = loadPlanFromYaml(readFileSync(join(fx.repo.dir, path), "utf8"), path);
  const task = plan.tasks[0]!;
  const exists = (p: string) => existsSync(join(fx.repo.dir, p));
  const lint = lintTask(task, {
    duplicateSlug: path.split("/").at(-1)!.replace(/^W1-T\d+-/, "").replace(/\.yaml$/, ""),
    riskTransition: { baseTask: undefined }, pathExistsAtBase: exists,
    machineFilingAdmission: { plan, releasedIds: new Set(), pathExists: exists, pathExistsAtBase: exists },
  });
  assert.deepEqual(lint.violations.filter(v => v.severity === "block"), [], "the complete changed-shard lint admits the real filing");
  assert.equal(task.origin, `ci-friction:check:${gate}`, "the cause identity survives the filename change");
  return task;
}

test("the ci-friction coverage refusal files without inventing a CI rule suite", () => {
  admittedNewDraft("ci-log:coverage-ratchet:diff-coverage-blocked-this-diff-adds-source-line-s-with-zero");
});

test("ci-friction census and baseline causes retain separate admitted regression identities", () => {
  const census = admittedNewDraft("a-census-refusal");
  const baseline = admittedNewDraft("a-baseline-refusal");
  assert.notEqual(census.files?.[1], baseline.files?.[1]);
});

test("W1-T15049 criterion 1: a ci-friction draft's pull request url is defined once the remedy opens its pull request", () => {
  // The October failure (PR #14152, `pass.prUrl` undefined) does not reproduce: each cause shape below lands one PR.
  for (const [kind, owner, gate] of [
    ["ci-friction-t15049-workflow", ".github/workflows/ci.yml", "gate"],
    ["ci-friction-t15049-coverage", ".github/workflows/ci.yml", "ci-log:coverage-ratchet:diff-coverage-blocked-this-diff-adds-source-line-s-with-zero"],
  ] as const) {
    const fx = fixture(kind, owner, gate);
    const pass = fx.pass();
    assert.equal(pass.prUrl, "https://github.com/acme/remudero/pull/1", `${kind}: the remedy's PR url is defined (events: ${fx.events.join(", ")})`);
    assert.equal(fx.landed.length, 1, `${kind}: the remedy opened exactly one PR`);
    assert.deepEqual(fx.events.filter((e) => e.endsWith(".garden_filing_failed") || e.endsWith(".landing_refused")), [], `${kind}: no refusal row`);
    const scorecard = fx.rows.find((r) => r.step === "ci-friction.scorecard");
    assert.equal(scorecard?.extra?.pr_url, pass.prUrl, `${kind}: the scorecard row records the same url`);
  }
});

test("W1-T15049 criterion 2: the ci-friction remedy names where an undefined pull request url originates or reports it does not reproduce", () => {
  // Origin: `runGarden` leaves `prUrl` unset only when no landing returned one. For this fixture that is the
  // ci-friction spec's `apply` (src/lib/ci-friction-gardener.ts), which runs `machineShardFilingRefusal` over the
  // drafted shard and throws "drafted record failed machine-filing admission" before any file is written, so
  // `ws.land` is never called. `runGarden` records `garden_filing_failed` with that reason and returns no url.
  const refused = fixture("ci-friction-t15049-origin", "notes/friction.md");
  const unset = refused.pass();
  assert.equal(unset.prUrl, undefined);
  assert.deepEqual(refused.landed, [], "ws.land never ran, so no PR url could be returned");
  const failed = refused.rows.find((r) => r.step === "ci-friction.garden_filing_failed");
  assert.match(String(failed?.extra?.reason), /ci-friction gardener: drafted record failed machine-filing admission/);
  assert.equal(failed?.extra?.refusal, undefined, "the throw is the spec's own apply, not the runner's landing guard");
  // Does not reproduce: the same fixture with an admissible owner defines the url, with no filing failure.
  const admitted = fixture("ci-friction-t15049-admitted", ".github/workflows/ci.yml");
  const defined = admitted.pass();
  assert.equal(defined.prUrl, "https://github.com/acme/remudero/pull/1", "the October undefined url does not reproduce at head");
  assert.equal(admitted.rows.some((r) => r.step === "ci-friction.garden_filing_failed"), false);
});
