import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { draftFingerprint, readFleetLaneStore, triageFleetLane, writeClassificationSnapshot, type FleetLaneDeps } from "#src/lib/fleet-lane.js";
import { anchorFingerprint, captureInboxDraftSnapshot, inboxDraftExampleFragmentYaml, type DraftCache, type Proposal } from "#src/lib/inbox.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// OBSERVED on core 2026-12-23: an approve found main had moved while it started and stopped before it read the draft. The
// finding was held a day as refused, though the same draft was approved at its next try.

const ID = "followup:W1-T900-1798000000000:2026-12-20T09:00:00.000Z:0";
const PROPOSAL: Proposal = { id: ID, summary: "follow-up harvest [build]: tighten the guard", evidenceAnchors: [] };
const MINUTE = 60_000, HOUR = 3_600_000, T0 = Date.parse("2026-12-23T06:03:47.000Z");
const SHA_A = "7660dcf034aa84598085d47ae6b7555fb8d7b710", SHA_B = "ff9f4d4b2c160acc5642783bbb649395155f4281";
const STALE = "worktree base b481c37182cefff35e038628d4f4624c1af9a5f5 is BEHIND main's remote head d5a596802d87a379505aad7c0e2972a9bd2b505c — the base is stale — refusing before any worker runs";
const STOPPED = [
  STALE,
  `rmd approve: refusing to mint task id(s) — the public plan (example/repo origin/main) cannot be read: ${STALE}`,
  "plan destination is unreadable at pulls",
];
/** What `execFileSync` throws when GitHub refuses git's sign-in, and when git has no sign-in to offer. */
const SIGN_IN_REFUSED = [
  "Command failed: git -C /repos/example fetch --quiet origin\nremote: Invalid username or token. Password authentication is not supported for Git operations.\nfatal: Authentication failed for 'https://github.com/example/repo.git/'\n",
  "Command failed: git -C /repos/example push origin HEAD:refs/heads/x\nfatal: could not read Username for 'https://github.com': No such device or address\n",
];

function lane(t: TestContext, running: () => boolean = () => false) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}approve-stopped-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const ledger = writeLedger([{ ts: new Date(T0 - HOUR).toISOString(), run_id: "r", task_id: "W1-T1", step: "run.start" }], { dir: stateDir });
  const proposals = join(stateDir, "inbox-proposals.json");
  const draft = { proposalId: ID, fragmentYaml: inboxDraftExampleFragmentYaml(), stampLine: `- ${ID} — RATIFIED 2026-12-20 -> NEW-1.`,
    anchorFingerprint: anchorFingerprint([]), completion: { snapshot: captureInboxDraftSnapshot(PROPOSAL, { repository: "example/repo", instance: "core" }), lintClean: true, violations: [] } };
  writeFileSync(proposals, JSON.stringify({ proposals: [PROPOSAL] }));
  writeFileSync(join(stateDir, "inbox-drafts.json"), JSON.stringify({ [ID]: draft } as unknown as DraftCache));
  writeClassificationSnapshot(stateDir, [{ proposalId: ID, state: "ready", displayOwner: "fleet" }], fixedClock(T0));
  const pass = (at: number, main = SHA_A) => triageFleetLane({ stateDir, ledgerPath: ledger.path, mergedLastDay: () => 5, approve: () => undefined,
    handoffInFlight: running, isPidAlive: running, originMainSha: () => main, clock: fixedClock(at) } satisfies FleetLaneDeps).filed;
  return {
    pass, draft: draftFingerprint(draft as never),
    entry: () => readFleetLaneStore(stateDir)[ID],
    refusal: () => (JSON.parse(readFileSync(proposals, "utf8")) as { proposals: Proposal[] }).proposals[0]!.filingRefusal,
    rows: (step: string) => readFileSync(ledger.path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => r.step === step),
    /** The three rows a real approve that throws leaves: the gateway's start, the verb's error, the gateway's exit. A child
     *  that goes on with other drafts has left only the first two. */
    ends(at: number, error: string, sha: string | undefined = SHA_A, goesOn = false) {
      const gateway = { task_id: ID, origin: "ratify-gateway", verb: "approve", log: "approve-x.log", ...(sha ? { sha } : {}) };
      for (const [offset, row] of [
        [1_000, { ...gateway, run_id: `PANEL-${at}`, step: "ratify.cli_started", pid: 932533 }],
        [33_000, { task_id: ID, run_id: `APPROVE-${ID}-${at}`, step: "approve.error", lane: "approve", error }],
        ...(goesOn ? [] : [[34_000, { ...gateway, run_id: `PANEL-${at}`, step: "ratify.cli_exited", code: 1, signal: null }] as const]),
      ] as const) appendFileSync(ledger.path, JSON.stringify({ ts: new Date(at + offset).toISOString(), ...row }) + "\n");
    },
  };
}

