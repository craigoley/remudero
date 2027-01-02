import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import { DraftRefusedError, fileMeasuredShardVia } from "#src/lib/efficiency-gardener.js";
import type { Escalation } from "#src/lib/escalate.js";
import { machineSplitChildJudge } from "#src/lib/machine-filing-judge.js";
import { MEMORY_WASTE_OFF } from "#src/lib/memory-waste.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { runScriptWaste, scriptShard, SHARED_COMMANDS, type ScriptFinding, type ScriptWastePorts, type SharedCommand } from "#src/lib/script-waste.js";
import { commandsRunTogether, fixedCommand, mineRecurringProcedures, type CommandCatalog } from "#src/lib/workflow-mining.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildRegisteredGarden } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;
const DAY = 86_400_000, MINUTE = 60_000;
const FIRST = Date.UTC(2026, 11, 1);
const CATALOG: CommandCatalog = {
  scripts: { "docs-index": "node scripts/docs-index.mjs", "docs-index:check": "node scripts/docs-index.mjs --check", "agents-md": "node --import tsx scripts/agents-md.mjs",
    typecheck: "node scripts/typecheck.mjs", test: "node scripts/test-run.mjs", "test:fast": "node scripts/tiers.mjs --fast", "diff-coverage:local": "node scripts/diff-coverage-local.mjs" },
  verbs: { "census-membership": "rmd census-membership [--base REF|--paths CSV] [--files]", "check-proof": "rmd check-proof <proof> [--base <ref>]", "lint-plan": "rmd lint-plan [--plan <path> [--base <ref>]]" },
};
const DOCS = "node scripts/docs-index.mjs", AGENTS = "node scripts/agents-md.mjs";
const CHAIN = ["Bash:npm run docs-index", "Bash:node scripts/agents-md.mjs"];

/** One build of a day: the calls it makes, and what else its rows say. Each call of it costs 1,000 tokens. */
interface Shape { calls?: string[]; merged?: boolean; rows?: Row[]; type?: string; repo?: string; taskId?: string }

function fleet(t: TestContext, over: Partial<ScriptWastePorts> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-script-waste-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const rows: Row[] = [];
  const events: Array<{ step: string; fields: Row }> = [];
  const filed: ScriptFinding[] = [];
  const raised: Escalation[] = [];
  const tasks = new Map<string, { id: string; state: "open" | "closed" | "withdrawn" }>();
  const shared: SharedCommand[] = [];
  let days = 0;
  const world = { unread: false };
  const ports: ScriptWastePorts = {
    stateDir, repo: "remudero", shared, catalog: () => CATALOG, log: (step, fields) => void events.push({ step, fields }), tasks: async () => tasks,
    file: async (finding) => {
      filed.push(finding);
      tasks.set(finding.origin, { id: `W1-TS${filed.length}`, state: "open" });
      return `https://github.com/o/r/pull/S${filed.length}`;
    },
    escalate: (e) => { raised.push(e); return "https://github.com/o/r/issues/1"; },
    clock: { now: () => FIRST + days * DAY + 3_600_000 },
    rows: async function* (_dir, since, onUnread) {
      if (world.unread) onUnread("ledger.1.ndjson.gz");
      yield* rows.filter((row) => String(row.ts) >= since);
    },
    ...over,
  };
  const addDay = (shapes: readonly Shape[]): void => {
    shapes.forEach(({ calls = [], merged = true, rows: extra = [], type = "implement", repo = "remudero", taskId }, i) => {
      const at = FIRST + days * DAY + i * 20 * MINUTE, task_id = taskId ?? `W1-T${days}${String(i).padStart(2, "0")}`, run_id = `${task_id}-${at}`;
      const pr_url = `https://github.com/o/r/pull/${days}${String(i).padStart(2, "0")}`;
      const row = (minute: number, step: string, fields: Row): void => void rows.push({ ts: new Date(at + minute * MINUTE).toISOString(), step, run_id, task_id, ...fields });
      row(0, "run.start", { type, repo });
      for (const each of extra) row(1, String(each.step), each);
      row(1, "worker.activity", { event_kind: "assistant" });
      for (const tool_signature of calls) row(2, "worker.activity", { event_kind: "tool-executing", ...(tool_signature === "" ? {} : { tool_signature }) });
      row(5, "implement.done", { tokens: { input: 0, output: 200 * calls.length, cacheRead: 800 * calls.length, cacheCreation: 0 } });
      row(6, "verdict", { verdict: "pr_opened", pr_url });
      if (merged) rows.push({ ts: new Date(at + 9 * MINUTE).toISOString(), step: "pr.terminal", run_id: "SWEEP-1", state: "merged", pr_url });
    });
    days += 1;
  };
  const run = async (shapes: readonly Shape[], times = 1): Promise<void> => {
    for (let i = 0; i < times; i++) { addDay(shapes); await runScriptWaste(ports); }
  };
  const last = (step: string): Row | undefined => events.findLast((event) => event.step === step)?.fields;
  return { ports, stateDir, rows, events, filed, raised, tasks, shared, world, addDay, run, last, names: () => filed.map((f) => f.commands.map((c) => c.command)) };
}

