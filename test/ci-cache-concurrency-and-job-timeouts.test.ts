import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";

// ── R-50: cache npm, cancel superseded PR runs, bound every job with a timeout ─────────────
//
// docs/audits/recon-2026-09-05.md's R-50 measured (at f7ceb86): 17 workflow files, 34 jobs; a
// typical PR runs 32 jobs with 23 cold `npm ci` runs; all 16 `actions/setup-node` uses in
// ci.yml (24 across the whole fleet) carried no `cache:`; ci.yml had no `concurrency:` group,
// so a force-push mid-run cancelled nothing; 10 PR-firing jobs carried no `timeout-minutes`.
//
// This suite reads the real workflow files on disk — never a copy-pasted fixture — so a later
// edit to any of them is what these assertions actually read. Scoped to the fleet-wide
// invariants this task adds; test/workflow-job-timeouts.test.ts already owns ci.yml's own
// heavy/light timeout BAND (a narrower, pre-existing concern) and is unchanged by this file.
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const WORKFLOWS_DIR = join(REPO_ROOT, ".github", "workflows");
const CI_YAML_PATH = join(WORKFLOWS_DIR, "ci.yml");
const CI_GATE_YAML_PATH = join(WORKFLOWS_DIR, "ci-gate.yml");

type WorkflowStep = {
  uses?: string; with?: Record<string, unknown>; id?: string; if?: string; run?: string;
  env?: Record<string, unknown>;
};
type WorkflowJob = {
  "timeout-minutes"?: number;
  if?: string;
  outputs?: Record<string, string>;
  uses?: string; // a job whose body IS a reusable-workflow call — no timeout-minutes is valid there
  steps?: WorkflowStep[];
};
type WorkflowDoc = {
  on?: Record<string, unknown>;
  concurrency?: { group?: string; "cancel-in-progress"?: unknown };
  jobs: Record<string, WorkflowJob>;
};

async function loadWorkflowFiles(): Promise<Array<{ file: string; doc: WorkflowDoc }>> {
  const names = (await readdir(WORKFLOWS_DIR)).filter((f) => f.endsWith(".yml"));
  assert.ok(names.length >= 15, `expected at least the 15+ workflow files on record, got ${names.length}`);
  const out: Array<{ file: string; doc: WorkflowDoc }> = [];
  for (const name of names) {
    const raw = await readFile(join(WORKFLOWS_DIR, name), "utf8");
    out.push({ file: name, doc: parseYaml(raw) as WorkflowDoc });
  }
  return out;
}

// W1-T16733: the coverage-ledger job installs nothing and collects no coverage, so ADR 0002's exact
// pin (which guards V8 coverage merging) is relaxed there to "a runner Node that satisfies engines".
// The check step must decide that with bash and jq alone, run no repository script, and gate setup-node.
const NODE_CHECK_GATE = "steps.node-check.outputs.satisfied != 'true'";

function assertNodeCheck(check: WorkflowStep | undefined, context: string): void {
  assert.equal(check?.id, "node-check", `${context} must check the runner's own Node first`);
  assert.equal(check?.uses, undefined);
  assert.equal(check?.if, undefined, `${context} must check the runner's Node on every event`);
  assert.equal(check?.env, undefined);
  const body = check?.run ?? "";
  assert.match(body, /^\s*set\s+-euo\s+pipefail\b/);
  assert.ok(body.includes("jq -r '.engines.node // empty' package.json"), `${context} must read engines.node`);
  assert.ok(body.includes("node --version"), `${context} must read the runner's own Node version`);
  assert.doesNotMatch(body, /scripts\/|\bsrc\/|\.m?[jt]s\b/, `${context} must run no repository script before setup`);
  assert.ok(body.includes('echo "satisfied=${satisfied}" >> "$GITHUB_OUTPUT"'),
    `${context} must publish its decision for setup-node's gate`);
}

