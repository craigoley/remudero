import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { parseSync, type CallExpression } from "@swc/core";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { opendirWithoutProcessTable } from "#test/helpers/no-process-table.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import type { Config } from "#src/lib/config.js";
import type { WorktreeReapSummary } from "#src/lib/worker.js";
import {
  ADHOC_LANE_REAP_GRACE_MS,
  adhocLaneRoot,
  reapStaleWorktrees,
  reapStaleWorktreesAsync,
  runAdhocLaneReapRung,
  runLockRecord,
  unmanagedWorktreeLanes,
  writeRunLock,
} from "#src/lib/worker.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

/**
 * test/adhoc-lane-reap.test.ts — W1-T2847, the REAP half.
 *
 * The rung adds exactly two things to the existing reaper: a different root
 * ({@link adhocLaneRoot}) and a human-scaled age ceiling. Everything else — the removal mechanics
 * and the whole liveness doctrine — is INHERITED from `reapStaleWorktrees`, deliberately, because
 * re-implementing either is how this repo destroyed live work on 2026-07-31.
 *
 * So this suite proves three things and refuses to re-litigate a fourth:
 *   - the wiring (which root, which ceiling, which dryRun) — through an injected reaper;
 *   - that removal really goes through the PARENT — driven against a real git repo with a real
 *     linked worktree, asserting the admin record died with the directory. A bare `rmSync` leaves
 *     the record stranded and `git worktree list` reports it `prunable`, which is precisely the
 *     2026-07-31 failure and precisely what this assertion discriminates;
 *   - that a lane on a branch still live upstream is kept HOWEVER OLD.
 * It does NOT assert "N lanes were reclaimed". Against the measured population — 180 lanes, every
 * one on a live branch — a correct implementation reclaims ZERO today. The value is the bound.
 */

// The cwd gate is not this suite's subject, and the host's own processes must not decide it.
mock.method(fs, "opendirSync", opendirWithoutProcessTable);
syncBuiltinESMExports();

const fixturePidNamespace = mock.fn(() => "pid:[adhoc-lane-reap-fixture]");

// @source-text-subject: the fixture construction sites must explicitly opt out of the host namespace.
// @census-reads: test/adhoc-lane-reap.test.ts test/the-lane-reaper-says-why-it-keeps.test.ts src/cli/commands/run-task-verb.ts
test("every lane-reap fixture passes one explicit pid namespace to its rung and to each lock it writes", () => {
  for (const file of ["adhoc-lane-reap.test.ts", "the-lane-reaper-says-why-it-keeps.test.ts"]) {
    const source = parseSync(readFileSync(join(REPO_ROOT, "test", file), "utf8"), { syntax: "typescript" });
    let rungs = 0;
    let locks = 0;
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const call = node as CallExpression;
      if (call.type === "CallExpression" && call.callee.type === "Identifier") {
        const name = call.callee.value;
        if (name === "runAdhocLaneReapRung" || name === "reapStaleWorktrees") {
          const options = call.arguments[name === "runAdhocLaneReapRung" ? 2 : 1]?.expression;
          assert.ok(options?.type === "ObjectExpression", `${file}: ${name} needs explicit options`);
          const namespace = options.properties.find((p) => p.type === "KeyValueProperty" &&
            p.key.type === "Identifier" && p.key.value === "pidNamespace");
          assert.ok(namespace?.type === "KeyValueProperty" && namespace.value.type === "Identifier",
            `${file}: ${name} needs a pid namespace`);
          assert.equal(namespace.value.value, "fixturePidNamespace");
          rungs++;
        }
        if (name === "writeRunLock") {
          const record = call.arguments[1]?.expression;
          assert.ok(record?.type === "CallExpression" && record.callee.type === "Identifier",
            `${file}: locks must use the record factory`);
          assert.equal(record.callee.value, "runLockRecord");
          const namespace = record.arguments[1]?.expression;
          assert.ok(namespace?.type === "Identifier");
          assert.equal(namespace.value, "fixturePidNamespace");
          locks++;
        }
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach(visit);
        else visit(child);
      }
    };
    visit(source);
    assert.ok(rungs > 0 && locks > 0, `${file}: the census must see rung and lock construction sites`);
  }
});

