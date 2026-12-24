import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AsyncIssueGateway } from "#src/lib/escalate.js";
import type { MainRepairLane } from "#src/lib/main-health-rung.js";
import * as health from "#src/lib/reviewer-health.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// Console, 2026-11-26 to 2026-12-23: a code pull request opened before its task record was on main was refused by today's
// reviewer and by the healed tree alike, on 10 of 10 heads. The incident stayed open, so every review ran twice.

type Row = Record<string, unknown>;
const PRS = "https://github.com/acme/remudero-console/pull";
const REASON = "head-task-metadata-unavailable";
const CLASSIFIER = "src/lib/review-outcome-class.ts";
const fake = (seed: string): string => createHash("sha1").update(seed).digest("hex");
const REGRESSED = fake("regressed");
let clock = Date.parse("2026-11-26T00:00:00.000Z");
const row = (step: string, sha: string, pr: number, incident?: string, extra: Row = {}): Row => ({ ts: new Date((clock += 1000)).toISOString(),
  host: "console", step, reviewer_code_sha: sha, pr_url: `${PRS}/${pr}`, head_sha: fake(`head-${pr}`), ...(incident ? { incident_id: incident } : {}), ...extra });
const posted = (sha: string, pr: number, incident?: string): Row => row("review.posted", sha, pr, incident, { state: "success", plan_only: false });
const refused = (sha: string, pr: number, incident?: string): Row => row("review.semantic_setup_refused", sha, pr, incident, { reason: REASON });

const git: health.GitText = async (args) => {
  if (args[0] === "merge-base") return "";
  if (args[0] === "rev-list") return `${REGRESSED}\n`;
  if (args[0] === "diff") return args[1] === "-U0" ? "@@ -0,0 +1 @@\n" : `${CLASSIFIER}\n`;
  if (args[0] === "show" && args[1] === `${REGRESSED}:${CLASSIFIER}`) return `export const classifyReviewOutcome = () => ({ reason: "${REASON}" });\n`;
  if (args[0] === "log") return "fix(review): the blamed merge (#20703)\n";
  throw new Error(`git ${args.join(" ")} is not in this fixture`);
};

/** An incident opened by three refusals of today's reviewer, seven more after it, 19 healed posts and 111 posts by main's reviewer. */
async function consoleIncident(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}repeated-refusal-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, "reviewer-health.json");
  const queue: Row[] = [];
  const logs: Array<{ step: string; extra: Row }> = [];
  const closedIssues: string[] = [], closedPrs: string[] = [];
  const issues: AsyncIssueGateway = { create: async () => "https://github.com/acme/remudero/issues/1", listOpen: async () => [],
    ensureLabel: async () => true, comment: async () => undefined, closeWithComment: async (_url, comment) => { closedIssues.push(comment); } };
  const lane = { openFixPr: async () => { throw new Error("opens no fix PR"); }, openRevertPr: async () => ({ prUrl: `${PRS}/900` }),
    readPr: async () => ({ state: "open" as const }), closePr: async (_url: string, comment: string) => { closedPrs.push(comment); } } as MainRepairLane;
  const evaluate = (sha: string, ...rows: Row[]) => {
    queue.push(...rows);
    return health.evaluateReviewerHealthNow({ originMainSha: sha }, statePath, async () => ({ rows: queue.splice(0), cursor: { liveOffset: 0 } }), git,
      { issues, ledgerPath: join(dir, "ledger.ndjson"), runId: "repeated-refusal" }, lane, (step, extra = {}) => { logs.push({ step, extra }); },
      { iso: () => new Date(clock).toISOString() });
  };
  const state = () => health.loadReviewerHealthState(statePath);
  let pr = 1;
  await evaluate(fake("healthy"), ...Array.from({ length: 1000 }, (_, i) => posted(fake(`before-${i % 20}`), pr++)), ...Array.from({ length: 10 }, () => posted(fake("healthy"), pr++)));
  const ONSET = [2807, 2808, 2809], LATER = [2810, 2811, 2814, 2815, 4379, 4386, 4387];
  const opened = await evaluate(REGRESSED, ...ONSET.map((n) => refused(REGRESSED, n)));
  assert.equal(opened.route, "healed", "the incident opened and blames a merge");
  const id = state().incident!.id;
  await evaluate(fake("main-4"), ...LATER.map((n, i) => refused(fake(`main-${i % 5}`), n)), ...Array.from({ length: 111 }, (_, i) => posted(fake(`main-${i % 5}`), pr++)));
  assert.equal(state().incident?.id, id, "main's reviewer alone never shows whether the revert helped");
  return { evaluate, state, id, closedIssues, closedPrs, heads: [...ONSET, ...LATER], step: (name: string) => logs.filter((l) => l.step === name),
    healedPosts: Array.from({ length: 19 }, (_, i) => posted(fake("healed-tree"), 6000 + i, id)) };
}

