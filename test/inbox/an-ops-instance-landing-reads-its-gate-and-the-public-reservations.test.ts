import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { Task } from "#src/lib/plan.js";
import { stagedTaskFiles, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planPrPreflightAtCommitAsync, type PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { buildSweepEffects, type BuildSweepEffectsDeps } from "#src/lib/sweep.js";
import { formatReservationAnchorMessage, taskIdReservationRef } from "#src/lib/task-id-reservation.js";
import { originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OWNER = "craigoley";
const PUBLIC = "remudero";
const OPS = "remudero-ops";
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const BAD_ID = "W1-T93001";
const GOOD_ID = "W1-T93002";
const REFUSED_ID = "W1-T93003";
const FINDING = "the task record is missing its title; give it a title";
const pathOf = (id: string) => `plan/tasks.d/${id}-fixture.yaml`;
/** The ops plan holds the public repository's records; that is what makes its own repository the plan destination. */
const OPS_HELD_PUBLIC_RECORD = { id: "W1-T93000", repo: PUBLIC } as Task;
const inputOf = (id: string, edit: boolean): TaskFileInput => ({
  relPath: pathOf(id), content: `- id: ${id}\n  repo: ${PUBLIC}\n  note: landing edit\n`,
  claim: `the landing edits ${id}`, proof: `grep: landing edit in ${pathOf(id)}`, ...(edit ? {} : { newFile: true }),
});

function anchor(origin: GitRepo, id: string, branch: string): string {
  const sha = origin.git("commit-tree", "main^{tree}", "-m",
    formatReservationAnchorMessage({ branch, startedAt: "2026-11-24T20:00:00Z" }));
  origin.git("update-ref", taskIdReservationRef(id), sha);
  return sha;
}

function fixture(t: TestContext, options: {
  instance?: string; named?: boolean; noPublicCheckout?: boolean; realPreflight?: boolean;
} = {}) {
  const { dir: root } = ownedFixtureDir(t, "ops-instance-landing");
  const { instance = OPS, named = false, noPublicCheckout = false, realPreflight = false } = options;
  const repo = named ? OPS : instance;
  const publicDir = join(root, PUBLIC);
  const opsDir = join(root, "repos", OPS);
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "repos"));
  const seed = { "plan/tasks.yaml": "[]\n", "README.md": root };
  const publicCode = realPreflight ? {
    "package.json": JSON.stringify({ scripts: { "lint-plan:fast": "node scripts/lib/argv.mjs --base origin/main" } }),
    ...Object.fromEntries([
      "scripts/lib/argv.mjs", "scripts/lib/git.mjs", "scripts/task-id-existence-check.mjs",
      "scripts/task-id-existence-baseline.json", "src/lib/reservation-chain.mjs",
    ].map(path => [path, readFileSync(join(REPO_ROOT, path), "utf8")])),
  } : {};
  const publicRepo = originWithClone(publicDir, { scope: t, seed: { ...seed, ...publicCode } });
  const opsRepo = originWithClone(opsDir, { scope: t, seed: {
    ...seed, ...(realPreflight ? { [pathOf(BAD_ID)]: `- id: ${BAD_ID}\n  repo: ${PUBLIC}\n` } : {}),
  } });
  if (noPublicCheckout) publicRepo.clone.cleanup();
  if (named) writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: `${OWNER}/${OPS}`, kinds: ["task"] }));
  const target = repo === OPS ? opsRepo : publicRepo;
  const targetRepository = `${OWNER}/${repo}`;
  const prUrl = `https://github.com/${targetRepository}/pull/12`;
  const jobLog = `repos/${targetRepository}/actions/jobs/34/logs`;
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const logReads: string[] = [];
  const preflights: Array<{ checkout: string; codeRoot?: string; bodyProofRoot?: string }> = [];
  const bodyProofFiles: boolean[] = [];
  const trace = join(root, "git-trace.ndjson");
  const pastTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => {
    if (pastTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = pastTrace;
  });
  const gitCalls = (): string[][] => readFileSync(trace, "utf8").trim().split("\n").flatMap(line => {
    const event = JSON.parse(line) as { event: string; argv?: string[] };
    return event.event === "start" && event.argv?.[1] === "-C" ? [event.argv.slice(2)] : [];
  });
  const branch = () => target.origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads/task-files-landing*");
  const head = () => target.origin.git("rev-parse", `refs/heads/${branch()}`);
  let open = false;
  let redHead: string | undefined;
  let reject: string | undefined;
  const effects = buildSweepEffects({
    owner: OWNER, repo: instance, localRepoName: PUBLIC, repoRoot: publicDir, config: { root } as Config,
    ledgerPath: join(root, "ledger.ndjson"), runId: "ops-landing", plan: { tasks: instance === PUBLIC ? [] : [OPS_HELD_PUBLIC_RECORD], byId: new Map() },
    ciGateRequired: [], log: (step, fields) => rows.push({ step, ...fields }),
    ghJsonImpl: args => {
      if (args[0] === "pr" && args[1] === "list") {
        assert.ok(args.includes(targetRepository));
        if (!open) return [];
        const headRefOid = head();
        return [{ url: prUrl, headRefOid, mergeable: "MERGEABLE", statusCheckRollup: headRefOid === redHead ? [{
          name: "ops-gate", status: "COMPLETED", conclusion: "FAILURE",
          detailsUrl: `https://github.com/${targetRepository}/actions/runs/23/job/34`,
        }] : [] }];
      }
      if (args[0] === "pr" && args[1] === "create") {
        assert.ok(args.includes(targetRepository));
        open = true;
        return prUrl;
      }
      if (args[0] === "api" && args.includes("PATCH")) return {};
      if (args[0] === "api" && args[1] === jobLog) {
        logReads.push(args[1]);
        return `2026-11-24T20:00:01.2000000Z ${pathOf(BAD_ID)}: ${FINDING}\n`;
      }
      throw new Error(`unexpected GitHub call: ${args.join(" ")}`);
    },
    planPrPreflightImpl: ((checkout, sha, pr) => {
      preflights.push({ checkout, codeRoot: pr.codeRoot, bodyProofRoot: pr.bodyProofRoot });
      if (realPreflight) return planPrPreflightAtCommitAsync(checkout, sha, pr, {
        destinationStateDir: () => stateDir,
        shardCensus: async () => ({ status: 0, output: "" }),
        checkProof: async (cwd) => {
          const path = join(cwd, pathOf(BAD_ID));
          const holdsEdit = existsSync(path) && readFileSync(path, "utf8").includes("note: landing edit");
          bodyProofFiles.push(holdsEdit);
          return holdsEdit ? 0 : 1;
        },
      });
      return reject !== undefined && pr.body.includes(pathOf(reject))
        ? { ok: false, failures: [{ check: "lint-plan", firstLine: `fixture refuses ${reject}` }], unreadable: [] }
        : GREEN;
    }) satisfies NonNullable<BuildSweepEffectsDeps["planPrPreflightImpl"]>,
  });
  const parked = effects.parkedPr!;
  const landingTarget = named ? { owner: OWNER, repo, checkoutDir: opsDir } : parked.planFilingTarget!;
  return {
    publicDir, opsDir, publicRepo, opsRepo, target, rows, logReads, preflights, bodyProofFiles, jobLog, branch, head, gitCalls,
    land: (...ids: string[]) => withLiveWritesAllowed(() => parked.landTaskFiles!(ids.map(id => inputOf(id, realPreflight)), landingTarget)),
    red: () => {
      redHead = head();
      writeFileSync(join(target.clone.dir, "README.md"), "main advanced\n");
      target.clone.git("commit", "-qam", "change the main tree");
      target.clone.git("push", "--quiet", "origin", "main");
    },
    headFiles: () => target.origin.git("diff", "--name-only", `main...${head()}`, "--", "plan/tasks.d").split("\n"),
    staged: () => stagedTaskFiles(root).map(file => file.relPath).sort(),
    setAsides: () => rows.filter(row => row.step === "task_files_landing.set_aside"),
    reject: (id: string) => { reject = id; },
  };
}