/** A day of eight builds, of which `n` ran these calls. */
const day = (n: number, calls: string[] = [...CHAIN, "Read:src/a.ts"], rest: string[] = ["Read:src/a.ts"], of = 8): Shape[] =>
  Array.from({ length: of }, (_, i) => ({ calls: i < n ? calls : rest }));

test("W1-T20811: commands that a quarter of the builds repeat become one finding with its weekly cost", async (t) => {
  const few = fleet(t);
  await few.run(day(1), 7);
  assert.equal(few.filed.length, 0, "one build in eight is less than a quarter");
  assert.deepEqual([few.last("script_waste.found")!.offered, few.last("script_waste.found")!.commands], [false, undefined]);

  const f = fleet(t);
  await f.run(day(2), 2);
  assert.equal(f.filed.length, 0, "sixteen merged builds say nothing about a week yet");
  // npm's name and the script's own path are one command. A build that didn't merge, another repository's and a planning run don't count.
  const extra: Shape[] = [{ calls: CHAIN, merged: false }, { calls: CHAIN, repo: "other" }, { calls: CHAIN, type: "plan" }];
  await f.run([...day(2, ["Bash:npm run docs-index", "Bash:node scripts/docs-index.mjs", "Bash:npm run agents-md", "", "Read:src/a.ts"]), ...extra]);
  assert.equal(f.filed.length, 1);
  const found = f.filed[0]!;
  assert.deepEqual(found.commands, [{ command: AGENTS, calls: 6 }, { command: DOCS, calls: 8 }]);
  assert.deepEqual([found.builds, found.merged, found.calls, found.tokens, found.day], [6, 24, 14, 14_000, "2026-12-03"]);
  assert.deepEqual(found.examples, ["W1-T001", "W1-T100", "W1-T101", "W1-T200", "W1-T201"]);
  assert.match(found.origin, /^script:node-scripts-agents-md/);
  assert.deepEqual(f.last("script_waste.day"), { day: "2026-12-03", builds: 9, merged: 8, tool_calls: 18, commands: [`${DOCS}: 5 calls in 3 builds`, `${AGENTS}: 3 calls in 3 builds`] });
  assert.deepEqual(f.last("script_waste.found"), { day: "2026-12-03", commands: [`${AGENTS}: 6`, `${DOCS}: 8`], builds: 6, merged: 24, calls: 14, tokens: 14_000, offered: true, refused: [] });
  assert.equal(f.last("script_waste.filed")!.filing, "https://github.com/o/r/pull/S1");

  const before = f.events.length;
  await runScriptWaste(f.ports);
  assert.equal(f.events.length, before, "a day is measured once");

  // The costliest set of commands wins, and a command that too few of its builds ran stays out.
  const builds = (n: number, commands: Record<string, number>, costPerCall: number) => Array.from({ length: n }, () => ({ commands, costPerCall }));
  const group = commandsRunTogether([...builds(3, { a: 1, b: 1 }, 10), ...builds(3, { a: 1, c: 2, d: 1 }, 10), ...builds(1, { a: 1, c: 1, d: 1, e: 99 }, 10)], 3)!;
  assert.deepEqual([group.commands, group.builds.length, group.calls, group.cost], [["a", "c", "d"], 4, 15, 150]);
  assert.deepEqual(commandsRunTogether([...builds(5, { a: 4, b: 4 }, 1), ...builds(3, { a: 4, b: 4, z: 1 }, 1)], 3)!.commands, ["a", "b"], "a command that loses more builds than it adds calls stays out");
  assert.deepEqual(commandsRunTogether([...builds(3, { a: 1, b: 1 }, 1), ...builds(3, { c: 1 }, 1), ...builds(1, { a: 50, c: 50 }, 1)], 3)!.commands, ["a", "b"], "two common commands that one dear build ran together are no finding");
  assert.equal(commandsRunTogether(builds(5, { a: 3 }, 10), 2), undefined, "one command alone is no chain");
});

