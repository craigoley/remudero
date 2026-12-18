import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error The executable .mjs module has no declaration file.
import { mainConcurrent, RESULT_MARKER } from "#scripts/proof-discrimination-gate.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TASK = "W1-T900000";
const REPOSITORY = "fixture-private/ops";
const GUARD = "grep: existing marker in src/example.ts";
const CHANGE = "grep: catalog change in src/example.ts";
const BODY = `## Acceptance\n\n- claim: Existing marker\n  proof: ${GUARD}\n`;
const STALE = { status: 5, stdout: "hits: 1\nbase hits: 1\n" };
const LIVE = { status: 0, stdout: "hits: 1\nbase hits: 0\n" };
const sha = (text: string) => createHash("sha1").update(text).digest("hex");

function catalog(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-proof-ops-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: [] }));
  const text = `- id: ${TASK}
  title: Example task
  repo: remudero
  depends_on: []
  type: implement
  risk: low
  acceptance:
    - claim: Preserve the existing marker
      proof: "${GUARD}"
      kind: guard
    - claim: Add a catalog change
      proof: "${CHANGE}"
`;
  const commit = sha("merged revision"), tree = sha("root tree"), plan = sha("plan tree");
  const blob = sha(`blob ${Buffer.byteLength(text)}\0${text}`);
  const prefix = `repos/${REPOSITORY}`;
  const ref = `${prefix}/git/ref/heads/main`;
  const responses = new Map<string, unknown>([
    [prefix, { id: 42, full_name: REPOSITORY, default_branch: "main" }],
    [ref, { object: { type: "commit", sha: commit } }],
    [`${prefix}/git/commits/${commit}`, { sha: commit, tree: { sha: tree } }],
    [`${prefix}/git/trees/${tree}`, { sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] }],
    [`${prefix}/git/trees/${plan}`, { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] }],
    [`${prefix}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") }],
  ]);
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    assert.ok(responses.has(path), `unexpected catalog request ${path}`);
    return responses.get(path);
  };
  return { stateDir, api, commit, calls, ref };
}

async function run(body: string, taskLookup: { stateDir: string; api: (path: string) => Promise<unknown> }, stale = GUARD) {
  const logs: string[] = [];
  const proofs: string[] = [];
  const code = await mainConcurrent(["--event-path", "event.json"], {
    root: REPO_ROOT,
    readPayload: () => ({ readable: true, body, headSha: "HEAD", baseSha: "HEAD" }),
    taskLookup,
    runProof: async (proof: string) => {
      proofs.push(proof);
      return proof === stale ? STALE : LIVE;
    },
    baseline: () => ({}),
    executorDigests: () => ({ files: [] }),
    log: { log: (line: string) => logs.push(line), error: (line: string) => logs.push(line) },
  });
  const row = logs.find((line) => line.startsWith(RESULT_MARKER));
  assert.ok(row);
  const { criteria_source: source } = JSON.parse(row.slice(RESULT_MARKER.length));
  return { code, source, proofs, output: logs.join("\n") };
}

test("W1-T14479 criterion 1: the merged ops record supplies the guard and the proof the gate executes", async (t) => {
  const ops = catalog(t);
  const result = await run(`${BODY}\nRemudero-Task: ${TASK}\n`, ops);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.source, `ops catalog task ${TASK} at ${ops.commit}`);
  assert.deepEqual(result.proofs, [CHANGE]);
  assert.match(result.output, /1 criterion\(s\) declared `kind: guard`/);
  assert.equal(ops.calls.filter((path) => path === ops.ref).length, 2, "the same merged ref brackets the read");
});

test("W1-T14479 criterion 2: core and untasked verdicts stay intact and an unreadable ops record falls back", async (t) => {
  const ops = catalog(t);
  const coreProof = "grep: every applies-to skill satisfies the discovery invariants in test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts";
  const core = await run(`${BODY}\nRemudero-Task: W1-T10135\n`, ops, coreProof);
  assert.equal(core.code, 1, core.output);
  assert.match(core.source, /^plan at HEAD task W1-T10135/);
  assert.deepEqual(core.proofs, [coreProof]);
  assert.match(core.output, /1 criterion\(s\) declared `kind: guard`/);

  const untasked = await run(BODY, ops);
  assert.equal(untasked.code, 1, untasked.output);
  assert.equal(untasked.source, "PR body Acceptance block");
  assert.deepEqual(untasked.proofs, [GUARD]);
  assert.deepEqual(ops.calls, [], "the core and untasked PRs never touch the ops catalog");

  let attempts = 0;
  const unreadable = await run(`${BODY}\nRemudero-Task: ${TASK}\n`, {
    stateDir: ops.stateDir,
    api: async () => { attempts++; throw new Error("fixture private error"); },
  });
  assert.ok(attempts > 0, "the configured catalog was tried");
  assert.equal(unreadable.code, untasked.code, unreadable.output);
  assert.equal(unreadable.source, untasked.source);
  assert.deepEqual(unreadable.proofs, untasked.proofs);
  assert.match(unreadable.output, /ops catalog record unreadable.*using PR body Acceptance block/);
  assert.doesNotMatch(unreadable.output, /fixture private error/);
});
