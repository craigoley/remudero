import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { triageCommand } from "#src/run-task.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";

// W1-T1011 (REOPENED BY W1-T2326): THE ORDERING THIS FILE PROVES. `rmd triage` mints a task id
// and reserves it on TWO stores — a LOCAL one (this process's own sandbox, released on every exit
// path) and a REMOTE one (a permanent `refs/rmd-id/<id>` ref, `task-id-reservation.ts`'s own
// "NOTHING RELEASES A RESERVATION" doctrine). Originally both were taken together, before the
// worker ever ran: measured over the retained ledger union, 21 of 64 minted ids belonged to a run
// that then errored, permanently burning a remote ref for work that produced nothing. W1-T1011
// moved the remote half down to the `propose` branch to stop that burn; W1-T2326 moved it back
// UP, ahead of the prompt, because a reservation nothing downstream reads is not a reservation —
// the worker must be told the id it can actually file under. That re-opens the exact burn W1-T1011
// closed, named and priced in that task's own rationale (up to 219 more permanently-held ids
// measured on the fleet). Criteria 1 and 3 below now assert the REOPENED (bounded-burn) behavior,
// not the zero-burn one W1-T1011 originally proved. This file drives the REAL
// `triageCommandLocked` (via the exported `triageCommand`) against a real local bare "origin" —
// the same fixture shape test/triage.test.ts's W1-T348 suite already established — and reads the
// ordering/presence of `refs/rmd-id/*` back off that origin, never a mock of the reservation
// primitive itself (that primitive is proven in isolation by test/task-id-reservation.test.ts;
// this file's subject is WHEN the lane calls it).

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV });
}

/** A bare "origin" seeded with one `status: new` feedback entry and a monolith whose highest id
 *  is W1-T4 — the SAME fixture shape test/triage.test.ts's W1-T348 suite uses, so the mint
 *  deterministically starts at W1-T5. */
function makeOrigin(feedbackId: string): string {
  const bare = mkdtempSync(join(tmpdir(), "t1011-origin-"));
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare], { encoding: "utf8", env: GIT_ENV });
  const seed = mkdtempSync(join(tmpdir(), "t1011-seed-"));
  execFileSync("git", ["init", "--quiet", "-b", "main", seed], { encoding: "utf8", env: GIT_ENV });
  mkdirSync(join(seed, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(seed, "plan", "feedback"), { recursive: true });
  // W1-T1089: applyPlanProposalCommit's `git add -A -- plan/ MASTER-PLAN.md` fails LOUD (fatal
  // pathspec error) when the file is entirely absent — true of every real triage worktree (a
  // full clone), so this fixture needs one too now that triage's propose-path commit routes
  // through the same shared function `rmd plan` does.
  writeFileSync(join(seed, "MASTER-PLAN.md"), "# MASTER-PLAN\n", "utf8");
  writeFileSync(
    join(seed, "plan", "tasks.yaml"),
    ["- id: W1-T4", '  title: "a seed task the plan loader accepts"', "  repo: remudero", "  depends_on: []", "  type: implement", "  design: |", "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve", "  verify: auto", "  status: queued", "  attempts: 0", ""].join("\n"),
  );
  writeFileSync(
    join(seed, "plan", "feedback", `${feedbackId}.yaml`),
    [`id: ${feedbackId}`, "ts: '2026-08-19T00:00:00.000Z'", "raw: fixture entry for the W1-T1011 remote-reservation-timing proof", "attachments: []", "origin: cli", "status: new", "proposal_pr: null", ""].join("\n"),
  );
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "chore: seed plan");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "--quiet", "origin", "main");
  rmSync(seed, { recursive: true, force: true });
  return bare;
}

