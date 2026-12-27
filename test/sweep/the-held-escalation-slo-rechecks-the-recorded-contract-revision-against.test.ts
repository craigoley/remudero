import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { OpenIssue } from "#src/lib/escalate.js";
import { OPS_CATALOG_OUTCOMES } from "#src/lib/ops-catalog-source.js";
import type { Plan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { allowGhRefusals } from "#test/setup/tmp-hygiene.js";
import {
  buildSweepEffects, HELD_ESCALATION_SLO_MS, runSweep, type FreshTaskContractRevision, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

// W1-T16018. Past HELD_ESCALATION_SLO_MS an open needs-human escalation is read as a hold the ladder clears, unless the
// issue still stands: openEscalationStandDownReason compares the contract revision the issue recorded with the CURRENT one.
// The pass's own revision can lag the catalog, so the SLO branch compares the recorded one with a fresh catalog read.

const MIN = 60_000;
const NOW = Date.parse("2026-12-27T06:00:00.000Z");
const stamp = (offset = 0) => new Date(NOW + offset).toISOString();
const TASK = "W1-T16018";
const RUN = "held-escalation-recheck-run";
const HEAD = "a1b2c3d".padEnd(40, "0");
const prUrl = (n: number) => `https://github.com/acme/remudero/pull/${n}`;

interface Fixture {
  rows: Record<string, unknown>[];
  fresh: string[];
  disposed: (pr: number) => Record<string, unknown> | undefined;
  recheck: () => Record<string, unknown>[];
  sweep: () => Promise<unknown>;
  prs: OpenPrView[];
}

/** `recorded: null` is an issue with no Contract line; `heldForMs` is how long the escalation has stood. */
function fixture(t: { after: (fn: () => void) => void }, opts: {
  recorded: string | null; heldForMs?: number; fresh?: (taskId: string) => Promise<FreshTaskContractRevision>;
  seam?: boolean; pass?: string; alsoOpen?: string[]; prNumbers?: number[]; taskIds?: string[];
}): Fixture {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}held-recheck-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const heldForMs = opts.heldForMs ?? HELD_ESCALATION_SLO_MS + 10 * MIN;
  const numbers = opts.prNumbers ?? [15404];
  const tasks = opts.taskIds ?? numbers.map(() => TASK);
  const rows: Record<string, unknown>[] = [];
  const open: OpenIssue[] = [];
  const prs: OpenPrView[] = numbers.map((number, i) => {
    const taskId = tasks[i]!;
    rows.push({ step: "sweep.disposed", pr_number: number, head_sha: HEAD, task_id: taskId, run_id: RUN,
      disposition: "blocked-fixable", acted: false, open_escalation_hold_since: stamp(-heldForMs), ts: stamp(-heldForMs) });
    open.push({ number: 100 + i, url: `https://github.com/acme/remudero/issues/${100 + i}`, title: `[BLOCKED] ${taskId}`,
      body: `**Task:** ${taskId}\n**Class:** BLOCKED\n${prUrl(number)}\n**Head:** ${HEAD}\n**Cause:** review\n` +
        (opts.recorded === null ? "" : `**Contract:** ${opts.recorded}\n`) });
    return {
      prNumber: number, prUrl: prUrl(number), taskId, headSha: HEAD, headRefName: `run-${taskId}-1793254254355`,
      checksState: "green", reviewState: "failure",
      unmetCriteria: [{ claim: "the sweep rechecks the revision", proof: `unit test: ${taskId}`, met: false, reason: "no test",
        proof_exec: "executed_pass" }],
      priorStrikes: 1, autoMergeArmed: false, lastActivityAt: stamp(-heldForMs), body: `Builds it.\n\nRemudero-Task: ${taskId}\n`,
    } as OpenPrView;
  });
  // Further open issues of the same question, each recording its own revision (a contract amended and reverted).
  for (const [i, revision] of (opts.alsoOpen ?? []).entries()) {
    const base = open[0]!;
    open.push({ ...base, number: 200 + i, url: `https://github.com/acme/remudero/issues/${200 + i}`,
      body: base.body!.replace(/\*\*Contract:\*\* \S+/, `**Contract:** ${revision}`) });
  }
  const fresh: string[] = [];
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", repoRoot: root, config: { root, claudeBin: "/bin/true" } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan, ledgerPath: join(root, "ledger.ndjson"), runId: RUN,
    log: () => undefined, ghRunImpl: () => undefined, nowMsImpl: () => NOW,
    readJsonImpl: async () => ({ user: { login: "remudero-fleet[bot]" } }),
  });
  void effects;
  const deps = {
    // The pass's own reading: it already moved on from what the issue recorded.
    readTaskContractRevision: () => opts.pass ?? "contract-NEW",
    ...(opts.seam === false ? {} : { readFreshTaskContractRevision: async (taskId: string) => {
      fresh.push(taskId);
      return opts.fresh!(taskId);
    } }),
    readOpenEscalations: async () => open,
    arm: () => undefined, close: () => undefined, updateBranch: () => "updated" as const,
    dispatchFix: () => undefined, escalate: () => undefined,
    claimFixAdmission: () => ({ admitted: true }),
    readLiveState: (c: OpenPrView) => ({ ok: true as const, state: "OPEN" as const, headSha: c.headSha }),
    ledgerPath: join(root, "ledger.ndjson"), runId: RUN,
    readLedger: () => rows, appendLine: (_path: string, row: Record<string, unknown>) => { rows.push({ ts: stamp(), ...row }); },
    now: () => NOW, log: () => undefined,
  } as unknown as SweepDeps;
  return {
    rows, fresh, prs,
    disposed: (pr) => rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === pr && r.run_id === RUN && r.acted !== undefined &&
      r.ts === stamp()),
    recheck: () => rows.filter(r => r.step === "sweep.held_escalation.recheck"),
    sweep: () => runSweep(prs, deps),
  };
}

