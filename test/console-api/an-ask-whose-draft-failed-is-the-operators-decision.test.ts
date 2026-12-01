// W1-T14980. An ask whose last draft failed is drafted again only when its draft input or the drafting lane changes
// (draftsDueOnDaemon), so it sat in "Waiting on the daemon" forever with no next step: about 20 asks on 2026-12-01.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { draftInputKey, updateProposalRegistry, type Proposal } from "#src/lib/inbox.js";
import { buildPanelGraphRoutes, classifyAllProposalsMemo, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { createService } from "#src/lib/service.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const STUCK = "P-stuck";
const ask = (reframes = 0): Proposal => ({ id: STUCK, summary: "Write the retry runbook", evidenceAnchors: [],
  ...(reframes > 0 ? { reframeHistory: Array.from({ length: reframes }, (_, i) => ({ feedback: `round ${i}`, at: "2026-12-01T00:00:00.000Z" })) } : {}) } as Proposal);

function fixture(t: TestContext, proposal: Proposal, attemptKey?: string) {
  const root = makeTempDir("rmd-settled-draft");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "- id: W1-T1\n  title: \"An unrelated task\"\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: low\n  status: queued\n  attempts: 0\n");
  updateProposalRegistry(join(state, "inbox-proposals.json"), () => [proposal]);
  if (attemptKey !== undefined) writeFileSync(join(state, "inbox-draft-attempts.json"), JSON.stringify({ [STUCK]: attemptKey }));
  const ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const deps: PanelGraphDeps = { root, inboxRoot: root, ledgerPath, planPath: join(root, "plan", "tasks.yaml"),
    statusGithub: fakeGitHub(), github: { prView: () => null },
    ratify: { approve: () => undefined, reframe: () => undefined }, inboxMainSha: () => "a".repeat(40),
    };
  return deps;
}

async function attentionOf(deps: PanelGraphDeps): Promise<string | undefined> {
  const server = createService({ tokens: { read: "read-token", write: "write-token" }, routes: buildPanelGraphRoutes(deps) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/inbox/threads`,
      { headers: { authorization: "Bearer read-token" } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as { threads: Array<{ proposalId: string; attention: string }> };
    return body.threads.find(thread => thread.proposalId === STUCK)?.attention;
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

const classified = (deps: PanelGraphDeps) => classifyAllProposalsMemo(deps).classifications.find(c => c.proposalId === STUCK);

test("W1-T14980 criterion 1: an ask whose last draft failed for its current input is the operator's decision, with the reason", async (t) => {
  const proposal = ask();
  const deps = fixture(t, proposal, `${draftInputKey(proposal)}::["lead","high",null,null]`);
  const c = classified(deps);
  assert.equal(c?.state, "not_ready");
  assert.equal(c?.requiresReview, true);
  assert.ok(c?.reasons.some(r => r.detail.startsWith("draft-failed:")), JSON.stringify(c?.reasons));
  assert.equal(await attentionOf(deps), "decision");
});

test("W1-T14980 criterion 2: invariant:retry-pending-stays-waiting — no failed attempt, or one for another input, leaves the ask with the fleet", async (t) => {
  const never = fixture(t, ask());
  assert.equal(classified(never)?.requiresReview, undefined, "never attempted: the drafter's next step");
  assert.equal(await attentionOf(never), "in_progress");
  const reframed = ask(1);
  const settled = fixture(t, ask(), `${draftInputKey(ask())}::["lead","high",null,null]`);
  assert.equal(classified(settled)?.requiresReview, true, "control: the same failed attempt settles the unchanged ask");
  const changed = fixture(t, reframed, `${draftInputKey(ask())}::["lead","high",null,null]`);
  assert.equal(classified(changed)?.requiresReview, undefined, "a changed ask is drafted again, so it waits");
  assert.equal(await attentionOf(changed), "in_progress");
});