function assertSetupCache(file: string, jobId: string, steps: WorkflowStep[], index: number): void {
  if (file === "ci.yml" && jobId === "coverage-ledger") {
    const context = "ci.yml: dependency-free coverage-ledger bootstrap";
    assert.doesNotMatch(steps.map(step => step.run ?? "").join("\n"),
      /\b(?:npm|npx|pnpm|yarn)\b|\bbun\s+(?:install|add|x)\b/,
      `${context} must not install dependencies anywhere in the job`);
    assert.equal(steps.length, 10, `${context} must retain ledger resolution, the refresh decision (W1-T17961) and the three floor admission steps`);
    assert.equal(index, 2, `${context} must set up Node immediately after the runner Node check`);
    const [checkout, check, setup, resolve, publish, finish] = steps;
    assertNodeCheck(check, context);
    assert.match(checkout?.uses ?? "", /^actions\/checkout@[a-f0-9]{40}$/i);
    assert.equal(checkout?.with?.["fetch-depth"], 2);
    assert.equal(checkout?.with?.["sparse-checkout-cone-mode"], false);
    assert.deepEqual(String(checkout?.with?.["sparse-checkout"]).split(/\s+/).filter(Boolean),
      [".nvmrc", "package.json", "package-lock.json", "test/setup/tmp-hygiene.ts",
        "scripts/", "src/lib/plan-scope.ts", "src/lib/rule-suites.ts"],
      `${context} must carry the floor policy inputs without installing dependencies`);
    assert.match(setup?.uses ?? "", /^actions\/setup-node@[a-f0-9]{40}$/i);
    assert.equal(setup?.with?.cache, undefined, `${context} must remain uncached without a lockfile`);
    assert.deepEqual(setup?.with, { "node-version-file": ".nvmrc" });
    assert.equal(setup?.if, NODE_CHECK_GATE,
      `${context} must set up the pinned Node whenever the runner's own Node does not satisfy engines`);
    assert.equal(resolve?.id, "resolve");
    assert.equal(resolve?.uses, undefined);
    assert.equal(resolve?.if, undefined);
    assert.deepEqual(resolve?.env, { GH_TOKEN: "${{ github.token }}" });
    const body = resolve?.run ?? "";
    assert.match(body, /^\s*set\s+-euo\s+pipefail\b/);
    assert.ok(body.includes('CHOICE_NAME="coverage-ledger-choice-${GITHUB_RUN_ID}"'),
      `${context} must bind the immutable choice to this run`);
    assert.ok(body.includes('if [ "${GITHUB_RUN_ATTEMPT:-1}" != "1" ]; then') && body.includes('[ "$MEASURED" = "0" ] || die'),
      `${context} must refuse a lost rerun choice once a shard has measured`);
    const runBodies = steps.filter(step => step !== check).map(step => step.run ?? "").join("\n")
      .replace(/\\\n\s*/g, " ");
    const nodeCommands = runBodies.split("\n")
      .map(line => line.trim()).filter(line => /\bnode\s/.test(line));
    assert.deepEqual([...runBodies.matchAll(/\bnode\s+(\S+)/g)].map(match => match[1]),
      ["scripts/diff-class.mjs", "scripts/test-tier-manifest.mjs", "scripts/test-tier-manifest.mjs",
        "scripts/refresh-short-run.mjs", "scripts/coverage-floor.mjs"],
      `${context} must run only the dependency-free classifier, ledger, refresh and floor CLIs`);
    assert.match(nodeCommands[0]!, /--coverage-class\b/);
    assert.match(nodeCommands[0]!, /--changed-files\s+ledger-changed-files\.txt\b/);
    for (const [command, verb, directory] of [
      [nodeCommands[1]!, "verify", "INCOMING"], [nodeCommands[2]!, "write", "PUBLISH"],
    ]) {
      assert.ok(command!.includes(`--${verb}-resolved-ledger`));
      for (const [flag, value] of [["resolved-ledger", `$${directory}/ledger-choice.json`],
        ["snapshot", `$${directory}/ledger-snapshot.manifest`], ["github-output", "$GITHUB_OUTPUT"]]) {
        assert.ok(command!.replace(/\s+/g, " ").includes(`--${flag} "${value}"`),
          `${context} must keep the ${verb} CLI's ${flag} identity`);
      }
    }
    assert.ok(nodeCommands[2]!.includes('"${FLAGS[@]}"'), `${context} must retain the selected source/artifact flags`);
    assert.equal(publish?.id, "publish");
    assert.equal(publish?.if, undefined);
    assert.match(publish?.uses ?? "", /^actions\/upload-artifact@[a-f0-9]{40}$/i);
    assert.deepEqual(publish?.with, {
      name: "coverage-ledger-choice-${{ github.run_id }}", path: "${{ runner.temp }}/coverage-ledger-publish",
      "retention-days": 1, "if-no-files-found": "ignore",
    }, `${context} must publish the immutable run identity without overwrite`);
    assert.equal(finish?.id, "finish");
    assert.equal(finish?.if, undefined);
    assert.equal(finish?.uses, undefined);
    assert.deepEqual(finish?.env, {
      DIGEST: "${{ steps.resolve.outputs.digest }}", EXISTING_ID: "${{ steps.resolve.outputs.existing_artifact_id }}",
      PUBLISHED_ID: "${{ steps.publish.outputs.artifact-id }}",
    });
    assert.ok(finish?.run?.includes('[[ "$ARTIFACT_ID" =~ ^[0-9]+$ ]] ||'),
      `${context} must refuse an unpublished identity`);
    for (const step of [checkout, setup, publish]) assert.equal(step?.run, undefined);
    const [refresh, select, floorPublish, floorFinish] = steps.slice(6);
    assert.equal(refresh?.id, "refresh");
    assert.equal(refresh?.if, undefined);
    assert.match(refresh?.run ?? "", /timeout 20s node scripts\/refresh-short-run\.mjs decide/);
    assert.equal(select?.id, "floor-select");
    assert.equal(select?.if, undefined);
    assert.match(select?.run ?? "", /timeout 30s node scripts\/coverage-floor\.mjs select/);
    assert.equal(floorPublish?.id, "floor-publish");
    assert.equal(floorPublish?.if, "steps.floor-select.outputs.decision == 'narrow'");
    assert.match(floorPublish?.uses ?? "", /^actions\/upload-artifact@[a-f0-9]{40}$/i);
    assert.deepEqual(floorPublish?.with, {
      name: "coverage-floor-pin-${{ github.run_attempt }}", path: "coverage-floor-pin",
      "retention-days": 1, "if-no-files-found": "error",
    });
    assert.equal(floorFinish?.id, "floor-finish");
    assert.equal(floorFinish?.if, undefined);
    assert.deepEqual(floorFinish?.env, {
      DECISION: "${{ steps.floor-select.outputs.decision }}",
      REASON: "${{ steps.floor-select.outputs.reason }}", PUBLISHED: "${{ steps.floor-publish.outcome }}",
    });
    return;
  }
  const step = steps[index]!;
  // W1-T17962: this job runs an unreviewed head on an event that may write main's cache scope, so here a cache is the
  // defect. The operator approved the exemption on #23493. It covers this one job, and only while every cache is off.
  if (file === "preopen-gate.yml" && jobId === "preopen-gate") {
    const context = "preopen-gate.yml: the hosted gate of an unreviewed head";
    assert.equal(step.with?.cache, undefined, `${context} must not cache packages`);
    assert.equal(step.with?.["package-manager-cache"], false, `${context} must switch setup-node's automatic cache off`);
    assert.ok(!steps.some(candidate => candidate.uses?.startsWith("actions/cache")), `${context} must use no cache action`);
    return;
  }
  if (step.with?.cache === "npm") return;
  // W1-T17962: the hosted pre-open gate runs unreviewed build code on main's workflow, so it saves NO cache at all
  // (setup-node's included) lest a later job on main restore what the build wrote. It must say so explicitly.
  if (file === "preopen-gate.yml" && jobId === "preopen-gate") {
    assert.equal(step.with?.["package-manager-cache"], false,
      `${file}: job '${jobId}'s setup-node must disable the package-manager cache explicitly`);
    assert.equal(step.with?.cache, undefined, `${file}: job '${jobId}' must not use any setup-node cache`);
    return;
  }
  const context = `${file}: job '${jobId}'s uncached setup-node`;
  assert.equal(file, "ci.yml", `${context} must not permit cold installs in other workflows`);
  assert.equal(jobId, "ci", `${context} must only bootstrap the guarded ci admission`);
  assert.equal(step.with?.cache, undefined, `${context} must not replace npm caching with another cache`);
  assert.equal(steps[index + 1]?.id, "admission", `${context} must immediately precede admission`);
  assert.match(steps[index + 1]?.run ?? "", /node scripts\/ci-shard-admission\.mjs/);
  assert.doesNotMatch(steps[index + 1]?.run ?? "", /(^|\s)(?:npm|npx)\s/,
    `${context} must keep admission dependency-free`);
  const restore = steps[index + 2];
  assert.equal(restore?.uses, step.uses, `${context} must restore the same pinned setup action`);
  assert.equal(restore?.with?.cache, "npm", `${context} must retain cache: npm for admitted work`);
  assert.equal(restore?.if, "${{ steps.admission.outputs.setup != 'false' }}",
    `${context} must restore the cache for every admitted or uncertain shard`);
  assert.ok(!steps.slice(0, index + 3).some(candidate => /\bnpm\s+ci\b/.test(candidate.run ?? "")),
    `${context} must not install before the cached setup`);
  const install = steps.slice(index + 3).find(candidate => /\bnpm\s+ci\b/.test(candidate.run ?? ""));
  assert.ok(install?.run?.includes('"${{ steps.admission.outputs.setup }}" != "false"'),
    `${context} must guard the actual npm installation with the same admission`);
}

