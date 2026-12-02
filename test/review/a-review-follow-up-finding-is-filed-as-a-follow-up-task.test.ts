// W1-T15491: a review's follow-up findings (a (b) clause or a REVIEW_FOLLOW_UP line) become filed work. One
// machine-origin feedback entry per repository, pull request and criterion is staged through the daemon's landing
// queue, a later round adds its clause to a still-new entry, and the filing runs after the verdict posts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import { defaultReviewFollowUpFiler, fileFollowUpsAfterPost, REVIEW_FOLLOW_UP_FILED_STEP, REVIEW_FOLLOW_UP_FILING_FAILED_STEP } from "#src/cli/commands/review.js";
import { queuedFeedbackDir, queuedFeedbackLandings } from "#src/lib/feedback-landing.js";
import {
  fileReviewFollowUps, liveReviewFollowUpFilingPorts, reviewFollowUpEntryId, reviewFollowUpLine,
  type FiledFollowUpEntry, type ReviewFollowUpFilingInput, type ReviewFollowUpFilingPorts,
} from "#src/lib/review-follow-up-filing.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const HEAD = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const CONTRIVED = "a PR closed by hand between the list read and the refresh, in a 3 ms window, is refreshed once";
const INJECTED = "an injected ENOSPC on the sink leaves the receipt unwritten";

function input(o: Partial<ReviewFollowUpFilingInput> = {}): ReviewFollowUpFilingInput {
  return { owner: "acme", repo: "remudero", prNumber: 41, headSha: HEAD, provider: "codex", model: "gpt-6.2-sol",
    followUps: [{ criterion: 2, clause: CONTRIVED, source: "fail-b" }], ...o };
}

/** In-memory entries with the filer's three seams; each call is recorded. */
function memory(seed: Record<string, FiledFollowUpEntry> = {}) {
  const entries = new Map(Object.entries(seed));
  const calls: string[] = [];
  const ports: ReviewFollowUpFilingPorts = {
    read: (id) => entries.get(id),
    stage: async (id, raw) => { calls.push(`stage ${id}`); entries.set(id, { raw, status: "new" }); },
    rewrite: async (id, raw) => { calls.push(`rewrite ${id}`); entries.set(id, { ...entries.get(id)!, raw }); },
  };
  return { ports, entries, calls };
}

