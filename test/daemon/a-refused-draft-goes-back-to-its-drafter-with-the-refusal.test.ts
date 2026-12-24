/**
 * W1-T18636 — A DRAFT THE FILING REFUSED GOES BACK TO ITS DRAFTER WITH THE REFUSAL, AND AN EMPTY DRAFT IS NEVER READY.
 *
 * MEASURED 2026-11-24..12-24 on core: 286 of 942 filed proposals were refused at least once, and 247 still waited with the
 * draft that was refused, offered again after 1, 2, 4, 8 and 16 days for the same answer. 13 of them held an empty list,
 * which the draft lint called clean.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { draftFingerprint, readFleetLaneStore, triageFleetLane, triageFleetLaneAsync, writeClassificationSnapshot, type FleetLaneDeps } from "#src/lib/fleet-lane.js";
import { anchorFingerprint, captureInboxDraftSnapshot, classifyProposal, draftAttemptKey, draftInputKey, draftsDueOnDaemon, inboxDraftExampleFragmentYaml,
  inboxDraftPrompt, lintDraftedFragment, runDraftRung, type DraftCache, type DraftLaneIdentity, type Proposal, type ReadinessContext } from "#src/lib/inbox.js";
import { withSettledDraftFailure } from "#src/lib/inbox-draft-settled.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const ID = "followup:W1-T900-1798000000000:2026-12-20T09:00:00.000Z:0";
const PROPOSAL: Proposal = { id: ID, summary: "follow-up harvest [build]: tighten the guard", evidenceAnchors: [] };
const FRAGMENT = inboxDraftExampleFragmentYaml();
const REFUSAL = `rmd approve: refusing to file ${ID} — NEW-1 criterion 1: its proof passes at origin/main too`;
const PREFLIGHT = { step: "approve.error", error: "rmd approve: plan-PR preflight refused the push: [base-red] main is red" };
const LANE: DraftLaneIdentity = { leadDeployment: "gpt-6-luna", effort: "high" };
const SCOPE = { repository: "example/repo", instance: "core" };
const HOUR = 3_600_000, DAY = 24 * HOUR, T0 = Date.parse("2026-12-20T12:00:00.000Z");

/** The cache entry the draft rung leaves for a proposal as it stood when drafted. */
const drafted = (proposal: Proposal, fragmentYaml: string, lintClean = true) => ({
  proposalId: ID, fragmentYaml, stampLine: `- ${ID} (tighten the guard) — RATIFIED 2026-12-20 -> NEW-1.`, anchorFingerprint: anchorFingerprint([]),
  completion: { snapshot: captureInboxDraftSnapshot(proposal, SCOPE), lintClean, violations: [] },
});

function lane(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t18636-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const ledger = writeLedger([{ ts: new Date(T0 - HOUR).toISOString(), run_id: "r", task_id: "W1-T1", step: "run.start" }], { dir: stateDir });
  const proposals = join(stateDir, "inbox-proposals.json"), drafts = join(stateDir, "inbox-drafts.json");
  writeFileSync(proposals, JSON.stringify({ proposals: [PROPOSAL] }));
  const cache = (draft: unknown) => writeFileSync(drafts, JSON.stringify({ [ID]: draft }));
  cache(drafted(PROPOSAL, FRAGMENT));
  writeClassificationSnapshot(stateDir, [{ proposalId: ID, state: "ready", displayOwner: "fleet" }], fixedClock(T0));
  const deps = (at: number): FleetLaneDeps => ({ stateDir, ledgerPath: ledger.path, mergedLastDay: () => 5, approve: () => undefined,
    handoffInFlight: () => false, isPidAlive: () => false, originMainSha: () => "a".repeat(40), clock: fixedClock(at) });
  return {
    stateDir, deps, cache,
    proposal: () => (JSON.parse(readFileSync(proposals, "utf8")) as { proposals: Proposal[] }).proposals[0]!,
    entry: () => readFleetLaneStore(stateDir)[ID],
    /** File at `at`, let `rmd approve` answer with `row`, and settle it a minute later. */
    refuse(at: number, row: Record<string, unknown>) {
      assert.deepEqual(triageFleetLane(deps(at)).filed, [ID], "fixture: the finding is handed over");
      appendFileSync(ledger.path, JSON.stringify({ ts: new Date(at + 30_000).toISOString(), run_id: `APPROVE-${at}`, task_id: ID, ...row }) + "\n");
      triageFleetLane(deps(at + 60_000));
    },
  };
}