test("R-50: setup caches npm unless it only bootstraps guarded dependency-free admission", async () => {
  const files = await loadWorkflowFiles();
  let setupNodeUses = 0;
  for (const { file, doc } of files) {
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      const steps = job.steps ?? [];
      for (const [index, step] of steps.entries()) {
        if (!step.uses?.startsWith("actions/setup-node@")) continue;
        setupNodeUses += 1;
        assertSetupCache(file, jobId, steps, index);
      }
    }
  }
  assert.ok(setupNodeUses >= 20, `expected at least the 24 actions/setup-node uses on record, got ${setupNodeUses}`);
});

test("npm cache census refuses a missing cache, mismatched guard or installer before admission", async () => {
  const doc = parseYaml(await readFile(CI_YAML_PATH, "utf8")) as WorkflowDoc;
  const steps = doc.jobs.ci!.steps!;
  const index = steps.findIndex(step => step.uses?.startsWith("actions/setup-node@"));
  assert.ok(index >= 0);
  assertSetupCache("ci.yml", "ci", steps, index);
  const missingCache = structuredClone(steps);
  delete missingCache[index + 2]!.with!.cache;
  assert.throws(() => assertSetupCache("ci.yml", "ci", missingCache, index), /retain cache: npm/);
  const wrongGuard = structuredClone(steps);
  wrongGuard[index + 2]!.if = "${{ false }}";
  assert.throws(() => assertSetupCache("ci.yml", "ci", wrongGuard, index), /every admitted or uncertain/);
  const earlyInstall = structuredClone(steps);
  earlyInstall.unshift({ run: "npm ci" });
  assert.throws(() => assertSetupCache("ci.yml", "ci", earlyInstall, index + 1), /install before/);
  const dependentAdmission = structuredClone(steps);
  dependentAdmission[index + 1]!.run += "\nnpx install-something";
  assert.throws(() => assertSetupCache("ci.yml", "ci", dependentAdmission, index), /dependency-free/);
  assert.throws(() => assertSetupCache("other.yml", "ci", steps, index), /other workflows/);
});