type Fixture = ReturnType<typeof fixture>;
const reservationCalls = (f: Fixture, id: string) => f.gitCalls()
  .filter(([, verb, ...args]) => ["ls-remote", "push"].includes(verb!) && args.some(arg => arg.endsWith(taskIdReservationRef(id))))
  .map(([cwd, verb]) => [cwd, verb]);
const publicRelease = (f: Fixture) => [[f.publicDir, "ls-remote"], [f.publicDir, "ls-remote"], [f.publicDir, "push"]];

async function seedLanding(f: Fixture) {
  const result = await f.land(BAD_ID, GOOD_ID);
  assert.equal(result.error, undefined);
  assert.deepEqual(f.headFiles(), [BAD_ID, GOOD_ID].map(pathOf));
}

test("W1-T15275 criterion 1: the ops instance sets aside the staged file named by its failed gate", async t => {
  const f = fixture(t);
  await seedLanding(f);
  f.red();
  const redHead = f.head();
  await f.land();
  assert.deepEqual({
    rebuilt: f.head() !== redHead,
    files: f.headFiles(),
    logs: f.logReads,
    setAside: f.setAsides().map(({ path, reason }) => ({ path, reason })),
  }, {
    rebuilt: true, files: [pathOf(GOOD_ID)], logs: [f.jobLog],
    setAside: [{ path: pathOf(BAD_ID), reason: `the plan destination gate refused it: ${FINDING} (run 23)` }],
  });
  assert.deepEqual(f.staged(), [pathOf(GOOD_ID)]);
});

