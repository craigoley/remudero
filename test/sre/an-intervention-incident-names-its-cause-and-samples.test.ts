import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { listFeedback } from "#src/lib/feedback.js";
import {
  INCIDENT_SAMPLE_EVENTS, INTERVENTION_BLOCKER_OWNERS, INTERVENTION_BLOCKERS, publishableInterventionCause,
} from "#src/lib/incident-templates.js";
import { CONTROL_INTERVENTION_STEPS, CONTROL_INTERVENTION_VERBS, deriveControlInterventions, interventionFieldsOfKey, interventionIncidentEvent, interventionKey, type OperatorInterventionRow } from "#src/lib/operator-interventions.js";
import { PR_BLOCKER_OWNERS, PR_BLOCKERS } from "#src/lib/pr-blocker.js";
import { incidentEventFromLedgerRow, runSreLanePass } from "#src/lib/sre-lane.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => fixedClock(ms).iso();
const CAUSE = "stood-down:rung.progress_redesign:fix needs design at this exact head";

function handAction(over: Partial<OperatorInterventionRow> & { minutesAgo: number }): OperatorInterventionRow {
  const { minutesAgo, ...row } = over;
  return { at: iso(NOW - minutesAgo * MIN), surface: "control", action: "cli.review", target: "pr#101@c9c0b40f8", actor: "someone", cause_class: CAUSE,
    source: "github", evidence: { files: ["src/lib/sweep.ts"] }, ...row };
}

/** Files the incident these interventions make, through one real lane pass, and returns the filed body. */
async function filedBody(t: TestContext, rows: readonly OperatorInterventionRow[]): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}intervention-body-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  const events = rows.map((row) => incidentEventFromLedgerRow(
    { ...interventionIncidentEvent(row, NOW), intervention_key: interventionKey(row), ts: row.at }, "core")!);
  await runSreLanePass({
    stateDir: join(root, "state"), root, clock: fixedClock(NOW), detectors: [], readFlowRows: () => [], writeFlowEvent: () => {},
    readRoutingHistory: async () => [], readEvents: () => events, hasOpenTask: () => false, framesFor: () => [], mergedPrsSince: () => [],
    readLandedEntry: () => null, mergedLastDay: () => 10, log: () => {},
  });
  const entries = listFeedback(root);
  assert.equal(entries.length, 1, "control: the pass files exactly one incident");
  return entries[0].raw;
}

test("W1-T17900 criterion 1: an intervention body names its cause family, action and pull requests", async (t) => {
  const body = await filedBody(t, [
    handAction({ minutesAgo: 30, surface: "control", action: "cli.release" }),
    handAction({ minutesAgo: 20, surface: "control", action: "cli.review", target: "pr#102@1234567" }),
  ]);
  const message = body.split("\n").find((line) => line.startsWith("Message: ")) ?? "";
  assert.ok(message.includes("action=cli.release, cli.review"), message);
  assert.ok(message.includes("target=pr#101, pr#102"), message);
  assert.ok(message.includes("cause=stood-down:rung.progress_redesign file=withheld"), message);
  assert.ok(!/\{[a-z_]+\}/.test(body), "no placeholder is left unfilled");

  // The lists the policy copies stay the producers' own.
  assert.deepEqual([...INTERVENTION_BLOCKERS].sort(), [...PR_BLOCKERS].sort());
  assert.deepEqual([...INTERVENTION_BLOCKER_OWNERS].sort(), [...new Set(Object.values(PR_BLOCKER_OWNERS).map((o) => o.toLowerCase()))].sort());
  for (const action of [...CONTROL_INTERVENTION_STEPS, ...[...CONTROL_INTERVENTION_VERBS].map((verb) => `cli.${verb}`)]) {
    const control = await filedBody(t, [handAction({ minutesAgo: 5, surface: "control", action, target: "fleet", cause_class: "undisposed:none" })]);
    assert.ok(control.includes(`action=${action} target=withheld`), `${action} is a listed action, and a target that is no pull request is withheld`);
  }
  assert.equal(publishableInterventionCause("own-red:fix-lane:required-checks-red"), "own-red:fix-lane");
  assert.equal(publishableInterventionCause("commit-refused:non-test paths need scope (test-path)"), "commit-refused");
  assert.equal(publishableInterventionCause("commit-refused:some new rule"), "commit-refused", "an unlisted detail is dropped, its family kept");
  assert.equal(publishableInterventionCause("a-new-family:x"), undefined);
});

