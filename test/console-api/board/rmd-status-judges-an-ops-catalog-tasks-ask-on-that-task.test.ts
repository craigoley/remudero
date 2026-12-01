// W1-T15492. `rmd status`'s INBOX section judged asks on the public plan alone after tasks moved to the ops catalog
// (#20632), although the board already reads that catalog; serve's Inbox judges them on the ops task (W1-T15105).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DraftCache, Proposal } from "#src/lib/inbox.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { BoardCatalogContext } from "#src/lib/serve-plan-reload.js";
import { buildStatusBoard, type StatusBoardDeps } from "#src/lib/status-board.js";
import type { GitHub } from "#src/lib/status.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const PUBLIC = "W1-T1";
const OPS = "W1-T9";
const task = (id: string): Task => ({ id, title: `Task ${id}`, repo: "remudero", depends_on: [], type: "implement",
  risk: "medium", verify: "human", status: "queued", attempts: 0 });
const plan = (...tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map(t => [t.id, t])) });
const publicPlan = plan(task(PUBLIC));
const ask = (id: string): Proposal => ({ id: `verify-human:${id}`, summary: `Release ${id}`, evidenceAnchors: [] });
const mergingGateway = (...merged: string[]): GitHub => fakeGitHub({
  findMergedByTrailer: (id) => merged.includes(id)
    ? { number: 9, url: `https://github.com/o/r/pull/${id}`, state: "MERGED", mergedAt: "2026-12-01T10:00:00.000Z" } : null,
  headRefName: (url) => `run-${url.split("/").pop()}-1`, prBody: (url) => `Remudero-Task: ${url.split("/").pop()}` });
const catalog = (combined?: Plan): BoardCatalogContext => (combined
  ? Object.assign({ outcome: "ok" as const, observedAt: "2026-12-01T12:00:00.000Z", taskCount: 1 }, { plan: combined, opsIds: new Set([OPS]) })
  : Object.assign({ outcome: "unreadable" as const, observedAt: "2026-12-01T12:00:00.000Z", reason: "fixture" }, { opsIds: new Set<string>() }));

function board(t: TestContext, proposals: Proposal[], opsBoardCatalog?: BoardCatalogContext, ledger: object[] = [],
  github = mergingGateway()) {
  const root = mkdtempSync(join(tmpdir(), "rmd-status-ops-ask-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, ledger.map(row => `${JSON.stringify(row)}\n`).join(""));
  const deps: StatusBoardDeps = { queryService: () => ({ running: false, pid: null }), repoDir: "/nonexistent/repo/for/tests",
    now: () => Date.parse("2026-12-01T12:00:00.000Z"), resolveOriginMainSha: () => undefined, isPidAlive: () => true,
    plan: publicPlan, github, readProposalRegistry: () => proposals, readDraftCache: () => ({}) as DraftCache,
    grepAnchorTrue: () => true, ...(opsBoardCatalog ? { opsBoardCatalog } : {}) };
  return buildStatusBoard(root, ledgerPath, deps).inbox;
}

test("W1-T15492 criterion 1: rmd status's Inbox section judges an ops-catalog task's ask on that task", (t) => {
  const inbox = board(t, [ask(OPS)], catalog(plan(task(PUBLIC), task(OPS))));
  assert.equal(inbox.unknownReason, undefined);
  assert.equal(inbox.readyCount, 1, "a parked ops task's ask is ready as its release");
  const released = board(t, [ask(OPS)], catalog(plan(task(PUBLIC), task(OPS))),
    [{ run_id: "RELEASE-9", task_id: OPS, step: "ratify.approved", released: "verify-human", ts: "2026-12-01T11:00:00.000Z" }]);
  assert.equal(released.readyCount, 0, "a released ops task's ask is not offered again");
  const merged = board(t, [ask(OPS)], catalog(plan(task(PUBLIC), task(OPS))), [], mergingGateway(OPS));
  assert.equal(merged.readyCount, 0, "a merged ops task's ask is judged merged on the catalog's projection, not ready");
});

test("W1-T15492 criterion 2: invariant:public-plan-otherwise — no ok catalog, or an ask naming a public task, is counted as before", (t) => {
  assert.equal(board(t, [ask(OPS)]).readyCount, 0, "no catalog: the task is unknown, so its ask is not ready");
  assert.equal(board(t, [ask(OPS)], catalog()).readyCount, 0, "an unreadable catalog changes nothing");
  assert.equal(board(t, [ask(PUBLIC)]).readyCount, 1, "a public task's ask is judged on the public plan");
  const both = board(t, [ask(PUBLIC), ask(OPS)], catalog(plan(task(PUBLIC), task(OPS))));
  assert.equal(both.readyCount, 2, "beside an ops ask judged on its task, the public task's ask still counts once");
  assert.equal(board(t, [ask(PUBLIC)], catalog(plan(task(PUBLIC), task(OPS)))).readyCount, 1);
});
