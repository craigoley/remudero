import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { landTaskFilesAsync, stagedTaskFiles, type TaskFilesLandingResult, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { readOpsCheckoutAtMain } from "#src/lib/ops-checkout-at-main.js";
import { readScopeVoidedApprovals, SCOPE_VOIDED_APPROVALS_FILE } from "#src/lib/machine-filing-judge.js";
import { operatorReleasePin } from "#src/lib/operator-release.js";
import { mergePlanBlobs, parseTasksFromYaml } from "#src/lib/plan.js";
import { addedFilesEntryPattern, requestOpsScopeAmendment, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import { parseAcceptanceBlock, type ReviewVerdict } from "#src/lib/review.js";
import { taskRulingPin } from "#src/lib/task-linter.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T900529";
const source = `tasks.d/${taskId}-fixture.yaml`;
const recordPath = `plan/${source}`;
const prUrl = "https://github.com/acme/remudero/pull/42";
const opsUrl = "https://github.com/acme/ops/pull/17";
const declared = "src/declared.ts";
const shared = "src/shared.ts";
const other = "src/other.ts";
const baseText = "export const value = 1;\n";
const workerText = "export const value = 2;\n";
const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };

type Row = { step: string } & Record<string, unknown>;
type Rung = Parameters<typeof runFixRung>[0];
type OpsDeps = NonNullable<Rung["deps"]["opsScopeAmendment"]>;
type ScopePortsIo = NonNullable<Rung["deps"]["scopeAmendmentPortsIo"]>;
const noLastGood = async () => ({ outcome: "none", reason: "no_record" } as const);

function record(extra = "", file = declared) {
  return `- id: ${taskId}
  title: scope fixture
  repo: remudero
  depends_on: []
  type: implement
  risk: high
  verify: auto
  files:
    - ${file}
  acceptance:
    - claim: the red is repaired
      proof: "grep: value in src/declared.ts"
${extra}`;
}

function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function commit(repo: GitRepo, subject: string) {
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", subject);
  return repo.git("rev-parse", "HEAD");
}

function snapshot(text?: string): OpsCatalogSnapshot {
  return {
    outcome: "ok", counts: {} as OpsCatalogSnapshot["counts"],
    plan: mergePlanBlobs([{ label: source, text: text ?? "[]" }]),
  };
}

function landed(fields: Partial<TaskFilesLandingResult> = {}): TaskFilesLandingResult {
  return { landed: [recordPath], prUrl: opsUrl, waiting: [], refused: [], setAside: [], pushed: true, ...fields };
}

function key(paths: string[]) {
  const digest = createHash("sha256").update([...paths].sort().join("\0")).digest("hex").slice(0, 20);
  return `scope:${taskId}:42:${digest}`;
}

function fixture(t: TestContext, { opsText = record(), requested = [shared] } = {}) {
  const { dir: root } = ownedFixtureDir(t, "ops-scope");
  const repoDir = join(root, "repos", "remudero");
  const opsDir = join(root, "repos", "ops");
  const { clone: repo } = originWithClone(repoDir, { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [declared]: baseText, [shared]: baseText, [other]: baseText,
  } });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const base = repo.git("rev-parse", "HEAD");
  put(repoDir, "README.md", "Public main advanced\n");
  commit(repo, "advance public main");
  repo.git("push", "--quiet", "origin", "main");
  repo.git("reset", "--hard", base);
  put(repoDir, declared, workerText);
  const head = commit(repo, "change the declared path");

  const { clone: ops, origin: opsOrigin } = originWithClone(opsDir, { scope: t });
  const publisher = gitRepo({ scope: t, cloneFrom: opsOrigin.dir });
  put(publisher.dir, recordPath, opsText);
  const pin = commit(publisher, "add the ops record");
  publisher.git("push", "--quiet", "origin", "main");
  put(root, "state/plan-destination.json", JSON.stringify({ repository: "acme/ops", kinds: [] }));

  const rows: Row[] = [];
  const inputs: TaskFileInput[] = [];
  const mergeReads: string[][] = [];
  const updates: string[][] = [];
  const publicWrites: string[] = [];
  const mergedReads: string[] = [];
  const observedWorkerFiles: string[] = [];
  const state = { merged: false, catalog: snapshot(opsText), edited: requested, failMerge: false };
  const landing: NonNullable<OpsDeps["landTaskFiles"]> = async (_dir, files) => {
    inputs.push(...files);
    return landed();
  };

  const round = async (scope: Partial<OpsDeps> = {}, publicPorts?: ProofAmendmentWritePorts) => {
    const review: ReviewVerdict & { headSha: string; reviewerOutcome: string } = {
      state: "failure", criteria: [{ claim: "the red is repaired", proof: "proof", met: false, reason: "red", proof_exec: "not_executable" }],
      summary: "red", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false,
      planOnly: false, headSha: head, reviewerOutcome: "failure",
    };
    const task = { id: taskId, title: "scope fixture", files: [declared] };
    const options: Rung = {
      taskId, runId: "scope-round", task, prUrl, branch: `run-${taskId}-1`, worktreePath: repoDir,
      initialSessionId: "initial", mount, settingsFile: join(root, "settings.json"), budgetUsd: 10, strikeCap: 2,
      config: { root, workerProviders: { harnessCommitsFix: true } } as Config, initialReview: review,
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repoDir, reviewerMount: mount },
      deps: {
        spawn: async () => {
          observedWorkerFiles.push(readFileSync(join(repoDir, shared), "utf8"));
          for (const path of state.edited) put(repoDir, path, workerText);
          return {
            sessionId: "fix-session", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_SCOPE ${requested.join(",")}`, blocks: [],
            stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
            model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false,
          } satisfies WorkerResult;
        },
        scopeAmendmentWritePorts: publicPorts,
        scopeAmendmentPortsIo: {
          probeExistingPlanPrFn: () => undefined,
          worktreeAddFn: () => { publicWrites.push("worktree"); throw new Error("unexpected public worktree"); },
          gitPushFn: () => { publicWrites.push("push"); },
          createPlanPrRestFn: () => { publicWrites.push("PR"); throw new Error("unexpected public PR"); },
          isPrMergedNowFn: (url) => { mergedReads.push(url); return state.merged; },
          assertLiveWriteAllowedFn: () => {},
          ghExecFn: ((args: string[]) => { updates.push(args); return Buffer.alloc(0); }) as ScopePortsIo["ghExecFn"],
        },
        scopeAmendmentGit: (dir, args, opts) => {
          mergeReads.push([...args]);
          if (state.failMerge && args[0] === "merge") return Promise.reject(new Error(`fixture ${args[1]} failure`));
          return hostWorktreeGitAsync(dir, args, opts);
        },
        opsScopeAmendment: {
          catalogLookup: { opsSnapshot: state.catalog, readLastGood: noLastGood },
          landTaskFiles: landing, ...scope,
        },
        fetchPrDiffFiles: async () => [declared], fetchPrBody: async () => `Remudero-Task: ${taskId}`,
        waitForCiGreen: async () => "green", runReview: async () => review,
        readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"), push: () => {},
        issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
        ledgerPath: join(root, "state", "ledger.ndjson"), ledgerLines: () => rows,
        log: (step, extra) => { rows.push({ step, task_id: taskId, pr_number: 42, ...extra }); },
        say: () => {}, account: (result) => result,
      },
    };
    const result = await runFixRung(options);
    return { result, task: options.task };
  };
  return { root, repo, ops, opsDir, opsOrigin, publisher, head, pin, state, round, rows, inputs, publicWrites, mergedReads,
    mergeReads, updates, observedWorkerFiles, scopeRows: () => rows.filter((row) => row.step === "fix.scope_amendment") };
}

test("W1-T15229 criterion 1: the fix round lands the pinned ops record and records the landing identity", async t => {
  const f = fixture(t, { requested: [shared, other] });
  assert.equal(existsSync(join(f.opsDir, recordPath)), false);
  let preflights = 0;
  const { result } = await f.round({
    planPrPreflight: async (dir) => {
      assert.equal(dir, f.opsDir);
      preflights++;
      return { ok: true, failures: [], unreadable: [] };
    },
    landTaskFiles: async (dir, inputs, opts) => {
      assert.equal(dir, f.opsDir);
      assert.deepEqual(opts.targetRepository, { owner: "acme", repo: "ops" });
      assert.equal(f.ops.git("rev-parse", "origin/main"), f.pin);
      f.inputs.push(...inputs);
      f.ops.git("reset", "--hard", f.pin);
      put(dir, recordPath, inputs[0]!.content);
      const candidate = commit(f.ops, "apply the amendment");
      const pr = { title: "fix(plan): widen scope", body: "" };
      assert.equal((await opts.planPrPreflight!(candidate, pr)).ok, true);
      put(dir, "README.md", "candidate on moved record\n");
      const staleCandidate = commit(f.ops, "prepare another candidate");
      await assert.rejects(async () => opts.planPrPreflight!(staleCandidate, pr), /ops-status-source-moved/);
      return landed();
    },
  });
  assert.equal(result.reason, "awaiting scope amendment merge");
  assert.equal(preflights, 1);
  assert.equal(f.inputs.length, 1);
  const input = f.inputs[0]!;
  assert.equal(input.relPath, recordPath);
  assert.deepEqual(parseTasksFromYaml(input.content, recordPath)[0]!.files, [declared, other, shared]);
  assert.deepEqual(parseAcceptanceBlock(`## Acceptance\n- ${input.claim} | ${input.proof}`),
    [other, shared].map(path => ({ claim: `files includes ${path}`,
      proof: `grep: ${addedFilesEntryPattern(path, false, false)} in ${recordPath}` })));
  const identity = f.scopeRows().find(row => row.identity_key === key([shared, other]));
  assert.deepEqual([identity?.catalog, identity?.amendment_url, identity?.amendment_number], ["ops", opsUrl, 17]);
  const created = f.scopeRows().find(row => row.outcome === "created");
  assert.deepEqual([created?.catalog, created?.amendmentUrl, created?.amendmentNumber, created?.recovery_status],
    ["ops", opsUrl, 17, "saved"]);
  assert.deepEqual(f.publicWrites, []);
});

async function moveOpsRecordDuringAmendment(t: TestContext) {
  const f = fixture(t);
  const movedText = record().replace("title: scope fixture", "title: moved after the read");
  const ghCalls: string[][] = [];
  const reads: string[] = [];
  let moved = "";
  await f.round({
    io: { readRecord: async (at) => {
      const { sha, files } = await readOpsCheckoutAtMain(at.checkoutDir, { paths: [recordPath] },
        (args) => hostWorktreeGitAsync(at.checkoutDir, args));
      reads.push(sha);
      put(f.publisher.dir, recordPath, movedText);
      moved = commit(f.publisher, "move the ops record after the read");
      f.publisher.git("push", "--quiet", "origin", "main");
      return { path: recordPath, text: files.get(recordPath)!.text, pin: sha };
    } },
    // The real landing, with GitHub recorded. Live writes are allowed so a missing guard would push to the fixture origin.
    landTaskFiles: (dir, inputs, opts) => withLiveWritesAllowed(() => landTaskFilesAsync(dir, inputs, {
      ...opts, gh: (args) => { ghCalls.push(args); return args[1] === "create" ? opsUrl : "[]"; },
    })),
  });
  assert.deepEqual(reads, [f.pin]);
  const row = f.scopeRows().at(-1);
  assert.deepEqual([row?.outcome, row?.reason, row?.detail],
    ["refused", "ops-landing-failed", `ops-status-source-moved: caused by changed since the pin: ${recordPath}`]);
  return { f, ghCalls, moved, movedText };
}

test("W1-T19963 criterion 2: the refusal row names the moved record's path", async t => {
  await moveOpsRecordDuringAmendment(t);
});

test("W1-T19963 criterion 3: a record moved after its read lands nothing and leaves the identity free", async t => {
  const { f, ghCalls, moved, movedText } = await moveOpsRecordDuringAmendment(t);
  assert.ok(f.scopeRows().every((entry) => entry.identity_key === undefined));
  assert.deepEqual(ghCalls, []);
  assert.equal(f.opsOrigin.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"), `refs/heads/main ${moved}`);
  assert.equal(f.opsOrigin.git("show", `main:${recordPath}`), movedText.trim());
  assert.deepEqual(stagedTaskFiles(f.root), []);
});

test("W1-T19963 criterion 1: a landing error's cause reaches the ops-landing-failed detail", async t => {
  const f = fixture(t);
  await f.round({ landTaskFiles: async () => {
    throw new Error("landing threw", { cause: new Error("transport failed", { cause: new Error("connection closed") }) });
  } });
  const row = f.scopeRows().at(-1);
  assert.deepEqual([row?.outcome, row?.reason, row?.detail],
    ["refused", "ops-landing-failed", "landing threw: caused by transport failed: caused by connection closed"]);
});

test("W1-T15229 criterion 2: merged ops scope waits for the catalog and restores work on the same head", async t => {
  const f = fixture(t);
  await f.round();
  f.repo.git("reset", "--hard", f.head);
  assert.equal((await f.round()).result.reason, "awaiting scope amendment branch update");
  assert.equal(f.scopeRows().at(-1)?.outcome, "resumed");
  f.state.merged = true;
  assert.equal((await f.round()).result.reason, "ops_catalog_pending");
  assert.equal(f.scopeRows().at(-1)?.outcome, "ops_catalog_pending");
  assert.deepEqual(f.observedWorkerFiles, [baseText]);
  const amendedText = f.inputs[0]!.content.replace("the red is repaired", "the amended criterion");
  f.state.catalog = snapshot(amendedText);
  f.state.edited = [];
  const resumed = await f.round();
  assert.deepEqual(resumed.task.files, [declared, shared]);
  assert.equal(resumed.task.acceptance?.[0]?.claim, "the amended criterion");
  assert.equal(f.observedWorkerFiles.at(-1), workerText);
  const row = f.scopeRows().find(entry => entry.outcome === "amendment_merged");
  assert.deepEqual([row?.catalog, row?.merged_locally, row?.head_sha, row?.restored_paths], ["ops", true, f.head, [shared]]);
  assert.equal(f.inputs.length, 1);
  assert.equal(f.mergeReads.filter(args => args[0] === "merge").length, 1);
  assert.deepEqual(f.updates, []);
  assert.deepEqual(f.mergedReads, [opsUrl, opsUrl, opsUrl]);

  const publicResume = fixture(t);
  publicResume.state.merged = true;
  publicResume.rows.push(
    { step: "fix.scope_amendment", identity_key: key([shared]), amendment_url: opsUrl, amendment_number: 17 },
    { step: "fix.scope_amendment", task_id: taskId, pr_number: 42, outcome: "created", head_sha: publicResume.head, paths: [shared] },
  );
  await publicResume.round();
  assert.ok(publicResume.mergeReads.some(args => args[0] === "merge"));
  assert.ok(publicResume.mergeReads.some(args => args[0] === "show" && args.at(-1)?.endsWith(":plan/tasks.yaml")));
  assert.equal(publicResume.updates.length, 1);
  assert.equal(publicResume.scopeRows().at(-1)?.outcome, "branch_update_requested");
});

/** A fixture whose amendment has merged and whose record on ops main declares the shared path. */
async function amended(t: TestContext) {
  const f = fixture(t);
  await f.round();
  f.repo.git("reset", "--hard", f.head);
  f.state.merged = true;
  f.state.catalog = snapshot(f.inputs[0]!.content);
  f.state.edited = [];
  return f;
}

test("W1-T19765: a round on an amended ops record takes main in and puts the saved work back before its one push", async t => {
  const f = await amended(t);
  await f.round();
  assert.equal(f.observedWorkerFiles.at(-1), workerText);
  assert.equal(readFileSync(join(f.repo.dir, "README.md"), "utf8"), "Public main advanced\n", "main is in the head the worker repairs");
  const row = f.scopeRows().find(entry => entry.outcome === "amendment_merged");
  assert.equal(row?.merged_locally, true);
  f.repo.git("merge-base", "--is-ancestor", "origin/main", String(row?.merge_sha));
  assert.deepEqual(f.updates, [], "no separate branch update asks for a second CI run");
});

test("W1-T19765: a main that conflicts with the head leaves the ops round on the head it had", async t => {
  const f = await amended(t);
  f.repo.git("checkout", "--quiet", "--detach", "origin/main");
  put(f.repo.dir, declared, "export const value = 3;\n");
  commit(f.repo, "change the declared path on main");
  f.repo.git("push", "--quiet", "origin", "HEAD:main");
  f.repo.git("checkout", "--quiet", "main");
  await f.round();
  assert.equal(f.observedWorkerFiles.at(-1), workerText);
  assert.equal(readFileSync(join(f.repo.dir, declared), "utf8"), workerText);
  const row = f.scopeRows().find(entry => entry.outcome === "amendment_merged");
  assert.equal(row?.merged_locally, false);
  assert.match(String(row?.main_merge_unavailable), /merge/);
  assert.equal(row?.merge_sha, undefined);
});

test("W1-T19765: an ops merge that cannot be undone stands down without a worker", async t => {
  const f = await amended(t);
  const workers = f.observedWorkerFiles.length;
  f.state.failMerge = true;
  assert.equal((await f.round()).result.reason, "ops scope merge left the worktree unclean");
  assert.equal(f.observedWorkerFiles.length, workers);
  assert.equal(f.scopeRows().at(-1)?.outcome, "ops_main_merge_unclean");
});

test("W1-T15229 criterion 3: failed ops asks log their cause and leave the identity free", async t => {
  const f = fixture(t);
  const cases: Array<[string, Partial<OpsDeps>, string]> = [
    ["ops-landing-refused", { landTaskFiles: async () => landed({ landed: [], refused: [
      { path: recordPath, reason: "preflight refused", rules: ["lint-plan", "proof-discrimination"] },
    ] }) }, "preflight refused; lint-plan; proof-discrimination"],
    ["ops-landing-waiting", { landTaskFiles: async () => landed({ landed: ["plan/tasks.d/other.yaml"], waiting: [recordPath] }) }, recordPath],
    ["ops-landing-failed", { landTaskFiles: async () => landed({ error: "transport error" }) }, "transport error"],
    ["ops-landing-failed", { landTaskFiles: async () => { throw new Error("landing threw"); } }, "landing threw"],
    ["ops-destination-off", { io: { destination: () => ({ outcome: "off" }) } }, "no plan destination"],
    ["ops-catalog-unreadable", { catalogLookup: {
      opsSnapshot: { ...snapshot(), outcome: "unreadable" }, readLastGood: noLastGood,
    } }, "ops-unreadable"],
    ["ops-record-unreadable", { io: { readRecord: async () => { throw new Error("cannot read ops main"); } } }, "cannot read ops main"],
    ["ops-record-unreadable", { io: { readRecord: async () => undefined } }, taskId],
    ["ops-record-shared", { io: { readRecord: async () => ({
      path: recordPath, text: record() + record().replace(taskId, "W1-T900530"), pin: "fixture",
    }) } }, recordPath],
  ];
  for (const [reason, deps, detail] of cases) {
    await t.test(`${reason} ${detail}`, async () => {
      f.repo.git("reset", "--hard", f.head);
      f.rows.length = 0;
      await f.round(deps);
      assert.equal(f.scopeRows().at(-1)?.reason, reason);
      assert.ok(String(f.scopeRows().at(-1)?.detail).includes(detail));
      assert.ok(f.rows.some(row => row.step === "fix.commit_refused" && row.scope_amendment_refusal === reason));
      assert.ok(f.scopeRows().every(row => row.identity_key === undefined));
      assert.deepEqual(f.publicWrites, []);
      if (reason === "ops-landing-waiting") {
        f.repo.git("reset", "--hard", f.head);
        await f.round();
        assert.equal(f.scopeRows().at(-1)?.outcome, "created");
        assert.equal(f.inputs.length, 1);
      }
    });
  }
});

test("W1-T19963 criterion 4: the refused and waiting details and reason codes stay exactly as they are", async t => {
  const f = fixture(t);
  for (const [result, reason, detail] of [
    [landed({ landed: [], refused: [{ path: recordPath, reason: "preflight refused", rules: ["lint-plan"] }] }),
      "ops-landing-refused", "preflight refused; lint-plan"],
    [landed({ landed: [], waiting: [recordPath] }), "ops-landing-waiting", recordPath],
  ] as const) {
    f.repo.git("reset", "--hard", f.head);
    await f.round({ landTaskFiles: async () => result });
    const row = f.scopeRows().at(-1);
    assert.deepEqual([row?.outcome, row?.reason, row?.detail], ["refused", reason, detail]);
  }
  f.repo.git("reset", "--hard", f.head);
  await f.round({ landTaskFiles: async () => {
    throw new Error("landing threw", { cause: "transport failed" });
  } });
  const row = f.scopeRows().at(-1);
  assert.deepEqual([row?.outcome, row?.reason, row?.detail],
    ["refused", "ops-landing-failed", "landing threw: caused by transport failed"]);
});

test("W1-T15229 criterion 4: shared scope guards refuse invalid edits before the ops landing", async t => {
  for (const [path, changedPaths, reason] of [
    ["scripts/source-size-baseline.json", ["scripts/source-size-baseline.json"], "instrument-path"],
    [shared, [], "path-not-changed"],
  ] as const) {
    const result = await requestOpsScopeAmendment({
      taskId, prNumber: 42, prUrl, headSha: "head", trailerTaskId: taskId, paths: [path], changedPaths,
    }, source, {
      destination: () => assert.fail("read the ops destination before validation"),
      readRecord: async () => assert.fail("read ops main before validation"),
      land: async () => assert.fail("landed invalid scope"),
      lookupIdentity: () => assert.fail("looked up an invalid scope"),
      recordIdentity: () => assert.fail("recorded an invalid scope"),
    });
    assert.deepEqual(result, { kind: "refused", reason, detail: path });
  }
  const invalidRecords = [
    [record("  author_class: machine\n  origin: operator-session#fixture\n"), "operator-origin"],
    [record("", recordPath), "amended-shard-lint"],
  ];
  for (const [text, reason] of invalidRecords) {
    await t.test(reason!, async st => {
      const f = fixture(st, { opsText: text });
      await f.round();
      assert.equal(f.scopeRows().at(-1)?.reason, reason);
      assert.deepEqual(f.inputs, []);
      assert.ok(f.scopeRows().every(row => row.identity_key === undefined));
    });
  }
});

test("W1-T15229 criterion 5: public scope keeps its branch and identity, and a double miss is still refused", async t => {
  const f = fixture(t);
  const pushes: string[] = [];
  const branches: string[] = [];
  const identities: string[] = [];
  const publicUrl = "https://github.com/acme/remudero/pull/19";
  const ports: ProofAmendmentWritePorts = {
    repoDir: f.repo.dir, findShard: () => ({ path: recordPath, text: record() }),
    worktreeAdd: () => { f.publicWrites.push("worktree"); }, worktreeRemove: () => {},
    worktreePathFor: () => "/public-plan-amendment",
    writeFile: (_path, text) => assert.deepEqual(parseTasksFromYaml(text, recordPath)[0]!.files, [declared, shared]),
    gitAdd: () => {}, gitCommit: () => "amendment-sha", gitPush: (_dir, branch) => pushes.push(branch),
    createPr: ({ head, body }) => {
      branches.push(head);
      assert.match(body, /files includes src\/shared\.ts/);
      return { prUrl: publicUrl, prNumber: 19 };
    },
    probeExisting: () => undefined, lookupIdentity: () => undefined,
    recordIdentity: (identity) => identities.push(identity), updateBranch: () => assert.fail("unexpected update"),
  };
  await f.round({ io: { readRecord: async () => assert.fail("read ops record for a public task") } }, ports);
  const branch = `scope-amendment/${taskId}-42`;
  assert.deepEqual([f.publicWrites, pushes, branches, identities], [["worktree"], [branch], [branch], [key([shared])]]);
  const row = f.scopeRows().at(-1);
  assert.deepEqual([row?.outcome, row?.amendment_url, row?.catalog], ["created", publicUrl, undefined]);
  assert.deepEqual(f.inputs, []);

  const absent = fixture(t);
  absent.state.catalog = snapshot();
  await absent.round();
  assert.equal(absent.scopeRows().at(-1)?.reason, "shard-not-found");
  assert.deepEqual(absent.publicWrites, []);
  assert.deepEqual(absent.inputs, []);
});

test("a fix round's ops amendment records the operator approval it voids", async t => {
  const machine = record("  author_class: machine\n  origin: \"flow-blocker:fixture\"\n");
  const task = parseTasksFromYaml(machine, recordPath)[0]!;
  const approved = `${machine}  risk_ruling:
    verdict: operator
    action: proceed
    confidence: 1
    reasons: ["released by the operator with rmd approve"]
    judged_at: "2026-12-20T00:00:00.000Z"
    pin: "${taskRulingPin(task)}"
    operator_release_pin: "${operatorReleasePin(task)}"
`;
  const f = fixture(t, { opsText: approved });
  await f.round();
  const amended = parseTasksFromYaml(f.inputs[0]!.content, recordPath)[0]!;
  assert.deepEqual([...readScopeVoidedApprovals(join(f.root, "state"))], [[taskId, {
    voided_pin: operatorReleasePin(task), amended_pin: operatorReleasePin(amended), amendment_url: opsUrl }]]);

  // The landed amendment stands when its approval cannot be recorded; the operator hold stays, and a row says so.
  const damaged = fixture(t, { opsText: approved });
  put(damaged.root, `state/${SCOPE_VOIDED_APPROVALS_FILE}`, "{");
  await damaged.round();
  assert.equal(damaged.scopeRows().find(row => row.outcome === "created")?.amendmentUrl, opsUrl);
  assert.equal(damaged.rows.filter(row => row.step === "fix.voided_approval_unrecorded").length, 1);
});