test("W1-T20811: a look, a free-text command and a covered command are never offered", async (t) => {
  const named = (signature: string): string | undefined => fixedCommand(signature, CATALOG);
  assert.deepEqual(["npm run docs-index", "node scripts/docs-index.mjs", "npm run agents-md", "npm run docs-index:check", "rmd census-membership", "rmd lint-plan", "tsx scripts/x.ts"].map((c) => named(`Bash:${c}`)),
    [DOCS, DOCS, AGENTS, "npm run docs-index:check", "rmd census-membership", "rmd lint-plan", "node scripts/x.ts"]);
  for (const none of ["Read:src/a.ts", "Edit:src/a.ts", "Bash:git status", "Bash:rg", "Bash:npm test", "Bash:npm run test", "Bash:npm run test:fast", "Bash:npm run diff-coverage:local", "Bash:node scripts/test-run.mjs",
    "Bash:node src/run-task.ts", "Bash:npm run toString", "Bash:npm run nothing-here", "Bash:rmd check-proof", "Bash:rmd constructor", "Bash:rmd unknown-verb", "Bash"]) assert.equal(named(none), undefined, none);

  const f = fleet(t);
  f.shared.push({ task: "W1-T1", runs: "node scripts/check.mjs", replaces: [DOCS, AGENTS] });
  const calls = ["Read:src/a.ts", "Bash:git status", "Bash:npm run test", "Bash:rmd check-proof", ...CHAIN, "Bash:node scripts/check.mjs"];
  await f.run(day(8, calls), 4);
  assert.deepEqual([f.filed.length, f.last("script_waste.found")!.offered], [0, false], "one fixed command is left, and one is no chain");
  await f.run(day(8, [...calls, "Bash:rmd lint-plan"]), 4);
  assert.deepEqual(f.names(), [["node scripts/check.mjs", "rmd lint-plan"]]);

  // The commands that W1-T20810 covers are spelled as the package's own scripts and verbs resolve to.
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const own = { scripts, verbs: { "census-membership": "rmd census-membership [--full]" } };
  const replaced = SHARED_COMMANDS.find((row) => row.task === "W1-T20810")!.replaces;
  for (const command of replaced) assert.equal(fixedCommand(`Bash:${command}`, own), command);
  for (const name of ["comment-load-signal", "source-size-ratchet", "typecheck", "coverage-session-blanking:check"]) assert.ok(replaced.includes(fixedCommand(`Bash:npm run ${name}`, own)!), name);
});