// Production reaper calls spawn git without an injected env, so isolate their inherited config too.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const GIT_ENV = {
  ...process.env,
  // @host-capability isolated-git: fixture commands read neither user nor system git config.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const git = (args: string[], cwd: string): string => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });

function cfg(root: string): Config {
  return { root } as unknown as Config;
}
function summaryOf(over: Partial<WorktreeReapSummary> = {}): WorktreeReapSummary {
  return { reaped: [], reapedLocks: [], kept: [], keptReasons: [], ...over };
}

/** A real repo whose ad-hoc lane root holds one real LINKED worktree, aged past the ceiling.
 *  Returns the config root, the parent repo, the lane path and its branch name. */
/** The seeded repo BOTH fixtures below start from, extracted so ONE `git init` call site serves
 *  both. Two hand-rolled copies pushed scripts/fixture-copy-baseline.json's `gitInitSites` row over
 *  its ceiling — and making that duplication visible is the whole point of that census, so the
 *  answer is to stop duplicating rather than to raise the row. */
function seedRepo(prefix: string): { root: string; repo: string } {
  // macOS spells /tmp as /private/tmp in git's worktree registry. Start with its real path.
  const root = mkdtempSync(join(realpathSync(tmpdir()), `${RMD_TMP_PREFIX}${prefix}`));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(["init", "--quiet", "-b", "main"], repo);
  writeFileSync(join(repo, "f.txt"), "x\n");
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "first"], repo);
  return { root, repo };
}

function laneFixture(): { root: string; repo: string; lane: string; branch: string } {
  const { root, repo } = seedRepo("adhoc-lane-reap-");
  const laneRoot = adhocLaneRoot(cfg(join(root, "rmd-root")));
  mkdirSync(laneRoot, { recursive: true });
  const branch = "alloc";
  const lane = join(laneRoot, branch);
  git(["worktree", "add", "--quiet", "-b", branch, lane], repo);
  // Age every entry past the ceiling so the age gate cannot be what keeps it.
  const old = (Date.now() - ADHOC_LANE_REAP_GRACE_MS * 2) / 1000;
  for (const p of [lane, join(lane, "f.txt"), join(lane, ".git")]) {
    try {
      utimesSync(p, old, old);
    } catch {
      /* best-effort ageing — the assertions below say whether it was enough */
    }
  }
  return { root: join(root, "rmd-root"), repo, lane, branch };
}

// ── acceptance 2: removal goes through the parent, not a bare recursive delete ─────────────────

test("W1-T2847 (acceptance 2): an armed lane reap removes the worktree THROUGH ITS PARENT — the admin record dies with the directory, never stranded prunable", async () => {
  const { root, repo, lane, branch } = laneFixture();
  assert.ok(existsSync(lane), "fixture: the lane exists before the pass");

  const lines: Array<[string, Record<string, unknown> | undefined]> = [];
  const summary = await runAdhocLaneReapRung(cfg(root), (s, f) => lines.push([s, f]), {
    pidNamespace: fixturePidNamespace,
    enabled: () => true, // ARMED, deliberately: this is the only test here that deletes
    // The branch is local-only in this fixture, so git's own ls-remote would fail-close to KEEP.
    // Answering "not live upstream" is what makes the removal path reachable at all.
    reap: ((r: string, o: Record<string, unknown>) =>
      reapStaleWorktreesAsync(r, {
        ...o,
        branchIsLiveUpstream: () => false,
      })) as never,
  });

  assert.ok(summary, "the rung returned a summary");
  assert.deepEqual(summary.reaped, [branch], `expected the lane reaped; kept=${JSON.stringify(summary.keptReasons)}`);
  assert.ok(!existsSync(lane), "the directory is gone");

  // THE DISCRIMINATOR. A bare `rmSync` also makes the directory disappear — and leaves git's admin
  // record behind, which `git worktree list --porcelain` then reports `prunable`. Only removal
  // through the parent takes the record with it. This assertion is the whole point of criterion 2.
  const porcelain = git(["worktree", "list", "--porcelain"], repo);
  assert.doesNotMatch(porcelain, /^prunable/m, `a stranded admin record is the 2026-07-31 failure:\n${porcelain}`);
  assert.ok(!porcelain.includes(lane), "and the lane is no longer registered at all");

  const row = lines.find(([s]) => s === "adhoc_lane.reap");
  assert.ok(row, "the removal is ledgered");
  assert.equal(row[1]?.dry_run, false, "armed passes record that they were armed");
});