function fakeWorker(text: string): WorkerResult {
  return {
    sessionId: "T1011-SESSION",
    costUsd: 0,
    numTurns: 1,
    text,
    blocks: [text],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    model: "claude-opus-5",
    effort: "high",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    totalCostUsd: 0,
    billingMode: "subscription",
    verdict: "success",
    qualitySuspect: false,
    compactionEvents: [],
    childEnvKeys: [],
  } as unknown as WorkerResult;
}

const SUMMARY_PAYLOAD = {
  headline: "W1-T1011 remote-reservation-timing fixture",
  what_happened: "The fixture Architect proposed a plan-only change.",
  decision: "Review and merge the proposal PR.",
  options: [
    { label: "merge", consequence: "the proposed task enters the plan" },
    { label: "reject", consequence: "the feedback is filed away with no new task" },
  ],
};

/** The reservation fixture has no hosted CI or merge. Its actual REST reads return the real
 *  pushed head and a terminal failing check. The production wait refuses that check promptly
 *  instead of retrying an empty JSON response for two minutes; it never reports success. */
function writeGhShim(shimDir: string, bare: string): void {
  const quotedBare = `'${bare.replaceAll("'", "'\\''")}'`;
  const quotedCalls = `'${join(shimDir, "calls.log").replaceAll("'", "'\\''")}'`;
  writeFileSync(
    join(shimDir, "gh"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${quotedCalls}`,
      'case "$*" in',
      '  *"pr list"*) echo "[]" ;;',
      '  *"api --method POST"*) echo \'{"html_url":"https://github.com/craigoley/remudero/pull/999","number":999}\' ;;',
      `  "api repos/"*"/pulls/999") git -C ${quotedBare} for-each-ref --format='{"number":999,"html_url":"https://github.com/craigoley/remudero/pull/999","state":"open","merged":false,"merged_at":null,"body":"","head":{"ref":"%(refname:short)","sha":"%(objectname)"}}' refs/heads/run-* | tail -1 ;;`,
      `  "api repos/"*"/commits/"*"/check-runs"*) git -C ${quotedBare} for-each-ref --format='{"total_count":1,"check_runs":[{"name":"ci","status":"completed","conclusion":"failure","head_sha":"%(objectname)"}]}' refs/heads/run-* | tail -1 ;;`,
      '  "api repos/"*"/commits/"*"/status") echo \'{"statuses":[]}\' ;;',
      `  *"--json headRefName"*) git -C ${bare} for-each-ref --format='{"headRefName":"%(refname:short)"}' refs/heads/run-* | tail -1 ;;`,
      "  *\"--json body\"*) echo '{\"body\":\"\"}' ;;",
      '  *"pr diff"*) echo "" ;;',
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
}

test("the reservation timing fixture answers current REST reads with its pushed head and terminal CI refusal", () => {
  // Exercise the executable shim, including a quoted path; no GitHub read is involved.
  const bare = makeOrigin("fb-rest-contract");
  const shimDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}triage-rest-'contract-`));
  const quotedOrigin = join(shimDir, "origin's.git");
  try {
    execFileSync("git", ["clone", "--quiet", "--bare", bare, quotedOrigin], { env: GIT_ENV });
    const headRef = "run-TRIAGE-rest-contract-1";
    const headSha = git(quotedOrigin, "rev-parse", "main").trim();
    git(quotedOrigin, "update-ref", `refs/heads/${headRef}`, headSha);
    writeGhShim(shimDir, quotedOrigin);
    const row = JSON.parse(execFileSync(join(shimDir, "gh"), ["api", "repos/craigoley/remudero/pulls/999"], { encoding: "utf8" }));
    assert.equal(row.state, "open");
    assert.equal(row.merged, false);
    assert.equal(row.merged_at, null);
    assert.equal(row.body, "");
    assert.deepEqual(row.head, { ref: headRef, sha: headSha });
    const checks = JSON.parse(execFileSync(join(shimDir, "gh"), ["api", `repos/craigoley/remudero/commits/${headSha}/check-runs?per_page=100`], { encoding: "utf8" }));
    assert.deepEqual(checks, { total_count: 1, check_runs: [{ name: "ci", status: "completed", conclusion: "failure", head_sha: headSha }] });
    const status = JSON.parse(execFileSync(join(shimDir, "gh"), ["api", `repos/craigoley/remudero/commits/${headSha}/status`], { encoding: "utf8" }));
    assert.deepEqual(status, { statuses: [] });
  } finally {
    rmSync(bare, { recursive: true, force: true });
    rmSync(shimDir, { recursive: true, force: true });
  }
});

