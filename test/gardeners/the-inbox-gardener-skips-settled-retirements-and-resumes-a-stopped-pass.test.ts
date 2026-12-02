// W1-T15623. OBSERVED on the host 2026-12-01: in act mode the Inbox gardener retired 380 asks in eleven hours while 429 proven asks
// waited. Each pass read GitHub merge proof again for every ask it had already retired and confirmed, and a pass stopped
// partway kept no cursor, so the next pass began again at the first id.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { fixedClock } from "#src/lib/clock.js";
import { defaultInboxGardenerPorts, runInboxGardener, type InboxGardenerCandidate, type InboxGardenerPack, type InboxGardenerPorts } from "#src/lib/inbox-gardener.js";
import { readInboxGardenerStore, type InboxGardenerScope } from "#src/lib/inbox-retirement.js";
import { world } from "#test/helpers/why-me-world.js";

const SETTLED = "W1-T1400", LATER = "W1-T1401";
const ASK = { settled: `verify-human:${SETTLED}`, later: `verify-human:${LATER}` };
const task = (id: string) => `- id: ${id}\n  title: Human check for ${id}\n  repo: core\n  depends_on: []\n  type: implement\n  verify: human\n  status: queued\n`;

async function shipped(t: TestContext) {
  const w = await world(t);
  appendFileSync(w.planPath, task(SETTLED) + task(LATER));
  const registry = JSON.parse(readFileSync(w.registry, "utf8")) as { proposals: Array<Record<string, unknown>> };
  for (const id of Object.values(ASK)) registry.proposals.push({ id, summary: `A release still needs human verification (${id})`, evidenceAnchors: [] });
  writeFileSync(w.registry, JSON.stringify(registry));
  const merged = new Set([SETTLED]);
  const scope: InboxGardenerScope = { repository: w.repository, instance: w.instance, root: w.root };
  const prSearch = async (args: string[]) => {
    if (args[1] === "view") return { files: [{ path: "src/fix.ts" }] };
    const search = args[args.indexOf("--search") + 1]!, id = /W1-T\d+/.exec(search)?.[0];
    return id && merged.has(id) && search.includes("Remudero-Task") ? [{ number: Number(id.split("T")[1]), url: `https://github.com/${w.repository}/pull/${id.split("T")[1]}`,
      state: "MERGED", headRefName: `claude/hand-fix-${id}`, headRefOid: "a".repeat(40), mergeCommit: { oid: "b".repeat(40) }, body: `Fix it\n\nRemudero-Task: ${id}` }] : [];
  };
  const proofReads: string[] = [];
  const pass = async (offsetMs: number) => {
    await w.refresh();
    const clock = fixedClock(Date.now() + offsetMs), base = defaultInboxGardenerPorts({ stateDir: w.state, scope, planPath: w.planPath, codeSha: "c".repeat(40), clock, githubJson: prSearch });
    proofReads.length = 0;
    return runInboxGardener({ stateDir: w.state, scope, mode: "act", clock, ports: { ...base,
      proof: async candidate => { if (Object.values(ASK).includes(candidate.proposal.id)) proofReads.push(candidate.proposal.id); return base.proof(candidate); },
      judge: async () => assert.fail("a finished-task ask never reaches the judge") } });
  };
  const store = () => { const s = readInboxGardenerStore(w.state, scope); return s.state === "observed" ? s.store : assert.fail("store observed"); };
  const outcomes = (id: string) => store().events.filter(e => e.receipt.kind === "outcome" && e.receipt.scope.proposalId === id).length;
  // Pass 1 retires the settled ask; pass 2 confirms it and retires the later one, whose task merged in between.
  assert.equal(((await pass(0)) as { retired?: number }).retired, 1);
  merged.add(LATER);
  assert.equal(((await pass(1_000)) as { retired?: number }).retired, 1);
  assert.equal(outcomes(ASK.settled), 1, "control: the settled ask's retirement now has its outcome");
  assert.equal(outcomes(ASK.later), 0, "control: the later ask's retirement has none yet");
  return { pass, proofReads, outcomes };
}

test("W1-T15623 criterion 1: a retirement that already has its outcome spends no proof read on a later pass", async t => {
  const g = await shipped(t);
  await g.pass(2_000);
  assert.equal(g.proofReads.includes(ASK.settled), false, "nothing is left to prove for a confirmed retirement");
});

test("W1-T15623 criterion 3: invariant:unsettled-still-confirmed — beside a skipped settled ask, an unconfirmed retirement is still read and confirmed", async t => {
  const g = await shipped(t);
  await g.pass(2_000);
  assert.deepEqual(g.proofReads, [ASK.later], "only the unconfirmed retirement is proof-read");
  assert.equal(g.outcomes(ASK.later), 1, "and its independent confirmation is recorded");
  assert.equal(g.outcomes(ASK.settled), 1, "the settled one gains no second outcome");
});

const NOW = Date.parse("2026-12-01T22:00:00.000Z");
const SCOPE: InboxGardenerScope = { repository: "craigoley/remudero", instance: "core", root: "/r" };
const clock: Clock = { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() } as Clock;
const id = (n: number) => `adoption:resume-${String(n).padStart(3, "0")}`;
const unowned = (proposalId: string): InboxGardenerCandidate =>
  ({ proposal: { id: proposalId, summary: "unowned ask", evidenceAnchors: [] }, operatorIntent: "", unansweredReply: false, resolvedByOperator: false }) as InboxGardenerCandidate;
const pack = (candidates: InboxGardenerCandidate[]): InboxGardenerPack => ({ scope: SCOPE, snapshotKey: "b".repeat(64),
  generatedAt: new Date(NOW - 60_000).toISOString(), checkedAt: new Date(NOW).toISOString(), codeSha: "a".repeat(40),
  coverage: { plan: "observed", registry: "observed", github: "observed", ledger: "observed", threads: "observed" }, candidates, ledgerEventIds: new Set() });

test("W1-T15623 criterion 2: a pass stopped partway resumes after the last ask it finished, not at the first id", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-gardener-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const population = Array.from({ length: 10 }, (_, i) => unowned(id(i + 1)));
  const ports: InboxGardenerPorts = { capture: async () => pack(population), proof: async () => assert.fail("no candidate here needs a proof"),
    mirror: async () => assert.fail("nothing here is retired") };
  let checks = 0; // checked once before the sweep, then once before each candidate
  const stopped = await runInboxGardener({ stateDir: dir, scope: SCOPE, ports, mode: "act", clock, stopped: () => ++checks > 5 });
  assert.equal(stopped.state, "cancelled");
  const read = readInboxGardenerStore(dir, SCOPE);
  assert.equal(read.state === "observed" ? read.store.cursor?.after : undefined, id(4), "the stopped pass kept its place");
  const resumed = await runInboxGardener({ stateDir: dir, scope: SCOPE, ports, mode: "act", clock });
  assert.equal(resumed.state, "complete");
  assert.equal("evaluated" in resumed && resumed.evaluated, 6, "the next pass read ids 5-10, not all ten again");
});