// ── acceptance 3: a live upstream branch is kept however old ───────────────────────────────────

test("W1-T2847 (acceptance 3): a lane whose branch is still live upstream is NEVER reaped, however far past the ceiling it is", async () => {
  const { root, repo, lane } = laneFixture();
  const summary = await runAdhocLaneReapRung(cfg(root), () => {}, {
    pidNamespace: fixturePidNamespace,
    enabled: () => true, // armed, so a keep here is the doctrine and not the survey
    reap: ((r: string, o: Record<string, unknown>) =>
      reapStaleWorktreesAsync(r, {
        ...o,
        branchIsLiveUpstream: () => true, // an open, unmerged PR
      })) as never,
  });
  assert.ok(summary);
  assert.deepEqual(summary.reaped, [], "age never overrides a live branch");
  assert.ok(existsSync(lane), "and the directory survives");
  assert.ok(
    (summary.keptReasons ?? []).some((k) => k.reason === "live-branch"),
    `the keep must be attributed to the branch, not to age — saw ${JSON.stringify(summary.keptReasons)}`,
  );
  assert.doesNotMatch(git(["worktree", "list", "--porcelain"], repo), /^prunable/m);
});

// ── acceptance 4: survey first — ledger what it WOULD reclaim before it may delete ─────────────

test("W1-T2847 (acceptance 4a): the rung ships DISARMED — the reaper is called in dry-run and the survey still counts what it would reclaim", async () => {
  let sawDryRun: boolean | undefined;
  const lines: Array<[string, Record<string, unknown> | undefined]> = [];
  await runAdhocLaneReapRung(cfg("/nonexistent-root"), (s, f) => lines.push([s, f]), {
    pidNamespace: fixturePidNamespace,
    root: () => "/fake-lane-root",
    // NO `enabled` supplied — this is the SHIPPED default, which is the claim under test.
    reap: ((_r: string, o: { dryRun?: boolean }) => {
      sawDryRun = o.dryRun;
      return summaryOf({ reaped: ["alloc", "board"] });
    }) as never,
  });
  assert.equal(sawDryRun, true, "the default must survey, not delete — 180 live operator lanes sit under this root");
  const row = lines.find(([s]) => s === "adhoc_lane.reap");
  assert.ok(row, "and it is ledgered even though nothing was removed — that IS the deliverable while disarmed");
  assert.equal(row[1]?.dry_run, true);
  assert.equal(row[1]?.reaped, 2, "the survey names the size of what it would have reclaimed");
  assert.equal(row[1]?.root, "/fake-lane-root", "and which root it surveyed");
});

test("W1-T2847 (acceptance 4b): a DISARMED pass over a real aged lane deletes nothing while still counting it", async () => {
  const { root, repo, lane } = laneFixture();
  const summary = await runAdhocLaneReapRung(cfg(root), () => {}, {
    pidNamespace: fixturePidNamespace,
    reap: ((r: string, o: Record<string, unknown>) =>
      reapStaleWorktreesAsync(r, {
        ...o,
        branchIsLiveUpstream: () => false,
      })) as never,
  });
  assert.ok(summary);
  assert.deepEqual(summary.reaped, ["alloc"], "it qualified");
  assert.ok(existsSync(lane), "and survived — the survey looked and did not touch");
  assert.ok(existsSync(join(lane, ".git")), "including its admin link");
  assert.doesNotMatch(git(["worktree", "list", "--porcelain"], repo), /^prunable/m);
});