test("W1-T15275 criterion 2: the ops landing reads and releases held reservations through the public checkout", async t => {
  const f = fixture(t);
  await seedLanding(f);
  for (const id of [BAD_ID, REFUSED_ID]) anchor(f.publicRepo.origin, id, f.branch());
  f.reject(REFUSED_ID);
  assert.equal((await f.land(REFUSED_ID)).refused?.[0]?.reservationReleased, true);
  assert.deepEqual(reservationCalls(f, REFUSED_ID), publicRelease(f));

  f.red();
  await f.land();
  assert.deepEqual(reservationCalls(f, BAD_ID), publicRelease(f));
  assert.equal(f.setAsides()[0]?.id_release, "released");
  for (const id of [BAD_ID, REFUSED_ID]) assert.equal(f.publicRepo.origin.git("ls-remote", ".", taskIdReservationRef(id)), "");
});

test("W1-T15275 criterion 2: without a public checkout the gate set-aside performs no reservation git and names why", async t => {
  const f = fixture(t, { noPublicCheckout: true });
  await seedLanding(f);
  const sha = anchor(f.opsRepo.origin, BAD_ID, f.branch());
  f.reject(REFUSED_ID);
  const refused = await f.land(REFUSED_ID);
  assert.equal(refused.refused?.[0]?.relPath, pathOf(REFUSED_ID));
  f.red();
  await f.land();
  assert.deepEqual([...reservationCalls(f, REFUSED_ID), ...reservationCalls(f, BAD_ID)], []);
  assert.equal(f.setAsides()[0]?.id_release, "unreadable");
  assert.match(String(f.setAsides()[0]?.id_release_detail), /no git of the public repository was given/);
  assert.equal(f.opsRepo.origin.git("rev-parse", taskIdReservationRef(BAD_ID)), sha);
});

test("W1-T15275 criterion 3: preflight uses public checks and reads PR-body proofs in the candidate plan", async t => {
  const f = fixture(t, { realPreflight: true });
  const result = await f.land(BAD_ID);
  assert.deepEqual(f.rows.filter(row => row.step === "plan_pr.preflight_unreadable").map(row => row.unreadable), []);
  assert.deepEqual(f.preflights, [{ checkout: f.opsDir, codeRoot: f.publicDir, bodyProofRoot: "plan" }]);
  assert.deepEqual(f.bodyProofFiles, [true]);
  assert.deepEqual(result.staged, [pathOf(BAD_ID)]);
});

test("W1-T15275 criterion 4: public sweep landings keep their git, preflight roots, reservations and gate handling", async t => {
  for (const named of [false, true]) {
    await t.test(named ? "host-selected plan destination" : "public repository", async sub => {
      const f = fixture(sub, { instance: PUBLIC, named });
      await seedLanding(f);
      anchor(f.publicRepo.origin, REFUSED_ID, f.branch());
      f.reject(REFUSED_ID);
      assert.equal((await f.land(REFUSED_ID)).refused?.[0]?.reservationReleased, true);
      assert.deepEqual(reservationCalls(f, REFUSED_ID), publicRelease(f));
      f.red();
      const redHead = f.head();
      await f.land();
      assert.notEqual(f.head(), redHead);
      assert.deepEqual(f.headFiles(), (named ? [GOOD_ID] : [BAD_ID, GOOD_ID]).map(pathOf));
      assert.deepEqual(f.logReads, named ? [f.jobLog] : []);
      const checkout = f.target.clone.dir;
      assert.deepEqual(f.gitCalls().filter(([, verb, ...args]) => verb === "push" && args.some(arg => arg.includes(":refs/heads/task-files-landing")))
        .map(([cwd]) => cwd), [checkout, checkout]);
      assert.ok(f.preflights.length > 0);
      assert.ok(f.preflights.every(pr => pr.checkout === checkout && pr.codeRoot === (named ? f.publicDir : undefined) &&
        pr.bodyProofRoot === (named ? "plan" : undefined)));
    });
  }
});
