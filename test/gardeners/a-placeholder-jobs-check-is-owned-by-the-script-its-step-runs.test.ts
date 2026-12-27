import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ciFrictionWorkflowScriptOwner, gitCiFrictionOwnerSearch } from "#src/lib/ci-friction-gardener.js";
import type { OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const WORKFLOW = ".github/workflows/ci.yml";
const SCRIPT = "scripts/gate-check.mjs";
const OTHER = "scripts/other-check.mjs";
const PLACEHOLDER = `  gate:\n    name: gate\n    if: false\n    steps:\n      - run: node ${OTHER}\n`;
const host = (id: string, run: string) => `  ${id}:\n    steps:\n      - id: unrelated\n        run: node ${OTHER}\n      - id: gate\n        run: ${run}\n`;

function fixture(t: TestContext, jobs: string, scripts: Record<string, string> = {}) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "ci-friction-placeholder" });
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
  };
  put(WORKFLOW, `name: ci\non: [pull_request]\njobs:\n${jobs}`);
  put("package.json", JSON.stringify({ scripts }));
  put(SCRIPT, "export {};\n");
  put(OTHER, "export {};\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed");
  const search = gitCiFrictionOwnerSearch((args) => repo.git(...args), "HEAD");
  // The workflow and package script must both come from the pinned commit, even after local edits.
  assert.match(search.historyRevision!(), /^[0-9a-f]{40}$/);
  put(WORKFLOW, "jobs: {}\n");
  put("package.json", JSON.stringify({ scripts: { check: `node ${OTHER}` } }));
  return search;
}

function ownerOf(search: OwnerSearch) {
  const owner = search.workflowOwner!("gate");
  assert.ok(owner, "the real workflow search finds the check's declaring job");
  return ciFrictionWorkflowScriptOwner(owner, search);
}

test("placeholder owner criterion 1: a switched-off job's check is owned by its step's script", (t) => {
  for (const id of ["bundle", "another-job"]) {
    const owner = ownerOf(fixture(t, PLACEHOLDER + host(id, `node ${SCRIPT} --strict`)));
    assert.ok("files" in owner);
    assert.deepEqual(owner.files, [SCRIPT]);
    assert.equal(owner.why[0], `${SCRIPT}: run by step gate of job ${id} in ${WORKFLOW}`);
  }
  const ambiguous = ownerOf(fixture(t, PLACEHOLDER + host("one", `node ${SCRIPT}`) + host("two", `node ${OTHER}`)));
  assert.ok("refusal" in ambiguous);
  assert.match(ambiguous.refusal, /found 2 matching steps with id gate/);
});

test("placeholder owner criterion 2: an npm run step resolves through package.json", (t) => {
  const scripts = { check: `node --import tsx ${SCRIPT} --strict` };
  const owner = ownerOf(fixture(t, PLACEHOLDER + host("bundle", "npm run --silent check -- --base HEAD"), scripts));
  assert.ok("files" in owner);
  assert.deepEqual(owner.files, [SCRIPT]);
  assert.equal(owner.why[0], `${SCRIPT}: run by step gate of job bundle in ${WORKFLOW}`);

  const missing = ownerOf(fixture(t, PLACEHOLDER + host("bundle", `npm run absent -- ${OTHER}`), scripts));
  assert.ok("refusal" in missing, "an argument is never mistaken for the script npm invokes");
  assert.match(missing.refusal, /invoke no tracked src\/ or scripts\/ file/);
  const ambiguous = ownerOf(fixture(t, PLACEHOLDER + host("one", "npm run check") + host("two", "npm run check"), scripts));
  assert.ok("refusal" in ambiguous, "even identical npm commands need a unique producing step");
  assert.match(ambiguous.refusal, /found 2 matching steps with id gate/);
});

test("placeholder owner criterion 3: a running job and an unmatched placeholder answer as before", (t) => {
  const running = `  gate:\n    name: gate\n    steps:\n      - run: node ${SCRIPT}\n`;
  const search = fixture(t, running + host("elsewhere", `node ${OTHER}`));
  const declared = search.workflowOwner!("gate")!;
  assert.deepEqual(ciFrictionWorkflowScriptOwner(declared, search), {
    ...declared, files: [SCRIPT], why: [`${SCRIPT}: run by job gate in ${WORKFLOW}`, ...declared.why],
  });
  const missing = ownerOf(fixture(t, PLACEHOLDER + `  unrelated:\n    steps:\n      - id: another-check\n        run: node ${SCRIPT}\n`));
  assert.ok("refusal" in missing, "neither the placeholder's own script nor an unrelated step owns this check");
  assert.match(missing.refusal, /job gate's run steps invoke no tracked src\/ or scripts\/ file/);
  assert.match(missing.refusal, /found 0 matching steps with id gate/);
});