test("W1-T17900 criterion 2: at most three sample events from closed fields", async (t) => {
  const rows = [50, 40, 30, 20, 10].map((minutesAgo, i) => handAction({ minutesAgo, target: `pr#20${i}@abcdef0` }));
  const body = await filedBody(t, rows);
  const samples = body.split("\n").slice(body.split("\n").indexOf("Sample events:") + 1);
  assert.equal(INCIDENT_SAMPLE_EVENTS, 3);
  assert.deepEqual(samples, [30, 20, 10].map((minutesAgo, i) =>
    `  - ${iso(NOW - minutesAgo * MIN)} action=cli.review target=pr#20${i + 2} cause=stood-down:rung.progress_redesign`), "the newest three, oldest first");
  assert.equal(interventionFieldsOfKey("not a key"), undefined, "a string that is no key is no sample");

  const many = await filedBody(t, Array.from({ length: 12 }, (_, i) => handAction({ minutesAgo: 60 - i, target: `pr#${300 + i}` })));
  assert.ok(many.includes("pr#311 and 2 more"), "a long list of pull requests is bounded and says so");
});

test("W1-T17900 invariant: free text in the row changes no published byte", async (t) => {
  const planted = (word: string) => [
    handAction({ minutesAgo: 30, surface: "control", action: "cli.release", target: `pr#101@feat/${word}`, actor: word, cause_class: `commit-refused:${word} /home/${word}/.ssh/id_rsa`,
      evidence: { files: [`src/${word}.ts`], commit: word } }),
    handAction({ minutesAgo: 10, surface: "control", target: `${word}|pr#999`, action: `${word}`, actor: word, cause_class: `commit-refused:${word} /home/${word}/.ssh/id_rsa`,
      evidence: { files: [`src/${word}.ts`] } }),
  ];
  const [a, b] = [await filedBody(t, planted("k9Zq2x")), await filedBody(t, planted("acme-launch"))];
  // The fingerprint is a hash of the cause and file, so its line differs by design; every other byte must not.
  const rest = (body: string) => body.split("\n").slice(1);
  assert.deepEqual(rest(a), rest(b));
  for (const word of ["k9Zq2x", "acme-launch", ".ssh", "pr#999"]) assert.ok(!a.includes(word) && !b.includes(word), word);
  assert.ok(a.includes("action=cli.release, withheld"), "control: an unlisted action prints withheld");
});

test("W1-T17900 invariant: free text in the row changes no published byte, whatever reason a person or a refusal states", async (t) => {
  const at = (minutesAgo: number) => iso(NOW - minutesAgo * MIN);
  const control = (reason: string | undefined) => deriveControlInterventions([
    { step: "fleet.pause", ts: at(40), scope: "fleet", actor: "someone", reason },
    { step: "fleet.resume", ts: at(30), scope: "fleet", actor: "someone" },
    { step: "automerge.hold_engaged", ts: at(20), pr_number: 101, actor: "someone", reason },
    { step: "automerge.hold_released", ts: at(10), pr_number: 101, actor: "someone", reason },
  ]).map((row) => ({ minutesAgo: (NOW - Date.parse(row.at)) / MIN, ...row }));
  assert.deepEqual(control(undefined).map((row) => row.cause_class),
    ["hand-pause:no-reason", "foreign-pause:no-reason", "automerge-hold:no-reason", "automerge-hold:no-reason"], "control: all four rows are derived");
  // One cause makes one incident, so each row is filed alone. Line 1 holds the fingerprint, a hash of the cause.
  const bodies = async (reason: string | undefined) => {
    const out: string[][] = [];
    for (const row of control(reason)) out.push((await filedBody(t, [row])).split("\n").slice(1));
    return out;
  };
  const expected = await bodies(undefined);
  assert.deepEqual(expected.map((body) => /cause=(\S+)/.exec(body.join("\n"))?.[1]), ["hand-pause", "foreign-pause", "automerge-hold", "automerge-hold"]);
  // "no reason" typed by a person reads the same as none given; so must every other reason.
  for (const reason of ["no reason", "no reason: acme launch", "maintenance", "none", "unverified"]) {
    assert.deepEqual(await bodies(reason), expected, reason);
  }
  // A refusal's text is the gate's prose and the worker's paths, so only its family is published.
  for (const reason of ["outside declared files", "assertion-removed: src/acme.ts", "the worker changed nothing", "acme"]) {
    assert.equal(publishableInterventionCause(`commit-refused:${reason}`), "commit-refused", reason);
  }
  // The same for the free text that ends a sweep's, a stand-down's and a recycle's cause.
  for (const [cause, printed] of [["own-red:fix-lane", "own-red:fix-lane"], ["stood-down:rung.scope", "stood-down:rung.scope"], ["hand-recycle", "hand-recycle"]]) {
    for (const reason of ["acme", "no-reason", "none", "rung.strike"]) assert.equal(publishableInterventionCause(`${cause}:${reason}`), printed);
  }
});
