import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readNativeOperatorNotes } from "#src/cli/commands/run-task-verb.js";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildSweepEffects, HELD_ESCALATION_SLO_MS, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

// W1-T11611: the fix-progress judge takes a model call, and a fix worker may push while it runs. The rebuild then closed a head
// nobody judged, and wrote its note only after the close. The production fence, notes and close effect run here; only GitHub,
// the judge and the clock are fakes.

const MIN = 60_000;
const NOW = Date.now();
const stamp = (offset = 0) => new Date(NOW + offset).toISOString();
const TASK = "W1-T11611-FIXTURE";
const PR = 17144;
const HEAD = "a1".repeat(20);
const PUSHED = "b2".repeat(20);
const RUN = "rebuild-fence-run";
const BRANCH = `run-${TASK}-1794312531179`;
const PENDING = "strike-ladder-pending";
type Row = Record<string, unknown>;

/** One pull request whose unanswered hold is past its SLO, so each pass asks the judge about a rebuild. */
function world(t: { after: (fn: () => void) => void }, opts: { onJudge?: () => void; judged?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}rebuild-fence-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const heldForMs = HELD_ESCALATION_SLO_MS + 10 * MIN;
  const rows: Row[] = [
    { step: "sweep.disposed", pr_number: PR, head_sha: HEAD, task_id: TASK, run_id: RUN, disposition: "blocked-fixable",
      acted: true, ts: stamp(-heldForMs - 20 * MIN) },
    { step: "fix.dispatch", task_id: TASK, head_sha: HEAD, run_id: RUN, mode: "reviewer-unmet", strike: 1, ts: stamp(-heldForMs - 19 * MIN) },
    { step: "fix.stood_down", task_id: TASK, head_sha: HEAD, run_id: RUN, site: "rung.needs_design", reason: "the design is missing",
      read_head_sha: HEAD, read_contract_revision: "contract-A", ts: stamp(-heldForMs) },
  ];
  const github = { state: "open", merged: false as unknown, head: { sha: HEAD, ref: BRANCH }, user: { login: "remudero-fleet[bot]" } };
  const events: string[] = [];
  const judged: string[] = [];
  const hooks: { read: () => unknown; closed: () => void; confirm: () => ReturnType<NonNullable<SweepDeps["readLiveState"]>> } = {
    read: () => github,
    closed: () => { github.state = "closed"; },
    confirm: () => ({ ok: true, state: github.merged === true ? "MERGED" : github.state.toUpperCase(), headSha: github.head.sha }),
  };
  const claim = join(root, "state", "inflight", `fix--acme--remudero--${BRANCH}.lock`);
  const claimHolder = () => existsSync(claim) ? String(JSON.parse(readFileSync(claim, "utf8")).run_id) : "nobody";
  /** A fix round of this process takes the branch claim; the result frees it. */
  const holdClaim = () => {
    mkdirSync(join(root, "state", "inflight"), { recursive: true });
    writeFileSync(claim, JSON.stringify({ pid: process.pid, run_id: "fix-round", startedAt: stamp() }));
    return () => rmSync(claim);
  };
  const config = { root, claudeBin: "/bin/true" } as Config;
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", repoRoot: root, config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan, ledgerPath: join(root, "ledger.ndjson"), runId: RUN,
    log: () => undefined, nowMsImpl: () => NOW, fixBranchClaimKeyImpl: (...key: string[]) => ["fix", ...key].join("--"),
    ghRunImpl: (_file, args) => {
      assert.deepEqual(args.slice(0, 2), ["pr", "close"]);
      events.push(`close under ${claimHolder()}`);
      hooks.closed();
    },
    readJsonImpl: async (_args: string[], read?: { fresh?: boolean }) => {
      if (read?.fresh) events.push(`fresh read under ${claimHolder()}`);
      return read?.fresh ? hooks.read() : github;
    },
  });
  const deps = {
    strikeLadder: { ...effects.strikeLadder!, appendNote: (entry) => {
      events.push(`note ${entry.author}`);
      return effects.strikeLadder!.appendNote(entry);
    } },
    withRebuildCloseFence: effects.withRebuildCloseFence,
    close: effects.close,
    ...(opts.judged === false ? {} : { fixProgressJudge: async (input) => {
      judged.push(String(input.parkedReason));
      opts.onJudge?.();
      return { verdict: "change-approach", reason: "the same round stood down twice", approach: "start again from main" };
    } }),
    readTaskContractRevision: () => "contract-A",
    arm: () => { events.push("arm"); }, dispatchFix: () => { events.push("fix"); }, escalate: () => { events.push("escalate"); },
    updateBranch: () => { events.push("refresh"); return "updated"; },
    claimFixAdmission: () => ({ admitted: true }),
    readLiveState: (_pr, fresh) => {
      if (github.state !== "open" || events.some(e => e.startsWith("close"))) events.push(`confirm ${fresh ? "fresh" : "cached"}`);
      return events.at(-1)?.startsWith("confirm") ? hooks.confirm() : { ok: true, state: "OPEN", headSha: HEAD };
    },
    ledgerPath: join(root, "ledger.ndjson"), runId: RUN,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: stamp(), ...row }); }, now: () => NOW, log: () => undefined,
  } as SweepDeps;
  const pr: OpenPrView = {
    prNumber: PR, prUrl: `https://github.com/acme/remudero/pull/${PR}`, taskId: TASK, headSha: HEAD, headRefName: BRANCH,
    checksState: "green", reviewState: "failure", priorStrikes: 1, autoMergeArmed: false, lastActivityAt: stamp(-heldForMs),
    unmetCriteria: [{ claim: "the close is fenced", proof: "unit test: W1-T11611", met: false, reason: "it is not", proof_exec: "executed_pass" }],
    strikeHistory: [{ strike: 1, mode: "reviewer-unmet", outcome: "NEEDS_DESIGN" }] as never,
    body: `Builds the remedy.\n\nRemudero-Task: ${TASK}\n`,
  };
  const of = (step: string) => rows.filter(row => row.step === `sweep.strike_ladder.${step}`);
  const notes = (author?: string) => effects.strikeLadder!.readNotes(TASK).filter(note => author === undefined || note.author === author);
  return { root, github, events, judged, hooks, effects, deps, pr, of, notes, claimHolder, holdClaim,
    /** The notes the task's next build reads, through the build's own reader. */
    promptNotes: () => readNativeOperatorNotes(config, "acme/remudero", root, TASK).map(note => note.note).join("\n"),
    closes: () => events.filter(e => e.startsWith("close")).length, sweep: () => runSweep([pr], deps) };
}

