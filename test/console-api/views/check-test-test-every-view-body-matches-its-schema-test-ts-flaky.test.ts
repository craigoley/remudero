import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { plainSourceFingerprint, plainStorePath, plainTemplate } from "#src/lib/inbox-plain.js";
import { INBOX_VIEW_NAME, INBOX_VIEW_VERSION, refreshInboxClassification, type InboxViewData } from "#src/lib/inbox-view.js";
import type { InboxNotReadyItem } from "#src/lib/panel-graph.js";
import { flushReadModelTransactions } from "#src/lib/read-model-db.js";
import { createReadModelTicker, loadCommittedViewBodies, readModelSwitchesPath } from "#src/lib/read-model-worker.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { declaredBody, violations } from "#test/helpers/openapi-strict.js";

test("W1-T10249: check:test:test/every-view-body-matches-its-schema.test.ts:flaky is prevented, not retried", async (t) => {
  const root = makeTempDir("inbox-view-schema");
  const stateDir = join(root, "state");
  const planPath = join(root, "plan", "tasks.yaml");
  const ledgerPath = join(stateDir, "ledger.ndjson");
  const clock = fixedClock(Date.now());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(dirname(planPath), { recursive: true });
  const switchesPath = readModelSwitchesPath(stateDir);
  mkdirSync(dirname(switchesPath), { recursive: true });
  writeFileSync(switchesPath, JSON.stringify({ projector: "on", views: { inbox: "serve" } }));
  writeFileSync(planPath, "[]\n");
  writeFileSync(ledgerPath, "");
  const proposal = { id: "verify-human:W3-T7", summary: "A proposed change needs a decision.", evidenceAnchors: [] };
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: [proposal] }));
  const plain = plainTemplate(proposal);
  writeFileSync(plainStorePath(stateDir), JSON.stringify({ [proposal.id]: {
    ...plain, source: "writer", sourceFingerprint: plainSourceFingerprint(proposal),
    host_note: "internal writer metadata",
    options: plain.options.map((option) => ({ ...option, host_note: "internal option metadata" })),
  } }));

  const { bodies } = await refreshInboxClassification({
    root, inboxRoot: root, planPath, ledgerPath,
    github: { prView: () => null }, statusGithub: fakeGitHub(),
    ratify: { approve: () => undefined, reframe: () => undefined },
    inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true,
  }, {}, clock);
  const ticker = createReadModelTicker({
    stateDir, instances: [{ name: "core", ledgerDir: stateDir }], views: [], clock,
    holder: "inbox-view-schema", post: () => {},
  });
  try {
    ticker.tick();
    ticker.accept({ view: INBOX_VIEW_NAME, version: INBOX_VIEW_VERSION, bodies });
  } finally {
    ticker.release();
    await flushReadModelTransactions();
  }

  const stored = loadCommittedViewBodies(stateDir, "core", clock.now());
  const inbox = stored.bodies.filter(({ view }) => view === INBOX_VIEW_NAME);
  const schema = declaredBody("/v1/views/inbox", "GET", 200);
  for (const { body, key } of inbox) assert.deepEqual(violations(body, schema), [], key);

  const decisionPage = inbox.find(({ key }) => key === "section=needsYou");
  assert.ok(decisionPage, stored.reason ?? "the decision page was committed");
  const data = decisionPage.body.data as Omit<InboxViewData, "items"> & { items: Array<InboxNotReadyItem & { lane: string }> };
  assert.deepEqual(data.items.map(({ proposalId, lane }) => [proposalId, lane]), [[proposal.id, "notReady"]]);
  const [item] = data.items;
  assert.equal(item?.plain.source, "writer", "the stored card is served");
  assert.deepEqual(item?.plain.options.find(({ intent }) => intent === "keep")?.action, {
    method: "POST", path: "/v1/inbox/keep", fields: { proposalId: proposal.id }, input: "reason",
  });
  assert.equal(data.counts.kept, 0);
  assert.ok(inbox.some(({ key }) => key === "section=kept"));
});