test("the hosted pre-open gate is exempt from the npm cache only while every cache is off, and no other job is", async () => {
  const doc = parseYaml(await readFile(join(WORKFLOWS_DIR, "preopen-gate.yml"), "utf8")) as WorkflowDoc;
  const steps = doc.jobs["preopen-gate"]!.steps!;
  const index = steps.findIndex(step => step.uses?.startsWith("actions/setup-node@"));
  assert.ok(index >= 0);
  assertSetupCache("preopen-gate.yml", "preopen-gate", steps, index);
  const cached = structuredClone(steps);
  cached[index]!.with!.cache = "npm";
  assert.throws(() => assertSetupCache("preopen-gate.yml", "preopen-gate", cached, index), /must not cache packages/);
  const automatic = structuredClone(steps);
  delete automatic[index]!.with!["package-manager-cache"];
  assert.throws(() => assertSetupCache("preopen-gate.yml", "preopen-gate", automatic, index), /automatic cache off/);
  for (const uses of ["actions/cache@0", "actions/cache/save@0"]) {
    assert.throws(() => assertSetupCache("preopen-gate.yml", "preopen-gate", [...steps, { uses }], index), /no cache action/);
  }
  assert.throws(() => assertSetupCache("preopen-gate.yml", "another-job", steps, index), /other workflows/);
  assert.throws(() => assertSetupCache("other.yml", "preopen-gate", steps, index), /other workflows/);
});