// ── the wiring: which root and which ceiling the rung actually passes ──────────────────────────

test("W1-T2847: the rung passes adhocLaneRoot and the LANE ceiling — not worktreesDir and not the run-scoped grace", async () => {
  let sawRoot: string | undefined;
  let sawOpts: { maxAgeMs?: number } = {};
  await runAdhocLaneReapRung(cfg("/srv/rmd-root"), () => {}, {
    pidNamespace: fixturePidNamespace,
    // W1-T13789: the made-up root would be measured on `/`; a full disk keeps the unscaled ceiling.
    diskHeadroom: () => ({ freeBytes: 1, totalBytes: 1 }),
    reap: ((r: string, o: typeof sawOpts) => {
      sawRoot = r;
      sawOpts = o;
      return summaryOf();
    }) as never,
  });
  assert.equal(sawRoot, "/srv/rmd-root/lanes", "the lane root, derived from config.root");
  assert.equal(sawOpts.maxAgeMs, ADHOC_LANE_REAP_GRACE_MS, "and its own human-scaled ceiling");
});

test("a lane written in another pid namespace is judged foreign on the same fixture; runAdhocLaneReapRung hands an injected pid namespace to the reaper it runs", async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), `${RMD_TMP_PREFIX}adhoc-lane-pid-ns-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = cfg(root);
  const lane = join(adhocLaneRoot(config), "namespace-fixture");
  mkdirSync(lane, { recursive: true });
  const now = new Date();
  utimesSync(lane, now, now);
  writeRunLock(lane, runLockRecord({ pid: 42, run_id: "lane", startedAt: now.toISOString() }, fixturePidNamespace));
  fixturePidNamespace.mock.resetCalls();

  const summary = await runAdhocLaneReapRung(config, () => {}, {
    pidNamespace: fixturePidNamespace,
    isPidAlive: () => false,
    diskHeadroom: () => ({ freeBytes: 1, totalBytes: 1 }),
    sizeBytes: () => 0,
  });

  assert.deepEqual(summary?.reaped, ["namespace-fixture"], "the dead same-namespace pid outranks recent activity");
  assert.equal(fixturePidNamespace.mock.callCount(), 1);

  writeRunLock(lane, runLockRecord({
    pid: 42, run_id: "lane", startedAt: now.toISOString(), pidNs: "pid:[another-lane-fixture]",
  }, fixturePidNamespace));
  const foreign = await runAdhocLaneReapRung(config, () => {}, {
    pidNamespace: fixturePidNamespace,
    isPidAlive: () => false,
    diskHeadroom: () => ({ freeBytes: 1, totalBytes: 1 }),
    sizeBytes: () => 0,
  });
  assert.deepEqual(foreign?.reaped, []);
  assert.deepEqual(foreign?.keptReasons, [{ name: "namespace-fixture", reason: "foreign-holder" }]);
  assert.ok(existsSync(lane));
});

test("W1-T2847: an unreadable lane root is best-effort — the rung ledgers the error and never throws into the dispatch", async () => {
  const lines: Array<[string, Record<string, unknown> | undefined]> = [];
  const summary = await runAdhocLaneReapRung(cfg("/srv/rmd-root"), (s, f) => lines.push([s, f]), {
    pidNamespace: fixturePidNamespace,
    reap: (() => {
      throw new Error("boom");
    }) as never,
  });
  assert.equal(summary, null, "a reclaim rung never blocks a dispatch");
  const err = lines.find(([s]) => s === "adhoc_lane.reap.error");
  assert.ok(err, "and it says so rather than failing silently");
  assert.match(String(err[1]?.error), /boom/);
});

test("W1-T2847: an activity-unknown keep earns its own row — the reaper declining to decide is what bounds growth", async () => {
  const lines: Array<[string, Record<string, unknown> | undefined]> = [];
  await runAdhocLaneReapRung(cfg("/srv/rmd-root"), (s, f) => lines.push([s, f]), {
    pidNamespace: fixturePidNamespace,
    reap: (() => summaryOf({ kept: ["board"], keptReasons: [{ name: "board", reason: "activity-unknown" }] })) as never,
  });
  const row = lines.find(([s]) => s === "adhoc_lane.reap.undecidable");
  assert.ok(row, "W1-T378's doctrine, inherited rather than re-decided");
  assert.deepEqual(row[1]?.kept, ["board"]);
});

// ── the WIRING end: runTaskBody really calls the rung ─────────────────────────────────────────

test("W1-T2847 (wiring): runTaskBody CALLS runAdhocLaneReapRung — beside the worktree boot rung, and the assertion cannot be satisfied by a comment", () => {
  // THE #339/W1-T281 SHAPE, GUARDED. The call site is introduced by a comment block that names
  // `runWorktreeReapRung` and quotes the shard, so a naive source grep would pass on wiring that
  // was never built. Strip every `//` line first, then look for the CALL with its open paren.
  const src = readFileSync(join(REPO_ROOT, "src", "cli", "commands", "run-task-verb.ts"), "utf8");
  const code = src
    .split("\n")
    .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*"))
    .join("\n");

  const bodyIdx = code.indexOf("async function runTaskBody(");
  assert.ok(bodyIdx >= 0, "run-task.ts defines the one-shot dispatch body");
  const bootIdx = code.indexOf("logWorktreeReapBootSurvey(config", bodyIdx);
  assert.ok(bootIdx > bodyIdx, "the sibling worktree boot rung is called there");
  const laneIdx = code.indexOf("runAdhocLaneReapRung(config", bodyIdx);
  assert.ok(laneIdx > bodyIdx, "and the ad-hoc lane rung is called there too — a rung with no call site is dead code");
  assert.ok(laneIdx > bootIdx, "after its sibling: the same start-of-run reclaim position, one root over");

  // THE CONTROL for the comment-stripping. The un-stripped source DOES mention the sibling rung's
  // name in prose above the call; if this reads 0 the filter is wrong rather than the source
  // clean, and the assertions above would be vacuous.
  const inComments = src
    .split("\n")
    .filter((l) => l.trim().startsWith("//") && l.includes("runWorktreeReapRung"));
  assert.ok(inComments.length > 0, "the filter is doing real work — prose really does name a rung here");
});