test("W1-T11611: a moved head stands the judged rebuild down", async (t) => {
  const cases: Record<string, { act: (w: ReturnType<typeof world>) => void; reason: RegExp; observed: string | null; before?: true }> = {
    "a push during the judgment": { act: (w) => { w.github.head.sha = PUSHED; }, reason: /changed after the judgment/, observed: PUSHED },
    "a merge during the judgment": { act: (w) => { w.github.merged = true; }, reason: /changed after the judgment/, observed: HEAD },
    "a close during the judgment": { act: (w) => { w.hooks.read = () => ({ ...w.github, state: "closed" }); },
      reason: /changed after the judgment/, observed: HEAD },
    "another branch at the judged head": { act: (w) => { w.github.head.ref = "other"; }, reason: /changed after the judgment/, observed: HEAD },
    "an unreadable answer": { act: (w) => { w.hooks.read = () => undefined; }, reason: /state is unreadable/, observed: null },
    "a failed read": { act: (w) => { w.hooks.read = () => { throw new Error("read refused"); }; }, reason: /read refused/, observed: null },
    "a fix round holding the claim": { act: (w) => { w.holdClaim(); },
      reason: /EEXIST/, observed: null },
    "a fence nobody wired": { act: (w) => { delete w.deps.withRebuildCloseFence; }, reason: /the close fence is not wired/, observed: null, before: true },
  };
  for (const [name, { act, reason, observed, before }] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const w = world(t, { onJudge: () => { if (!before) act(w); } });
      if (before) act(w); // the sweep copies its effects when it starts
      await w.sweep();
      assert.equal(w.judged.length, 1, "the judge ran first");
      assert.equal(w.closes(), 0, "nothing is closed");
      assert.deepEqual(w.notes(), [], "no note is written");
      assert.equal(w.of("requeued").length, 0);
      const held = w.of("held");
      assert.equal(held.length, 1, JSON.stringify(held));
      assert.match(String(held[0]!.reason), reason);
      assert.deepEqual([held[0]!.judged_head_sha, held[0]!.observed_head_sha], [HEAD, observed]);
      assert.equal(w.claimHolder(), name.includes("claim") ? "fix-round" : "nobody", "the fence frees its own claim and never another's");
    });
  }

  const w = world(t);
  assert.deepEqual(await w.effects.withRebuildCloseFence!({ ...w.pr, headRefName: undefined }, HEAD, () => assert.fail("note"),
    () => assert.fail("close")), { closed: false, reason: "the pull request's branch is unknown" });
});

test("W1-T11611: a held rebuild closes on the first later pass whose claim is free", async (t) => {
  const w = world(t);
  const release = w.holdClaim();
  for (let pass = 0; pass < 2; pass++) await w.sweep();
  assert.deepEqual([w.of("held").length, w.closes(), w.notes().length], [2, 0, 0], "every pass tries again and leaves a row");
  release();
  await w.sweep();
  assert.deepEqual([w.closes(), w.of("requeued").length, w.notes("strike-ladder").length], [1, 1, 1]);
});