test("W1-T20811: one script task is open at a time and it carries its own measure", async (t) => {
  const f = fleet(t);
  const other = ["Bash:rmd lint-plan", "Bash:rmd census-membership"];
  const both = [...day(4, [...CHAIN, ...CHAIN]), ...day(4, other)];
  await f.run(both, 3);
  await f.run(both, 2);
  assert.deepEqual(f.names(), [[AGENTS, DOCS]], "the costliest chain is filed, and the other one waits");
  assert.deepEqual([f.last("script_waste.found")!.offered, f.last("script_waste.found")!.waits_for], [false, "https://github.com/o/r/pull/S1"]);

  // A lost state file files nothing twice: the open task is taken up again, and a task that is over was ruled on.
  rmSync(join(f.stateDir, "script-waste-state.json"));
  await f.run(both);
  assert.deepEqual([f.filed.length, f.last("script_waste.found")!.waits_for], [1, "W1-TS1"]);
  f.tasks.set(f.filed[0]!.origin, { id: "W1-TS1", state: "withdrawn" });
  await f.run(both);
  assert.deepEqual([f.last("script_waste.checked")!.task, f.last("script_waste.checked")!.verdict], ["W1-TS1", "withdrawn"], "the task taken up again is still followed");
  f.filed.length = 1;
  for (const origin of [...f.tasks.keys()].slice(1)) f.tasks.delete(origin);
  rmSync(join(f.stateDir, "script-waste-state.json"));
  await f.run(both);
  assert.deepEqual(f.names(), [[AGENTS, DOCS], ["rmd census-membership", "rmd lint-plan"]]);
  // An open task of this loop holds the next one back even where its commands are not today's finding.
  f.tasks.set("script:another", { id: "W1-T77", state: "open" });
  f.tasks.delete(f.filed[1]!.origin);
  rmSync(join(f.stateDir, "script-waste-state.json"));
  await f.run(both);
  assert.deepEqual([f.filed.length, f.last("script_waste.found")!.waits_for], [2, "W1-T77"]);

  const shard = scriptShard(f.filed[0]!, REPO_ROOT), record = shard.record("W1-T9", "today");
  const rationale = String(record.rationale);
  assert.match(rationale, /8 of 32 merged builds ran all of these 2 commands: `node scripts\/agents-md\.mjs` \(16 calls\), `node scripts\/docs-index\.mjs` \(16 calls\)/);
  assert.match(rationale, /32 calls and about 32,000 tokens in that week.*Some of those builds: W1-T\d+(?:, W1-T\d+){4}\./);
  assert.match(rationale, /WHO CHECKS THE SAVING: .*calls and tokens a build in the week after this task lands with the week before/);
  assert.match(String(record.design), /A: add the commands to the shared command scripts\/check-edits\.mjs[^]*B: let the harness run them/);
  assert.match(String(record.design), /one row to SHARED_COMMANDS in src\/lib\/script-waste\.ts: task "W1-T9"/);
  assert.deepEqual((record.acceptance as Array<{ proof: string }>).map((c) => c.proof), ['grep: task: "W1-T9" in src/lib/script-waste.ts', "unit test: W1-T9: one call gives the answers of the commands it replaces"]);
  assert.equal(shard.slug, "script-agents-md-mjs-docs-index-mjs");
});

/** Runs until the first chain is filed on day 3, then lands its task on the given day with a row in the shared list. */
async function landed(t: TestContext, before: Shape[], runs: string | null = "node scripts/check.mjs") {
  const f = fleet(t);
  await f.run(before, 7);
  assert.deepEqual(f.names(), [[AGENTS, DOCS]]);
  const origin = f.filed[0]!.origin;
  f.tasks.set(origin, { id: "W1-TS1", state: "closed" });
  f.shared.push({ task: "W1-TS1", runs, replaces: [AGENTS, DOCS] });
  await f.run([...before, { taskId: "W1-TS1" }]);
  return { ...f, origin };
}

