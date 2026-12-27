import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { answerThread, registryThreadItems, type InboxResponderDeps } from "#src/lib/inbox-responder.js";
import type { Proposal } from "#src/lib/inbox.js";
import { appendThreadReplyOnce, captureInboxInput, inboxThreadId, inboxThreadIdentity, readThread } from "#src/lib/inbox-thread.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// The responder looks at every thread that holds an operator reply once a minute, answered or not. Each look read the
// whole live ledger on the daemon's main loop.

const scope = { repository: "owner/site", instance: "site" };
const item = (id: string): Proposal => ({ id, summary: `Please check ${id}`, evidenceAnchors: [] });

function inbox(t: TestContext, ids: string[]) {
  const stateDir = ownedFixtureDir(t, "inbox-replies").dir;
  const ledgerPath = join(stateDir, "ledger.ndjson"), threadStorePath = join(stateDir, "inbox-threads.jsonl");
  const register = (...held: string[]): void =>
    writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: held.map(item) }));
  register(...ids);
  writeFileSync(ledgerPath, "");
  const seen = { itemReads: 0 };
  const deps = (over: Partial<InboxResponderDeps> = {}): InboxResponderDeps => ({
    scope, threadStorePath, ledgerPath,
    readItems: () => { seen.itemReads += 1; return registryThreadItems(stateDir, ledgerPath, scope); },
    decide: () => ({ action: "decline", reply: "I dropped it." }),
    reframe: () => ({ outcome: "unknown" }),
    ...over,
  });
  return {
    stateDir, ledgerPath, register, seen, deps,
    reply: (id: string, text: string) => appendThreadReplyOnce(inboxThreadIdentity(id), text, `reply:${id}`, { threadStorePath },
      { input: captureInboxInput(scope, id, text, `reply:${id}`) }),
    outcomes: (id: string) => {
      const read = readThread(inboxThreadId(id), { threadStorePath });
      return read.status === "ok" ? read.messages.flatMap((m) => m.extra?.response?.outcome ?? []) : [];
    },
    /** From here on, any read of the ledger throws: a folder stands where the file was. */
    forbidLedgerReads: () => { rmSync(ledgerPath); mkdirSync(ledgerPath); },
  };
}

test("an answered inbox reply is looked at again without reading the items or the ledger", async (t) => {
  const f = inbox(t, ["a"]);
  f.reply("a", "Drop it.");
  assert.equal(await answerThread(inboxThreadId("a"), f.deps()), "decline");
  assert.ok(f.seen.itemReads > 0, "positive control: an open reply reads the items");
  f.seen.itemReads = 0;
  f.forbidLedgerReads();
  assert.equal(await answerThread(inboxThreadId("a"), f.deps()), undefined);
  assert.equal(f.seen.itemReads, 0);
});

test("a reply to an item that left the registry is looked at without reading the ledger", async (t) => {
  const f = inbox(t, ["a", "b"]);
  f.reply("a", "Drop it.");
  f.register("b");
  f.forbidLedgerReads();
  assert.equal(await answerThread(inboxThreadId("a"), f.deps()), undefined);
  assert.equal(f.seen.itemReads, 1);
  f.register("a", "b");
  await assert.rejects(answerThread(inboxThreadId("a"), f.deps()), /EISDIR/, "positive control: an open item does read it");
});

test("a reply whose action ended unknown is looked at again without reading the ledger", async (t) => {
  const f = inbox(t, ["a"]);
  f.reply("a", "Reword it.");
  const edit = f.deps({ decide: () => ({ action: "edit", reply: "I will reword it." }) });
  assert.equal(await answerThread(inboxThreadId("a"), edit), "edit");
  assert.deepEqual(f.outcomes("a"), ["unknown"]);
  f.forbidLedgerReads();
  assert.equal(await answerThread(inboxThreadId("a"), edit), undefined);
  assert.deepEqual(f.outcomes("a"), ["unknown"], "nothing is acted on or said twice");
});

test("an inbox item's state still comes from the ledger as it stands when it is asked for", (t) => {
  const f = inbox(t, ["a", "b"]);
  const items = registryThreadItems(f.stateDir, f.ledgerPath, scope);
  writeFileSync(f.ledgerPath, `${JSON.stringify({ step: "panel.proposal_declined", task_id: "b", reason: "no", ts: "2026-01-01T00:00:00Z" })}\n`);
  assert.deepEqual(items.map((i) => i.state), ["ready", "declined"]);
  f.forbidLedgerReads();
  assert.deepEqual(items.map((i) => ({ ...i }).state), ["ready", "declined"], "one reading serves every item");
});