test("W1-T18636 criterion 1: a draft the filing refused is drafted again, and the drafter is given the refusal and the refused draft", async (t) => {
  const l = lane(t);
  const cached = JSON.parse(readFileSync(join(l.stateDir, "inbox-drafts.json"), "utf8")) as DraftCache;
  const receipt = { step: "inbox.drafted", proposal_id: ID, draft_input_key: draftInputKey(PROPOSAL), lint_clean: true };
  const due = (p: Proposal, drafts: DraftCache, attempts = {}) => draftsDueOnDaemon([p], drafts, attempts, 0,
    { isRatified: () => false, grepAnchorTrue: () => true, openProposalIds: new Set([ID]), draftLedgerRows: [receipt] }, LANE).map((d) => d.id);
  assert.deepEqual(due(PROPOSAL, cached), [], "control: a clean draft nobody refused is not drafted again");

  l.refuse(T0, { step: "approve.error", error: REFUSAL });
  const refused = l.proposal();
  assert.deepEqual(refused.filingRefusal, { draft: draftFingerprint(cached[ID]), reason: REFUSAL, fragmentYaml: FRAGMENT });
  assert.deepEqual(due(refused, cached), [ID], "the refusal is new input");
  assert.deepEqual(due(refused, { [ID]: { ...cached[ID]!, completion: undefined } }), [ID], "a draft cached before inputs were recorded too");
  assert.deepEqual(due(refused, cached, { [ID]: draftAttemptKey(refused, LANE) }), [], "one failed try at that input is not repeated");
  assert.deepEqual(due(refused, { [ID]: drafted(refused, FRAGMENT) }), [], "and its new clean draft stands");

  const fresh: Proposal = { ...PROPOSAL, id: "followup:A" };
  assert.deepEqual(draftsDueOnDaemon([refused, fresh], cached, {}, 0, undefined, LANE).map((d) => d.id), [fresh.id, ID], "and takes no slot ahead of a first draft");

  const prompt = inboxDraftPrompt(refused, "- id: W1-T1\n", "run-1");
  assert.ok(prompt.includes(REFUSAL) && prompt.includes(FRAGMENT.trim()), "the drafter sees why, and what was refused");
  assert.ok(!inboxDraftPrompt(PROPOSAL, "- id: W1-T1\n", "run-1").includes("REFUSED WHEN IT WAS FILED"), "control: other prompts are unchanged");

  // The daemon's own pass writes it through the registry's awaited lock.
  const daemon = lane(t);
  await triageFleetLaneAsync(daemon.deps(T0));
  appendFileSync(daemon.deps(T0).ledgerPath, JSON.stringify({ ts: new Date(T0 + 30_000).toISOString(), run_id: "A", task_id: ID, step: "ratify.approve_refused",
    state: "ready", reason: "a task record already on origin/main", duplicate_of: "plan/tasks.d/W1-T5-guard.yaml" }) + "\n");
  await triageFleetLaneAsync(daemon.deps(T0 + 60_000));
  assert.equal(daemon.proposal().filingRefusal?.reason, "a task record already on origin/main", "a duplicate refusal goes back too");

  // A red preflight can be main's fault, so only the same draft's second one goes back.
  const red = lane(t);
  red.refuse(T0, PREFLIGHT);
  assert.equal(red.proposal().filingRefusal, undefined);
  red.refuse(T0 + DAY + HOUR, PREFLIGHT);
  assert.equal(red.proposal().filingRefusal?.reason, PREFLIGHT.error);
});