test("W1-T18840 criterion 1: an approve that stopped before it read the draft is tried again by the next pass", (t) => {
  for (const error of STOPPED) {
    const l = lane(t);
    assert.deepEqual(l.pass(T0), [ID], "fixture: the finding is handed over");
    l.ends(T0, error);
    assert.deepEqual(l.pass(T0 + 5 * MINUTE), [ID], error);
    assert.equal(l.entry()?.refused, undefined, "it is not counted as a refusal");
    const [row] = l.rows("fleet_lane.approve_unrecorded");
    assert.equal(row?.error, error, "the row names why it stopped");
    assert.equal(row?.sha, SHA_A);
  }
});

test("an approve that GitHub refused to sign in is tried again, not counted as a refusal of its draft", (t) => {
  for (const error of SIGN_IN_REFUSED) {
    const l = lane(t);
    assert.deepEqual(l.pass(T0), [ID], "fixture: the finding is handed over");
    l.ends(T0, error);
    assert.deepEqual(l.pass(T0 + 5 * MINUTE), [ID], error);
    assert.equal(l.entry()?.refused, undefined, "it is not counted as a refusal");
    l.ends(T0 + 5 * MINUTE, error);
    assert.deepEqual(l.pass(T0 + 10 * MINUTE), [], "refused twice at the commit main still reads: it waits, so a dead sign-in is not tried on every pass");
  }
});

test("a draft whose approve stopped is not tried again while the child that held it still runs", (t) => {
  let running = true;
  const l = lane(t, () => running);
  assert.deepEqual(l.pass(T0), [ID], "fixture: the finding is handed over");
  l.ends(T0, SIGN_IN_REFUSED[0]!, SHA_A, true);
  assert.deepEqual(l.pass(T0 + 5 * MINUTE), [], "the child goes on with its other drafts, so a second child could file this one twice");
  assert.equal(l.entry()?.refused, undefined, "it waits unanswered, not refused");
  running = false;
  assert.deepEqual(l.pass(T0 + 10 * MINUTE), [ID], "the child ended, so it is tried again");
});

test("W1-T18840 criterion 2:a finding whose approve stopped twice at one commit of main is tried again only once main moves", (t) => {
  const l = lane(t);
  for (const at of [T0, T0 + 5 * MINUTE]) {
    assert.deepEqual(l.pass(at), [ID]);
    l.ends(at, STALE);
  }
  assert.deepEqual(l.pass(T0 + 10 * MINUTE), [], "stopped twice at the commit main still reads: it waits");
  assert.deepEqual(l.pass(T0 + 15 * MINUTE, SHA_B), [ID], "main moved: it is tried again");

  const unread = lane(t);
  unread.pass(T0);
  unread.ends(T0, STALE, "");
  assert.deepEqual(unread.pass(T0 + 5 * MINUTE), [], "with no commit to compare it is held, not tried on every pass");
});

test("W1-T18840 criterion 3: invariant:draft-refusals-still-wait", (t) => {
  for (const error of [
    `rmd approve: refusing to file ${ID} — NEW-1 criterion 1: its proof passes at origin/main too`,
    `rmd approve: refusing to file ${ID} — its claim says the base is stale and plan destination is unreadable at pulls`,
    `rmd approve: refusing to file ${ID} — its claim says git prints fatal: Authentication failed for 'https://github.com/example/repo.git/'`,
    "rmd approve: plan-PR preflight refused the push: [base-red] main is red",
    "cannot reserve a task id from main: name the filing branch",
  ]) {
    const l = lane(t);
    l.pass(T0);
    l.ends(T0, error);
    assert.deepEqual(l.pass(T0 + 5 * MINUTE), [], error);
    assert.equal(l.entry()?.refused?.count, 1, error);
  }
});

test("W1-T18840 criterion 4: a draft whose text cannot take a task id goes back to its drafter with the reason", (t) => {
  const error = `rmd approve: refusing to materialize task id(s) for ${ID} — the draft would land an unminted task id — refusing: the fragment does not parse as YAML (Implicit keys need to be on a single line at line 1, column 1:)`;
  const l = lane(t);
  l.pass(T0);
  l.ends(T0, error);
  l.pass(T0 + 5 * MINUTE);
  assert.equal(l.refusal()?.reason, error);
  assert.equal(l.refusal()?.draft, l.draft);
});
