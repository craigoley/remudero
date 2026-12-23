// W1-T17743. The queue judge (W1-T9925) read only the public plan, which holds a handful of queued records, while the ops
// catalog holds over a thousand. These suites drive the daemon's own queue-judge pass: the ops records come from the
// production read (a fake GitHub api over a real ops checkout) and the pass runs through the garden runner. Only the model,
// the ledger rows and the sealed landing are stood in for; the landing stages its files the way the real one does.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { stagedTaskFiles, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { gardenStatePath, runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs, parseTasksFromYaml } from "#src/lib/plan.js";
import { grepProofHolds, planInventory, type PlanOpsCatalog } from "#src/lib/plan-gardener.js";
import {
  buildQueueJudgeSources, fitJudgePrompt, judgePrompt, measurePrs, productionQueueJudgeGarden, QueueJudgeUnavailableError, queueJudgeGardenSpec, queueJudgeInventory, queueJudgeOpsLandingInputs, rankingPath,
  type QueueJudgeAction,
} from "#src/lib/queue-judge-gardener.js";
import { OPENWEIGHT_MAX_COMPLETION_TOKENS } from "#src/lib/worker-provider.js";
import { commentOnlyGrepProofRefusal } from "#src/lib/review.js";
import { taskRulingPin } from "#src/lib/task-linter.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const DAY = "2026-12-23";
type Row = Record<string, unknown>;

/** An ops record as the catalog holds them: comments between the keys, folded text, quoted and flow scalars, a priority
 *  with a reason beside it, and the backlog gardener's own marker. */
const RANKED = "W1-T17801";
const RANKED_REL = `plan/tasks.d/${RANKED}-a-stopped-lane-names-its-holder.yaml`;
const RANKED_TEXT = `# filed by hand; keep this comment
- id: ${RANKED}
  moved_from: remudero@86cdfd8ae6abf0312122083de9abe4a37b930262
  title: "A stopped lane names its holder: the 'held' row says who"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  principles: {tdd: strict}
  risk: low
  band_meaning: span # one module and its suite
  priority: 2 # filed at two
  status: queued
  # backlog gardener: band=2 evidence=b191abe3b8b8c371
  # backlog gardener: placed=2026-11-08T22:31:49.721Z
  attempts: 0
  files:
    - src/lib/held.ts
  acceptance:
    - claim: >-
        The held row carries the holder's name,
        folded over two lines
      proof: "grep: holder in src/lib/held.ts"
  origin: "operator-session#held-lanes-2026-12-20"
  rationale: >-
    priority: 9 is quoted here as prose,
    status: queued is too.

  design: |
    # queue judge: not a marker, a line of the design
    1. Name the holder.
`;
/** A record with no priority line, which waits on the first. */
const BARE = "W1-T17802";
const BARE_REL = `plan/tasks.d/${BARE}-the-console-shows-the-holder.yaml`;
const record = (id: string, extra: string[] = []): string => [
  `- id: ${id}`, `  title: "The console shows the holder ${id}"`, "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: auto", "  risk: low",
  "  status: queued", "  attempts: 0", ...extra, "  files:", "    - src/lib/console.ts", "  acceptance:", "    - claim: it shows", "      proof: \"grep: shows in src/lib/console.ts\"",
  '  origin: "operator-session#held-lanes-2026-12-20"', "",
].join("\n");
const BARE_TEXT = record(BARE).replace("depends_on: []", `depends_on: [${RANKED}]`);
const PUBLIC = "W1-T17001";
const PUBLIC_REL = `plan/tasks.d/${PUBLIC}-a-public-record.yaml`;
const PUBLIC_TEXT = record(PUBLIC).replace("  status: queued", "  priority: 3\n  status: queued");

const sha1 = (s: string): string => createHash("sha1").update(s).digest("hex");