test("W1-T18636 criterion 2: invariant: a refusal that is not about the draft leaves the proposal as it was", (t) => {
  const rows: Array<Record<string, string>> = [
    { step: "approve.error", error: "cannot reserve a task id from main: name the filing branch" },
    { step: "ratify.approve_refused", state: "not_ready", reason: `${ID} is NOT READY — dep-unmet: W1-T7 not merged` },
    PREFLIGHT,
  ];
  for (const row of rows) {
    const l = lane(t);
    l.refuse(T0, row);
    assert.equal(l.proposal().filingRefusal, undefined, String(row.error ?? row.reason));
    assert.equal(l.entry()?.refused?.count, 1, "the hand-off is still counted as refused");
  }
  // A draft replaced while the approve ran is not the one that was refused.
  const moved = lane(t);
  triageFleetLane(moved.deps(T0));
  moved.cache(drafted(PROPOSAL, FRAGMENT.replace("Tighten", "Narrow")));
  appendFileSync(moved.deps(T0).ledgerPath, JSON.stringify({ ts: new Date(T0 + 30_000).toISOString(), run_id: "A", task_id: ID, step: "approve.error", error: REFUSAL }) + "\n");
  triageFleetLane(moved.deps(T0 + 60_000));
  assert.equal(moved.proposal().filingRefusal, undefined);
});

test("W1-T18636 criterion 3: a draft with no task in it is never ready, and the drafter is asked once, not pushed to invent work", async () => {
  const ctx: ReadinessContext = { plan: { tasks: [], byId: new Map() }, isMerged: () => true, isRatified: () => false, grepAnchorTrue: () => true, openProposalIds: new Set([ID]) };
  const empties = ["[]", "[ ]\n", "# nothing left\n[]", "[] # nothing left", "---\n[]"];
  for (const empty of empties) {
    assert.deepEqual(lintDraftedFragment(empty, ID).map((v) => v.check), ["draft-empty"], JSON.stringify(empty));
    const seen = classifyProposal(PROPOSAL, drafted(PROPOSAL, empty), ctx);
    assert.equal(seen.state, "not_ready");
    assert.match(seen.reasons.map((r) => r.detail).join(), /draft-empty/);
  }
  const due = (draft: DraftCache[string], attempts = {}) => draftsDueOnDaemon([PROPOSAL], { [ID]: draft }, attempts, 0,
    { isRatified: () => false, grepAnchorTrue: () => true, openProposalIds: new Set([ID]),
      draftLedgerRows: [{ step: "inbox.drafted", proposal_id: ID, draft_input_key: draftInputKey(PROPOSAL), lint_clean: true }] }, LANE).length;
  assert.equal(due(drafted(PROPOSAL, "[]")), 1, "an empty draft once cached as clean is drafted again");
  assert.equal(due(drafted(PROPOSAL, "[]", false), { [ID]: draftAttemptKey(PROPOSAL, LANE) }), 0, "an empty answer is not asked for again");

  assert.deepEqual(lintDraftedFragment("", ID).map((v) => v.check), ["draft-parse"], "a blank fragment is a broken answer, not an empty list");
  const json = { ...worker(""), text: "=== FRAGMENT JSON START ===\n[]\n=== FRAGMENT JSON END ===\nSTAMP: W1-T5 covers it" };
  for (const answer of [...empties.map(worker), json]) {
    let calls = 0, escalated = 0;
    const [outcome] = await runDraftRung([PROPOSAL], "- id: W1-T1\n", { spawn: async () => { calls++; return answer; },
      escalate: async () => { escalated++; return undefined; }, causalScope: SCOPE, log: () => undefined }, "run-1");
    assert.deepEqual([calls, escalated], [1, 0], answer.text);
    assert.ok(outcome?.ok);
    assert.equal(outcome.candidate.completion?.lintClean, false, "it is cached as a draft that cannot be filed");
  }
});