function roots() {
  const base = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15491-`));
  const root = join(base, "checkout");
  const stateRoot = join(base, "home");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(stateRoot, "state"), { recursive: true });
  return { base, root, stateRoot };
}

test("W1-T15491 criterion 1: each follow-up is staged as one feedback entry per repository, pull request and criterion, quoting the clause with its head and reviewer", async (t) => {
  await t.test("one entry per criterion, keyed by repository, pull request and criterion", async () => {
    const m = memory();
    const result = await fileReviewFollowUps(input({ followUps: [
      { criterion: 2, clause: CONTRIVED, source: "fail-b" }, { criterion: 3, clause: INJECTED, source: "follow-up-line" },
      { criterion: 2, clause: CONTRIVED, source: "follow-up-line" },
    ] }), m.ports);
    const c2 = reviewFollowUpEntryId("acme", "remudero", 41, 2);
    const c3 = reviewFollowUpEntryId("acme", "remudero", 41, 3);
    assert.equal(c2, "review-follow-up-acme-remudero-pr41-c2");
    assert.deepEqual(result, { filed: [c2, c3], updated: [], unchanged: [], triaged: [] });
    assert.deepEqual(m.calls, [`stage ${c2}`, `stage ${c3}`]);
    const raw = m.entries.get(c2)!.raw;
    assert.match(raw, /^Review follow-up for acme\/remudero#41 criterion 2\. /);
    assert.ok(raw.includes(`- at ${HEAD.slice(0, 12)} (codex/gpt-6.2-sol): ${CONTRIVED}`), "the clause verbatim, with its head and reviewer");
    assert.equal(raw.split(CONTRIVED).length - 1, 1, "a clause repeated in one review is quoted once");
    assert.notEqual(reviewFollowUpEntryId("acme", "other", 41, 2), c2, "another repository's PR #41 is another entry");
  });

  await t.test("the live ports stage the entry in the landing queue, not in the checkout", async () => {
    const { base, root, stateRoot } = roots();
    try {
      const ports = liveReviewFollowUpFilingPorts(root, stateRoot);
      const id = reviewFollowUpEntryId("acme", "remudero", 41, 2);
      assert.equal(ports.read(id), undefined);
      const result = await fileReviewFollowUps(input(), ports);
      assert.deepEqual(result.filed, [id]);
      assert.deepEqual(queuedFeedbackLandings(stateRoot), [`plan/feedback/${id}.yaml`]);
      const queued = parseYaml(readFileSync(join(queuedFeedbackDir(stateRoot), `${id}.yaml`), "utf8"));
      assert.equal(queued.status, "new");
      assert.ok(String(queued.raw).includes(CONTRIVED));
      assert.deepEqual(ports.read(id)?.status, "new");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

test("W1-T15491 criterion 2: a later round adds its clause to the still-new entry and never files a second one", async (t) => {
  await t.test("a new clause is added, an identical one is not, and a triaged entry is left alone", async () => {
    const m = memory();
    const id = reviewFollowUpEntryId("acme", "remudero", 41, 2);
    await fileReviewFollowUps(input(), m.ports);
    const second = await fileReviewFollowUps(input({ headSha: HEAD2, followUps: [
      { criterion: 2, clause: CONTRIVED, source: "fail-b" }, { criterion: 2, clause: INJECTED, source: "follow-up-line" },
    ] }), m.ports);
    assert.deepEqual(second, { filed: [], updated: [id], unchanged: [], triaged: [] });
    const raw = m.entries.get(id)!.raw;
    assert.equal(raw.split(CONTRIVED).length - 1, 1, "the repeated clause is not added again");
    assert.ok(raw.endsWith(reviewFollowUpLine({ headSha: HEAD2, provider: "codex", model: "gpt-6.2-sol" }, INJECTED)));
    assert.deepEqual(await fileReviewFollowUps(input({ headSha: HEAD2 }), m.ports), { filed: [], updated: [], unchanged: [id], triaged: [] });
    m.entries.set(id, { ...m.entries.get(id)!, status: "accepted" });
    assert.deepEqual(await fileReviewFollowUps(input({ followUps: [{ criterion: 2, clause: "a third clause", source: "fail-b" }] }), m.ports),
      { filed: [], updated: [], unchanged: [], triaged: [id] });
    assert.deepEqual(m.calls, [`stage ${id}`, `rewrite ${id}`], "one entry, staged once");
  });

  await t.test("the live rewrite replaces the queued entry's text in place", async () => {
    const { base, root, stateRoot } = roots();
    try {
      const ports = liveReviewFollowUpFilingPorts(root, stateRoot);
      const id = reviewFollowUpEntryId("acme", "remudero", 41, 2);
      await fileReviewFollowUps(input(), ports);
      const result = await fileReviewFollowUps(input({ headSha: HEAD2, followUps: [{ criterion: 2, clause: INJECTED, source: "fail-b" }] }), ports);
      assert.deepEqual(result.updated, [id]);
      assert.deepEqual(queuedFeedbackLandings(stateRoot), [`plan/feedback/${id}.yaml`], "still one entry");
      const queued = parseYaml(readFileSync(join(queuedFeedbackDir(stateRoot), `${id}.yaml`), "utf8"));
      assert.ok(String(queued.raw).includes(CONTRIVED) && String(queued.raw).includes(INJECTED));
      await assert.rejects(ports.rewrite(reviewFollowUpEntryId("acme", "remudero", 99, 1), "x"), /vanished/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

test("W1-T15491 criterion 3: invariant:filing-changes-no-verdict — after the post, a failure is one row, and nothing is filed without follow-ups", async (t) => {
  const rows: Array<[string, Record<string, unknown>]> = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => { rows.push([step, extra]); };

  await t.test("a filer that throws writes one failed row and returns normally", async () => {
    rows.length = 0;
    await fileFollowUpsAfterPost(async () => { throw new Error("landing queue is a file"); }, input(), log);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]![0], REVIEW_FOLLOW_UP_FILING_FAILED_STEP);
    assert.equal(rows[0]![1].error, "landing queue is a file");
    assert.equal(rows[0]![1].follow_ups, 1);
  });

  await t.test("a success writes one filed row with what it did", async () => {
    rows.length = 0;
    const m = memory();
    await fileFollowUpsAfterPost((i) => fileReviewFollowUps(i, m.ports), input(), log);
    assert.deepEqual(rows.map(([s]) => s), [REVIEW_FOLLOW_UP_FILED_STEP]);
    assert.deepEqual(rows[0]![1].filed, [reviewFollowUpEntryId("acme", "remudero", 41, 2)]);
  });

  await t.test("no follow-ups, no pull request number or no filer files nothing and logs nothing", async () => {
    rows.length = 0;
    let called = 0;
    const filer = async () => { called += 1; return { filed: [], updated: [], unchanged: [], triaged: [] }; };
    await fileFollowUpsAfterPost(filer, input({ followUps: [] }), log);
    await fileFollowUpsAfterPost(filer, { ...input(), prNumber: undefined }, log);
    await fileFollowUpsAfterPost(null, input(), log);
    assert.deepEqual([called, rows.length], [0, 0]);
  });

  await t.test("under test the default filer is off, so a review test that injects none files nothing", () => {
    assert.equal(defaultReviewFollowUpFiler(join(tmpdir(), "state", "ledger.ndjson")), null);
  });
});
