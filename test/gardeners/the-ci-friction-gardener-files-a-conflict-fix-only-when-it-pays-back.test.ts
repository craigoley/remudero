// OBSERVED 2026-12-29: merge conflicts cost under 1% of all fix time in a week, and the gardener that watched only them filed four
// tasks in three months, none of which was built. The CI friction gardener prices each conflicted file beside every other cause.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  ciFrictionCauseKey, ciFrictionLadder, ciFrictionPaybackMinutes, ciFrictionRoundsFromLedger, ciFrictionShardYaml, conflictedFilePaths, gitCiFrictionOwnerSearch,
  priceCiFrictionCauses, readCiFrictionPlanTasks,
} from "#src/lib/ci-friction-gardener.js";
import { conflictRemedyFile, type CiFrictionRemedyTask, type OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { fixedClock } from "#src/lib/clock.js";
import { REGISTERED_GARDEN_NAMES } from "#src/lib/garden-registry.js";
import { machineShardFilingRefusal } from "#src/lib/machine-filing.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const at = (ms: number) => fixedClock(ms).iso();
const DATA = "scripts/shared-list.json", READER = "scripts/shared-list-check.mjs", SOURCE = "src/big-module.ts";
const KEY = `conflict:${DATA}`;

/** One merge-conflict fix round that took `minutes` and met `files`. */
function conflictRound(pr: number, endedAt: number, minutes: number, files?: string[]): LedgerRecord[] {
  const run_id = `run-W1-T${pr}-1`;
  return [
    { step: "pr.opened", run_id, pr_url: `https://github.com/acme/remudero/pull/${pr}`, ts: at(endedAt - 2 * HOUR) },
    { step: "fix.dispatch", run_id, mode: "merge-conflict", round: 1, ts: at(endedAt), elapsed_ms: minutes * MINUTE, ...(files ? { conflicted_files: files } : {}) },
  ] as unknown as LedgerRecord[];
}

const SEARCH: OwnerSearch = {
  filesContaining: (term) => (term === "shared-list.json" ? [{ file: "src/lib/names.ts", hits: 3 }, { file: READER, hits: 1 }] : []),
  fileExists: (path) => path === DATA || path === READER || path === SOURCE,
  readSource: (path) => (path === READER ? 'const LIST = join(root, "scripts/shared-list.json");\n' : '// scripts/shared-list.json\nconst names = [\n  "scripts/shared-list.json",\n];\n'),
};

type Task = CiFrictionRemedyTask & { filedMinutes?: number };
const ladder = (name: string, cost: number | undefined, extra: { minutes?: number; tasks?: Task[]; search?: OwnerSearch } = {}) => ciFrictionLadder({
  priced: [{ cause: { kind: "conflict", name }, minutes: extra.minutes ?? 30, rounds: 4, prs: 3 }],
  rounds: [], tasks: extra.tasks ?? [], receipts: new Set(), escalated: new Set(), nowMs: NOW,
  costFloor: { minutes: 43.4, remedies: 76, causes: cost === undefined ? {} : { [`conflict:${name}`]: cost } }, ownerSearch: extra.search ?? SEARCH,
});

test("W1-T19903: a merge-conflict round's minutes are split over the files it met", () => {
  const evidence = { files: [{ path: DATA }, SOURCE, { path: DATA }, { path: 3 }] };
  assert.deepEqual(conflictedFilePaths(evidence), [DATA, SOURCE]);
  assert.equal(conflictedFilePaths(undefined), undefined, "a round with no conflict evidence records no paths");
  const rounds = ciFrictionRoundsFromLedger([
    ...conflictRound(1, NOW - HOUR, 20, conflictedFilePaths(evidence)), ...conflictRound(2, NOW - HOUR, 6), ...conflictRound(3, NOW - HOUR, 4, []),
  ]);
  assert.deepEqual(rounds.map((r) => [r.pr, ciFrictionCauseKey(r.cause), r.minutes]), [
    [1, KEY, 10], [1, `conflict:${SOURCE}`, 10], [2, "conflict:merge-conflict", 6], [3, "conflict:merge-conflict", 4],
  ], "a round that recorded no file keeps the shared cause, so its minutes still count");
});

test("W1-T19903: a conflict fix is filed only when its cost pays back, and never on an unmeasured cost", () => {
  const steady = Array.from({ length: 12 }, (_, week) => conflictRound(week + 1, NOW - week * 7 * DAY, 10, [DATA])).flat();
  const cost = (records: LedgerRecord[]) => ciFrictionPaybackMinutes(ciFrictionRoundsFromLedger(records), undefined, NOW)[KEY];
  assert.equal(ladder(DATA, cost(steady)).next?.origin, `ci-friction:${KEY}`, "two hours over the period repay a fix");
  const once = ladder(DATA, cost(steady.slice(0, 2)));
  assert.equal(once.next, undefined);
  assert.deepEqual(once.ladder.map((l) => l.state), ["below_cost"], "one round of ten minutes does not");
  assert.deepEqual(ladder(DATA, undefined).ladder.map((l) => l.state), ["below_cost"]);
});

test("W1-T19903: a source file is reported with its cost and never filed", () => {
  const dear = ladder(SOURCE, 5000, { minutes: 400 });
  assert.equal(dear.next, undefined);
  assert.deepEqual(dear.ladder, [{ cause: `conflict:${SOURCE}`, minutes: 400, state: "reported" }]);
  assert.deepEqual([DATA, "docs/log.md", SOURCE, "scripts/x.mjs", "deploy/run.sh", "plan/tasks.d/W1-T1.yaml", "merge-conflict", "package.json"].map(conflictRemedyFile),
    [true, true, false, false, false, false, false, false]);
  const unread = ladder(DATA, 5000, { search: { ...SEARCH, readSource: () => `// ${DATA}\n` } });
  assert.deepEqual([unread.next, unread.ladder[0]!.state], [undefined, "reported"], "a file no script opens has nothing to change, and pages nobody");
});

test("W1-T19903: a retired conflict record opens again only at twice the cost it was filed at", (t) => {
  const repo = gitRepo({ scope: t });
  const shard = (id: string, title: string) => {
    const file = join(repo.dir, `plan/tasks.d/${id}.yaml`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `- id: ${id}\n  title: "${title}"\n  repo: acme/remudero\n  depends_on: []\n  type: implement\n  status: queued\n  risk: low\n  verify: human\n` +
      `  origin: "hot-file:${DATA}"\n  files: [${DATA}]\n  retirement: withdrawn\n  acceptance:\n    - claim: c\n      proof: "unit test: x"\n`);
  };
  shard("W1-T1", `RESTRUCTURE ${DATA} — merge conflicts on it cost 12.7 PR minute(s)`);
  repo.git("add", "plan");
  repo.git("commit", "-q", "-m", "plan");
  const tasks = readCiFrictionPlanTasks((args) => repo.git(...args), "plan/tasks.d", "HEAD") as Task[];
  assert.deepEqual(tasks.map((task) => [task.id, task.retired, task.filedMinutes]), [["W1-T1", true, 12.7]], "an earlier gardener's record counts as the first rung");
  const rounds = [{ pr: 9, cause: { kind: "conflict" as const, name: DATA }, minutes: 5, at: at(NOW - HOUR) }];
  const state = (minutes: number, from = tasks) => ciFrictionLadder({ priced: [{ cause: { kind: "conflict", name: DATA }, minutes, rounds: 4, prs: 3 }],
    rounds, tasks: from, receipts: new Set(), escalated: new Set(), nowMs: NOW, costFloor: { minutes: 43.4, remedies: 76, causes: { [KEY]: 90 } }, ownerSearch: SEARCH });
  assert.deepEqual([state(25.3).ladder[0]!.state, state(25.3).next], ["retired", undefined]);
  assert.equal(state(25.4).next?.origin, `ci-friction:${KEY}#r2`);
  const { filedMinutes: _, ...unpriced } = tasks[0]!;
  assert.equal(state(9000, [unpriced]).ladder[0]!.state, "retired", "a record that names no cost stays retired");
});

test("W1-T19903: a filed conflict names the scripts that open the file and prescribes no remedy", (t) => {
  const { next } = ladder(DATA, 500);
  assert.ok(next?.decision.kind === "draft");
  assert.deepEqual(next.decision.owner.files, [DATA, READER], "a list that only names the file does not open it");
  const yaml = ciFrictionShardYaml({ price: next.price, rung: 1, owner: next.decision.owner, rounds: [] } as never, "W1-T9", priceCiFrictionCauses([]));
  assert.match(yaml, /files:\n\s+- scripts\/shared-list\.json\n\s+- scripts\/shared-list-check\.mjs\n\s+- test\//);
  assert.match(yaml, /unit test: W1-T9: two branches that each add an entry merge without a conflict/);
  assert.match(yaml, /NO REMEDY IS PRESCRIBED/);
  const exists = (path: string) => [DATA, READER, "docs/log.md"].includes(path);
  assert.equal(machineShardFilingRefusal(yaml, "plan/tasks.d/W1-T9.yaml", { pathExists: exists }), undefined, "the plan's admission takes it");
  const prose = yaml.replaceAll(DATA, "docs/log.md");
  assert.equal(machineShardFilingRefusal(prose, "plan/tasks.d/W1-T9.yaml", { pathExists: exists }), undefined, "also for a data file outside the code folders");
  assert.match(machineShardFilingRefusal(prose.replace("    - docs/log.md\n", "    - docs/log.md\n    - docs/other.md\n"), "plan/tasks.d/W1-T9.yaml",
    { pathExists: (path) => exists(path) || path === "docs/other.md" }) ?? "", /machine-filing-admission/, "and for no other file there");

  const repo = gitRepo({ scope: t });
  for (const [path, text] of [[DATA, "[]\n"], [READER, SEARCH.readSource!(READER)!], ["src/lib/names.ts", SEARCH.readSource!("src/lib/names.ts")!]] as const) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", "scripts", "src");
  repo.git("commit", "-q", "-m", "seed");
  const real = ladder(DATA, 500, { search: gitCiFrictionOwnerSearch((args) => repo.git(...args), "HEAD") });
  assert.ok(real.next?.decision.kind === "draft");
  assert.deepEqual(real.next.decision.owner.files, [DATA, READER], "the search in a real repository finds the same script");
});

test("W1-T19903: no gardener of its own watches merge conflicts", () => {
  assert.equal((REGISTERED_GARDEN_NAMES as readonly string[]).includes("hot-file"), false);
  assert.ok(REGISTERED_GARDEN_NAMES.includes("ci-friction"));
});
