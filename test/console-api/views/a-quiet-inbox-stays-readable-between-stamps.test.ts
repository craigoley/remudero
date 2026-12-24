// W1-T18575: a view that serves the slow lane's classification calls it stale past 180 s, and an unchanged classification
// got a new time stamp only every 300 s. An inbox where nothing happened was refused for two minutes of every five.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { INBOX_VIEW_NAME, inboxLegacyView, refreshInboxClassification, type InboxRefreshMemo, type InboxViewBody } from "#src/lib/inbox-view.js";
import type { PanelGraphDeps } from "#src/lib/panel-graph.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { judgeSource, SLOW_LANE_STORE_BUDGET_MS } from "#src/lib/view-freshness.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const T0 = Date.parse("2026-12-24T02:00:00.000Z");
const SIX_MINUTES = 6 * 60_000;
type TestCtx = { after: (fn: () => void) => void };

/** A slow lane over an inbox nobody touches, and the reader of the view it maintains, on one hand-driven clock. */
function quietInbox(t: TestCtx) {
  const root = makeTempDir("rmd-quiet-inbox");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "plan"));
  const planPath = join(root, "plan", "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  writeFileSync(join(root, "state", "inbox-proposals.json"), JSON.stringify({ proposals: [{ id: "ruling:a", summary: "about a", evidenceAnchors: [] }] }));
  let nowMs = T0;
  const clock: Clock = { now: () => nowMs, date: () => new Date(nowMs), iso: () => new Date(nowMs).toISOString() };
  const deps: PanelGraphDeps = {
    root, inboxRoot: root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: fakeGitHub(),
    ratify: { approve: () => undefined, reframe: () => undefined }, inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true,
    inboxFromSlowLane: true, inboxClock: clock,
  };
  const memo: InboxRefreshMemo = {};
  let bodies: InboxViewBody[] = [];
  let writes = 0;
  const view = inboxLegacyView(deps, clock);
  return {
    pass: async () => {
      const refreshed = await refreshInboxClassification(deps, memo, clock);
      bodies = refreshed.bodies;
      if (refreshed.written) writes++;
      return refreshed;
    },
    wait: (ms: number) => void (nowMs += ms),
    /** The answer of a view read now, judged as serve judges it: undefined when it is served. */
    read: () => {
      const entry = (key: string) => {
        const body = bodies.find((b) => b.key === key);
        return body && ({ view: INBOX_VIEW_NAME, key, body } as never);
      };
      return view.validateRequest!(new URLSearchParams({ section: "needsYou" }), {
        body: (_view: string, key: string) => entry(key),
        judge: (sources: Parameters<typeof judgeSource>[0][], now: number) => sources.map((source) => judgeSource(source, now)),
      } as never);
    },
    writes: () => writes,
  };
}

async function staysReadable(t: TestCtx, gapMs: number): Promise<void> {
  const inbox = quietInbox(t);
  assert.equal((await inbox.pass()).written, true);
  for (let elapsed = 0; elapsed < SIX_MINUTES; elapsed += gapMs) {
    assert.equal(inbox.read(), undefined, `served right after the pass at ${elapsed / 1_000} s`);
    inbox.wait(gapMs);
    assert.equal(inbox.read(), undefined, `served until the next pass at ${(elapsed + gapMs) / 1_000} s`);
    assert.equal((await inbox.pass()).changed, false, "nothing happened in this inbox");
  }
}

test("W1-T18575: an inbox left alone for six minutes is never refused at the slow lane's own cadence", (t) => staysReadable(t, 60_000));

test("W1-T18575: an inbox left alone for six minutes is never refused when passes take longer on a busy host", async (t) => {
  for (const gapMs of [74_000, 79_000, 80_000, 100_000, 170_000]) await staysReadable(t, gapMs);
});

test("W1-T18575: a pass that has time to spare leaves an unchanged classification unwritten", async (t) => {
  const inbox = quietInbox(t);
  await inbox.pass();
  let passes = 0;
  for (; passes < 6; passes++) {
    inbox.wait(60_000);
    await inbox.pass();
  }
  assert.equal(inbox.writes(), 1 + passes / 2, "every second pass writes at the lane's own cadence");
});

test("W1-T18575: a slow lane that stopped is still noticed at the same limit", async (t) => {
  const inbox = quietInbox(t);
  await inbox.pass();
  inbox.wait(SLOW_LANE_STORE_BUDGET_MS);
  assert.equal(inbox.read(), undefined, "the limit itself is still served");
  inbox.wait(1);
  assert.deepEqual(inbox.read(), { status: 503, error: "inbox_snapshot_stale", detail: "The maintained classification source is missing, invalid or stale." });
});