/** A GET-only fake GitHub api serving `files` as the ops repository's plan folder at `commit`. */
function opsApi(commit: string, files: Record<string, string>): OpsCatalogApi {
  const blobs = new Map<string, string>();
  const put = (s: string): string => { const id = sha1(`blob ${Buffer.byteLength(s)}\0${s}`); blobs.set(id, s); return id; };
  const tree = sha1(`${commit}root`), plan = sha1(`${commit}plan`), shards = sha1(`${commit}shards`);
  const dir = (path: string, sha: string) => ({ path, sha, type: "tree", mode: "040000" });
  const file = (path: string, s: string) => ({ path, sha: put(s), type: "blob", mode: "100644" });
  const at = "repos/acme/ops";
  const answers: Record<string, unknown> = {
    [at]: { id: 42, full_name: "acme/ops", default_branch: "main" },
    [`${at}/git/ref/heads/main`]: { object: { type: "commit", sha: commit } },
    [`${at}/git/commits/${commit}`]: { sha: commit, tree: { sha: tree } },
    [`${at}/git/trees/${tree}`]: { sha: tree, truncated: false, tree: [dir("plan", plan)] },
    [`${at}/git/trees/${plan}`]: { sha: plan, truncated: false, tree: [file("tasks.yaml", "[]\n"), dir("tasks.d", shards)] },
    [`${at}/git/trees/${shards}`]: { sha: shards, truncated: false, tree: Object.entries(files).map(([rel, s]) => file(rel.replace("plan/tasks.d/", ""), s)) },
  };
  return async (path) => {
    if (answers[path] !== undefined) return answers[path];
    const sha = path.slice(`${at}/git/blobs/`.length), s = blobs.get(sha);
    assert.ok(s !== undefined, `an unrecorded route was asked: ${path}`);
    return { sha, encoding: "base64", size: Buffer.byteLength(s), content: Buffer.from(s).toString("base64") };
  };
}

const move = (id: string, priority: number, evidence = ["origin"], reason = "every waiting lane hides its holder") => ({
  id, priority, reason, evidence, expected_cost_of_delay: 5,
  expected_outcome: { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [], starts_within: 4 },
});

type Landing = (input: TaskFileInput) => "opened" | "waiting" | "refused";

