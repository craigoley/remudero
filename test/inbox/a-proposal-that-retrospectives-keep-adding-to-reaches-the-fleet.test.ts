// W1-T19757: retrospectives wrote 63 open proposals and nothing read them. One that recent retrospectives keep adding to now
// goes into the inbox registry, where the fleet drafts and files it as it does a follow-up.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import { configPath } from "#src/lib/config.js";
import { fleetExecutionEligible, inboxOwner, inboxSenderName } from "#src/lib/inbox-owner.js";
import { loadProposalRegistry, updateProposalRegistry } from "#src/lib/inbox.js";
import { plainTemplate } from "#src/lib/inbox-plain.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RETRO_BRANCH_PREFIX, type OpenPrRow } from "#src/lib/retro-open-pr-guard.js";
import { readProposals, recurringProposals, retroProposalSummary, routeRecurringProposal, routeRecurringProposalSafely } from "#src/lib/retro-proposal-route.js";
import { retroCommand } from "#src/run-task.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { withHealthyRetroProbeGh } from "#test/helpers/w4226-g1-retro-probe-gh.js";
import { offlineGithub } from "#test/setup/offline-github.js";

type Row = Record<string, unknown>;
const NOW = new Date("2027-01-02T00:00:00.000Z");
const later = (days: number): Date => new Date(NOW.getTime() + days * 86_400_000);