test("W1-T11611: the rebuild note is written before the close", async (t) => {
  const w = world(t);
  await w.sweep();
  assert.deepEqual(w.events.slice(0, 5), [`fresh read under ${RUN}`, `note ${PENDING}`, `close under ${RUN}`, "confirm fresh", "note strike-ladder"]);
  assert.equal(w.claimHolder(), "nobody");
  const [pending] = w.notes(PENDING);
  assert.match(pending!.note, new RegExp(`^Rebuild close started, not yet confirmed\\. PR: ${w.pr.prUrl}; head: ${HEAD}\\n`));
  for (const part of [/start again from main/, /Failing checks\/tests: /, /Unmet claims: the close is fenced: it is not/, /Strike history: .*NEEDS_DESIGN/])
    assert.match(pending!.note, part);
  assert.doesNotMatch(pending!.note, /Closed PR/, "the pending note never claims the close is done");
  assert.match(w.notes("strike-ladder")[0]!.note, new RegExp(`\\nClosed PR: ${w.pr.prUrl}; head: ${HEAD}\\nFailing checks/tests: `));
  assert.deepEqual(w.of("requeued").map(row => row.rebuild), [1]);

  const refused = world(t);
  refused.deps.strikeLadder!.appendNote = () => false;
  await refused.sweep();
  assert.equal(refused.closes(), 0, "a note that cannot be written keeps the pull request open");
  assert.match(String(refused.of("held")[0]!.reason), /the pending rebuild note could not be written/);
  assert.deepEqual([refused.of("held")[0]!.observed_head_sha, refused.claimHolder()], [HEAD, "nobody"]);

  const uncounted = world(t);
  const append = uncounted.deps.strikeLadder!.appendNote;
  uncounted.deps.strikeLadder!.appendNote = (entry) => entry.author === PENDING && append(entry);
  await uncounted.sweep();
  assert.deepEqual([uncounted.closes(), uncounted.of("requeued").length], [1, 0]);
  assert.match(uncounted.promptNotes(), /Rebuild close started[^]*start again from main/, "the rebuild's prompt still says why");
});

test("W1-T11611: an unconfirmed close spends no rebuild cap", async (t) => {
  const moved = world(t);
  moved.hooks.closed = () => undefined; // GitHub accepts the close, and the pull request still reads open
  for (let pass = 0; pass < 3; pass++) await moved.sweep();
  assert.equal(moved.closes(), 3, "each later pass tries again");
  assert.equal(moved.of("close_unconfirmed").length, 3);
  const [row] = moved.of("close_unconfirmed");
  assert.deepEqual([row!.task_id, row!.pr_number, row!.expected_head_sha, row!.observed_head_sha, row!.observed_state], [TASK, PR, HEAD, HEAD, "OPEN"]);
  assert.deepEqual([moved.of("requeued").length, moved.notes("strike-ladder").length], [0, 0]);
  assert.equal(moved.notes(PENDING).length, 1, "a retry reuses the head's pending note");
  assert.match(moved.judged[0]!, /^rebuild: 0 previous rebuilds; \[\]/);
  assert.equal(new Set(moved.judged.map(text => text.split(";")[0])).size, 1, "every pass sees the same rebuild count");
  moved.hooks.closed = () => { moved.github.state = "closed"; };
  await moved.sweep();
  assert.deepEqual(moved.of("requeued").map(r => r.rebuild), [1], "the confirmed close is the first one counted");

  for (const [name, confirm] of Object.entries({
    refused: () => ({ ok: false }), thrown: () => { throw new Error("offline"); }, "other head": () => ({ ok: true, state: "CLOSED", headSha: PUSHED }),
  })) {
    const w = world(t);
    w.hooks.confirm = confirm;
    await w.sweep();
    assert.deepEqual([w.closes(), w.of("close_unconfirmed").length, w.of("requeued").length, w.notes("strike-ladder").length], [1, 1, 0, 0], name);
    assert.equal(w.of("close_unconfirmed")[0]!.observed_head_sha, name === "other head" ? PUSHED : null);
    // The close may have landed, and the task's next build then starts from this note.
    assert.match(w.promptNotes(), /Rebuild close started[^]*start again from main/);
  }

  const landed = world(t);
  landed.hooks.closed = () => { landed.github.state = "closed"; throw new Error("the command timed out"); };
  await landed.sweep();
  assert.deepEqual([landed.of("requeued").length, landed.notes("strike-ladder").length], [1, 1], "GitHub says it closed, so it is counted");

  const failed = world(t);
  failed.hooks.closed = () => { throw new Error("close rejected"); };
  await failed.sweep();
  assert.match(String(failed.of("close_unconfirmed")[0]!.reason), /close was not confirmed at the judged head; no rebuild counted: .*close rejected/);
  assert.equal(failed.claimHolder(), "nobody");
});

test("W1-T11611: an unjudged rebuild keeps its current behaviour", async (t) => {
  const w = world(t, { judged: false });
  w.deps.withRebuildCloseFence = () => assert.fail("an unjudged rebuild takes no fence");
  await w.sweep();
  assert.deepEqual(w.events.slice(0, 3), ["close under nobody", "confirm cached", "note strike-ladder"]);
  assert.deepEqual([w.of("requeued").length, w.notes().length], [1, 1]);

  const open = world(t, { judged: false });
  open.hooks.closed = () => undefined;
  await open.sweep();
  assert.deepEqual([open.closes(), open.notes().length, open.of("requeued").length, open.of("close_unconfirmed").length], [1, 0, 0, 0]);
});
