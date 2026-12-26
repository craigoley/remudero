// W1-T8759: a queued task whose `grep:` proof already passes on main can only end in a pull request refused as stale. One
// task was built three times that way. These tests drive the real runTask against a local origin and ask whether a worker
// started. The shapes are those of queued tasks: a model id already in a source file, a test title in a file not yet written.

import assert from "node:assert/strict";
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { certainStaleProofs, PROOF_STALE_AT_DISPATCH_STEP, staleAtDispatchBase, type ProofCriterion } from "#src/lib/proof-base-stale.js";
import type { spawnWorker } from "#src/lib/worker.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { buildRun, cleanIsolationExec, FIXTURE_OWNER, holdingContainmentExec, OFFLINE_GITHUB, planFor, readLedger, runTask, TASK_ID } from "#test/helpers/pr-open-run.js";

const SOURCE = "src/lib/cash-responses.ts";
const HELD = `grep: gpt-6.2-sol in ${SOURCE}`;
const NEW_TITLE = "grep: W1-T990071 criterion 1 in test/a-new-suite.test.ts";
const NOT_YET = `grep: 6.2 Sol Global Standard in ${SOURCE}`;

function put(repo: GitRepo, path: string, text: string): string {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
  repo.git("add", "--", path);
  repo.git("commit", "-q", "-m", `fixture: ${path}`);
  return repo.git("rev-parse", "HEAD");
}

/** A local origin whose main holds the source file, the managed clone, and one real dispatch per `dispatch` call. */
function fleet(t: TestContext, criteria: ProofCriterion[]) {
  const fx = buildRun(HELD);
  t.after(fx.cleanup);
  const main = gitRepo({ cloneFrom: fx.origin, kind: "dispatch-base-main", scope: t });
  const land = (path: string, text: string): string => {
    const sha = put(main, path, text);
    main.git("push", "-q", "origin", "HEAD:main");
    return sha;
  };
  const managedGit = (...args: string[]): string => main.git("-C", join(fx.root, "repos", "remudero"), ...args);
  const fetchManaged = (): string => managedGit("fetch", "-q", "origin");
  const file = (filed: ProofCriterion[]): void => {
    const [head] = planFor(HELD).split("  acceptance:\n");
    writeFileSync(fx.planPath, `${head}  acceptance:\n${filed.map((c) => `    - ${JSON.stringify(c)}\n`).join("")}`);
  };
  file(criteria);
  const dispatch = async () => {
    let spawns = 0;
    const before = existingRows(fx.root).length;
    const spawn = (async () => {
      spawns += 1;
      throw new Error("the fixture ends the run at its first worker");
    }) as typeof spawnWorker;
    const verdict = await withLiveWritesAllowed(() => runTask(TASK_ID, {
      skipGitSync: true, owner: FIXTURE_OWNER, planPath: fx.planPath, config: fx.config, github: OFFLINE_GITHUB, spawn,
      containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, otherOpenPrReader: async () => [],
    })).then((result) => result.verdict, (error: unknown) => String(error));
    const rows = existingRows(fx.root).slice(before);
    return { verdict, spawns, rows, found: rows.filter((row) => row.step === PROOF_STALE_AT_DISPATCH_STEP) };
  };
  return { fx, managedGit, land, fetchManaged, file, dispatch };
}