// ── W1-T2962: registered unmanaged lanes are reaped by candidate, never by parent walk ─────────

test("W1-T2962: the registration-driven rung ships DISARMED and still counts", async () => {
  const lines: Array<[string, Record<string, unknown> | undefined]> = [];
  const unmanaged = ["/srv/rmd-root/atbase", "/Users/someone/board"];
  let unmanagedDryRun: boolean | undefined;
  let unmanagedCandidates: readonly string[] | undefined;
  const summary = await runAdhocLaneReapRung(cfg("/srv/rmd-root"), (s, f) => lines.push([s, f]), {
    pidNamespace: fixturePidNamespace,
    repoDir: "/srv/repo",
    reap: ((_root: string, o: { dryRun?: boolean; candidatePaths?: readonly string[] }) => {
      if (o.candidatePaths) {
        unmanagedDryRun = o.dryRun;
        unmanagedCandidates = o.candidatePaths;
        return summaryOf({ reaped: [...o.candidatePaths] });
      }
      return summaryOf();
    }) as never,
    listUnmanaged: (() => unmanaged) as never,
  });
  assert.ok(summary);
  assert.equal(unmanagedDryRun, true, "the shipped default surveys unmanaged registrations before any operator arms it");
  assert.deepEqual(unmanagedCandidates, unmanaged, "the reaper receives git's registered unmanaged paths as its candidates");
  assert.deepEqual(summary.reaped, unmanaged, "the returned summary includes what the unmanaged pass would reclaim");
  const row = lines.find(([s]) => s === "adhoc_lane.unmanaged");
  assert.ok(row, "the invisible population is still named, now with its reclaim survey");
  assert.equal(row[1]?.count, 2);
  assert.deepEqual(row[1]?.lanes, unmanaged);
  assert.equal(row[1]?.dry_run, true);
  assert.equal(row[1]?.reaped, 2, "the survey counts what it would reclaim");
});