const heldPast = (f: Fixture, pr: number): boolean =>
  f.rows.some(r => r.step === "sweep.disposed" && r.pr_number === pr && r.ts === stamp() && r.disposition === "refused-escalate" &&
    /unanswered past the held-escalation SLO/.test(String(r.stand_down_reason ?? r.reason ?? "")));

test("W1-T16018 criterion 1: an equal fresh revision keeps the open escalation held past its SLO", async (t) => {
  const f = fixture(t, { recorded: "contract-A", fresh: async () => ({ outcome: "revision", revision: "contract-A" }) });
  await f.sweep();
  assert.deepEqual(f.fresh, [TASK]);
  assert.equal(f.recheck().length, 1);
  assert.equal(f.recheck()[0]!.outcome, "equal");
  assert.equal(f.recheck()[0]!.recorded, "present");
  assert.ok(heldPast(f, 15404), "the hold stood past the SLO, so the ladder acts on it");
});

test("W1-T16018 criterion 2: a changed fresh revision releases the open escalation hold past its SLO", async (t) => {
  // The pass's own reading equals the recorded one (a stale catalog): only the fresh read sees the amendment.
  const f = fixture(t, { recorded: "contract-A", pass: "contract-A",
    fresh: async () => ({ outcome: "revision", revision: "contract-B" }) });
  await f.sweep();
  assert.equal(f.recheck()[0]!.outcome, "changed");
  assert.equal(heldPast(f, 15404), false, "the changed contract re-admits the fix instead of holding");
});

test("W1-T16018 criterion 3: an issue with no Contract line skips the fresh read and keeps the stand-down", async (t) => {
  const f = fixture(t, { recorded: null, fresh: async () => ({ outcome: "revision", revision: "contract-B" }) });
  await f.sweep();
  assert.deepEqual(f.fresh, [], "no recorded revision, no fresh read");
  assert.equal(f.recheck().length, 1);
  assert.equal(f.recheck()[0]!.recorded, "missing");
  assert.equal(f.recheck()[0]!.outcome, "skipped");
  assert.ok(heldPast(f, 15404), "the head-only stand-down stands");
});

for (const [name, result] of [
  ["an unreadable fresh catalog read keeps the stand-down and ledgers its outcome code",
    { outcome: "unreadable", code: "ref_moved" } as FreshTaskContractRevision],
  ["an absent fresh revision keeps the stand-down as an unreadable one does", { outcome: "absent" } as FreshTaskContractRevision],
] as const) {
  test(`W1-T16018 criterion 4: ${name}`, async (t) => {
    const f = fixture(t, { recorded: "contract-A", fresh: async () => result });
    await f.sweep();
    assert.equal(f.recheck()[0]!.outcome, result.outcome);
    assert.equal(f.recheck()[0]!.outcome_code, result.outcome === "unreadable" ? "ref_moved" : undefined);
    assert.ok(heldPast(f, 15404), "no positively observed change, so the stand-down stands");
  });
}

test("W1-T16018 criterion 4: a fresh read that throws is ledgered unreadable and keeps the stand-down", async (t) => {
  const f = fixture(t, { recorded: "contract-A", fresh: async () => { throw new Error("transport detail that must not be ledgered"); } });
  await f.sweep();
  assert.equal(f.recheck()[0]!.outcome, "unreadable");
  assert.equal(f.recheck()[0]!.outcome_code, "read_failed");
  assert.equal(JSON.stringify(f.rows).includes("transport detail"), false, "only the outcome code is ledgered");
  assert.ok(heldPast(f, 15404));
});

test("W1-T16018 criterion 5: the fresh catalog read runs only past the SLO and at most once per pass", async (t) => {
  const inside = fixture(t, { recorded: "contract-A", heldForMs: HELD_ESCALATION_SLO_MS - 10 * MIN,
    fresh: async () => ({ outcome: "revision", revision: "contract-A" }) });
  await inside.sweep();
  assert.deepEqual(inside.fresh, [], "inside the SLO nothing is read");
  assert.deepEqual(inside.recheck(), []);
  const twice = fixture(t, { recorded: "contract-A", prNumbers: [15404, 15405], taskIds: [TASK, TASK],
    fresh: async () => ({ outcome: "revision", revision: "contract-A" }) });
  await twice.sweep();
  assert.deepEqual(twice.fresh, [TASK], "two held PRs of one task read the catalog once");
  assert.equal(twice.recheck().length, 2, "each PR still ledgers its own recheck");
});

