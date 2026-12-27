// W1-T19232: the page for an empty queue says why each blocked task stopped.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import type { StarvationCensus } from "#src/lib/daemon.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { escalateStarvation, starvationSettler } from "#src/lib/escalation-catalogue.js";
import { appendLedger } from "#src/lib/ledger.js";

const NEW_PAGE = "https://github.com/o/r/issues/202";
const bucket = (ids: string[]) => ({ count: ids.length, ids, truncated: 0 });
const census = (blocked: string[]): StarvationCensus =>
  ({ circuitBroken: bucket([]), blocked: bucket(blocked), unmetDeps: bucket([]), retired: bucket([]) });

const RUN = "WRECK-T75-1798299942842";
const BRANCH = `run-${RUN}`;
/** The rows the harness writes for a refused opening, in its order, with check-proof's colours and line breaks. */
const refusedOpening = (reason: string): Array<Record<string, unknown>> => [
  { run_id: RUN, task_id: "WRECK-T75", step: "implement.refused_head_kept", source_branch: BRANCH, head_sha: "ee1968e" },
  { run_id: RUN, task_id: "WRECK-T75", step: "verdict", verdict: "failed", stage: "pr_open.refused", branch: BRANCH, reason },
  { run_id: RUN, task_id: "WRECK-T75", step: "dispatch.blocked_independent", task: "WRECK-T75", verdict: "failed" },
];
const PROOF = "WRECK-T20: every level earns the same points, unlocks and places";
const REASON = `openPullRequestChecked: WRECK-T75 proof did not pass at head (unit test: ${PROOF}): proof:      unit test\n` +
  `head output:\n  \u001b[36m<button\u001b[39m \`x\` @testing-library/dom ${"z".repeat(900)}END-OF-REASON`;

function gateway() {
  const calls = { created: [] as string[], comments: [] as string[], open: [] as Array<{ url: string; title: string; body: string }> };
  const issues: IssueGateway = {
    create: (title: string, body: string) => {
      calls.created.push(body);
      calls.open.push({ url: NEW_PAGE, title, body });
      return NEW_PAGE;
    },
    listOpen: () => calls.open,
    comment: (_url: string, body: string) => { calls.comments.push(body); },
    reopenWithComment: (_url: string, comment: string) => { calls.comments.push(comment); },
    closeWithComment: () => {},
  } as unknown as IssueGateway;
  return { issues, calls };
}