test("W1-T2847: with NO repoDir the report is skipped entirely rather than guessing a registration", async () => {
  const lines: Array<[string, Record<string, unknown> | undefined]> = [];
  await runAdhocLaneReapRung(cfg("/srv/rmd-root"), (s, f) => lines.push([s, f]), {
    pidNamespace: fixturePidNamespace,
    reap: (() => summaryOf()) as never,
    listUnmanaged: (() => {
      throw new Error("must not be called without a repoDir");
    }) as never,
  });
  assert.equal(lines.find(([s]) => s === "adhoc_lane.unmanaged"), undefined);
});

test("W1-T2962: an unregistered directory is never a candidate", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), `${RMD_TMP_PREFIX}adhoc-lane-unregistered-`));
  const config = cfg(join(root, "rmd-root"));
  const repo = join(root, "repo");
  const unregistered = join(config.root, "state");
  mkdirSync(unregistered, { recursive: true });
  const porcelain = ["worktree " + repo, "HEAD abc", "branch refs/heads/main", ""].join("\n");
  let candidatePasses = 0;
  await runAdhocLaneReapRung(config, () => {}, {
    pidNamespace: fixturePidNamespace,
    repoDir: repo,
    root: () => join(config.root, "lanes"),
    reap: ((_root: string, o: { candidatePaths?: readonly string[] }) => {
      if (o.candidatePaths) candidatePasses += 1;
      return summaryOf();
    }) as never,
    listUnmanaged: ((c: Config, r: string) => unmanagedWorktreeLanes(c, r, () => porcelain)) as never,
  });
  assert.equal(candidatePasses, 0, "only git's porcelain registrations feed the candidate pass");
  assert.ok(existsSync(unregistered), "a same-root directory that git did not register remains structurally unreachable");
});

/** A real repo with one registered linked worktree outside both managed roots. */
function unmanagedLaneFixture(): { root: string; repo: string; lane: string; branch: string } {
  const { root, repo } = seedRepo("adhoc-lane-unmanaged-");
  const branch = "manual-lane";
  const lane = join(root, "manual", branch);
  mkdirSync(dirname(lane), { recursive: true });
  git(["worktree", "add", "--quiet", "-b", branch, lane], repo);
  const old = (Date.now() - ADHOC_LANE_REAP_GRACE_MS * 2) / 1000;
  for (const p of [lane, join(lane, "f.txt"), join(lane, ".git")]) {
    try {
      utimesSync(p, old, old);
    } catch {
      /* best-effort ageing — the assertions below say whether it was enough */
    }
  }
  return { root: join(root, "rmd-root"), repo, lane, branch };
}

test("W1-T2962: a lane with a live upstream branch survives a registration-driven pass", async () => {
  const { root, repo, lane } = unmanagedLaneFixture();
  const summary = await runAdhocLaneReapRung(cfg(root), () => {}, {
    pidNamespace: fixturePidNamespace,
    repoDir: repo,
    enabled: () => true,
    reap: ((r: string, o: Record<string, unknown>) =>
      reapStaleWorktreesAsync(r, {
        ...o,
        branchIsLiveUpstream: () => true,
      })) as never,
  });
  assert.ok(summary);
  assert.ok(existsSync(lane), "the unmanaged worktree survives because its branch is still live upstream");
  assert.deepEqual(summary.reaped, [], "age never overrides a live branch on the registration-driven pass");
  assert.ok(
    (summary.keptReasons ?? []).some((k) => k.name === lane && k.reason === "live-branch"),
    `the keep must be attributed to the branch on the unmanaged path — saw ${JSON.stringify(summary.keptReasons)}`,
  );
  assert.doesNotMatch(git(["worktree", "list", "--porcelain"], repo), /^prunable/m);
});