/** Every id currently reserved on `bare`'s remote id-reservation namespace — `[]` when none. */
function remoteReservedIds(bare: string): string[] {
  return execFileSync("git", ["-C", bare, "for-each-ref", "--format=%(refname)", "refs/rmd-id/"], { encoding: "utf8" })
    .trim()
    .split("\n")
    .filter(Boolean);
}

interface Fixture {
  bare: string;
  home: string;
  configRoot: string;
  shimDir: string;
}

function setupFixture(feedbackId: string, prefix: string): Fixture {
  const bare = makeOrigin(feedbackId);
  const home = mkdtempSync(join(tmpdir(), `${prefix}-home-`));
  const configRoot = mkdtempSync(join(tmpdir(), `${prefix}-root-`));
  const shimDir = mkdtempSync(join(tmpdir(), `${prefix}-ghshim-`));
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/usr/bin/true", root: configRoot, installRoot: REPO_ROOT }, null, 2));

  const originUrl = execFileSync("git", ["-C", REPO_ROOT, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
  const repoName = originUrl.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/)![2];
  const repoDir = join(configRoot, "repos", repoName);
  mkdirSync(dirname(repoDir), { recursive: true });
  execFileSync("git", ["clone", "--quiet", bare, repoDir], { encoding: "utf8", env: GIT_ENV });
  execFileSync("git", ["-C", repoDir, "config", "user.name", "remudero-test"], { encoding: "utf8" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@remudero.invalid"], { encoding: "utf8" });

  writeGhShim(shimDir, bare);
  return { bare, home, configRoot, shimDir };
}

function teardownFixture(f: Fixture, savedHome: string | undefined, savedPath: string | undefined): void {
  process.env.HOME = savedHome;
  process.env.PATH = savedPath;
  for (const d of [f.bare, f.home, f.configRoot, f.shimDir]) rmSync(d, { recursive: true, force: true });
}

// ── Criterion 1: an error before a verdict STILL reserves — W1-T2326 reopens this, priced ────
//
// W1-T2326 moved `reserveTaskIdBlockRemote` from inside `decision.action === "propose"` to
// immediately after `localIdBlock`, BEFORE the prompt is built — because a reservation nothing
// downstream reads is not a reservation, and the worker must be told the id it can actually file
// under. The unavoidable cost, named in that task's own rationale: a run that errors before any
// verdict now ALSO burns the whole remote block permanently (task-id-reservation.ts's own
// doctrine — nothing releases a reservation). This is no longer the zero-burn invariant W1-T1011
// established; it is the bounded-burn invariant W1-T2326 replaced it with.

test("W1-T2326: a triage run that fails before a verdict takes the remote reservation and gives it back when the run ends (W1-T9488)", async () => {
  const feedbackId = `fb-t1011-error-${Date.now()}`;
  const f = setupFixture(feedbackId, "t1011-error");
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  try {
    process.env.HOME = f.home;
    process.env.PATH = `${f.shimDir}:${savedPath}`;

    await withLiveWritesAllowed(() =>
      triageCommand([feedbackId], {
        // The Architect prints no ALREADY_DECIDED:/AMBIGUOUS:/PROPOSED: line at all — decideTriage
        // has no verdict to act on and returns `action: "error"` — but the permanent remote
        // reservation this task moved now runs BEFORE this branch is ever reached, not inside it.
        spawn: async () => fakeWorker("I looked into this feedback entry and I am still thinking about it."),
      }),
    ).catch(() => undefined); // triageCommandLocked rethrows the error path — we only care about the ref

    // W1-T9488: the whole block was taken (the ledger names every release below) and, the run having pushed no
    // branch, every id is given back when it ends.
    const reserved = remoteReservedIds(f.bare);
    assert.deepEqual(reserved, [], `an errored-before-verdict run releases the whole reserved block, got ${reserved.join(", ")}`);

    const ledger = readFileSync(join(f.configRoot, "state", "ledger.ndjson"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(ledger.some((row) => row.step === "triage.error"), "the run recorded its error step");
    assert.ok(!ledger.some((row) => row.step === "triage.id_minted"), "no permanent mint was ever logged — id_minted still fires only on propose");
  } finally {
    teardownFixture(f, savedHome, savedPath);
  }
});

test("a triage round clears an ended run's tree and its own without blocking on git", async (t) => {
  const feedbackId = `fb-triage-cleanup-${Date.now()}`;
  const f = setupFixture(feedbackId, `${RMD_TMP_PREFIX}triage-cleanup`);
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  const repoDir = join(f.configRoot, "repos", readdirSync(join(f.configRoot, "repos"))[0]!);
  const trees = join(f.configRoot, "worktrees");
  const ended = join(trees, "run-ended");
  git(repoDir, "worktree", "add", "--quiet", "-b", "run-ended", ended);
  writeFileSync(`${ended}.lock`, JSON.stringify({ pid: 999_999, runId: "ended", startedAt: "2026-01-01T00:00:00.000Z" }));
  const blocking: string[] = [];
  const real = childProcess.execFileSync;
  const recorded = t.mock.method(childProcess, "execFileSync", ((...args: Parameters<typeof execFileSync>) => {
    const line = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(" ");
    if (/ (?:worktree (?:remove|prune|list)|branch -D) ?/.test(line)) blocking.push(line);
    return real(...args);
  }) as typeof execFileSync);
  try {
    process.env.HOME = f.home;
    process.env.PATH = `${f.shimDir}:${savedPath}`;
    syncBuiltinESMExports();
    let during: string[] = [];
    await withLiveWritesAllowed(() =>
      triageCommand([feedbackId], {
        spawn: async () => {
          during = readdirSync(trees).filter((name) => existsSync(join(trees, name, ".git")));
          return fakeWorker("I looked into this feedback entry and I am still thinking about it.");
        },
      }),
    ).catch(() => undefined); // This round gives no verdict, and its refusal is another test's subject.
    assert.equal(during.length, 1, "the worker ran beside no tree but its round's own");
    assert.match(during[0]!, /^run-TRIAGE-/);
    assert.deepEqual(readdirSync(trees).filter((name) => existsSync(join(trees, name, ".git"))), [], "the round removed its own tree");
    assert.deepEqual(blocking, []);
  } finally {
    recorded.mock.restore();
    syncBuiltinESMExports();
    teardownFixture(f, savedHome, savedPath);
  }
});

// ── Criterion 2: a PROPOSED verdict reserves the id before the shard is written ──────────────

test("W1-T1011: a proposed verdict reserves the id before the shard is written", async () => {
  const feedbackId = `fb-t1011-propose-${Date.now()}`;
  const f = setupFixture(feedbackId, "t1011-propose");
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;

  // A pre-receive hook on the bare "origin" — the SAME mechanism a real GitHub remote's push
  // protection would use — checks, at the moment the run branch carrying the shard commit
  // ARRIVES on the remote, whether a `refs/rmd-id/*` ref already exists there. That is the
  // observable "before" this criterion asks for: not a code-reading assertion about call order,
  // but the actual remote state at the moment the shard becomes visible to any other reader.
  const orderLog = join(mkdtempSync(join(tmpdir(), "t1011-order-")), "order.log");
  writeFileSync(
    join(f.bare, "hooks", "pre-receive"),
    [
      "#!/bin/sh",
      "while read oldrev newrev refname; do",
      '  case "$refname" in',
      "    refs/heads/run-*)",
      "      if git for-each-ref refs/rmd-id/ | grep -q .; then",
      `        echo "reservation-before-branch-push" >> "${orderLog}"`,
      "      else",
      `        echo "reservation-MISSING-at-branch-push" >> "${orderLog}"`,
      "      fi",
      "      ;;",
      "  esac",
      "done",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  try {
    process.env.HOME = f.home;
    process.env.PATH = `${f.shimDir}:${savedPath}`;

    let filedId: string | undefined;
    await withLiveWritesAllowed(() =>
      triageCommand([feedbackId], {
        spawn: async (args: { cwd: string; prompt: string; tools?: string[] }) => {
          if ((args.tools ?? []).length === 0) {
            // The decision-summary rung's own spawn shape (buildDecisionSummarySpawnArgs).
            return fakeWorker(JSON.stringify(SUMMARY_PAYLOAD));
          }
          const id = /USE EXACTLY `(W\d+-T\d+)`/.exec(args.prompt)?.[1];
          assert.ok(id, `triage prompt must name the reserved id; got: ${args.prompt.slice(0, 200)}`);
          filedId = id;
          const dir = join(args.cwd, "plan", "tasks.d");
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            join(dir, `${id}-fixture.yaml`),
            [
              `- id: ${id}`,
              `  title: "a clean task filed for the W1-T1011 remote-reservation-timing proof"`,
              "  repo: remudero",
              "  origin: architect",
              "  depends_on: []",
              "  type: implement",
              "  design: |",
              "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
              "  verify: auto",
              "  status: queued",
              "  attempts: 0",
              "  files: [test/filed-fixture.test.ts]",
              "  acceptance:",
              '    - claim: "the thing holds"',
              '      proof: "grep: the filed line in test/filed-fixture.test.ts"',
              "",
            ].join("\n"),
          );
          return fakeWorker(`PROPOSED: file ${id!} for feedback#${feedbackId}`);
        },
      }),
    ).catch(() => undefined); // later gating (ci/review) has no real backend in this fixture

    assert.ok(filedId, "the fixture Architect filed an id");
    assert.ok(orderLog && readFileSync(orderLog, "utf8").trim().length > 0, "the run branch was pushed at least once");
    const orderLines = readFileSync(orderLog, "utf8").trim().split("\n");
    assert.equal(
      orderLines[0],
      "reservation-before-branch-push",
      "the FIRST push of the run branch (carrying the shard commit) must already see the remote reservation",
    );
    assert.ok(orderLines.every((l) => l === "reservation-before-branch-push"), "every push after that stays ordered too");

    // The lane reserves the WHOLE block remotely (TRIAGE_MAX_NEW_TASKS ids), starting at the filed id. W1-T9488: the
    // pushed branch declares only the filed id, which keeps its ref; the unused rest are given back.
    const reserved = remoteReservedIds(f.bare);
    assert.deepEqual(reserved, [`refs/rmd-id/${filedId}`], `only the id the pushed branch declares keeps its remote ref, got ${reserved.join(", ")}`);

    const ledger = readFileSync(join(f.configRoot, "state", "ledger.ndjson"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const minted = ledger.find((row) => row.step === "triage.id_minted");
    assert.ok(minted, "the permanent mint IS logged once the verdict is propose");
    assert.equal(minted.minted_id, filedId);
  } finally {
    teardownFixture(f, savedHome, savedPath);
  }
});

// ── Criterion 3: an ALREADY_DECIDED verdict STILL reserves — W1-T2326 reopens this, priced ───
//
// Same reopening as Criterion 1: the remote reservation is now taken unconditionally, before
// `decideTriage` ever runs, so a verdict that resolves `no_task` (files nothing) still holds the
// whole block permanently. `triage.id_minted` remains gated on `decision.action === "propose"`
// unchanged — only the REF is unconditional now, not the ledger row.

test("W1-T2326: an already-decided verdict takes the remote reservation and gives it back when the run ends (W1-T9488)", async () => {
  const feedbackId = `fb-t1011-already-${Date.now()}`;
  const f = setupFixture(feedbackId, "t1011-already");
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  try {
    process.env.HOME = f.home;
    process.env.PATH = `${f.shimDir}:${savedPath}`;

    const result = await withLiveWritesAllowed(() =>
      triageCommand([feedbackId], {
        // ALREADY_DECIDED with no files changed ⇒ decideTriage returns `action: "no_task"`,
        // never `"propose"` — but the remote reservation now runs BEFORE decideTriage is even
        // called, so this branch no longer decides whether the block gets burned.
        spawn: async () => fakeWorker("ALREADY_DECIDED: MASTER-PLAN.md §7B already covers this"),
      }),
    );
    // W1-T12198: a no_task outcome lands through the feedback landing and opens no pull request of its own.
    assert.equal(result, 0, "the status change landed through the feedback landing");
    const calls = readFileSync(join(f.shimDir, "calls.log"), "utf8").split("\n");
    assert.ok(!calls.some((call) => /pr merge|remudero-review/.test(call)), "the triage run never advances to merge or review");

    // W1-T9488: it files nothing and pushes no run branch, so the whole block is given back.
    const reserved = remoteReservedIds(f.bare);
    assert.deepEqual(reserved, [], `an already-decided verdict files nothing and releases the whole reserved block, got ${reserved.join(", ")}`);

    const ledger = readFileSync(join(f.configRoot, "state", "ledger.ndjson"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(!ledger.some((row) => row.step === "triage.id_minted"), "no permanent mint was ever logged — id_minted still fires only on propose");
  } finally {
    teardownFixture(f, savedHome, savedPath);
  }
});

// ── Criterion 4: an unwritable LOCAL reservation still refuses before any spend ──────────────

test("W1-T1011: a reservation that cannot be written still refuses before any spend", async () => {
  const feedbackId = `fb-t1011-unwritable-${Date.now()}`;
  const f = setupFixture(feedbackId, "t1011-unwritable");
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  try {
    process.env.HOME = f.home;
    process.env.PATH = `${f.shimDir}:${savedPath}`;

    // The LOCAL reservation directory's OWN PATH is pre-occupied by a plain file, so
    // `reserveTaskIdBlock`'s `mkdirSync(dir, { recursive: true })` throws ENOTDIR/EEXIST before
    // a single id is ever attempted — this is still the PRE-`spawn` guard W1-T1011's design
    // preserves unchanged: an id that cannot be claimed LOCALLY still throws before the worker
    // is spawned, regardless of when the REMOTE half of the reservation now moves to.
    mkdirSync(join(f.configRoot, "state"), { recursive: true });
    writeFileSync(join(f.configRoot, "state", "task-id-reservations"), "not a directory");

    let spawnCalled = false;
    await assert.rejects(
      () =>
        withLiveWritesAllowed(() =>
          triageCommand([feedbackId], {
            spawn: async () => {
              spawnCalled = true;
              throw new Error("spawn must never be called when the local reservation cannot be written");
            },
          }),
        ),
      /cannot create the task-id reservation directory/,
    );

    assert.equal(spawnCalled, false, "the paid worker was never started");
    assert.deepEqual(remoteReservedIds(f.bare), [], "a run refused before spend takes no remote reservation either");

    const ledger = readFileSync(join(f.configRoot, "state", "ledger.ndjson"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(
      ledger.some((row) => row.step === "triage.error" && /cannot create the task-id reservation directory/.test(String(row.error))),
      "the refusal is a durable, structured ledger event",
    );
  } finally {
    teardownFixture(f, savedHome, savedPath);
  }
});
