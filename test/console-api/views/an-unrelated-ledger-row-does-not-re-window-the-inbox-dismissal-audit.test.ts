import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { refreshInboxClassification, type InboxRefreshMemo } from "#src/lib/inbox-view.js";
import type { PanelGraphDeps } from "#src/lib/panel-graph.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

// OBSERVED 2026-12-21 (RECON DE4 hash check): the slow lane rewrote the 12.8 MB inbox classification every ~74 s with
// only clock-derived fields changed. The dismissal audit's held window was keyed on the live ledger's stat stamp, which
// the daemon moves every few seconds, so each pass drew a new window and a new identity.

const T0 = Date.parse("2026-12-21T11:00:00.000Z");

function inboxWorld(t: { after: (fn: () => void) => void }): PanelGraphDeps {
  const dir = readModelFixtureDir(t, "rmd-inbox-window").dir;
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "plan"), { recursive: true });
  writeFileSync(join(dir, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(dir, "state", "ledger.ndjson"), "");
  writeFileSync(join(dir, "state", "inbox-proposals.json"), JSON.stringify({ proposals: [{ id: "ruling:p1", summary: "an operator ask", evidenceAnchors: [] }] }));
  return {
    root: dir, inboxRoot: dir, planPath: join(dir, "plan", "tasks.yaml"), ledgerPath: join(dir, "state", "ledger.ndjson"),
    inboxAuditScope: { instance: "core", repository: "craigoley/remudero" },
    github: { prView: () => null }, statusGithub: fakeGitHub(), ratify: { approve: () => undefined, reframe: () => undefined },
    inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true,
  } as PanelGraphDeps;
}

const appendRow = (deps: PanelGraphDeps, row: Record<string, unknown>): void =>
  appendFileSync(deps.ledgerPath, JSON.stringify({ ts: "2026-12-21T11:00:30.000Z", run_id: "run-1", task_id: "W1-T1", ...row }) + "\n");

const windowOf = (deps: PanelGraphDeps): unknown =>
  (JSON.parse(readFileSync(join(deps.inboxRoot, "state", "inbox-classification.json"), "utf8")) as { dismissalAudit: { window: unknown } }).dismissalAudit.window;

test("W1-T17627 criterion 1: an unrelated live-ledger row between two passes leaves the inbox classification unchanged and unwritten", async (t) => {
  const deps = inboxWorld(t);
  const memo: InboxRefreshMemo = {};
  const first = await refreshInboxClassification(deps, memo, fixedClock(T0));
  assert.deepEqual([first.changed, first.written], [true, true], "positive control: the first pass writes");
  const window = windowOf(deps);
  appendRow(deps, { step: "some.unrelated_step" });
  const second = await refreshInboxClassification(deps, memo, fixedClock(T0 + 66_000));
  assert.deepEqual([second.changed, second.written], [false, false], "a row the inbox does not read moves neither the dismissal window nor the identity");
  assert.deepEqual(windowOf(deps), window);
});

test("W1-T17627 criterion 2: invariant:a-dismissal-still-re-windows — a decline row between two passes draws a new dismissal window and writes", async (t) => {
  const deps = inboxWorld(t);
  const memo: InboxRefreshMemo = {};
  await refreshInboxClassification(deps, memo, fixedClock(T0));
  const window = windowOf(deps);
  appendRow(deps, { step: "panel.proposal_declined", proposal_id: "ruling:p1" });
  const second = await refreshInboxClassification(deps, memo, fixedClock(T0 + 66_000));
  assert.deepEqual([second.changed, second.written], [true, true]);
  assert.notDeepEqual(windowOf(deps), window, "a dismissal receipt is an input the audit reads, so its window moves");
});