function existingRows(root: string): Array<Record<string, unknown>> {
  try {
    return readLedger(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // no run has written a row yet
    throw error;
  }
}

test("W1-T8759: a grep proof that already matches at origin/main refuses dispatch with a named row", async (t) => {
  const f = fleet(t, [{ claim: "the suite is there", proof: NEW_TITLE }, { claim: "the model is priced", proof: HELD }]);
  const base = f.land(SOURCE, 'export const PRICED = ["gpt-6.2-sol"];\n');
  f.fetchManaged();
  const refused = await f.dispatch();
  assert.equal(refused.spawns, 0, "no worker is paid for a build that cannot open");
  assert.equal(refused.verdict, "blocked_illformed");
  assert.equal(refused.found.length, 1);
  const row = refused.found[0]!;
  assert.equal(row.outcome, "refused");
  assert.equal(row.base_sha, base);
  assert.deepEqual((row.proofs as ProofCriterion[]).map(({ claim, proof }) => [claim, proof]), [["the model is priced", HELD]]);
  const blocked = refused.rows.find((r) => r.step === "lint.blocked")!;
  const [violation, ...others] = blocked.violations as Array<{ check: string; message: string }>;
  assert.equal(others.length, 0);
  assert.ok(violation!.message.includes(HELD) && violation!.message.includes(SOURCE), violation!.message);
  assert.ok(!violation!.message.includes(base.slice(0, 7)), "the text the repair path compares names no commit");
  assert.equal(readdirSync(join(f.fx.root, "state")).includes("inflight"), false, "no lock was taken");
});

test("W1-T8759: a match on an old main is asked again on the main a build would start from", async (t) => {
  const f = fleet(t, [{ claim: "the model is priced", proof: HELD }]);
  f.land(SOURCE, 'export const PRICED = ["gpt-6.2-sol"];\n');
  f.fetchManaged();
  f.land(SOURCE, "export const PRICED = [];\n");
  const run = await f.dispatch();
  assert.ok(run.spawns > 0, `main no longer satisfies the proof: ${run.verdict}`);
  assert.deepEqual(run.found, []);

  f.land(SOURCE, 'export const PRICED = ["gpt-6.2-sol"];\n');
  f.fetchManaged();
  f.managedGit("remote", "set-url", "origin", join(f.fx.root, "gone.git"));
  const offline = await f.dispatch();
  assert.equal(offline.found.length, 1);
  assert.equal(offline.found[0]!.outcome, "unreadable", "a main that cannot be fetched is no evidence to refuse on");
  assert.notEqual(offline.verdict, "blocked_illformed");
});

test("W1-T8759: a missing proof, a guard and an unreadable target never refuse dispatch", async (t) => {
  const f = fleet(t, [
    { claim: "text the build adds", proof: NOT_YET },
    { claim: "a file the build adds", proof: NEW_TITLE },
    { claim: "invariant:kept", kind: "guard", proof: HELD },
    { claim: "credited", satisfied_by: "PR-1", proof: HELD },
    { claim: "held out", holdout: true, proof: HELD },
  ]);
  f.land(SOURCE, 'export const PRICED = ["gpt-6.2-sol"];\n');
  f.fetchManaged();
  const run = await f.dispatch();
  assert.ok(run.spawns > 0, `the build starts: ${run.verdict}`);
  assert.deepEqual(run.found, [], "nothing to report");

  // A target reached through a link: only a checkout could answer it, so it is named and the build starts.
  const linked = "src/lib/linked.ts";
  const other = gitRepo({ cloneFrom: f.fx.origin, kind: "dispatch-base-link", scope: t });
  symlinkSync("cash-responses.ts", join(other.dir, linked));
  other.git("add", "--", linked);
  other.git("commit", "-q", "-m", "fixture: a link");
  other.git("push", "-q", "origin", "HEAD:main");
  f.fetchManaged();
  f.file([{ claim: "through a link", proof: `grep: gpt-6.2-sol in ${linked}` }]);
  const unread = await f.dispatch();
  assert.notEqual(unread.verdict, "blocked_illformed");
  assert.equal(unread.rows.some((r) => r.step === "lint.blocked"), false);
  assert.deepEqual(unread.found.map((r) => [r.outcome, r.unknown]), [["unreadable", [`grep: gpt-6.2-sol in ${linked}`]]]);
});

test("W1-T8759: a stale proof escalates once as main moves, and an amended proof dispatches", async (t) => {
  const f = fleet(t, [{ claim: "the model is priced", proof: HELD }]);
  f.land(SOURCE, 'export const PRICED = ["gpt-6.2-sol"];\n');
  const bases: unknown[] = [];
  const steps: string[] = [];
  await withGhShim([{ when: "", exit: 1 }], async () => {
    for (let round = 0; round < 4; round++) {
      f.land("notes.md", `main moved ${round}\n`);
      f.fetchManaged();
      const run = await f.dispatch();
      assert.equal(run.verdict, "blocked_illformed");
      assert.equal(run.spawns, 0);
      bases.push(run.found[0]!.base_sha);
      steps.push(...run.rows.map((r) => String(r.step)).filter((step) => step.startsWith("dispatch.repair.")));
    }
  });
  assert.equal(new Set(bases).size, 4, "each refusal was judged on a different main");
  assert.deepEqual(steps, ["dispatch.repair.dispatched", "dispatch.repair.escalated", "dispatch.repair.held", "dispatch.repair.held"]);

  f.file([{ claim: "the model is priced", proof: NOT_YET }]);
  const amended = await f.dispatch();
  assert.ok(amended.spawns > 0, `the amended task is built: ${amended.verdict}`);
  assert.deepEqual(amended.found, []);
});

test("W1-T8759: the dispatch check and certainStaleProofs agree on the base side", async (t) => {
  const repo = gitRepo({ kind: "dispatch-base-agree", scope: t });
  put(repo, SOURCE, 'const a = "gpt-6.2-sol";\nconst b = "gpt-6.2-sol";\n');
  put(repo, "assets/blob.bin", "\0gpt-6.2-sol\0\n");
  mkdirSync(join(repo.dir, "data.d"), { recursive: true });
  put(repo, "data.d/one.txt", "gpt-6.2-sol\n");
  symlinkSync("src/lib", join(repo.dir, "via"));
  symlinkSync("cash-responses.ts", join(repo.dir, "src/lib/linked.ts"));
  repo.git("add", "--", "via", "src/lib/linked.ts");
  repo.git("commit", "-q", "-m", "fixture: links");
  const base = repo.git("rev-parse", "HEAD");
  // The head passes every proof the pre-push check is asked about, so what it reports turns on the base alone.
  put(repo, SOURCE, 'const a = "gpt-6.2-sol";\nconst b = "gpt-6.2-sol";\nconst c = "6.2 Sol Global Standard";\n');
  put(repo, "test/a-new-suite.test.ts", 'test("W1-T990071 criterion 1", () => {});\n');
  const criteria: ProofCriterion[] = [
    { claim: "matches", proof: HELD },
    { claim: "matches twice", proof: `${HELD} >= 2` },
    { claim: "absent already", proof: `grep-absent: gpt-5 in ${SOURCE}` },
    { claim: "same file, another spelling", proof: `grep: gpt-6.2-sol in ./${SOURCE}` },
    { claim: "binary", proof: "grep: gpt-6.2-sol in assets/blob.bin" },
    { claim: "misses", proof: NOT_YET },
    { claim: "new file", proof: NEW_TITLE },
    { claim: "directory", proof: "grep: gpt-6.2-sol in data.d" },
    { claim: "link", proof: "grep: gpt-6.2-sol in src/lib/linked.ts" },
    { claim: "through a linked folder", proof: "grep: gpt-6.2-sol in via/cash-responses.ts" },
    { claim: "guard", kind: "guard", proof: HELD },
    { claim: "credited", satisfied_by: "PR-1", proof: HELD },
    { claim: "held out", holdout: true, proof: HELD },
    { claim: "a test", proof: "unit test: some title" },
  ];
  const claims = (rows: Array<{ claim: string }>): string[] => rows.map((row) => row.claim);
  const dispatch = await staleAtDispatchBase(criteria, repo.dir, base);
  assert.deepEqual(claims(dispatch.stale), claims(certainStaleProofs(criteria, repo.dir, base)));
  assert.deepEqual(claims(dispatch.stale), ["matches", "matches twice", "absent already", "same file, another spelling", "binary"]);
  assert.deepEqual(dispatch.unknown, ["grep: gpt-6.2-sol in data.d", "grep: gpt-6.2-sol in src/lib/linked.ts", "grep: gpt-6.2-sol in via/cash-responses.ts"]);
});

const claimsOf = (found: Awaited<ReturnType<typeof staleAtDispatchBase>>) => ({ stale: found.stale.map((row) => row.claim), unknown: found.unknown });

test("W1-T8759: a read or a grep that breaks is named unknown, never stale", async (t) => {
  const repo = gitRepo({ kind: "dispatch-base-broken", scope: t });
  const base = put(repo, SOURCE, 'const a = "gpt-6.2-sol";\n');
  const criteria = [{ claim: "matches", proof: HELD }, { claim: "new file", proof: NEW_TITLE }];
  assert.deepEqual(claimsOf(await staleAtDispatchBase(criteria, repo.dir, base)), { stale: ["matches"], unknown: [] });
  const gone = "f".repeat(40);
  assert.deepEqual(await staleAtDispatchBase(criteria, repo.dir, gone), { stale: [], unknown: [HELD, NEW_TITLE] });
  const readBlob = (): never => { throw new Error("the object store went away"); };
  assert.deepEqual(await staleAtDispatchBase(criteria, repo.dir, base, { readBlob }), { stale: [], unknown: [HELD] });
  const noGrep = (): never => { throw new Error("spawn grep EAGAIN"); };
  assert.deepEqual(await staleAtDispatchBase(criteria, repo.dir, base, { exec: noGrep }), { stale: [], unknown: [HELD] });
  assert.deepEqual(await staleAtDispatchBase([{ claim: "a test", proof: "unit test: x" }], join(tmpdir(), "no-such-repo"), base), { stale: [], unknown: [] });
});