test("W1-T20811: a script that saved nothing is filed once more and then goes to the inbox", async (t) => {
  const chain = day(4);
  // Saved: one call in place of two. A build that a trial or a hand-over drew is in neither week.
  const apart: Shape[] = [{ step: "worker.assignment", worker_assignment: { routing: { model_trial: { drawn: true } } } }, { step: "worker.assignment", worker_assignment: { routing: { model_trial_elsewhere: { drawn: true } } } },
    { step: "implement.handed_start", outcome: "used" }].map((row) => ({ calls: [...CHAIN, ...CHAIN, ...CHAIN], rows: [row] }));
  const plain: Shape = { calls: ["Read:src/a.ts"], rows: [{ step: "implement.handed_start", outcome: "absent" }, { step: "worker.assignment", worker_assignment: { routing: { model_trial: { drawn: false } } } }] };
  const saved = await landed(t, [...chain, plain]);
  await saved.run([...day(4, ["Bash:node scripts/check.mjs", "Read:src/a.ts"]), plain, ...apart], 6);
  assert.equal(saved.last("script_waste.checked"), undefined, "a week has not passed");
  await saved.run(day(4, ["Bash:node scripts/check.mjs", "Read:src/a.ts"]));
  const checked = saved.last("script_waste.checked")!;
  assert.deepEqual([checked.verdict, checked.task, checked.landed, checked.tries, checked.before, checked.after],
    ["saved", "W1-TS1", "2026-12-08", 1, { builds: 63, calls: 0.89, tokens: 889 }, { builds: 62, calls: 0.45, tokens: 452 }]);
  assert.equal(saved.filed.length, 1);

  // A remedy the harness runs leaves no call, and needs no command of its own.
  const none = await landed(t, chain, null);
  await none.run(day(0), 7);
  assert.deepEqual([none.last("script_waste.checked")!.verdict, none.last("script_waste.checked")!.after], ["saved", { builds: 56, calls: 0, tokens: 0 }]);

  // Builds that go on as before, and so small a fall that the builds' own spread explains it, are no saving.
  const same = await landed(t, chain);
  const slight = [...day(4), ...day(1, CHAIN.slice(1), [])].slice(0, 8);
  slight[3] = { calls: [CHAIN[0]!, "Read:src/a.ts"] };
  await same.run(slight, 7);
  assert.equal(same.last("script_waste.checked")!.verdict, "no-saving");
  assert.equal(same.filed.length, 2, "the next task is filed at once");
  const second = same.filed[1]!;
  assert.deepEqual([second.origin, second.previous!.filing, second.previous!.before.calls], [`${same.origin}:2`, "https://github.com/o/r/pull/S1", 1]);
  assert.match(String(scriptShard(second, REPO_ROOT).record("W1-T9", "today").rationale), /saved nothing: https:\/\/github\.com\/o\/r\/pull\/S1\. The week before it took 1 calls and 1,000 tokens a build, over 56 builds\.[^]*bring a question to a person\./);

  same.tasks.set(second.origin, { id: "W1-TS2", state: "closed" });
  await same.run([...chain, { taskId: "W1-TS2" }]);
  await same.run(chain, 7);
  assert.deepEqual([same.last("script_waste.checked")!.verdict, same.last("script_waste.checked")!.tries, same.raised.length, same.filed.length], ["no-saving", 2, 1, 2]);
  assert.match(same.raised[0]!.detail, /pull\/S1 and https:\/\/github\.com\/o\/r\/pull\/S2/);
  assert.equal(same.last("script_waste.raised")!.issue_url, "https://github.com/o/r/issues/1");
  same.shared.length = 0;
  await same.run(day(8, [...CHAIN, "Bash:rmd lint-plan"]), 7);
  assert.deepEqual([same.raised.length, same.filed.length], [1, 2], "a person was asked, so these commands are not offered a third time");
});