test("W1-T16018: without the fresh seam the pass's own revision decides, as before", async (t) => {
  const f = fixture(t, { recorded: "contract-A", pass: "contract-B", seam: false });
  await f.sweep();
  assert.deepEqual(f.recheck(), []);
  assert.equal(heldPast(f, 15404), false);
});

test("W1-T16018: the production default reads the reloaded public plan first and answers absent for a task nothing holds", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}held-recheck-default-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const task = { id: TASK, title: "t", files: ["src/lib/sweep.ts"], acceptance: [] };
  const reloaded = { tasks: [task], byId: new Map([[TASK, task]]) } as unknown as Plan;
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", repoRoot: root, config: { root, claudeBin: "/bin/true" } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan, ledgerPath: join(root, "ledger.ndjson"), runId: RUN,
    log: () => undefined, ghRunImpl: () => undefined, nowMsImpl: () => NOW, reloadPlanForFixImpl: () => reloaded,
    readJsonImpl: async () => ({ user: { login: "remudero-fleet[bot]" } }),
  });
  const read = effects.readFreshTaskContractRevision!;
  const found = await read(TASK);
  assert.equal(found.outcome, "revision");
  assert.equal(found.outcome === "revision" ? found.revision : undefined, effects.readTaskContractRevision!(TASK));
  assert.deepEqual(await read("W1-T0"), { outcome: "absent" });
});

test("W1-T16018: the production default names the closed outcome code when the destination names no repository", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}held-recheck-norepo-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", repoRoot: root, config: { root, claudeBin: "/bin/true" } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan, ledgerPath: join(root, "ledger.ndjson"), runId: RUN,
    log: () => undefined, ghRunImpl: () => undefined, nowMsImpl: () => NOW, reloadPlanForFixImpl: () => undefined,
    opsCatalogForContract: { repository: undefined, current: () => undefined },
    readJsonImpl: async () => ({ user: { login: "remudero-fleet[bot]" } }),
  });
  assert.deepEqual(await effects.readFreshTaskContractRevision!(TASK), { outcome: "unreadable", code: "source_absent" });
});

// A standalone `rmd sweep` wires no `opsCatalogForContract`: the host's plan destination names the catalog it rechecks against.
function standaloneEffects(t: { after: (fn: () => void) => void }, destination: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}held-recheck-standalone-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  if (destination !== undefined) writeFileSync(join(root, "state", "plan-destination.json"), destination);
  return buildSweepEffects({
    owner: "acme", repo: "remudero", repoRoot: root, config: { root, claudeBin: "/bin/true" } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan, ledgerPath: join(root, "ledger.ndjson"), runId: RUN,
    log: () => undefined, ghRunImpl: () => undefined, nowMsImpl: () => NOW, reloadPlanForFixImpl: () => undefined,
    readJsonImpl: async () => ({ user: { login: "remudero-fleet[bot]" } }),
  });
}

test("W1-T16018 criterion 4: a standalone sweep whose plan destination file is unreadable reads unreadable, never absent", async (t) => {
  const effects = standaloneEffects(t, "{ not json");
  assert.deepEqual(await effects.readFreshTaskContractRevision!(TASK), { outcome: "unreadable", code: "unreadable" });
});

test("W1-T16018 criterion 2: a standalone sweep with a named plan destination reads that catalog, not nothing", async (t) => {
  // The production default reads the catalog through the real api: the shared stub refuses its gh call, which is the unreadable arm.
  allowGhRefusals("the production default's catalog read shells out to gh; its refusal is the unreadable outcome under test");
  const effects = standaloneEffects(t, JSON.stringify({ repository: "acme/remudero-ops-nonexistent", kinds: ["task"] }));
  const read = await effects.readFreshTaskContractRevision!(TASK);
  // The destination is read through the default catalog api; with no reachable catalog it is a closed outcome code.
  assert.notDeepEqual(read, { outcome: "absent" }, "the destination catalog is consulted");
  if (read.outcome === "unreadable") assert.ok(OPS_CATALOG_OUTCOMES.includes(read.code as never), `closed outcome code: ${read.code}`);
});

test("W1-T16018 criterion 1: an older open issue of the reverted contract keeps the hold when the newer one is of another", async (t) => {
  // Issue A (listed first) was asked under contract-A; B under contract-B. The task is now back at B, and the pass has not seen it.
  for (const pass of ["contract-A", "contract-B"]) {
    const f = fixture(t, { recorded: "contract-A", alsoOpen: ["contract-B"], pass,
      fresh: async () => ({ outcome: "revision", revision: "contract-B" }) });
    await f.sweep();
    assert.equal(f.recheck()[0]!.outcome, "equal", `pass revision ${pass}`);
    assert.ok(heldPast(f, 15404), `the still-open B issue holds (pass revision ${pass})`);
  }
});
