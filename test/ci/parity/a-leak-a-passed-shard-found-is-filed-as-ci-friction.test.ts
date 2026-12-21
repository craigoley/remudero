/**
 * W1-T17737: a ci-shard that passes after its test pool failed leaves no red check, so the leak its search
 * names (W1-T17701) reached no automated reader. These tests run the ci-friction gardener's real pass over the
 * artifacts GitHub lists, and read the task it files and the rows it keeps.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { parse } from "yaml";

import { CI_FRICTION_LEDGER_STEPS, ciFrictionGardenSpec, ciFrictionRoundsFromLedger } from "#src/lib/ci-friction-gardener.js";
import { locateCiFrictionOwner, poolLeakLeaker, type OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { runGarden, type GardenerDeps } from "#src/lib/gardener.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { poolLeakFromFinding, readPoolLeakFindings } from "#src/lib/pool-leak-findings.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const LISTED = "2026-12-21T10:00:00Z";
const LEAKER = "test/b.test.ts";
const VICTIM = "test/d.test.ts";
const SHA = "a".repeat(40);
const CENSUS = "scripts/pure-test-pool.mjs";

const finding = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ label: "ci-shard 3/8", headSha: SHA, poolMs: 240_000, leaker: LEAKER, victim: VICTIM, ...over });

/** An artifact zip with stored members, as GitHub serves one. */
function zipOf(members: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(members)) {
    const [path, data] = [Buffer.from(name), Buffer.from(text)];
    const local = Buffer.concat([Buffer.alloc(30), path, data]);
    const central = Buffer.concat([Buffer.alloc(46), path]);
    for (const [b, signature, at] of [[local, 0x04034b50, 14], [central, 0x02014b50, 16]] as const) {
      b.writeUInt32LE(signature, 0);
      b.writeUInt32LE(crc32(data), at);
      b.writeUInt32LE(data.length, at + 4);
      b.writeUInt32LE(data.length, at + 8);
      b.writeUInt16LE(path.length, at + 12);
    }
    central.writeUInt32LE(offset, 42);
    parts.push(local);
    directory.push(central);
    offset += local.length;
  }
  const listing = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length, 8);
  end.writeUInt16LE(directory.length, 10);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, listing, end]);
}

interface Hosted { run: number; members?: Record<string, string>; branch?: string; fork?: boolean; expired?: boolean }

/** The three `gh` reads the gardener makes: one listing, each run's zip, and the pull request a commit belongs to. */
function searches(hosted: Hosted[], opts: { listing?: string; pulls?: string; zipFails?: number } = {}) {
  const artifacts = hosted.map((h) => ({ id: h.run + 1000, name: "pool-leak-findings", expired: h.expired ?? false, created_at: LISTED,
    workflow_run: { id: h.run, head_branch: h.branch ?? "main", repository_id: 1, head_repository_id: h.fork ? 2 : 1 } }));
  const shim = ghShim([
    { when: "actions/artifacts?name=pool-leak-findings", stdout: opts.listing ?? JSON.stringify({ artifacts }) },
    { when: `commits/${SHA}/pulls`, stdout: opts.pulls ?? JSON.stringify([{ number: 41, merged_at: LISTED }]) },
  ]);
  for (const h of hosted) {
    const stdoutFile = join(shim.dir, `${h.run}.zip`);
    writeFileSync(stdoutFile, zipOf(h.members ?? { "finding-3.json": finding() }));
    shim.addRoute({ when: `artifacts/${h.run + 1000}/zip`, ...(opts.zipFails === h.run ? { stderr: "HTTP 502", exit: 1 } : { stdoutFile }) });
  }
  return { calls: () => shim.calls().length, read: (args: string[]) => execFileSync(join(shim.dir, "gh"), args, { stdio: ["ignore", "pipe", "pipe"] }) };
}

function pull(records: LedgerRecord[], gh: ReturnType<typeof searches>) {
  const logged: Array<Record<string, unknown>> = [];
  const rows = readPoolLeakFindings({ owner: "acme", repo: "remudero", records, read: gh.read, log: (step, fields) => { logged.push({ step, ...fields }); } });
  return { rows: rows as unknown as LedgerRecord[], logged };
}