test("W1-T20811: a withdrawn task is a ruling, a filing that never landed is dropped, and too few builds leave a task unmeasured", async (t) => {
  const withdrawn = fleet(t);
  await withdrawn.run(day(4), 3);
  withdrawn.tasks.set(withdrawn.filed[0]!.origin, { id: "W1-TS1", state: "withdrawn" });
  await withdrawn.run(day(4), 2);
  assert.deepEqual([withdrawn.last("script_waste.checked")!.verdict, withdrawn.filed.length, withdrawn.last("script_waste.found")!.commands], ["withdrawn", 1, undefined]);
  await withdrawn.run(day(8, [...CHAIN, "Bash:rmd lint-plan"]), 7);
  assert.equal(withdrawn.filed.length, 1, "the ruling is on these commands, also where builds run another one beside them");

  const lost = fleet(t, { file: async () => "https://github.com/o/r/pull/S0" });
  await lost.run(day(4), 9);
  assert.equal(lost.last("script_waste.checked"), undefined);
  await lost.run(day(4));
  assert.equal(lost.last("script_waste.checked")!.verdict, "not-landed");
  assert.equal(lost.events.filter((e) => e.step === "script_waste.filed").length, 2, "its commands are found again");

  const quiet = await landed(t, day(4));
  await quiet.run(day(1).slice(0, 2), 13);
  assert.equal(quiet.last("script_waste.checked"), undefined, "fewer builds than a week needs");
  await quiet.run(day(1).slice(0, 2));
  assert.equal(quiet.last("script_waste.checked")!.verdict, "unmeasured");

  // A task is often seen closed some days after its merge. The merge divides the weeks.
  const late = fleet(t);
  await late.run(day(4), 7);
  await late.run([...day(4), { taskId: "W1-TS1" }]);
  await late.run(day(4), 2);
  late.tasks.set(late.filed[0]!.origin, { id: "W1-TS1", state: "closed" });
  await late.run(day(4), 5);
  assert.deepEqual([late.last("script_waste.checked")!.landed, late.last("script_waste.checked")!.verdict], ["2026-12-08", "no-saving"]);

  // The merge of its own task is not in the rows: the day it was first seen closed stands for it.
  const unseen = fleet(t);
  await unseen.run(day(4), 7);
  unseen.tasks.set(unseen.filed[0]!.origin, { id: "W1-TS1", state: "closed" });
  await unseen.run(day(4), 8);
  assert.equal(unseen.last("script_waste.checked")!.landed, "2026-12-08");
});

