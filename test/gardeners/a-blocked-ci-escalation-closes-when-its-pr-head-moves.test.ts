/**
 * W1-T16374: a BLOCKED escalation about one PR head's CI (`**Cause:** ci`) closes once the PR's open head moved off
 * the head it reported, even while its task stays open and the fleet re-observed the old head's condition recently.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  conditionReobservedAtHead, headMovedBlockedResolution, ISSUE_REVALIDATION_VERDICT_STEP, runIssueRevalidationGarden,
  type IssueRevalidationPorts, type RevalidationComment, type RevalidationIssue, type RevalidationVerdict,
} from "#src/lib/issue-revalidation-garden.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 8, 16);
const clock = fixedClock(NOW);
const at = (hours: number) => fixedClock(NOW + hours * HOUR).iso();
const OLD_HEAD = "89a33953076456af5d63e41d22ee34246ee7e7ad";
const NEW_HEAD = "a9a421030fd21eafe5a40addbd622548386756f4";
const PR = 21895;
const pull = `https://github.com/acme/remudero/pull/${PR}`;

function blocked(n: number, o: { cls?: string; cause?: string; head?: string } = {}): RevalidationIssue {
  const summary = `required check "ci-shard (8/8)" cancelled twice on the same head — ${pull}`;
  const body = [summary, "", "## Details", `The job was re-queued once on head ${o.head ?? OLD_HEAD} and cancelled again.`, "",
    "## Machine fields", `**Class:** ${o.cls ?? "BLOCKED"}`, "**Task:** W1-T14582", "**Host:** h", "**Run:** DAEMON-1",
    `**Head:** ${o.head ?? OLD_HEAD}`, `**Cause:** ${o.cause ?? "ci"}`, "**Contract:** c0ffee"].join("\n");
  return { number: n, url: `https://github.com/acme/remudero/issues/${n}`, title: `[${o.cls ?? "BLOCKED"}] W1-T14582: ${summary}`,
    body, labels: ["needs-human"], createdAt: at(-8), updatedAt: at(-3) };
}

/** The fleet's append of a second observation of the task's condition, naming the head it observed. */
const observed = (hours: number, head: string): RevalidationComment => ({ authorLogin: "remudero-fleet[bot]", authorType: "Bot",
  authorAssociation: "CONTRIBUTOR", createdAt: at(hours),
  body: `Another escalation observed the same condition (task W1-T14582, PR #${PR}) while this issue was already open.\n\non head ${head}` });

/** The referent derivation as run-task builds it: the task and its PR are OPEN, carrying the PR's current head. */
const openAt = (sha: string) => async (issues: readonly RevalidationIssue[]) => new Map(issues.map((i): [number, RevalidationVerdict] =>
  [i.number, { verdict: "still-true", reason: "W1-T14582 is still open", openPrHead: { prNumber: PR, sha } } as RevalidationVerdict]));

function run(issues: RevalidationIssue[], over: Partial<IssueRevalidationPorts> = {}) {
  const closes: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const ports: IssueRevalidationPorts = {
    policy: () => ({ mode: "act", maxClosesPerPass: 5 }),
    listOpenIssues: async () => issues,
    listComments: async () => [observed(-8, OLD_HEAD)],
    referentVerdicts: openAt(NEW_HEAD),
    hasReferent: (i) => /\/pull\/\d+/.test(i.title),
    livenessVerdict: () => ({ verdict: "unknown", reason: "n/a" }),
    readModelVerdict: () => ({ verdict: "unknown", reason: "n/a" }),
    evidence: () => ({ facts: [] }),
    judge: async () => { throw new Error("no model judge is spent on a referent issue"); },
    priorVerdicts: () => new Map(),
    close: async (url) => void closes.push(url),
    comment: async () => {},
    fileConversion: async () => "fb-none",
    log: (step, extra = {}) => { if (step === ISSUE_REVALIDATION_VERDICT_STEP) rows.push(extra); },
    clock,
    ...over,
  };
  return { ports, closes, row: (n: number) => rows.find((r) => r.issue_number === n)! };
}

test("W1-T16374: a blocked CI escalation whose PR head moved closes, though its task is open and the old head was re-observed", async () => {
  const f = run([blocked(3514)]);
  await runIssueRevalidationGarden(f.ports);
  const row = f.row(3514);
  assert.equal(row.verdict, "resolved");
  assert.equal(row.citation, `PR #${PR} head is now ${NEW_HEAD}; this escalation was reported at ${OLD_HEAD}`);
  assert.equal(row.action, "close");
  assert.deepEqual(f.closes, ["https://github.com/acme/remudero/issues/3514"]);
});

test("W1-T16374: a blocked CI escalation stays open while its PR is still at the reported head", async () => {
  const f = run([blocked(3514)], { referentVerdicts: openAt(OLD_HEAD) });
  await runIssueRevalidationGarden(f.ports);
  assert.equal(f.row(3514).verdict, "still-true");
  assert.deepEqual(f.closes, []);
});

test("W1-T16374: a re-observation at the current head keeps a moved-off escalation open", async () => {
  const f = run([blocked(3514)], { listComments: async () => [observed(-8, OLD_HEAD), observed(-1, NEW_HEAD)] });
  await runIssueRevalidationGarden(f.ports);
  assert.equal(f.row(3514).verdict, "resolved");
  assert.equal(f.row(3514).action, "keep");
  assert.equal(f.row(3514).guard, "condition-reobserved");
  assert.deepEqual(f.closes, []);
});

test("W1-T16374: only a BLOCKED escalation with cause ci is decided by its head", () => {
  const moved = { prNumber: PR, sha: NEW_HEAD };
  assert.equal(headMovedBlockedResolution(blocked(1, { cause: "review" }), moved), undefined);
  assert.equal(headMovedBlockedResolution(blocked(2, { cls: "MANUAL" }), moved), undefined);
  assert.equal(headMovedBlockedResolution(blocked(3, { head: "89a3395" }), moved), undefined, "a short head is not compared");
  assert.equal(headMovedBlockedResolution(blocked(4), { prNumber: PR + 1, sha: NEW_HEAD }), undefined, "another PR's head");
  assert.equal(headMovedBlockedResolution(blocked(5), undefined), undefined);
  assert.equal(conditionReobservedAtHead([observed(-60, NEW_HEAD)], NEW_HEAD, NOW), false, "outside the window");
});
