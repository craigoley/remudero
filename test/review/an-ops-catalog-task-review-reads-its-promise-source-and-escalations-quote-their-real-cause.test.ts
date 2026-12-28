import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { tryEscalate } from "#src/lib/escalate.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { type OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import {
  judgeReview, observePromisedFollowUps, postReviewStatusGuarded, preparePromisedReviewDecision,
  ProofCannotLoadError, type CannotEvaluateEscalation,
} from "#src/lib/review.js";
import * as review from "#src/lib/review.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const id = "W1-T90013993", head = "a".repeat(40), base = "b".repeat(40);
const sourcePath = `tasks.d/${id}.yaml`;
const task = { id, sourcePath, catalog: "ops" as const };
const criteria = [{ claim: "ready marker", proof: "grep: READY in src/marker.ts" }];
const counts = { treeEntries: 0, shards: 0, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 };
const record = (design = "ordinary implementation") => ({ id, title: "invented promise fixture", repo: "remudero",
  type: "implement", verify: "auto", risk: "low", files: ["src/marker.ts"], acceptance: criteria, design });
const snapshot = (design?: string): OpsCatalogSnapshot => ({ outcome: "ok", counts,
  plan: mergePlanBlobs([{ label: sourcePath, text: JSON.stringify([record(design)]) }]) });

function host(t: TestContext) {
  const ledger = writeLedger([], { scope: t });
  writeFileSync(join(ledger.dir, "plan-destination.json"), JSON.stringify({ repository: "fixture/ops", kinds: ["task"] }));
  return ledger;
}

function posting(t: TestContext) {
  const ledger = host(t), escalations: CannotEvaluateEscalation[] = [], bodies: string[] = [];
  const opts = {
    owner: "fixture", repo: "public", sha: head, taskId: id, prUrl: "https://github.com/fixture/public/pull/7",
    state: "pending" as const, ledgerPath: ledger.path, runId: "first", evidence: "no_evidence" as const,
    fetchLifecycle: () => ({ merged: false, closed: false }), post: () => {},
    issues: { listOpen: () => [], create: (_title: string, body: string) => {
      bodies.push(body); return "https://github.com/fixture/ops/issues/1";
    } },
    cannotEvaluateEscalation: (e: CannotEvaluateEscalation, issues: unknown) => {
      escalations.push(e);
      return tryEscalate(e, { issues: issues as never, ledgerPath: ledger.path, runId: e.runId });
    },
  };
  return { ledger, opts, escalations, bodies, rows: () => readFileSync(ledger.path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) };
}

const observe = (stateDir: string, readOpsSnapshot: NonNullable<Parameters<typeof observePromisedFollowUps>[0]["readOpsSnapshot"]>) =>
  observePromisedFollowUps({ diff: "", headSha: head, headCheckoutDir: "/unused", stateDir, task, readOpsSnapshot,
    runGit: async () => { throw new Error("an empty ops record needs no public git read"); } });

const judge = (observed: Awaited<ReturnType<typeof observePromisedFollowUps>>) => judgeReview(criteria, {
  diff: "", report: "ready marker", headCheckoutDir: "/unused", execProof: () => "pass", promisedFollowUpObservation: observed,
});

test("W1-T13993 criterion 1: an ops source is read from the snapshot and an empty record completes", async t => {
  const ledger = host(t);
  let reads = 0;
  const observed = await observe(ledger.dir, async (target, _api, options) => {
    reads++;
    assert.deepEqual(target, { repository: "fixture/ops" });
    assert.equal(options?.stateDir, ledger.dir);
    return snapshot();
  });
  assert.equal(reads, 1);
  assert.deepEqual(observed, { state: "complete", promised: [], planRecords: [] });
  assert.equal(judge(observed).cannotEvaluate, false);

  // The snapshot, rather than the task passed by the lane, supplies the design at runtime.
  const promised = await observePromisedFollowUps({ diff: "", headSha: head, headCheckoutDir: "/unused", stateDir: ledger.dir,
    task: { ...task, design: "no promise here" },
    readOpsSnapshot: async () => snapshot("Follow-up tasks this record files:\n- observe the queue\n"),
    runGit: async argv => argv[0] === "rev-parse" ? argv.length === 2 ? head : `${head}\n${base}\n` : "",
  });
  assert.equal(promised.state, "complete", JSON.stringify(promised));
  if (promised.state !== "complete") return;
  assert.deepEqual(promised.promised, [{ path: sourcePath, text: "observe the queue", taskId: id }]);
  assert.equal(judge(promised).state, "failure", "an ops promise remains owed");
});