test("uncached ledger bootstrap preserves its pin and identity without admitting another installer", async () => {
  const doc = parseYaml(await readFile(CI_YAML_PATH, "utf8")) as WorkflowDoc;
  const job = doc.jobs["coverage-ledger"]!;
  const steps = job.steps!;
  const index = steps.findIndex(step => step.uses?.startsWith("actions/setup-node@"));
  assert.equal(job["timeout-minutes"], 1);
  assert.equal(job.if, undefined);
  assert.deepEqual(job.outputs, {
    artifact_id: "${{ steps.finish.outputs.artifact_id }}", digest: "${{ steps.resolve.outputs.digest }}",
    floor_decision: "${{ steps.floor-finish.outputs.decision }}",
    floor_reason: "${{ steps.floor-finish.outputs.reason }}",
    floor_pin_digest: "${{ steps.floor-select.outputs.pin_digest }}",
    floor_artifact: "coverage-floor-pin-${{ github.run_attempt }}",
    refresh_decision: "${{ steps.refresh.outputs.decision }}",
    refresh_previous: "${{ steps.refresh.outputs.previous }}",
    refresh_main_to: "${{ steps.refresh.outputs.main_to }}",
  });
  assert.match(await readFile(join(REPO_ROOT, ".nvmrc"), "utf8"), /^\d+\.\d+\.\d+\s*$/);
  assertSetupCache("ci.yml", "coverage-ledger", steps, index);
  const position = (id: string) => {
    const at = steps.findIndex(step => step.id === id);
    assert.ok(at > index, `${id} must follow setup-node`);
    return at;
  };
  const [RESOLVE, PUBLISH, FINISH] = [position("resolve"), position("publish"), position("finish")];
  for (const installer of ["npm ci", "npx install-something", "pnpm install", "yarn install", "bun install"]) {
    for (const at of [0, steps.length]) {
      const planted = structuredClone(steps);
      planted.splice(at, 0, { run: installer });
      assert.throws(() => assertSetupCache("ci.yml", "coverage-ledger", planted, index + (at === 0 ? 1 : 0)),
        /must not install dependencies anywhere/, `${installer} at step ${at} must not qualify as bootstrap`);
    }
    const inside = structuredClone(steps);
    inside[RESOLVE]!.run += `\n${installer}`;
    assert.throws(() => assertSetupCache("ci.yml", "coverage-ledger", inside, index), /must not install dependencies anywhere/);
  }
  for (const cache of ["npm", "yarn", "pnpm"]) {
    const cached = structuredClone(steps);
    cached[index]!.with!.cache = cache;
    assert.throws(() => assertSetupCache("ci.yml", "coverage-ledger", cached, index), /must remain uncached/);
  }
  assert.throws(() => assertSetupCache("other.yml", "coverage-ledger", steps, index), /other workflows/);
  assert.throws(() => assertSetupCache("ci.yml", "other-job", steps, index), /guarded ci admission/);
  const changed = (mutate: (copy: WorkflowStep[]) => void) => {
    const copy = structuredClone(steps); mutate(copy);
    assert.throws(() => assertSetupCache("ci.yml", "coverage-ledger", copy, index));
  };
  for (const floating of ["actions/setup-node@v4", "other/setup-node@" + "a".repeat(40)]) {
    changed(copy => { copy[index]!.uses = floating; });
  }
  for (const at of [0, index, PUBLISH]) {
    const repinned = structuredClone(steps);
    repinned[at]!.uses = repinned[at]!.uses!.replace(/@.*/, "@" + "b".repeat(40));
    assertSetupCache("ci.yml", "coverage-ledger", repinned, index);
  }
  changed(copy => { copy[index]!.with!["node-version-file"] = ".other-node-version"; });
  changed(copy => { copy[0]!.with!["sparse-checkout"] += "src/unrelated.ts\n"; });
  changed(copy => { copy[0]!.with!["sparse-checkout"] = String(copy[0]!.with!["sparse-checkout"]).replace("package-lock.json\n", ""); });
  changed(copy => { copy[RESOLVE]!.run += "\nnode scripts/unrelated.mjs"; });
  changed(copy => { copy[FINISH]!.run += "\nnode scripts/unrelated.mjs"; });
  changed(copy => {
    const verifierFlags = '--snapshot "$INCOMING/ledger-snapshot.manifest" --github-output "$GITHUB_OUTPUT"';
    assert.ok(copy[RESOLVE]!.run!.includes(verifierFlags), "the same-line plant must follow the complete verifier flags");
    copy[RESOLVE]!.run = copy[RESOLVE]!.run!.replace(verifierFlags,
      verifierFlags + "; node scripts/unrelated.mjs");
  });
  changed(copy => { copy[RESOLVE]!.run = copy[RESOLVE]!.run!.replace("${GITHUB_RUN_ID}", "another-run"); });
  changed(copy => { copy[RESOLVE]!.run = copy[RESOLVE]!.run!.replace("--verify-resolved-ledger", "--select-all"); });
  changed(copy => { copy[RESOLVE]!.run = copy[RESOLVE]!.run!.replace("--write-resolved-ledger", "--select-all"); });
  changed(copy => { copy[PUBLISH]!.with!.overwrite = true; });
  changed(copy => { copy[FINISH]!.env!.PUBLISHED_ID = "another-artifact"; });
});

// ── acceptance 2: ci.yml declares a concurrency group that cancels only PR runs ─────────────

test("R-50: ci.yml declares a concurrency group, PR-only cancel-in-progress", async () => {
  const raw = await readFile(CI_YAML_PATH, "utf8");
  const doc = parseYaml(raw) as WorkflowDoc;
  assert.ok(doc.concurrency, "ci.yml must declare a top-level concurrency block");
  assert.equal(
    doc.concurrency!.group,
    "ci-${{ github.event.pull_request.number || github.ref }}",
    "ci.yml's concurrency group must key on the PR number (falling back to the ref for a push), " +
      "so a PR's own runs share one group and a push-to-main run shares a different one",
  );
  assert.equal(
    doc.concurrency!["cancel-in-progress"],
    "${{ github.event_name == 'pull_request' }}",
    "cancel-in-progress must be conditioned on the event being a pull_request — a PR's superseded " +
      "run should cancel, but a push-to-main run (the only lane that runs the full suite against " +
      "main and the only coverage-ratchet run that reaches the fleet) must never cancel a sibling",
  );
  // The literal string must also appear in the raw text — guards against a parser normalising
  // an equivalent-looking but differently-spelled expression into the same JS value.
  assert.ok(raw.includes("cancel-in-progress: ${{ github.event_name == 'pull_request' }}"));
});

// ── acceptance 3: every job in every PR-firing workflow declares timeout-minutes ───────────

/** A workflow "fires on a PR" when its `on:` block declares a `pull_request` trigger at all —
 *  path-filtered or not, since a path-filtered PR trigger still runs a job that can hang. */
function firesOnPullRequest(doc: WorkflowDoc): boolean {
  return Object.prototype.hasOwnProperty.call(doc.on ?? {}, "pull_request");
}