const search = (exists: (file: string) => boolean): OwnerSearch => ({ filesContaining: () => [], fileExists: exists });

test("W1-T17737 a leak a passed shard found is filed against the pool census", () => {
  const repo = gitRepo({ kind: "ci-friction-pool-leak" });
  for (const file of [CENSUS, LEAKER, VICTIM]) {
    mkdirSync(join(repo.dir, file, ".."), { recursive: true });
    writeFileSync(join(repo.dir, file), "export {};\n");
  }
  repo.git("add", CENSUS, LEAKER, VICTIM);
  repo.git("commit", "-q", "-m", "seed the pool");
  const stateDir = join(repo.dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const gh = searches([{ run: 7 }]);
  const landed: string[][] = [];
  const rows: Array<Record<string, unknown>> = [];
  const deps: GardenerDeps = {
    stateDir, repoRoot: repo.dir, seed: 1, clock: clockFromMillisFn(() => NOW),
    openWorkspace: () => ({ root: repo.dir, branch: "ci-friction-garden-1", dispose: () => {},
      land: (opts) => (landed.push(opts.paths), "https://github.com/acme/remudero/pull/1") }),
    log: (step, extra) => { rows.push({ step, ...extra }); },
  };
  const spec = ciFrictionGardenSpec(deps, {
    ledgerRecords: () => [],
    poolLeaks: (records) => readPoolLeakFindings({ owner: "acme", repo: "remudero", records, read: gh.read, log: deps.log }) as unknown as LedgerRecord[],
    planState: () => ({ tasks: [] }),
    ownerSearch: search((file) => existsSync(join(repo.dir, file))),
    mintTaskId: () => "W1-T99990",
  });
  const pass = runGarden(spec, deps);
  assert.equal(pass.prUrl, "https://github.com/acme/remudero/pull/1", JSON.stringify(rows));
  const text = readFileSync(join(repo.dir, landed[0]![0]!), "utf8");
  const task = loadPlanFromYaml(text, landed[0]![0]!).tasks[0]!;
  assert.equal(task.origin, `ci-friction:check:pool-leak:${LEAKER}`);
  assert.equal(task.files?.[0], CENSUS, "the owner is what admits a file to the shared process");
  assert.match(task.acceptance![0]!.claim, /no longer admits test\/b\.test\.ts to the shared process/);
  assert.match(text, /PR #41 at 2026-12-21T10:00:00Z: ci-shard 3\/8 passed after its test pool failed: test\/b\.test\.ts leaks into test\/d\.test\.ts/);
  assert.doesNotMatch(text, /fix round is dispatched or the failure heals/, "no fix round is claimed for a shard that passed");
  assert.ok(rows.some((row) => row.step === "ci-friction.stage" && row.name === "pool_leak_read"));
});

test("W1-T17737 a search run is read once, and its row prices the leak on every later pass", () => {
  const gh = searches([{ run: 7 }, { run: 8, members: { "finding-1.json": finding({ leaker: null, victim: null }) } }]);
  const first = pull([], gh);
  assert.deepEqual(first.rows.map((row) => [row.workflow_run_id, (row as { leaks?: unknown[] }).leaks?.length]), [["7", 1], ["8", 0]]);
  assert.ok(CI_FRICTION_LEDGER_STEPS.includes(String(first.logged[0]!.step)), "the gardener's history read keeps the row");
  const spent = gh.calls();
  assert.deepEqual(pull(first.rows, gh).rows, []);
  assert.equal(gh.calls() - spent, 1, "a later pass spends the listing alone");

  const [round, ...others] = ciFrictionRoundsFromLedger([...first.rows, ...first.rows]);
  assert.deepEqual(others, [], "a row read twice is one cost");
  assert.deepEqual([round!.pr, round!.cause, round!.minutes, round!.at], [41, { kind: "check", name: `pool-leak:${LEAKER}` }, 4, LISTED]);
  const alone = pull([], searches([{ run: 9, members: { "finding-2.json": finding({ victim: LEAKER }) } }]));
  assert.match(ciFrictionRoundsFromLedger(alone.rows)[0]!.detail!, /test\/b\.test\.ts fails without process isolation$/);
});

test("W1-T17737 only a search run on this repository's main prices a cause", () => {
  const gh = searches([{ run: 1, branch: "run-W1-T1-1" }, { run: 2, fork: true }, { run: 3, expired: true }]);
  assert.deepEqual(pull([], gh), { rows: [], logged: [] });
  assert.equal(gh.calls(), 1, "none of them is downloaded");
  const refused = pull([], searches([{ run: 4, members: {
    "finding-1.json": finding({ leaker: "test/../src/x.test.ts" }), "finding-2.json": finding({ poolMs: 0 }),
    "finding-3.json": finding({ headSha: "main" }), "finding-4.json": "{",
  } }]));
  assert.equal((refused.rows[0] as { refused?: unknown[] }).refused?.length, 4);
  assert.deepEqual(ciFrictionRoundsFromLedger(refused.rows), []);
  assert.deepEqual(poolLeakFromFinding(finding({ label: 3 })), { headSha: SHA, leak: { shard: "ci-shard", leaker: LEAKER, victim: VICTIM, minutes: 4 } });
});

test("W1-T17737 a finding that could not be read is logged and read again on the next pass", () => {
  for (const listing of ["{", "{}", "null"]) {
    const out = pull([], searches([], { listing }));
    assert.deepEqual([out.rows, out.logged.map((row) => [row.step, row.phase])], [[], [["ci-friction.pool_leaks_unread", "list"]]], listing);
  }
  const broken = pull([], searches([{ run: 7 }, { run: 8 }], { zipFails: 7 }));
  assert.deepEqual(broken.rows.map((row) => row.workflow_run_id), ["8"], "one unreadable run does not hide the next");
  assert.deepEqual(broken.logged.filter((row) => row.phase === "run").map((row) => row.workflow_run_id), ["7"]);
  assert.match(String(broken.logged.find((row) => row.phase === "run")!.reason), /HTTP 502/);
  assert.deepEqual(pull(broken.rows, searches([{ run: 7 }, { run: 8 }])).rows.map((row) => row.workflow_run_id), ["7"]);
  for (const pulls of ["[]", "{}"]) assert.match(String(pull([], searches([{ run: 7 }], { pulls })).logged[0]!.reason), /no merged pull request/);
});

test("W1-T17737 a leak whose file is gone has no owner, and no other cause reads as a leak", () => {
  const key = `check:pool-leak:${LEAKER}`;
  assert.deepEqual(locateCiFrictionOwner(key, [], search(() => true))?.files, [CENSUS]);
  assert.equal(locateCiFrictionOwner(key, [], search((file) => file !== LEAKER)), undefined);
  for (const other of [`check:test:${LEAKER}`, "check:pool-leak:test/../src/a.test.ts", "check:pool-leak:src/a.ts"]) assert.equal(poolLeakLeaker(other), undefined);
});

test("W1-T17737 the search workflow hands the gardener one artifact holding every finding", () => {
  type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> };
  const { jobs } = parse(readFileSync(join(REPO_ROOT, ".github/workflows/pool-leak-search.yml"), "utf8")) as { jobs: Record<string, { needs: string[]; steps: Step[] }> };
  const run = jobs.search!.steps.find((step) => step.run?.includes("pool-leak-search.mjs"))!;
  assert.match(run.run!, /--head "\$CI_HEAD" --output "\$RUNNER_TEMP\/pool-leak-finding\/finding-\$\{SHARD\}\.json"/);
  assert.equal(run.env!.CI_HEAD, "${{ github.event.workflow_run.head_sha }}");
  assert.deepEqual(jobs.collect!.needs, ["find", "search"]);
  const [download, upload] = jobs.collect!.steps;
  assert.deepEqual([download!.with!.pattern, download!.with!["merge-multiple"]], ["pool-leak-finding-*", true]);
  assert.deepEqual([upload!.with!.name, upload!.with!.path], ["pool-leak-findings", download!.with!.path]);
});