test("W1-T13993 criterion 1: production preparation derives the ops destination from its ledger", async t => {
  const ledger = host(t);
  // The real default snapshot reader shells out only to this test's executable shim.
  const text = JSON.stringify([record()]);
  const hash = (value: string) => createHash("sha1").update(value).digest("hex");
  const commit = hash("promise-fixture-commit"), tree = hash("promise-fixture-tree"), plan = hash("promise-fixture-plan");
  const blob = hash(`blob ${Buffer.byteLength(text)}\0${text}`), prefix = "repos/fixture/ops";
  const routes = [
    { when: `${prefix}/git/ref/heads/main`, stdout: JSON.stringify({ object: { type: "commit", sha: commit } }) },
    { when: `${prefix}/git/commits/${commit}`, stdout: JSON.stringify({ sha: commit, tree: { sha: tree } }) },
    { when: `${prefix}/git/trees/${tree}`, stdout: JSON.stringify({ sha: tree, truncated: false,
      tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] }) },
    { when: `${prefix}/git/trees/${plan}`, stdout: JSON.stringify({ sha: plan, truncated: false,
      tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] }) },
    { when: `${prefix}/git/blobs/${blob}`, stdout: JSON.stringify({ sha: blob, encoding: "base64",
      size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") }) },
    { when: prefix, stdout: JSON.stringify({ id: 13993, full_name: "fixture/ops", default_branch: "main" }) },
  ];
  const shim = ghShim(routes);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  t.after(() => { process.env.PATH = oldPath; });
  const prepared = await preparePromisedReviewDecision({
    input: { headSha: head, diff: "", report: "ready marker", acceptance: criteria },
    task: { ...task, sourcePath: "tasks.yaml" }, headCheckoutDir: "/unused", ledgerPath: ledger.path,
    prUrl: "https://github.com/fixture/public/pull/7",
  });
  const verdict = await prepared.judge({ diff: "", report: "ready marker", execProof: () => "pass" });
  assert.equal(verdict.cannotEvaluate, false);
  assert.ok(shim.calls().some(call => call.includes(`/git/blobs/${blob}`)), "the default reads the catalog's material record");
});

test("W1-T13993 criterion 2: a promise escalation quotes its actual reason and recommends source repair", async t => {
  const f = posting(t);
  const observed = await observe(f.ledger.dir, async () => ({ outcome: "unreadable", counts }));
  const verdict = judge(observed), description = verdict.summary;
  assert.match(description, /cannot-evaluate — promise source unavailable:/);
  await postReviewStatusGuarded({ ...f.opts, description, verdict });
  await postReviewStatusGuarded({ ...f.opts, runId: "next-review", description, verdict });
  assert.equal(f.escalations.length, 1);
  const e = f.escalations[0]!;
  assert.equal(e.summary, `PR ${f.opts.prUrl} ${description}`);
  assert.equal(e.detail, description);
  assert.equal(e.recommendation, "Restore review source");
  assert.deepEqual(e.options, [{ label: "Restore review source", detail: "Restore access to the named review source, then rerun this head's review." }]);
  assert.ok(f.bodies[0]!.includes(description));
  assert.doesNotMatch(f.bodies[0]!, /proof runner cannot load test files|toolchain refresh|Repair reviewer toolchain/);
});

test("W1-T13993 criterion 3: unreadable snapshots and deadlines stay unknown and retry on the next review", async t => {
  for (const failure of ["unreadable", "deadline", "throw"] as const) {
    await t.test(failure, async st => {
      const f = posting(st);
      let reads = 0;
      if (failure === "deadline") st.mock.timers.enable({ apis: ["setTimeout"] });
      const pending = observe(f.ledger.dir, async () => {
        reads++;
        if (failure === "deadline") return new Promise<OpsCatalogSnapshot>(() => {});
        if (failure === "throw") throw new Error("snapshot transport refused");
        return { outcome: "unreadable", counts };
      });
      if (failure === "deadline") st.mock.timers.tick(45_000);
      const observed = await pending;
      assert.equal(observed.state, "unknown");
      if (observed.state !== "unknown") return;
      assert.match(observed.reason, /ops-catalog-snapshot reading tasks.d\//);
      assert.match(observed.reason, failure === "deadline" ? /deadline expired/ : failure === "throw" ? /transport refused/ : /snapshot unreadable/);
      if (failure === "deadline") st.mock.timers.reset();
      const verdict = judge(observed);
      assert.equal((await postReviewStatusGuarded({ ...f.opts, description: verdict.summary, verdict })).posted, true);
      assert.equal(f.escalations.length, 0, "the first unreadable observation holds pending");
      const rows = f.rows().filter(row => row.step === "review.promise_source_retry");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].source_kind, "ops-catalog");
      assert.equal(rows[0].head_sha, head);
      assert.equal(rows[0].reason, observed.reason);
      const next = await observe(f.ledger.dir, async () => { reads++; return snapshot(); });
      assert.equal(reads, 2, "a new review actually rereads the snapshot");
      assert.equal(next.state, "complete");
      assert.equal(judge(next).cannotEvaluate, false);
      assert.equal(f.escalations.length, 0);
    });
  }
});