test("R-50: every job in every PR-firing workflow declares a positive timeout-minutes", async () => {
  const files = await loadWorkflowFiles();
  const prFiring = files.filter(({ doc }) => firesOnPullRequest(doc));
  assert.ok(prFiring.length >= 10, `expected at least 10 PR-firing workflow files, got ${prFiring.length}`);

  let checked = 0;
  for (const { file, doc } of prFiring) {
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (typeof job.uses === "string") {
        // A job whose body is a reusable-workflow call accepts no timeout-minutes key at all
        // (GitHub Actions schema: name/uses/with/secrets/needs/if/permissions/strategy only) —
        // adding one here would be invalid YAML for this job shape, not a stricter bound.
        continue;
      }
      checked += 1;
      const value = job["timeout-minutes"];
      assert.ok(
        typeof value === "number" && Number.isFinite(value) && value > 0,
        `${file}: job '${jobId}' (a PR-firing workflow) has no positive timeout-minutes (got ` +
          `${JSON.stringify(value)}) — it would inherit GitHub's 360-minute default`,
      );
    }
  }
  assert.ok(checked >= 25, `expected at least 25 non-reusable-workflow jobs checked, got ${checked}`);
});

// ── acceptance 4: ci-gate's own timeout exceeds its WAIT_CAP_SECONDS + grace, in minutes ───

test("R-50: ci-gate.yml's job timeout exceeds WAIT_CAP_SECONDS + GRACE_WINDOW_SECONDS", async () => {
  const raw = await readFile(CI_GATE_YAML_PATH, "utf8");
  const doc = parseYaml(raw) as {
    jobs: Record<string, { "timeout-minutes"?: number; env?: Record<string, string> }>;
  };
  const gate = doc.jobs["ci-gate"];
  assert.ok(gate, "ci-gate.yml must declare a `ci-gate` job");

  const waitCapSeconds = Number(gate!.env?.WAIT_CAP_SECONDS);
  const graceWindowSeconds = Number(gate!.env?.GRACE_WINDOW_SECONDS);
  assert.ok(
    Number.isFinite(waitCapSeconds) && waitCapSeconds > 0,
    `ci-gate.yml must declare a positive env.WAIT_CAP_SECONDS, got ${gate!.env?.WAIT_CAP_SECONDS}`,
  );
  assert.ok(
    Number.isFinite(graceWindowSeconds) && graceWindowSeconds > 0,
    `ci-gate.yml must declare a positive env.GRACE_WINDOW_SECONDS, got ${gate!.env?.GRACE_WINDOW_SECONDS}`,
  );

  const timeoutMinutes = gate!["timeout-minutes"];
  assert.ok(
    typeof timeoutMinutes === "number" && Number.isFinite(timeoutMinutes) && timeoutMinutes > 0,
    `ci-gate.yml's ci-gate job has no positive timeout-minutes (got ${JSON.stringify(timeoutMinutes)})`,
  );

  const derivedFloorMinutes = (waitCapSeconds + graceWindowSeconds) / 60;
  assert.ok(
    timeoutMinutes! > derivedFloorMinutes,
    `ci-gate's timeout-minutes (${timeoutMinutes}m) must exceed WAIT_CAP_SECONDS + GRACE_WINDOW_SECONDS ` +
      `expressed in minutes (${derivedFloorMinutes}m = ${waitCapSeconds}s + ${graceWindowSeconds}s) — ` +
      "below that, the job's own external timeout can fire before its internal wait+grace logic ever " +
      "concludes, misattributing a slow-but-honest run as a hung job",
  );
});

test("coverage-shard has headroom beyond the measured 39m ceiling but remains below ci-gate's wait cap", async () => {
  const ciRaw = await readFile(CI_YAML_PATH, "utf8");
  const ci = parseYaml(ciRaw) as { jobs: Record<string, { "timeout-minutes"?: number }> };
  const gateRaw = await readFile(CI_GATE_YAML_PATH, "utf8");
  const gate = parseYaml(gateRaw) as { jobs: Record<string, { env?: Record<string, string> }> };
  const coverageTimeout = ci.jobs["coverage-ratchet"]?.["timeout-minutes"];
  const waitCapSeconds = Number(gate.jobs["ci-gate"]?.env?.WAIT_CAP_SECONDS);
  assert.ok(coverageTimeout && coverageTimeout > 39,
    `coverage-shard must exceed its former 39m ceiling after run 37694060425 hit that bound; got ${coverageTimeout}`);
  assert.ok(Number.isFinite(waitCapSeconds) && coverageTimeout * 60 < waitCapSeconds,
    `coverage-shard timeout (${coverageTimeout}m) must stay strictly below ci-gate WAIT_CAP_SECONDS (${waitCapSeconds}s)`);
});