test("W1-T20811: an unread log, a failed or refused filing, a busy lock and the off switch are named and lose no day", async (t) => {
  const f = fleet(t);
  await f.run(day(4), 2);
  f.world.unread = true;
  await f.run(day(4));
  assert.deepEqual([f.last("script_waste.declined"), f.last("script_waste.day")!.day], [{ reason: "ledger read incomplete", unread: 1, failed: true }, "2026-12-02"]);
  f.world.unread = false;
  const { file } = f.ports;
  f.ports.file = async () => { throw new Error("no push"); };
  await f.run(day(4));
  assert.match(String(f.last("script_waste.declined")!.reason), /no push/);
  f.ports.file = async () => undefined;
  await f.run(day(4));
  f.ports.file = async () => { throw new DraftRefusedError("too wide"); };
  await f.run(day(4));
  f.ports.file = file;
  await f.run(day(4), 2);
  assert.deepEqual([f.filed.length, (f.last("script_waste.found")!.refused as string[]).sort()], [0, [AGENTS, DOCS]], "a refused draft waits");
  await f.run(day(4));
  assert.deepEqual([f.filed.length, f.last("script_waste.found")!.refused, f.filed[0]!.merged], [1, [], 56], "the days that were not read at first count too");

  const other = fleet(t);
  other.addDay(day(4));
  const lock = acquireDrainLock(join(other.stateDir, "script-waste-state.lock"));
  await runScriptWaste(other.ports);
  assert.deepEqual(other.events, [{ step: "script_waste.declined", fields: { reason: "another script pass is running", failed: false } }]);
  lock.release();
  other.ports.tasks = async () => { throw new Error("no plan"); };
  await runScriptWaste(other.ports);
  assert.deepEqual(other.last("script_waste.declined"), { reason: "Error: no plan", failed: true });
  writeFileSync(join(other.stateDir, MEMORY_WASTE_OFF), "");
  const count = other.events.length;
  await other.run(day(4));
  assert.equal(other.events.length, count);

  // The switch thrown while a pass is measuring still stops its filing.
  const late = fleet(t);
  await late.run(day(4), 2);
  late.ports.tasks = async () => { writeFileSync(join(late.stateDir, MEMORY_WASTE_OFF), ""); return new Map(); };
  await late.run(day(4));
  assert.deepEqual([late.filed.length, late.last("script_waste.declined")], [0, { reason: MEMORY_WASTE_OFF }]);

  // A refused second task goes to a person, because its commands are covered and nothing would find them again.
  const again = await landed(t, day(4));
  again.ports.file = async () => { throw new DraftRefusedError("nothing new to try"); };
  await again.run(day(4), 9);
  assert.deepEqual([again.raised.length, again.filed.length], [1, 1]);
  assert.match(again.raised[0]!.detail, /A second task was drafted and refused\. The tasks: https:\/\/github\.com\/o\/r\/pull\/S1\. No other task/);
});

test("W1-T20811: the default reader takes the days from the ledger's own files", async (t) => {
  const f = fleet(t);
  for (let i = 0; i < 3; i++) f.addDay(day(4));
  // A day before the week is not read into it, and a row without a time is dropped.
  const old = f.rows.slice(0, 20).map((row) => ({ ...row, ts: "2026-11-01T00:00:00.000Z" }));
  writeFileSync(join(f.stateDir, "ledger.ndjson"), [...old, ...f.rows, { step: "run.start", ts: "never", run_id: "x", type: "implement", repo: "remudero" }].map((row) => `${JSON.stringify(row)}\n`).join(""));
  delete f.ports.rows;
  await runScriptWaste(f.ports);
  assert.deepEqual([f.names(), f.filed[0]!.merged], [[[AGENTS, DOCS]], 24]);
});