test("W1-T13993 criterion 3: a snapshot finishing after the read deadline stays unknown", async t => {
  const ledger = host(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const observed = await observe(ledger.dir, async () => { now = 45_001; return snapshot(); });
  assert.equal(observed.state, "unknown");
  if (observed.state === "unknown") assert.match(observed.reason, /ops-catalog-snapshot.*deadline expired/);
});

test("W1-T13993 criterion 3: a second failed review escalates once and a new head gets its own retry", async t => {
  const f = posting(t);
  const description = judge(await observe(f.ledger.dir, async () => ({ outcome: "unreadable", counts }))).summary;
  for (const runId of ["first", "first", "second", "third"]) {
    await postReviewStatusGuarded({ ...f.opts, runId, description });
    assert.equal(f.escalations.length, runId === "first" ? 0 : 1);
  }
  await postReviewStatusGuarded({ ...f.opts, sha: base, runId: "new-head", description });
  assert.equal(f.escalations.length, 1);
  assert.equal(f.rows().filter(row => row.step === "review.promise_source_retry").length, 2);
  assert.equal(f.rows().filter(row => row.step === "review.cannot_evaluate_escalated").length, 1);
});

test("W1-T13993 criterion 3: rotation preserves the retry so the next failed review escalates", async t => {
  const f = posting(t);
  const observed = await observe(f.ledger.dir, async () => ({ outcome: "unreadable", counts }));
  const verdict = judge(observed), description = verdict.summary;
  await postReviewStatusGuarded({ ...f.opts, description, verdict });
  assert.equal(f.escalations.length, 0);
  const retry = f.rows().filter(row => row.step === "review.promise_source_retry");
  assert.equal(retry.length, 1);

  f.ledger.append([{ run_id: "noise", task_id: id, step: "ci.polling", detail: "x".repeat(8192) }]);
  assert.equal(rotateLedger(f.ledger.path, { ceilingBytes: 4096, smoothingWindowMs: 0 }).rotated, true);
  assert.equal(f.rows().some(row => row.step === "ci.polling"), false, "rotation evicts ordinary telemetry");
  assert.deepEqual(f.rows().filter(row => row.step === "review.promise_source_retry"), retry);
  await postReviewStatusGuarded({ ...f.opts, description, verdict });
  assert.equal(f.escalations.length, 0, "reposting the same review still grants no escalation");

  const next = await observe(f.ledger.dir, async () => ({ outcome: "unreadable", counts }));
  const nextVerdict = judge(next);
  await postReviewStatusGuarded({ ...f.opts, runId: "after-rotation", description: nextVerdict.summary, verdict: nextVerdict });
  assert.equal(f.escalations.length, 1, "a second unreadable review still escalates after rotation");
  assert.deepEqual(f.rows().filter(row => row.step === "review.promise_source_retry"), retry);
});

test("W1-T13993 criterion 3: missing destinations and absent records retain their specific causes", async t => {
  const ledger = host(t);
  await assert.rejects(review.readOpsPromiseSource(task, undefined), /ops-catalog destination off/);
  writeFileSync(join(ledger.dir, "plan-destination.json"), "{broken");
  await assert.rejects(review.readOpsPromiseSource(task, ledger.dir), /ops-catalog destination unreadable/);
  writeFileSync(join(ledger.dir, "plan-destination.json"), JSON.stringify({ repository: "fixture/ops", kinds: [] }));
  const absent = snapshot();
  absent.plan = mergePlanBlobs([{ label: "tasks.yaml", text: "[]" }]);
  await assert.rejects(review.readOpsPromiseSource(task, ledger.dir, async () => absent), /record W1-T90013993 is absent/);
  const badLabel = snapshot();
  badLabel.plan!.byId.get(id)!.sourcePath = "plan/tasks.yaml";
  await assert.rejects(review.readOpsPromiseSource(task, ledger.dir, async () => badLabel), /has no source label/);
});

test("W1-T13993 criterion 4: public plan and ADR harvest remain pinned with the 45 second read deadline", async t => {
  const repo = gitRepo({ scope: t });
  const path = `plan/${sourcePath}`, adr = "docs/adr/fixture.md";
  mkdirSync(join(repo.dir, "plan/tasks.d"), { recursive: true });
  mkdirSync(join(repo.dir, "docs/adr"), { recursive: true });
  writeFileSync(join(repo.dir, path), JSON.stringify([record("Follow-up tasks this record files:\n- base promise\n")]));
  writeFileSync(join(repo.dir, adr), "Follow-up tasks this record files:\n- old ADR promise\n");
  repo.git("add", "."); repo.git("commit", "-m", "base sources");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const baseSha = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, path), JSON.stringify([record("Follow-up tasks this record files:\n- head-only promise\n")]));
  writeFileSync(join(repo.dir, adr), "Follow-up tasks this record files:\n- old ADR promise\n- new ADR promise\n");
  repo.git("add", "."); repo.git("commit", "-m", "head sources");
  const headSha = repo.git("rev-parse", "HEAD");
  const observed = await observePromisedFollowUps({ diff: repo.git("diff", baseSha, headSha), headSha,
    headCheckoutDir: repo.dir, task: { id, sourcePath: `origin/main:${path}` },
    readOpsSnapshot: async () => { throw new Error("public harvest must not read ops"); } });
  assert.equal(observed.state, "complete");
  if (observed.state !== "complete") return;
  assert.equal(observed.baseSha, baseSha);
  assert.deepEqual(observed.promised, [{ path: adr, text: "new ADR promise", taskId: id }, { path, text: "base promise", taskId: id }]);
  assert.deepEqual(observed.planRecords.map(record => record.id), [id]);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const expired = await observePromisedFollowUps({ diff: "", headSha, headCheckoutDir: repo.dir, task: { id, sourcePath: path },
    runGit: async () => { now = 45_001; return `${headSha}\n${baseSha}\n`; } });
  assert.equal(expired.state, "unknown");
  if (expired.state === "unknown") assert.match(expired.reason, /at show-task-source.*deadline expired/);
});