test("W1-T2847 (wiring): the run-task call site supplies repoDir, so the report has a producer rather than being an exported orphan", () => {
  const src = readFileSync(join(REPO_ROOT, "src", "cli", "commands", "run-task-verb.ts"), "utf8");
  const code = src
    .split("\n")
    .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*"))
    .join("\n");
  // The INVARIANT is that repoDir reaches the rung, not the exact argument list — W1-T2847's arming
  // row added `enabled` beside it, and pinning the literal shape would refuse that without saying
  // anything about the property this test exists to hold.
  assert.match(
    code,
    /runAdhocLaneReapRung\(config, log, \{[^}]*\brepoDir\b[^}]*\}\)/,
    "without repoDir the unmanaged report never runs and unmanagedWorktreeLanes is dead code",
  );
  // And the arming decision must come from POLICY, never a literal. `enabled` defaults false inside
  // the rung, so a call site that stops passing it silently returns the pass to survey-only — the
  // same dead-parameter shape the assertion above guards, one argument along.
  assert.match(
    code,
    /runAdhocLaneReapRung\(config, log, \{[^}]*enabled:[^}]*armAdhocLaneReap[^}]*\}\)/,
    "arming must be read from plan/policy.yaml's sweep.armAdhocLaneReap, not hardcoded at the call site",
  );
});

// ── W1-T2950: registration is decided by INODE IDENTITY, never by byte string ──────────────────

/**
 * The macOS shape, made deterministic on any platform. There, a lane at `/var/folders/...` is
 * registered by git as `/private/var/folders/...` — same inode, different spelling — and the old
 * `entry.path === entryPath` compare missed the registration, skipped `branchIsLiveUpstream`
 * entirely, and let the ARMED reaper destroy a lane whose PR was still open. An explicit symlink
 * reproduces exactly that mismatch on Linux CI, so the regression is not a platform anecdote.
 */
function aliasedLaneFixture(): { root: string; repo: string; lane: string; realLane: string } {
  const f = laneFixture();
  // A second spelling of the SAME lane directory: <laneRoot>/alias -> <laneRoot>/alloc.
  const laneRoot = adhocLaneRoot(cfg(f.root));
  const alias = join(laneRoot, "alias-alloc");
  symlinkSync(f.lane, alias, "dir");
  return { root: f.root, repo: f.repo, lane: alias, realLane: f.lane };
}

test("W1-T2950: a lane reached through a path ALIAS still resolves to its registration, so a live branch is kept however old", async () => {
  const { root, repo, realLane } = aliasedLaneFixture();
  let upstreamProbed = false;
  const summary = await runAdhocLaneReapRung(cfg(root), () => {}, {
    pidNamespace: fixturePidNamespace,
    enabled: () => true, // ARMED: a keep here is the doctrine, not the survey
    reap: ((r: string, o: Record<string, unknown>) =>
      reapStaleWorktreesAsync(r, {
        ...o,
        branchIsLiveUpstream: () => {
          upstreamProbed = true;
          return true; // an open, unmerged PR
        },
      })) as never,
  });
  assert.ok(summary);
  assert.ok(upstreamProbed, "the upstream probe must be REACHED — skipping it is the defect, not the symptom");
  assert.deepEqual(summary.reaped, [], "a live branch is never reaped, whatever spelling reached it");
  assert.ok(existsSync(realLane), "and the real directory survives");
  assert.doesNotMatch(git(["worktree", "list", "--porcelain"], repo), /^prunable/m);
});