/** Pages an empty queue at once, as a host with few past episodes does. */
async function pageFor(blocked: string[], ledgerRows: Array<Record<string, unknown>>) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-queue-why-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  try {
    writeFileSync(ledgerPath, "");
    for (const row of ledgerRows) appendLedger(ledgerPath, row as Parameters<typeof appendLedger>[1]);
    const { issues, calls } = gateway();
    await escalateStarvation(census(blocked), { owner: "o", repo: "r", ledgerPath, runId: "R2", issues });
    assert.equal(calls.created.length, 1, "the page opens");
    return calls.created[0]!;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const lineFor = (body: string, id: string): string => body.split("\n").find((line) => line.startsWith(`- ${id}: `)) ?? "";

test("W1-T19232 a blocked task with a refused opening shows its reason, stage and branch on the page", async () => {
  const line = lineFor(await pageFor(["WRECK-T75"], [
    { run_id: "WRECK-T75-1", task_id: "WRECK-T75", step: "verdict", verdict: "no_pr", reason: "an older reason" },
    ...refusedOpening(REASON),
    { run_id: "WRECK-T9-1", task_id: "WRECK-T9", step: "verdict", verdict: "failed", reason: "another task's reason" },
  ]), "WRECK-T75");
  assert.ok(line.includes(PROOF), line);
  assert.ok(line.includes("stage pr_open.refused") && line.includes(`branch ${BRANCH}`), line);
  assert.ok(!line.includes("older reason") && !line.includes("another task"), "only this task's latest verdict is quoted");
  assert.ok(!line.includes("END-OF-REASON") && line.length < 500, "a long reason is cut");
  assert.ok(!line.includes("\u001b"), "terminal colours are removed");
  assert.equal(line.split("`").length, 3, "the reason stays inside one code span, so it can mention nobody");
});

test("W1-T19232 a blocked task with no verdict row says that none was found", async () => {
  const body = await pageFor(["WRECK-T75", "WRECK-T8", "WRECK-T9"], [
    ...refusedOpening(REASON),
    { run_id: "WRECK-T9-1", task_id: "WRECK-T9", step: "verdict", verdict: "failed" },
  ]);
  assert.equal(lineFor(body, "WRECK-T8"), "- WRECK-T8: no verdict row was found, so its reason is unknown");
  assert.equal(lineFor(body, "WRECK-T9"), "- WRECK-T9: its latest verdict gives no reason (verdict failed)");
});

test("W1-T19232 a page that waited, and a page opened again, both say why each task stopped", async () => {
  const MIN = 60_000;
  const run = async (lastPageNamed: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "rmd-queue-why-settled-"));
    const ledgerPath = join(dir, "ledger.ndjson");
    const time = { now: Date.parse("2026-12-26T16:25:36.000Z") };
    const past = [10, 20, 30, 30, 40].flatMap((length, i, all) => {
      const at = time.now - (all.length - i) * 120 * MIN;
      const stamp = (ms: number) => ({ ts: new Date(ms).toISOString(), run_id: `OLD-${i}`, task_id: "daemon", issue_url: `https://github.com/o/r/issues/${i + 1}` });
      return [
        { ...stamp(at), step: "dispatch.starvation.escalated", circuit_broken: 0, blocked: lastPageNamed.length, unmet_deps: 0,
          circuit_broken_ids: [], blocked_ids: lastPageNamed, unmet_deps_ids: [] },
        { ...stamp(at + length * MIN), step: "dispatch.starvation.cleared" },
      ];
    });
    const refused = refusedOpening(REASON).map((row) => ({ ts: new Date(time.now - MIN).toISOString(), ...row }));
    writeFileSync(ledgerPath, [...past, ...refused].map((row) => `${JSON.stringify(row)}\n`).join(""));
    const { issues, calls } = gateway();
    try {
      const settler = starvationSettler({ owner: "o", repo: "r", ledgerPath, runId: "R2", issues, clock: clockFromMillisFn(() => time.now), log: () => {} });
      await escalateStarvation(census(["WRECK-T75"]), { owner: "o", repo: "r", ledgerPath, runId: "R2", issues });
      time.now += 60 * MIN;
      await settler.settle();
      const paged = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((r) => r.step === "dispatch.starvation.escalated" && r.stage === "page").at(-1);
      return { calls, paged };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const waited = await run(["WRECK-T72"]);
  assert.equal(waited.paged?.reopened, undefined);
  assert.ok(waited.calls.created.length > 0);
  for (const body of waited.calls.created) assert.ok(lineFor(body, "WRECK-T75").includes(PROOF), "the notice and the page both say why");
  const again = await run(["WRECK-T75"]);
  assert.equal(again.paged?.reopened, true, "CONTROL: the closed page was opened again");
  assert.ok(again.calls.comments.some((comment) => lineFor(comment, "WRECK-T75").includes(PROOF)));
});

test("W1-T19232 a pull request named in a quoted reason does not tie the page to it", async () => {
  // A page is matched by the pull request its text names, so one named only in a quoted reason must not count.
  const body = await pageFor(["WRECK-T75"], refusedOpening("superseded by PR #261, PR 262 and https://github.com/o/r/pull/263"));
  const line = lineFor(body, "WRECK-T75");
  assert.ok(["261", "262", "263"].every((n) => line.includes(n)), "the numbers stay readable");
  assert.doesNotMatch(body, /\/pull\/\d|\bPR\s*#\d|\bPR\s+\d/i);
});