test("W1-T13993 criterion 4: genuine proof loads and reviewer UNABLE retain their MANUAL escalation", async t => {
  for (const load of [true, false]) {
    await t.test(load ? "proof load" : "reviewer UNABLE", async st => {
      const f = posting(st), diagnostic = "Cannot find package 'fixture-missing'";
      const verdict = judgeReview(criteria, { diff: "", report: "ready marker", headCheckoutDir: "/unused",
        execProof: () => { if (load) throw new ProofCannotLoadError(diagnostic); return "pass"; },
        reviewerUnable: load ? undefined : ["sandbox launcher failed"],
      });
      assert.equal(verdict.state, "pending");
      await postReviewStatusGuarded({ ...f.opts, description: verdict.summary, verdict });
      await postReviewStatusGuarded({ ...f.opts, description: verdict.summary, verdict, runId: "again" });
      assert.equal(f.escalations.length, 1, "these causes still escalate immediately, once per head");
      const e = f.escalations[0]!;
      assert.equal(e.class, "MANUAL");
      assert.equal(e.summary, `PR ${f.opts.prUrl} ${load ? "proof runner cannot load test files" : "reviewer could not inspect the proofs"}`);
      assert.equal(e.detail, `${verdict.summary}. ${load ? "The toolchain refresh and one retry did not resolve the load error." : "The reviewer reported UNABLE (its tools or sandbox failed), so no verdict was judged."}`);
      assert.equal(e.recommendation, "Repair reviewer toolchain");
      assert.deepEqual(e.options, [{ label: "Repair reviewer toolchain", detail: load
        ? "Refresh the canonical install, then rerun this head's review."
        : "Fix the reviewer's sandbox or tools, then rerun this head's review." }]);
      assert.equal(f.rows().filter(row => row.step === "review.promise_source_retry").length, 0);
    });
  }
});