test("W1-T18636 criterion 4: a draft that comes back unchanged is refused before it is cached, and one that differs is taken", async () => {
  const proposal: Proposal = { ...PROPOSAL, filingRefusal: { draft: "0123456789abcdef", reason: REFUSAL, fragmentYaml: FRAGMENT } };
  const other = FRAGMENT.replace("Tighten the empty-input guard", "Narrow the empty-input guard");
  assert.notEqual(other, FRAGMENT, "fixture");
  const rows: string[] = [];
  let calls = 0;
  const [outcome] = await runDraftRung([proposal], "- id: W1-T1\n", { spawn: async () => worker(++calls === 1 ? FRAGMENT : other),
    causalScope: SCOPE, log: (step, extra) => void (step === "inbox.draft_relint" && rows.push(...(extra?.checks as string[]))) }, "run-1");
  assert.deepEqual(rows, ["draft-refused-unchanged"]);
  assert.equal(calls, 2);
  assert.ok(outcome?.ok && outcome.candidate.completion?.lintClean);
  assert.match(outcome.candidate.fragmentYaml, /Narrow the empty-input guard/);

  // Every answer is the refused draft, only laid out differently: the last one is not cached either.
  const errors: string[] = [];
  const same = `# second look\n${FRAGMENT}`;
  let tries = 0, escalated = 0;
  const [stuck] = await runDraftRung([proposal], "- id: W1-T1\n", { spawn: async () => { tries++; return worker(same); },
    escalate: async () => { escalated++; return worker(same); },
    causalScope: SCOPE, log: (step, extra) => void (step === "inbox.draft_error" && errors.push(String(extra?.error))) }, "run-1");
  assert.ok(tries > 1 && escalated === 1, "it was asked again first");
  assert.equal(stuck?.ok, false, "there is no candidate to cache");
  assert.ok(stuck && !stuck.ok && stuck.refused === undefined, "so the try counts, and is not repeated for the same input");
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /unchanged: rmd approve: refusing to file/);
});

test("W1-T18636 criterion 5: each new draft that is refused again waits twice as long before it is filed", (t) => {
  const l = lane(t);
  let at = T0;
  for (const [round, days] of [[1, 1], [2, 2], [3, 4], [4, 8], [5, 16], [6, 16]] as const) {
    l.refuse(at, { step: "approve.error", error: REFUSAL });
    assert.equal(l.entry()?.refused?.drafts ?? 1, round);
    l.cache(drafted(l.proposal(), FRAGMENT.replace("Tighten", `Tighten ${round}`)));
    assert.deepEqual(triageFleetLane(l.deps(at + days * DAY - HOUR)).filed, [], `draft ${round + 1} waits ${days} days`);
    at += days * DAY + HOUR;
  }
});

test("W1-T18636 criterion 6: a fleet finding whose new draft fails or is empty does not become the operator's to settle", () => {
  const unclean = (detail: string) => ({ proposalId: ID, state: "not_ready" as const, reasons: [{ predicate: "lint_clean" as const, detail }] });
  const review = (p: Proposal, detail: string) => withSettledDraftFailure(unclean(detail), p, { [p.id]: draftAttemptKey(p, LANE) }).requiresReview;
  const refused: Proposal = { ...PROPOSAL, filingRefusal: { draft: "0123456789abcdef", reason: REFUSAL, fragmentYaml: FRAGMENT } };
  assert.equal(review(refused, "draft-unclean: lint-plan violation(s)"), undefined);
  assert.equal(review(PROPOSAL, "draft-unclean: [draft-empty] the draft holds no task"), undefined);
  assert.equal(review(PROPOSAL, "draft-unclean: lint-plan violation(s)"), true, "a first draft that fails is settled as before");
  assert.equal(review({ ...PROPOSAL, id: "P900" }, "draft-unclean: [draft-empty] the draft holds no task"), true, "the operator's own ask still comes back to them");
});

function worker(fragment: string): WorkerResult {
  return { sessionId: "fixture", costUsd: 0, numTurns: 1, text: `=== FRAGMENT START ===\n${fragment}\n=== FRAGMENT END ===\nSTAMP: tighten the guard`, blocks: [],
    stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "gpt-6-luna", routedModel: "gpt-6-luna",
    effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}