/** The daemon's queue-judge pass over a public checkout and a real ops checkout. */
function world(t: TestContext, o: { ops: Record<string, string>; public?: Record<string, string>; landing?: Landing; readable?: () => boolean; answer?: ReturnType<typeof move>[] }) {
  const pub = gitRepo({ scope: t, kind: "w1-t17743-public" });
  mkdirSync(join(pub.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(pub.dir, "plan", "tasks.yaml"), "[]\n");
  for (const [rel, text] of Object.entries(o.public ?? { [PUBLIC_REL]: PUBLIC_TEXT })) writeFileSync(join(pub.dir, rel), text);
  pub.git("add", "-A");
  pub.git("commit", "-q", "-m", "file the tasks");
  pub.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const { dir: root } = ownedFixtureDir(t, "w1-t17743-ops");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "repos"));
  const { clone } = originWithClone(join(root, "repos", "ops"), { scope: t, seed: o.ops });
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: ["task"] }));
  const commit = clone.git("rev-parse", "HEAD").trim();
  const api = opsApi(commit, o.ops);
  const rows: Row[] = [];
  const log = (step: string, extra: Row = {}): void => void rows.push({ ...extra, step, ts: new Date(NOW).toISOString() });
  const landed: Array<{ root: string; inputs: readonly TaskFileInput[]; target: unknown }> = [];
  const publicLandings: string[][] = [];
  const prompts: string[] = [];
  const pending = join(stateDir, "task-files-landing-pending");
  const stage = (input: { relPath: string; content: string }, prUrl?: string): void => {
    mkdirSync(dirname(join(pending, input.relPath)), { recursive: true });
    writeFileSync(join(pending, input.relPath), input.content);
    writeFileSync(join(pending, `${input.relPath}.meta.json`), JSON.stringify({ baseBlob: null, claim: "c", proof: "p", repository: "acme/ops", ...(prUrl ? { prUrl } : {}) }));
  };
  const deps: GardenerDeps = {
    stateDir, repoRoot: pub.dir, clock: fixedClock(NOW), seed: 1, log,
    openWorkspace: () => ({ root: pub.dir, dispose: () => {}, land: (opts) => { publicLandings.push(opts.paths); return "https://github.com/acme/remudero/pull/900"; } }),
  };
  const garden = productionQueueJudgeGarden(deps, {
    repoRoot: pub.dir, stateDir, stateRoot: root, log,
    api: async (path) => { if (o.readable?.() === false) throw new Error("the api is down"); return api(path); },
    landTaskFiles: async (dir, inputs, opts) => {
      landed.push({ root: dir, inputs, target: opts.targetRepository });
      const by = (want: ReturnType<Landing>) => inputs.filter((i) => (o.landing?.(i) ?? "opened") === want);
      for (const i of by("opened")) stage(i, "https://github.com/acme/ops/pull/77");
      for (const i of by("waiting")) stage(i);
      return { prUrl: "https://github.com/acme/ops/pull/77", landed: by("opened").map((i) => i.relPath), waiting: by("waiting").map((i) => i.relPath),
        refused: by("refused").map((i) => ({ path: i.relPath, reason: "lint" })), setAside: [], pushed: true };
    },
  }, {
    ledger: (steps) => rows.filter((r) => steps.includes(String(r.step))),
    incidents: () => [],
    openPrNumbers: () => new Set(),
    judgeText: async (prompt) => { prompts.push(prompt); // It answers for the tasks it is shown.
      return JSON.stringify({ moves: (o.answer ?? [move(RANKED, 0.5), move(BARE, 1.5)]).filter((m) => prompt.includes(`{"id":"${m.id}"`)) }); },
  });
  const pass = async () => { const result = await runGardenAsync(garden.spec, deps); await garden.settled(); return result; };
  const of = (step: string): Row[] => rows.filter((r) => r.step === step);
  return { pub, root, stateDir, opsDir: clone.dir, commit, deps, garden, pass, rows, of, landed, publicLandings, prompts, stage, pending,
    unstage: (rel: string) => { rmSync(join(pending, rel)); rmSync(join(pending, `${rel}.meta.json`)); },
    /** The next pass is due at once, over inputs the runner has not seen. */
    due: () => { rmSync(rankingPath(stateDir), { force: true }); rmSync(gardenStatePath(stateDir, "queue-judge"), { force: true }); },
    asked: () => [...(prompts.at(-1) ?? "").matchAll(/^\{"id":"([^"]+)"/gm)].map((m) => m[1]!) };
}

/** The ops catalog as the read leaves it at its pin. */
function catalog(records: Record<string, string>): PlanOpsCatalog {
  const { tasks } = mergePlanBlobs(Object.entries(records).map(([rel, text]) => ({ label: rel.replace(/^plan\//, ""), text })), {}, { dependencyMode: "preserve-external" });
  return { pin: "a".repeat(40), tasks, sources: new Map(Object.entries(records)), shards: new Map(tasks.map((x) => [x.id, `plan/${x.sourcePath}`])) };
}

const action = (target: string, from: number | null, to: number, extra: Partial<QueueJudgeAction> = {}): QueueJudgeAction => ({
  class: "raise", target, from, to, reason: "it ends\n  a loop", evidence: ["origin"], signature: "0123456789abcdef", expectedCostOfDelay: 5,
  expectedOutcome: { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [], starts_within: 4 }, pinned: false, heldBy: undefined, ...extra,
});

/** The lines of `after` that `before` lacks, and the lines it lost. */
function lineChanges(before: string, after: string): { added: string[]; removed: string[] } {
  const a = before.split("\n"), b = after.split("\n");
  const removed: string[] = [], added: string[] = [];
  let i = 0;
  for (const line of b) {
    const at = a.indexOf(line, i);
    if (at === -1) { added.push(line); continue; }
    removed.push(...a.slice(i, at));
    i = at + 1;
  }
  return { added, removed: [...removed, ...a.slice(i)] };
}

test("W1-T17743 the queue judge ranks a queued ops task and lands its new priority in ops", async (t) => {
  const w = world(t, { ops: { [RANKED_REL]: RANKED_TEXT, [BARE_REL]: BARE_TEXT } });
  await w.pass();
  assert.deepEqual(w.asked(), [PUBLIC, RANKED, BARE], "the judge is shown both catalogs' queued tasks");
  assert.match(w.prompts[0]!, new RegExp(`"id":"${RANKED}".*open dependent\\(s\\): ${BARE}`), "an ops pack names its ops dependents");
  assert.match(w.prompts[0]!, new RegExp(`"id":"${BARE}".*unmerged-dependency:${RANKED}`));
  assert.match(w.prompts[0]!, new RegExp(`"id":"${RANKED}".*"age"`), "an ops record is dated from the ops plan's history");
  assert.deepEqual(w.landed.map((l) => [l.root, l.target, l.inputs.map((i) => i.relPath)]), [[w.opsDir, { owner: "acme", repo: "ops" }, [RANKED_REL, BARE_REL]]]);
  const [ranked, bare] = w.landed[0]!.inputs;
  assert.equal(parseTasksFromYaml(ranked!.content, RANKED_REL)[0]!.priority, 0.5);
  assert.equal(parseTasksFromYaml(bare!.content, BARE_REL)[0]!.priority, 1.5);
  for (const input of [ranked!, bare!]) {
    const { dir } = ownedFixtureDir(t, "w1-t17743-proof");
    mkdirSync(dirname(join(dir, input.relPath)), { recursive: true });
    writeFileSync(join(dir, input.relPath), input.content);
    assert.equal(grepProofHolds(dir, input.proof), true, input.proof);
    assert.equal(grepProofHolds(w.opsDir, input.proof), false, "the proof misses the record as it was");
    assert.equal(commentOnlyGrepProofRefusal(input.proof, () => input.content), undefined);
  }
  // Nothing of the ops catalog reaches the public tree or a public pull request.
  assert.deepEqual(w.publicLandings, []);
  assert.deepEqual(readdirSync(join(w.pub.dir, "plan", "tasks.d")), [PUBLIC_REL.split("/").at(-1)]);
  // Each prediction carries the ops landing's own PR url, which its outcome and review cost are matched on.
  assert.deepEqual(w.of("queue_judge.prediction").map((r) => [r.task_id, r.from, r.to, r.pr_url, r.shadow]), [
    [RANKED, 2, 0.5, "https://github.com/acme/ops/pull/77", false], [BARE, null, 1.5, "https://github.com/acme/ops/pull/77", false],
  ]);
  // The edit rides an open landing: a later pass shows the judge neither record until it settles.
  w.due();
  await w.pass();
  assert.equal(w.prompts.length, 2);
  assert.deepEqual(w.asked(), [PUBLIC]);
  assert.equal(w.landed.length, 1);
  assert.equal(w.of("queue_judge.prediction").length, 2, "a prediction is ledgered once");
});

test("W1-T17743 a public re-rank and an ops re-rank of one pass land apart", async (t) => {
  const w = world(t, { ops: { [RANKED_REL]: RANKED_TEXT }, answer: [move(PUBLIC, 1), move(RANKED, 0.5)] });
  await w.pass();
  assert.deepEqual(w.publicLandings, [[PUBLIC_REL]]);
  assert.deepEqual(w.landed.map((l) => l.inputs.map((i) => i.relPath)), [[RANKED_REL]]);
  assert.deepEqual(w.of("queue_judge.prediction").map((r) => [r.task_id, r.pr_url]).sort(), [
    [PUBLIC, "https://github.com/acme/remudero/pull/900"], [RANKED, "https://github.com/acme/ops/pull/77"],
  ]);
});

test("W1-T17743 an ops re-rank changes only the priority and marker lines", () => {
  const line = (to: number) => `  priority: ${to}  # queue-judge-${DAY}: it ends a loop`;
  const marker = (to: number) => `  # queue judge: priority=${to} evidence=0123456789abcdef`;
  const edit = (rel: string, text: string, a: QueueJudgeAction) => queueJudgeOpsLandingInputs(catalog({ [rel]: text }), [a], new Date(NOW))[0]?.input.content;
  const ranked = edit(RANKED_REL, RANKED_TEXT, action(RANKED, 2, 0.5))!;
  assert.deepEqual(lineChanges(RANKED_TEXT, ranked), { added: [line(0.5), marker(0.5)], removed: ["  priority: 2 # filed at two"] });
  assert.equal(ranked, RANKED_TEXT.replace("  priority: 2 # filed at two\n  status: queued\n", `${line(0.5)}\n  status: queued\n${marker(0.5)}\n`), "every other byte stands where it stood");
  // Ranked again, the judge's own marker is replaced and never repeated.
  const again = edit(RANKED_REL, ranked, action(RANKED, 0.5, 4, { signature: "f".repeat(16) }))!;
  assert.equal(again, ranked.replace(line(0.5), line(4)).replace(marker(0.5), `  # queue judge: priority=4 evidence=${"f".repeat(16)}`));
  // A record with no priority line gains one.
  const bare = edit(BARE_REL, BARE_TEXT, action(BARE, null, 1.5))!;
  assert.equal(bare, BARE_TEXT.replace("  status: queued\n", `${line(1.5)}\n  status: queued\n${marker(1.5)}\n`));
  // A record that is no longer the one that was ranked is left alone, and so is one that already carries the edit.
  assert.equal(edit(RANKED_REL, RANKED_TEXT, action(RANKED, 3, 0.5)), undefined);
  assert.equal(edit(RANKED_REL, RANKED_TEXT.replace("  status: queued\n", "  status: merged\n"), action(RANKED, 2, 0.5)), undefined);
  const noops: string[] = [];
  assert.deepEqual(queueJudgeOpsLandingInputs(catalog({ [RANKED_REL]: ranked }), [action(RANKED, 0.5, 0.5), action("W1-T1", 1, 2)], new Date(NOW), (_a, rel) => noops.push(rel)), []);
  assert.deepEqual(noops, [RANKED_REL]);
});

test("W1-T17743 an ops record whose re-rank would touch more than its priority is never shown to the judge", async (t) => {
  // A machine-authored record's ruling pins its priority; another repository's record is not this fleet's to rank.
  const MACHINE = "W1-T17803", CONSOLE = "W1-T17804";
  const machineRel = `plan/tasks.d/${MACHINE}.yaml`, consoleRel = `plan/tasks.d/${CONSOLE}.yaml`;
  const draft = record(MACHINE, ["  priority: 2", "  author_class: machine"]);
  const ruling = ["  risk_ruling:", "    verdict: low", "    action: proceed", "    confidence: 0.92", "    reasons:", '      - "one module and its suite"', '    judged_at: "2026-12-20T23:04:13.055Z"', `    pin: ${taskRulingPin(parseTasksFromYaml(draft, machineRel)[0]!)}`];
  const machine = record(MACHINE, ["  priority: 2", "  author_class: machine", ...ruling]);
  assert.equal(parseTasksFromYaml(machine, machineRel)[0]!.risk_ruling?.action, "proceed", "the fixture is a judged machine record");
  const w = world(t, { ops: { [RANKED_REL]: RANKED_TEXT, [machineRel]: machine, [consoleRel]: record(CONSOLE).replace("repo: remudero", "repo: remudero-console") }, answer: [] });
  await w.pass();
  assert.deepEqual(w.asked(), [PUBLIC, RANKED]);
  // An id both catalogs hold stays the public record's, whatever each copy says.
  const plan = planInventory(w.pub.dir, w.stateDir, { outcome: "ok", ...catalog({ [PUBLIC_REL]: PUBLIC_TEXT.replace("priority: 3", "priority: 7"), [BARE_REL]: BARE_TEXT }) });
  assert.equal(plan.open.filter((x) => x.id === PUBLIC).length, 2, "positive control: the inventory holds both copies");
  const prompts: string[] = [];
  const sources = buildQueueJudgeSources(w.deps, { plan: () => plan, ledger: () => [], incidents: () => [], openPrNumbers: () => new Set(), churn: () => 99,
    judgeText: async (p) => { prompts.push(p); return '{"moves":[]}'; } });
  await queueJudgeInventory(sources, w.deps);
  assert.deepEqual([...prompts[0]!.matchAll(/^\{"id":"([^"]+)".*?"priority":(\w+)/gm)].map((m) => [m[1], m[2]]), [[PUBLIC, "3"], [BARE, "null"]]);
});

test("W1-T17743 an unreadable ops catalog ranks nothing", async (t) => {
  let up = false;
  const w = world(t, { ops: { [RANKED_REL]: RANKED_TEXT }, readable: () => up, answer: [move(PUBLIC, 1), move(RANKED, 0.5)] });
  await assert.rejects(w.pass(), (e: unknown) => e instanceof QueueJudgeUnavailableError && /ops catalog could not be read/.test(e.message));
  assert.deepEqual(w.prompts, [], "no model is asked");
  assert.deepEqual([w.landed, w.publicLandings], [[], []]);
  assert.equal(readFileSync(join(w.pub.dir, PUBLIC_REL), "utf8"), PUBLIC_TEXT, "the public record is not ranked alone");
  assert.equal(existsSync(rankingPath(w.stateDir)), false, "the queue is not recorded as ranked, so the next pass is still due");
  assert.deepEqual(w.rows.map((r) => r.step), ["queue_judge.unavailable"]);
  // Positive control: the same world with a readable catalog ranks both.
  up = true;
  await runGardenAsync(w.garden.spec, { ...w.deps, clock: fixedClock(NOW + 48 * 3_600_000) });
  await w.garden.settled();
  assert.deepEqual([w.publicLandings, w.landed.map((l) => l.inputs.map((i) => i.relPath))], [[[PUBLIC_REL]], [[RANKED_REL]]]);
});

test("W1-T17743 a pass that is not due reads no ops catalog, and with no plan destination the public plan is the whole queue", async (t) => {
  const w = world(t, { ops: { [RANKED_REL]: RANKED_TEXT } });
  let reads = 0;
  const seam = { read: async () => { reads++; return { outcome: "off" } as const; }, land: () => assert.fail("nothing lands in ops") };
  const prompts: string[] = [];
  const spec = queueJudgeGardenSpec(w.deps, { ledger: () => [], incidents: () => [], openPrNumbers: () => new Set(), churn: () => 0,
    judgeText: async (p) => { prompts.push(p); return '{"moves":[]}'; } }, seam);
  await spec.inventoryAsync!();
  assert.equal(reads, 1);
  assert.equal(prompts[0]!.includes(RANKED), false);
  assert.ok(prompts[0]!.includes(PUBLIC));
  assert.equal((await spec.inventoryAsync!()).skipped, "not-due");
  assert.equal(reads, 1);
});

test("W1-T17743 an ops prediction waits for the landing that carries it, and a refused edit predicts nothing", async (t) => {
  const third = "W1-T17805", thirdRel = `plan/tasks.d/${third}.yaml`;
  const ops = { [RANKED_REL]: RANKED_TEXT, [BARE_REL]: BARE_TEXT, [thirdRel]: record(third) };
  const w = world(t, { ops, landing: (i) => (i.relPath === thirdRel ? "refused" : "waiting"), answer: [move(RANKED, 0.5), move(BARE, 1.5), move(third, 1)] });
  await w.pass();
  assert.deepEqual(w.landed[0]!.inputs.map((i) => i.relPath).sort(), [RANKED_REL, BARE_REL, thirdRel].sort());
  assert.deepEqual(w.of("queue_judge.prediction"), [], "no landing PR carries them yet");
  // A later landing call opens the PR for one; the other left the queue unseen, refused with its record unchanged.
  const edited = w.landed[0]!.inputs.find((i) => i.relPath === RANKED_REL)!;
  w.stage(edited, "https://github.com/acme/ops/pull/78");
  w.unstage(BARE_REL);
  await w.garden.settled();
  const settled = () => w.of("queue_judge.prediction").map((r) => [r.task_id, r.pr_url]);
  assert.deepEqual(settled(), [[RANKED, "https://github.com/acme/ops/pull/78"]]);
  w.due();
  await w.garden.spec.inventoryAsync!();
  assert.deepEqual(settled(), [[RANKED, "https://github.com/acme/ops/pull/78"]], "the ops main still holds both records unedited");
  assert.deepEqual(stagedTaskFiles(w.root).map((f) => f.relPath), [RANKED_REL]);
  // One that merged before anyone looked is found on ops main by its marker, with its PR unknown.
  const merged = world(t, { ops: { [BARE_REL]: queueJudgeOpsLandingInputs(catalog({ [BARE_REL]: BARE_TEXT }), [action(BARE, null, 1.5)], new Date(NOW))[0]!.input.content }, answer: [] });
  writeFileSync(join(merged.stateDir, "queue-judge-ops-landing.json"), JSON.stringify([
    { path: BARE_REL, marker: "  # queue judge: priority=1.5 evidence=0123456789abcdef", row: { task_id: BARE, pr_url: null } }]));
  await merged.pass();
  assert.deepEqual(merged.of("queue_judge.prediction").map((r) => [r.task_id, r.pr_url]), [[BARE, null]]);
});

test("W1-T17743 an ops landing's merge is looked up in the ops repository, never by its number in the public one", async (t) => {
  const HOUR = 3_600_000, at = (h: number) => new Date(NOW + h * HOUR).toISOString();
  const sample = [{ url: "https://github.com/acme/ops/pull/77", openMs: NOW, shards: 1 }];
  const publicMain = [{ sha: "a", at: at(9), subject: "feat: unrelated (#77)", files: [] }];
  assert.equal(measurePrs(sample, [], publicMain, { repository: "acme/ops", commits: [{ at: at(2), subject: "plan: re-rank (#77)" }] }).openToMergeMs, 2 * HOUR);
  assert.equal(measurePrs(sample, [], publicMain, { repository: "acme/ops", commits: [] }).prs, 0);
  // The production source reads the ops checkout at the pin.
  const w = world(t, { ops: { [RANKED_REL]: RANKED_TEXT } });
  const built = buildQueueJudgeSources(w.deps, {}, undefined, { outcome: "ok", ...catalog({ [RANKED_REL]: RANKED_TEXT }), pin: w.commit });
  const history = await built.opsHistory!("2000-01-01T00:00:00Z");
  assert.equal(history?.repository, "acme/ops");
  assert.ok(history!.commits.some((c) => c.subject !== "" && Number.isFinite(Date.parse(c.at))));
  assert.equal(await buildQueueJudgeSources(w.deps).opsHistory!("2000-01-01T00:00:00Z"), undefined);
});

test("W1-T17743 a catalog-sized queue is read in turns, so the daemon loop is not held", async (t) => {
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`plan/tasks.d/W1-T18${100 + i}.yaml`, record(`W1-T18${100 + i}`)]));
  const w = world(t, { ops: many });
  const plan = planInventory(w.pub.dir, w.stateDir, { outcome: "ok", ...catalog(many) });
  const turnsAt: number[] = [];
  let turns = 0, running = true;
  const tick = (): void => { turns++; if (running) setImmediate(tick); };
  const sources = buildQueueJudgeSources(w.deps, { plan: () => plan, ledger: () => [], incidents: () => [], openPrNumbers: () => new Set(), churn: () => 99, filingDates: () => new Map(),
    history: () => [], opsStaged: () => { turnsAt.push(turns); setImmediate(tick); return new Set(); }, promptWindow: () => { turnsAt.push(turns); return { tokens: undefined, reason: "test" }; }, judgeText: async () => '{"moves":[]}' });
  await queueJudgeInventory(sources, w.deps);
  running = false;
  assert.ok(turnsAt[1]! - turnsAt[0]! >= 3, `the loop ran ${turnsAt[1]! - turnsAt[0]!} times while 41 records were read`);
});

// The ops catalog does not fit one prompt. A task left out twice must come before one left out once, whatever its priority.
test("W1-T17743 every task of a queue larger than the prompt is shown within a few passes", () => {
  const bound = { reviewMinutesPerShard: null } as unknown as Parameters<typeof judgePrompt>[2];
  // The lowest-priority tasks carry the most evidence, so a pass holds fewer of them than of the others.
  const packs = Array.from({ length: 40 }, (_, i) => ({
    id: `W1-T${18000 + i}`, title: "x".repeat(i < 25 ? 100 : 400), priority: i, pinned: false, facts: [], dependents: [], incidents: [], prs: [],
  })) as unknown as Parameters<typeof fitJudgePrompt>[0];
  const maxChars = judgePrompt([], [], bound).length + 5_000;
  let carried: ReadonlySet<string> = new Set();
  const seen = new Set<string>();
  let passes = 0;
  for (; passes < 6 && seen.size < packs.length; passes++) {
    const fit = fitJudgePrompt(packs, [], bound, maxChars, carried);
    assert.ok(fit.leftOut.length > 0, "the queue never fits one prompt");
    assert.ok(fit.prompt.length <= maxChars);
    for (const p of fit.kept) seen.add(p.id);
    carried = new Set(fit.leftOut.map((p) => p.id));
  }
  assert.deepEqual(packs.map((p) => p.id).filter((id) => !seen.has(id)), [], `never shown in ${passes} passes`);
});

test("W1-T17743 the judge is asked for no more moves than its reply can hold", () => {
  const prompt = judgePrompt([], [], { reviewMinutesPerShard: null } as unknown as Parameters<typeof judgePrompt>[2]);
  const asked = Number(/Propose at most (\d+) moves/.exec(prompt)?.[1]);
  const longest = JSON.stringify({ ...move("W1-T1000000", 0.25, Array.from({ length: 6 }, (_, i) => `ledger:run.failed:${i}`), "r".repeat(300)) });
  assert.ok(asked >= 10, "room for every move a pass lands");
  assert.ok(asked * longest.length / 3 < OPENWEIGHT_MAX_COMPLETION_TOKENS, `${asked} long moves fit the reply`);
});