test("W1-T20811: a finding becomes a task the fleet can build, judged before it lands", async (t) => {
  const f = fleet(t);
  await f.run(day(4), 3);
  const root = mkdtempSync(join(tmpdir(), "rmd-script-shard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = scriptShard(f.filed[0]!, REPO_ROOT).record("W1-T900001", "today").files as string[];
  assert.ok(files.includes("src/lib/script-waste.ts") && files.length >= 5 && files.every((path) => existsSync(join(REPO_ROOT, path))), files.join());
  for (const path of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "");
  }
  let shard = "";
  const gate = machineSplitChildJudge({ clock: systemClock, log: () => {}, riskJudge: async () => ({ verdict: "low", confidence: 1, reasons: ["It changes how many calls run the checks"] }) });
  const file = fileMeasuredShardVia(() => ({ root, branch: "script-fixture", dispose: () => {}, land: ({ paths, body }) => {
    shard = readFileSync(join(root, paths[0]!), "utf8");
    assert.match(body, /proof: grep: script:/);
    return "https://github.com/o/r/pull/9";
  } }), () => "W1-T900001", gate, () => {}, root, "script");
  assert.equal(await file((at) => scriptShard(f.filed[0]!, at)), "https://github.com/o/r/pull/9");
  const task = loadPlanFromYaml(shard, "shard.yaml").tasks[0]!;
  assert.deepEqual([task.verify, task.origin, task.risk_ruling?.action, task.files], ["auto", f.filed[0]!.origin, "proceed", files]);
});

test("W1-T20811: the efficiency garden runs the loop with this repository's own commands, plan and builds", async (t) => {
  const home = ownedFixtureDir(t, "script-garden").dir, root = join(home, "Remudero"), stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const { clone } = originWithClone(join(home, "clone"), { scope: t, seed: {
    "package.json": JSON.stringify({ scripts: CATALOG.scripts }),
    "plan/policy.yaml": readFileSync(join(REPO_ROOT, "plan", "policy.yaml"), "utf8"),
    // An open task of the loop holds the next filing back, so this pass starts no worker and writes to no origin.
    "plan/tasks.yaml": "- id: W1-T77\n  title: one script\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  origin: script:another\n",
  } });
  const saved = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; });
  const yesterday = Math.floor(systemClock.now() / DAY) * DAY - DAY;
  const at = (minute: number): string => new Date(yesterday + minute * MINUTE).toISOString();
  const rows = Array.from({ length: 24 }, (_, i) => `W1-T9${i}`).flatMap((task_id, i) => [
    { ts: at(i), step: "run.start", run_id: `run-${i}`, task_id, type: "implement", repo: "remudero" },
    ...[...CHAIN, "Bash:rmd census-membership"].map((tool_signature) => ({ ts: at(i), step: "worker.activity", run_id: `run-${i}`, event_kind: "tool-executing", tool_signature })),
    { ts: at(i + 1), step: "implement.done", run_id: `run-${i}`, tokens: { output: 300 } },
    { ts: at(i + 2), step: "verdict.merged", run_id: `run-${i}`, task_id }]);
  writeFileSync(join(stateDir, "ledger.ndjson"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const logged: Array<{ step: string; fields: Row }> = [];
  const garden = await buildRegisteredGarden("efficiency", { config: { root, claudeBin: "/bin/true" }, repoRoot: clone.dir, owner: "acme", repo: "remudero",
    log: (step, fields) => void logged.push({ step, fields: fields ?? {} }), raiseDuplicate: () => "" });
  await garden();
  const found = logged.find((row) => row.step === "script_waste.found")?.fields;
  assert.deepEqual([found?.commands, found?.waits_for, found?.offered], [[`${AGENTS}: 24`, `${DOCS}: 24`], "W1-T77", false], JSON.stringify(logged.filter((row) => row.step.startsWith("script_waste"))));
});

test("W1-T20811: skill drafting still gets the same procedures", () => {
  // The workshop's answer is exact step names in order, edits and free text included: none of it goes through fixedCommand.
  const steps = ["Bash:npm run docs-index", "Bash:npm test", "Edit:src/*.ts"];
  const runs = ["a", "b"].map((id) => ({ runId: id, taskId: `W1-T${id}` }));
  const rows = runs.flatMap(({ runId: run_id }) => steps.map((tool_signature, i) => ({ step: "worker.activity", run_id, event_kind: "tool-executing", tool_signature, tool_call_index: i + 1 })));
  assert.deepEqual(mineRecurringProcedures(runs as never, rows as never).map((found) => [found.steps, found.recurrence, found.medianSpannedCalls]), [[steps, 2, 3]]);
});

test("W1-T20811: a pass files a task and never writes or runs a script", async (t) => {
  const started: unknown[] = [];
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const) t.mock.method(childProcess, name, (...args: unknown[]) => { started.push(args); throw new Error("started"); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const f = fleet(t);
  await f.run(day(4), 3);
  assert.deepEqual([f.filed.length, started.length, readdirSync(f.stateDir)], [1, 0, ["script-waste-state.json"]]);
  const { record } = scriptShard(f.filed[0]!, f.stateDir);
  assert.deepEqual([record("W1-T9", "today").files, readdirSync(f.stateDir)], [["src/lib/script-waste.ts"], ["script-waste-state.json"]], "drafting writes nothing either");
});
