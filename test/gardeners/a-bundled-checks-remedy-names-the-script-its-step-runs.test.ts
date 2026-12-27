/**
 * The friction gardener files a remedy against the script a check's job runs. ci.yml's light gates run as steps of one job, and
 * the job that carries a gate's name is switched off, so the gardener found no script and asked a person instead. Steps that
 * start their script with `npm run` had the same end.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ciFrictionLadder, ciFrictionWorkflowScriptOwner, gitCiFrictionOwnerSearch } from "#src/lib/ci-friction-gardener.js";
import type { OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const WORKFLOW = ".github/workflows/ci.yml";
const NOW = Date.parse("2026-12-27T12:00:00.000Z");
const STUB = (name: string): string => `  ${name}:\n    name: ${name}\n    if: false\n    steps:\n      - run: echo "runs as a step of the bundle"\n`;
const BUNDLE = (steps: string, id = "bundle"): string => `  ${id}:\n    name: ${id}\n    steps:\n      - uses: actions/checkout@v4\n${steps}`;
const STEP = (id: string, run: string): string => `      - id: ${id}\n        run: ${run}\n`;

function fixture(t: TestContext, jobs: string, npmScripts: string = "{}") {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "ci-friction-bundle" });
  const files = { [WORKFLOW]: `name: ci\non: [pull_request]\njobs:\n${jobs}`, "package.json": npmScripts,
    "scripts/words.mjs": "export {};\n", "scripts/size.mjs": "export {};\n" };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
  }
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed");
  return gitCiFrictionOwnerSearch((args) => repo.git(...args), "HEAD");
}

/** The script a check's remedy names, or why there is none. */
function scriptFor(search: OwnerSearch, check: string): string {
  const owner = ciFrictionWorkflowScriptOwner(search.workflowOwner!(check)!, search);
  return "refusal" in owner ? owner.refusal : `${owner.files[0]} | ${owner.why[0]}`;
}

test("a switched-off job's check names the script that the step with its id runs", (t) => {
  const search = fixture(t, STUB("words") + STUB("size") + BUNDLE(STEP("other", "node scripts/size.mjs") + STEP("words", "node scripts/words.mjs --strict")));
  assert.equal(scriptFor(search, "words"), `scripts/words.mjs | scripts/words.mjs: run by step words of job bundle in ${WORKFLOW}`);
  assert.match(scriptFor(search, "size"), /job size's run steps invoke no tracked/, "no step reports it, so no other step's script is guessed");
});

test("a switched-off job's check has no owner when two jobs hold a step with its id", (t) => {
  const search = fixture(t, STUB("words") + BUNDLE(STEP("words", "node scripts/words.mjs"), "one") + BUNDLE(STEP("words", "node scripts/size.mjs"), "two"));
  assert.match(scriptFor(search, "words"), /job words's run steps invoke no tracked/);
});

test("a step that starts its script with npm run names the file that script runs", (t) => {
  const scripts = JSON.stringify({ scripts: { "words:check": "node scripts/words.mjs --base origin/main", outside: "eslint src", again: "npm run words:check" } });
  const run = (command: string): string => scriptFor(fixture(t, BUNDLE(STEP("words", command)), scripts), "bundle");
  assert.match(run("npm run --silent words:check -- --base HEAD"), /^scripts\/words\.mjs \| scripts\/words\.mjs: run by job bundle in /);
  for (const command of ["npm run outside -- scripts/size.mjs", "npm run absent", "npm run again", "npm ci"]) {
    assert.match(run(command), /invoke no tracked src\/ or scripts\/ file/, command);
  }
  assert.match(scriptFor(fixture(t, BUNDLE(STEP("words", "npm run words:check")), "not json"), "bundle"), /invoke no tracked/, "an unreadable package.json names no file");
});

test("a cause held for want of a script is drafted once the script is found, and only once", (t) => {
  const key = "check:words", origin = `ci-friction:${key}`;
  const next = (search: OwnerSearch, holds: LedgerRecord[]) => ciFrictionLadder({ priced: [{ cause: { kind: "check", name: "words" }, minutes: 30, rounds: 3, prs: 3 }],
    rounds: [], tasks: [], receipts: new Set(), escalated: new Set([origin]), holds, ownerSearch: search, nowMs: NOW }).next?.decision;
  // The hold as the gardener wrote it before it could trace the check: its evidence is the declaring job alone.
  const heldOn = (search: OwnerSearch): LedgerRecord => ({ step: "ci-friction.remedy_escalated", origin, why: "no script", hold_reason: "no-owner",
    ownership_evidence: search.evidence!(key, [], search.workflowOwner!("words")) }) as LedgerRecord;

  const found = fixture(t, STUB("words") + BUNDLE(STEP("words", "node scripts/words.mjs")));
  const decision = next(found, [heldOn(found)]);
  assert.ok(decision?.kind === "draft" && decision.reconsideration, "the held cause is drafted");
  const used = { step: "ci-friction.scorecard", ownership_reconsiderations: [decision.reconsideration] } as unknown as LedgerRecord;
  assert.equal(next(found, [heldOn(found), used]), undefined, "the same script does not draft it again");

  const none = fixture(t, STUB("words") + BUNDLE(STEP("words", "npx words-tool")));
  assert.equal(next(none, [heldOn(none)]), undefined, "still no script, so the hold stands and no page is repeated");
});

test("this repository's bundled gates are traced to their own scripts", () => {
  const search: OwnerSearch = { filesContaining: () => [], fileExists: () => true, readSource: (file) => readFileSync(join(REPO_ROOT, file), "utf8") };
  const script = (check: string) => ciFrictionWorkflowScriptOwner({ files: [WORKFLOW], why: [`${WORKFLOW}: declares job ${check} for ${check}`] }, search);
  for (const [check, file] of [["prompt-surface-gate", "scripts/prompt-surface-gate.mjs"], ["claims", "scripts/claims-check.mjs"],
    ["task-id-existence", "scripts/task-id-existence-check.mjs"]] as const) {
    const owner = script(check);
    assert.deepEqual("files" in owner ? owner.files : owner.refusal, [file]);
  }
});