test("W1-T17692 an incident whose refusals the healed reviewer repeats closes as blame cleared", async (t) => {
  const h = await consoleIncident(t);
  await h.evaluate(fake("main-4"), ...h.healedPosts);
  const before = h.state();
  assert.equal(before.incident?.id, h.id, "healed posts on other heads pair with nothing");
  assert.deepEqual(health.pairedRefusals(before, before.incident!), { answer: "no-pairs", pairs: 0, reasons: [] });
  const decision = await h.evaluate(fake("main-4"), ...h.heads.map((n) => refused(fake("healed-tree"), n, h.id)));
  assert.equal(h.state().incident, null);
  assert.equal(decision.route, "normal", "one review a head again");
  assert.equal(h.state().closed.at(-1)?.closedReason, "blame-cleared");
});

test("W1-T17692 the repeated reason does not reopen the closed incident", async (t) => {
  const h = await consoleIncident(t);
  await h.evaluate(fake("main-4"), ...h.heads.map((n) => refused(fake("healed-tree"), n, h.id)));
  assert.deepEqual(h.state().closed.at(-1)?.repeatedReasons, [REASON]);
  for (let i = 0; i < 8; i++) await h.evaluate(fake(`next-${i}`), refused(fake(`next-${i}`), 7000 + i), refused(fake(`next-${i}`), 7100 + i));
  assert.equal(h.state().incident, null, "16 more heads refused for that reason by 8 reviewer shas");
  assert.deepEqual(health.shaCounts(h.state().shas[fake("next-0")]!), { k: 0, n: 0 });
  // Another reason still counts, and so does this one once a healed tree has posted a head that main's reviewer refused for it.
  const other = (n: number) => row("review.semantic_setup_refused", fake("other"), n, undefined, { reason: "reviewer-unavailable" });
  await h.evaluate(fake("other"), ...[7200, 7201, 7202, 7203, 7204].map(other));
  const next = h.state().incident;
  assert.deepEqual(next?.signature, ["reviewer-unavailable"]);
  await h.evaluate(fake("other"), posted(fake("healed-again"), 7000, next!.id));
  assert.equal(h.state().closed.at(-1)?.repeatedReasons, undefined, "the healed tree posted #7000, so the reason is the code's again");
  await h.evaluate(fake("after"), refused(fake("after"), 7300));
  assert.deepEqual(health.shaCounts(h.state().shas[fake("after")]!), { k: 1, n: 1 });
});

test("W1-T17692 the paired close is ledgered with its evidence", async (t) => {
  const h = await consoleIncident(t);
  await h.evaluate(fake("main-4"), ...h.healedPosts, ...h.heads.map((n) => refused(fake("healed-tree"), n, h.id)));
  const [cleared, ...more] = h.step("reviewer.regression_blame_cleared");
  assert.equal(more.length, 0);
  assert.equal(cleared?.extra.incident_id, h.id);
  assert.equal(cleared?.extra.paired_units, 10);
  assert.deepEqual(cleared?.extra.paired_reasons, [REASON]);
  assert.equal(h.step("reviewer.regression_closed").length, 1, "through the ordinary close");
  for (const comments of [h.closedIssues, h.closedPrs]) {
    assert.equal(comments.length, 1);
    assert.match(comments[0]!, /same reason \(head-task-metadata-unavailable\): 10 of 10 heads both judged/);
  }
});

test("W1-T17692 a unit the healed reviewer posted keeps the incident open", async (t) => {
  const h = await consoleIncident(t);
  const [helped, ...repeated] = h.heads;
  await h.evaluate(fake("main-4"), ...h.healedPosts, posted(fake("healed-tree"), helped!, h.id), ...repeated.map((n) => refused(fake("healed-tree"), n, h.id)));
  const state = h.state();
  assert.equal(state.incident?.id, h.id);
  assert.equal(health.pairedRefusals(state, state.incident!).answer, "helped");
  assert.equal(h.step("reviewer.regression_blame_cleared").length, 0);
});