test("W1-T2950: an UNRESOLVABLE canonical path is undecidable — it keeps, and removes and prunes nothing", () => {
  const { root, repo, lane } = laneFixture();
  const summary = reapStaleWorktrees(adhocLaneRoot(cfg(root)), {
    pidNamespace: fixturePidNamespace,
    now: () => Date.now(),
    isPidAlive: () => false,
    maxAgeMs: 1,
    // The one injected failure: canonicalization throws for every path. There is deliberately NO
    // fallback to the raw-string compare — falling back would reinstate the defect on exactly the
    // path where the evidence is weakest.
    realpath: () => {
      throw new Error("EIO: simulated canonicalization failure");
    },
  });
  assert.deepEqual(summary.reaped, [], "unknowable never destroys");
  assert.ok(existsSync(lane), "the directory survives");
  assert.ok(
    (summary.keptReasons ?? []).some((k) => k.reason === "registration-undecidable"),
    `the keep must be NAMED as undecidable, never silently folded into another reason — saw ${JSON.stringify(summary.keptReasons)}`,
  );
  assert.doesNotMatch(git(["worktree", "list", "--porcelain"], repo), /^prunable/m);
});

test("W1-T2950: a canonicalized candidate with NO matching registration is still removed as terminal debris", () => {
  // Criterion 4. The identity compare must not turn every unregistered directory into a keep —
  // `unregistered` is a PROVEN no-match and stays terminal, and only `undecidable` rescues. Without
  // this, the fix would trade a destroy-live-work bug for a reclaim-nothing one.
  const { root, repo } = laneFixture();
  const laneRoot = adhocLaneRoot(cfg(root));
  const debris = join(laneRoot, "hole-1-debris");
  mkdirSync(debris, { recursive: true }); // a real directory git has never registered
  const old = (Date.now() - ADHOC_LANE_REAP_GRACE_MS * 2) / 1000;
  utimesSync(debris, old, old);

  const summary = reapStaleWorktrees(laneRoot, {
    pidNamespace: fixturePidNamespace,
    now: () => Date.now(),
    isPidAlive: () => false,
    branchIsLiveUpstream: () => false,
  });
  assert.ok(
    summary.reaped.includes("hole-1-debris"),
    `an unregistered, aged directory is still terminal — saw reaped=${JSON.stringify(summary.reaped)} kept=${JSON.stringify(summary.keptReasons)}`,
  );
  assert.ok(!existsSync(debris), "and it is actually gone");
  assert.doesNotMatch(git(["worktree", "list", "--porcelain"], repo), /^prunable/m);
});

test("W1-T2950: canonical paths are ONLY comparison keys — removal and the ledger keep the original spelling", () => {
  // Criterion 5. The canonical form must never leak into what is removed or reported: a summary
  // naming a /private/var path for a lane the operator cut at /var is a different directory as far
  // as any later reader is concerned.
  const { root, repo, realLane } = aliasedLaneFixture();
  const laneRoot = adhocLaneRoot(cfg(root));
  const summary = reapStaleWorktrees(laneRoot, {
    pidNamespace: fixturePidNamespace,
    now: () => Date.now(),
    isPidAlive: () => false,
    branchIsLiveUpstream: () => false, // branch gone: the lane IS terminal, so removal runs
  });
  for (const name of summary.reaped) {
    assert.doesNotMatch(name, /^\//, `the ledger records a lane NAME, never an absolute canonical path — saw ${name}`);
  }
  assert.ok(!existsSync(realLane), "the real lane was removed through its parent");
  // THE PARENT CONTRACT: removal routed through git, so no admin record is stranded. That is the
  // 2026-07-31 defect and #3981's fix, and the identity change must not have bypassed it.
  assert.doesNotMatch(git(["worktree", "list", "--porcelain"], repo), /^prunable/m);
});