function fixture(t: TestContext) {
  const dir = ownedFixtureDir(t, "retro-proposals").dir;
  const proposalsDir = join(dir, "proposals.d");
  const stateDir = join(dir, "state");
  mkdirSync(proposalsDir);
  mkdirSync(stateDir);
  const rows: Row[] = [];
  const log = (step: string, fields: Row): void => void rows.push({ step, ...fields });
  return {
    proposalsDir, stateDir, rows, log,
    write: (id: string, retros: readonly number[], status = "open") => writeFileSync(join(proposalsDir, `${id}-x.yaml`),
      `# ${id} — moved here by R99.\n${retros.map((n) => `# R${n}: seen in ${n}\n# and more of it.\n`).join("")}id: ${id}\ntitle: 'What ${id} says'\nstatus: ${status}\nfalsifier: 'grep: fixed${id} in src/lib/x.ts'\n`),
    route: (now = NOW) => routeRecurringProposal(proposalsDir, stateDir, now, log, { maxWaitMs: 1_000 }),
    inbox: () => loadProposalRegistry(join(stateDir, "inbox-proposals.json")),
  };
}

test("W1-T19757 criterion 1: a proposal that three of the newest retrospectives added to is handed to the fleet, one for each retrospective", async (t) => {
  const f = fixture(t);
  f.write("P1", [140, 141, 142]); // old evidence only
  f.write("P2", [151, 155, 156, 158]);
  f.write("P3", [150, 156, 157, 158, 149, 154]);
  f.write("P4", [157, 158]); // two are often one repeating the other
  f.write("P5", [155, 156, 157, 158], "adopted");
  assert.deepEqual(recurringProposals(readProposals(f.proposalsDir)).map((p) => p.id), ["P3", "P2"], "most often first");

  assert.equal(await f.route(), "retro-proposal:P3");
  assert.equal(await f.route(), "retro-proposal:P2");
  assert.equal(await f.route(), undefined, "each is handed over once");
  assert.deepEqual(f.inbox().map((p) => p.id), ["retro-proposal:P3", "retro-proposal:P2"]);
  assert.deepEqual(f.rows.filter((r) => r.step === "retro_proposal.routed").map((r) => [r.proposal_id, r.retros]), [["retro-proposal:P3", 6], ["retro-proposal:P2", 4]]);

  // The fleet owns it from there, and the inbox can name it in plain words.
  const [item] = f.inbox();
  assert.equal(inboxOwner(item!), "fleet");
  assert.ok(fleetExecutionEligible(item!));
  assert.equal(inboxSenderName("retro-proposal"), "Retrospective");
  assert.match(plainTemplate(item!).headline, /keeps naming the same problem/);
});

test("W1-T19757 criterion 2: the draft is told to check the fault at head first, and how the record ends", (t) => {
  const f = fixture(t);
  f.write("P7", [151, 152, 153, 154]);
  const said = retroProposalSummary(readProposals(f.proposalsDir)[0]!);
  assert.match(said, /^retrospective proposal P7: What P7 says\n4 retrospectives added evidence to plan\/proposals\.d\/P7-x\.yaml\./);
  assert.match(said, /- R152: seen in 152 and more of it\.\n- R153: .*\n- R154: .*\nFIRST check at head whether the fault is still there/);
  assert.doesNotMatch(said, /R151/, "only the newest are quoted");
  assert.match(said, /Its done-check \(grep: fixedP7 in src\/lib\/x\.ts\) proves only that one named fix is absent/);
  assert.match(said, /If the fault is gone, .* to refuted or superseded/);
});

test("W1-T19757 criterion 3: a filed proposal is not filed again until four weeks later, and only when it still recurs", async (t) => {
  const f = fixture(t);
  f.write("P1", [156, 157, 158]);
  await f.route();
  updateProposalRegistry(join(f.stateDir, "inbox-proposals.json"), () => []); // the registry forgets an item once it is filed
  assert.equal(await f.route(later(27)), undefined);
  assert.deepEqual(f.inbox(), []);
  assert.equal(await f.route(later(28)), "retro-proposal:P1");
  // It is still in the inbox: nothing is added twice.
  assert.equal(await f.route(later(57)), undefined);
  assert.equal(f.rows.findLast((r) => r.step === "retro_proposal.routed")!.already_waiting, true);
  assert.equal(f.inbox().length, 1);
  f.write("P2", [168, 169, 170]);
  assert.equal(await f.route(later(90)), "retro-proposal:P2");
  assert.equal(await f.route(later(90)), undefined, "P1 is due again, but has no recent evidence any more");
});

test("W1-T19757 criterion 4: every retrospective counts how far the proposals have come", async (t) => {
  const f = fixture(t);
  for (const id of ["P1", "P2", "P3"]) f.write(id, [156, 157, 158]);
  f.write("P4", [1], "superseded");
  for (let i = 0; i < 3; i++) await f.route();
  f.write("P1", [156, 157, 158], "adopted");
  f.write("P2", [156, 157, 158], "refuted");
  await f.route();
  assert.deepEqual(f.rows.at(-1), { step: "retro_proposal.count", open: 1, adopted: 1, refuted: 1, superseded: 1, recurring: 1,
    routed: 3, routed_open: 1, routed_adopted: 1, routed_turned_down: 1 });

  const empty = fixture(t);
  await routeRecurringProposal(join(empty.stateDir, "none"), empty.stateDir, NOW, empty.log, { maxWaitMs: 1_000 });
  assert.equal(empty.rows.at(-1)!.open, 0);
});

test("W1-T19757 criterion 5: a failure is recorded, files nothing and never stops the retrospective", async (t) => {
  const f = fixture(t);
  f.write("P1", [156, 157, 158]);
  const memory = join(f.stateDir, "retro-proposals-routed.json");
  for (const broken of ["{torn", "[]"]) {
    writeFileSync(memory, broken);
    await routeRecurringProposalSafely(f.proposalsDir, f.stateDir, NOW, f.log, { maxWaitMs: 1_000 });
    assert.equal(f.rows.at(-1)!.step, "retro_proposal.failed");
    assert.match(String(f.rows.at(-1)!.error), /JSON|not a record of routed proposals/);
    assert.equal(readFileSync(memory, "utf8"), broken, "the broken file is left for a person to look at");
  }
  mkdirSync(join(f.stateDir, "as-a-directory", "retro-proposals-routed.json"), { recursive: true });
  await routeRecurringProposalSafely(f.proposalsDir, join(f.stateDir, "as-a-directory"), NOW, f.log, { maxWaitMs: 1_000 });
  assert.match(String(f.rows.at(-1)!.error), /EISDIR/);
  assert.deepEqual(f.inbox(), []);
});

test("W1-T19757 criterion 6: the retrospective hands proposals over after its follow-ups, and core's own records are read", async (t) => {
  const own = readProposals(join(REPO_ROOT, "plan", "proposals.d"));
  assert.ok(own.some((p) => p.readings.length >= 3), "the way core writes its readings is the way they are read");

  const f = fixture(t);
  const root = dirname(f.stateDir);
  const plan = join(root, "plan");
  mkdirSync(plan);
  writeFileSync(join(plan, "tasks.yaml"), "[]\n");
  f.write("P1", [156, 157, 158]);
  renameSync(f.proposalsDir, join(plan, "proposals.d"));
  mkdirSync(join(root, ".remudero"));
  copyFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), join(root, ".remudero", "mounts.yaml"));
  const followup = { ts: systemClock.iso(), run_id: "R-FOLLOW", task_id: "W1-T1", step: "report.followups",
    entries: [{ type: "task", text: "teach the zebrafish exporter to retry a refused quokka upload" }] };
  writeFileSync(join(f.stateDir, `ledger.${followup.ts.replace(/[:.]/g, "-")}.ndjson`), `${JSON.stringify(followup)}\n`);
  const home = process.env.HOME;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  process.env.HOME = root;
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), JSON.stringify({ claudeBin: "/bin/true", root, installRoot: REPO_ROOT }));
  t.mock.method(console, "log", () => {});

  // The real command, which an open retrospective pull request stops before it pays for a worker.
  const open: OpenPrRow = { number: 1, html_url: "https://github.com/o/r/pull/1", created_at: systemClock.iso(), head: { ref: `${RETRO_BRANCH_PREFIX}1` } };
  assert.equal(await withHealthyRetroProbeGh(() => withLiveWritesAllowed(() => retroCommand([], { repoRoot: root, github: offlineGithub(),
    openPrs: () => [open], spawn: () => { throw new Error("no worker is paid for here"); } }))), 1);

  const ids = f.inbox().map((p) => p.id);
  assert.equal(ids.length, 2);
  assert.match(ids[0]!, /^followup:/);
  assert.equal(ids[1], "retro-proposal:P1");
  assert.match(readFileSync(join(f.stateDir, "ledger.ndjson"), "utf8"), /"step":"retro_proposal\.count","open":1/); // ledger-read-intent: live
});