test("ledger bootstrap admits its classifier leaves and floor policy inputs without dependencies", async () => {
  const doc = (await loadWorkflowFiles()).find(entry => entry.file === "ci.yml")!.doc;
  const steps = doc.jobs["coverage-ledger"]!.steps!;
  const index = steps.findIndex(step => step.uses?.startsWith("actions/setup-node@"));
  assertSetupCache("ci.yml", "coverage-ledger", steps, index);
  const declared = String(steps[0]!.with!["sparse-checkout"]);
  for (const replacement of [
    declared.replace("src/lib/rule-suites.ts", ""),
    declared.replace("src/lib/plan-scope.ts", ""),
    declared.replace("src/lib/rule-suites.ts", "src/lib/"),
    declared.replace("package-lock.json", ""),
    declared.replace("test/setup/tmp-hygiene.ts", ""),
    declared + "package-lock.json\n", declared + "node_modules/\n", declared + "src/lib/unrelated.ts\n",
  ]) {
    const changed = structuredClone(steps);
    changed[0]!.with!["sparse-checkout"] = replacement;
    assert.throws(() => assertSetupCache("ci.yml", "coverage-ledger", changed, index),
      /must carry the floor policy inputs without installing dependencies/);
  }
});

// ── W1-T16733: the coverage-ledger job runs on the runner's own Node when it satisfies engines ──
// These run the REAL node-check body from ci.yml under bash, against the REAL package.json, with a
// stub `node` standing in for the runner image's preinstalled one, and read the decision setup-node's
// `if:` gates on. jq is the runner image's own; the job already depends on it in the resolve step.
// No #src import: the author workflow precheck runs this suite in a fixture without src/.
const LOCATE = (name: string): string => {
  const found = spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
  assert.ok(found, `${name} must be on PATH for the node-check run`);
  return found;
};

/**
 * The engines.node the job reads. The author workflow precheck runs this suite in a fixture holding
 * package-lock.json but not package.json, so the lock's root package (which npm keeps equal to
 * package.json's) is the fallback; where both exist they must agree.
 */
function realPackageJson(): string {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8")) as
    { packages: Record<string, { engines?: { node?: string } }> };
  const locked = lock.packages[""]?.engines?.node;
  assert.ok(locked, "package-lock.json's root package must declare engines.node");
  const path = join(REPO_ROOT, "package.json");
  if (!existsSync(path)) return JSON.stringify({ engines: { node: locked } });
  const text = readFileSync(path, "utf8");
  assert.equal((JSON.parse(text) as { engines: { node: string } }).engines.node, locked,
    "package.json and package-lock.json must declare the same engines.node");
  return text;
}

function enginesNode(): string {
  return (JSON.parse(realPackageJson()) as { engines: { node: string } }).engines.node;
}

async function bootstrapJobSteps(): Promise<WorkflowStep[]> {
  const doc = parseYaml(await readFile(CI_YAML_PATH, "utf8")) as WorkflowDoc;
  return doc.jobs["coverage-ledger"]!.steps!;
}

/** Runs the job's node-check step; `runnerNode` undefined means the image has no Node at all. */
function runNodeCheck(body: string, runnerNode: string | undefined, engines?: string): { satisfied: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t16733-node-check-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    symlinkSync(LOCATE("jq"), join(bin, "jq"));
    if (runnerNode !== undefined) {
      writeFileSync(join(bin, "node"), `#!${LOCATE("bash")}\nprintf '%s\\n' '${runnerNode}'\n`, { mode: 0o755 });
    }
    const pkg = join(dir, "package.json");
    writeFileSync(pkg, realPackageJson());
    if (engines !== undefined) {
      const parsed = JSON.parse(readFileSync(pkg, "utf8")) as { engines: { node: string } };
      parsed.engines.node = engines;
      writeFileSync(pkg, JSON.stringify(parsed));
    }
    const output = join(dir, "github-output");
    writeFileSync(output, "");
    const run = spawnSync(LOCATE("bash"), ["-c", body], {
      cwd: dir, encoding: "utf8", env: { PATH: bin, GITHUB_OUTPUT: output },
    });
    assert.equal(run.status, 0, `node-check must never fail the job: ${run.stderr}`);
    const lines = readFileSync(output, "utf8").split("\n").filter(Boolean);
    assert.equal(lines.length, 1, "node-check must write exactly one output");
    const [key, value] = lines[0]!.split("=");
    assert.equal(key, "satisfied");
    return { satisfied: value!, log: run.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** GitHub's evaluation of setup-node's `if:` for a node-check output; only the exact gate is modelled. */
function setupNodeRuns(setup: WorkflowStep, satisfied: string): boolean {
  assert.equal(setup.if, NODE_CHECK_GATE, "setup-node's gate must be the node-check comparison modelled here");
  return satisfied !== "true";
}

test("W1-T16733 criterion 1: a runner Node that satisfies engines.node runs no setup-node", async () => {
  const steps = await bootstrapJobSteps();
  const check = steps.find(step => step.id === "node-check")!;
  const setup = steps.find(step => step.uses?.startsWith("actions/setup-node@"))!;
  const engines = enginesNode();
  assert.match(engines, /^>=\d+\.\d+\.\d+$/, "the real engines.node must be the >= floor form node-check reads");
  const [major, minor, patch] = engines.slice(2).split(".").map(Number) as [number, number, number];
  // The 2026-12 runner image's own Node (24.22.3), the floor itself, and versions above it on each field.
  for (const runner of ["v24.22.3", `v${major}.${minor}.${patch}`, `v${major}.${minor}.${patch + 10}`,
    `v${major}.${minor + 1}.0`, `v${major + 1}.0.0`]) {
    const { satisfied, log } = runNodeCheck(check.run!, runner);
    assert.equal(satisfied, "true", `${runner} satisfies ${engines}: ${log}`);
    assert.equal(setupNodeRuns(setup, satisfied), false, `${runner} must skip setup-node`);
  }
});

test("W1-T16733 criterion 2: an absent or lower runner Node still sets up the .nvmrc pin before any script", async () => {
  const steps = await bootstrapJobSteps();
  const check = steps.find(step => step.id === "node-check")!;
  const setupAt = steps.findIndex(step => step.uses?.startsWith("actions/setup-node@"));
  const setup = steps[setupAt]!;
  assert.deepEqual(setup.with, { "node-version-file": ".nvmrc" }, "the fallback must be the exact pin");
  const firstScript = steps.findIndex(step => /\bnode\s+scripts\//.test(step.run ?? ""));
  assert.ok(setupAt < firstScript, "setup-node must precede every repository script");
  assert.ok(steps.slice(0, setupAt).every(step => !/scripts\//.test(step.run ?? "")));
  const engines = enginesNode();
  const [major, minor, patch] = engines.slice(2).split(".").map(Number) as [number, number, number];
  const below: Array<string | undefined> = [
    undefined, // no Node on the image at all
    ...(patch > 0 ? [`v${major}.${minor}.${patch - 1}`] : []),
    `v${major}.${minor - 1}.99`, `v${major - 2}.22.3`,
    `v${major}.3.0`, // a lexical compare would call 3 > 21
    "v24", "garbage", "",
  ];
  for (const runner of below) {
    const { satisfied, log } = runNodeCheck(check.run!, runner);
    assert.equal(satisfied, "false", `${runner ?? "no node"} does not satisfy ${engines}: ${log}`);
    assert.equal(setupNodeRuns(setup, satisfied), true, `${runner ?? "no node"} must set up the pin`);
  }
  // An engines form node-check cannot read fails closed to the pin, never open.
  for (const unreadable of ["^24.21.0", ">=24.21", "24.21.0", "*"]) {
    assert.equal(runNodeCheck(check.run!, "v99.0.0", unreadable).satisfied, "false", `engines ${unreadable}`);
  }
  assert.match(readFileSync(join(REPO_ROOT, ".nvmrc"), "utf8"), /^\d+\.\d+\.\d+\s*$/);
});

test("W1-T16733 criterion 3: the resolve, publish, finish and floor steps keep their ids, order, env and bodies", async () => {
  const steps = await bootstrapJobSteps();
  const setupAt = steps.findIndex(step => step.uses?.startsWith("actions/setup-node@"));
  assert.deepEqual(steps.slice(0, setupAt + 1).map(step => step.id ?? step.uses?.replace(/@.*/, "")),
    ["actions/checkout", "node-check", "actions/setup-node"]);
  assert.deepEqual(steps.slice(setupAt + 1).map(step => step.id),
    ["resolve", "publish", "finish", "refresh", "floor-select", "floor-publish", "floor-finish"]);
  for (const step of steps.slice(setupAt + 1)) {
    assert.doesNotMatch(JSON.stringify(step), /node-check/, `${step.id} must not read the node check`);
  }
  // The full contract (bodies, env, if, artifacts) holds, and moving or gating any ledger step breaks it.
  assertSetupCache("ci.yml", "coverage-ledger", steps, setupAt);
  const broken = (mutate: (copy: WorkflowStep[]) => void) => {
    const copy = structuredClone(steps); mutate(copy);
    assert.throws(() => assertSetupCache("ci.yml", "coverage-ledger", copy, setupAt));
  };
  for (let at = setupAt + 1; at < steps.length; at += 1) {
    broken(copy => { copy[at]!.if = "steps.node-check.outputs.satisfied == 'true'"; });
  }
  broken(copy => { [copy[setupAt + 1], copy[setupAt + 2]] = [copy[setupAt + 2]!, copy[setupAt + 1]!]; });
  broken(copy => { copy.splice(1, 1); });
  broken(copy => { delete copy[setupAt]!.if; });
  broken(copy => { copy[1]!.run += "\nnode scripts/diff-class.mjs"; });
});
