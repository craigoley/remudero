import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { CLAUDE_PRICING_URL, CLAUDE_RELEASE_STATE_FILENAME, watchClaudeReleases } from "#src/lib/claude-release-watch.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { runGardenAsync, type GardenerDeps, type GardenLandOpts, type PrState } from "#src/lib/gardener.js";
import { REGISTERED_GARDEN_NAMES } from "#src/lib/garden-registry.js";
import {
  aliasLeadInTable, modelAdoptionCandidates, modelAdoptionGardenSpec, probeServedModel, withLeadMoved, withTrialCandidate, withoutModel,
  type ModelAdoptionInventory, type ModelAdoptionPorts, type ModelTrialRecord,
} from "#src/lib/model-adoption-gardener.js";
import { MODEL_TRIALS_FILE as TRIALS_NAME, modelTrialResultPath, parseModelTrials, routeModelTrial } from "#src/lib/model-trial.js";
import { claudeModelDisplayName, loadMounts, mountsPath } from "#src/lib/mounts.js";
import { parseAcceptanceBlock, parseWhitelistedProof } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { fixedClaudeTable } from "#test/helpers/claude-ladder.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildRegisteredGarden, type GardenBuildContext } from "#test/helpers/run-task-test.js";

const MODEL_TRIALS_FILE = `.remudero/${TRIALS_NAME}`;
// A made-up release, far past any real one, so the table may move on without this test noticing.
const OPUS_98 = "claude-opus-998";
const OPUS_99 = "claude-opus-999";
const DAY_MS = 24 * 3_600_000;

interface Prices { [model: string]: { usd: number; state?: string } }

/** A fleet with no person in it: a checkout, its state, the vendor's pages, and a remote that merges what is landed. */
function fleet(t: TestContext, committed = readFileSync(mountsPath(REPO_ROOT), "utf8")) {
  const { dir: root } = ownedFixtureDir(t, "model-adoption");
  mkdirSync(join(root, ".remudero"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  writeFileSync(mountsPath(root), committed);
  const table = () => readFileSync(mountsPath(root), "utf8");
  const trialsText = () => readFileSync(join(root, MODEL_TRIALS_FILE), "utf8");
  const incumbent = aliasLeadInTable(table(), "frontier")!;
  writeFileSync(join(root, MODEL_TRIALS_FILE), JSON.stringify({ version: "model-trials-v1", trials: [{
    id: "earlier-trial", capability: "frontier", startedOn: "2026-01-01",
    arms: { baseline: { modelId: "claude-opus-1" }, candidate: { modelId: "claude-opus-2" } },
    decision: { nonInferiorityMargin: 0.1, confidence: 0.95, minPerArm: 20, horizonHours: 72, stopOn: "2026-02-12" },
  }] }));

  const vendor: Prices = {};
  for (const lead of ["economy", "balanced", "frontier"]) vendor[aliasLeadInTable(table(), lead)!] = { usd: 4 };
  const page = (url: string): string => url === CLAUDE_PRICING_URL
    ? ["## Model pricing", "| Model | Base input tokens | Output tokens |", "| - | - | - |",
      ...Object.entries(vendor).map(([id, { usd }]) => `| Claude ${claudeModelDisplayName(id)} | $${usd} / MTok | $20 / MTok |`)].join("\n")
    : ["## Model status", "| API model name | Current state | Deprecated | Tentative retirement date |", "| - | - | - | - |",
      ...Object.entries(vendor).map(([id, { state }]) => `| ${id} | ${state ?? "Active"} | N/A | To be announced |`)].join("\n");

  let nowMs = Date.parse("2027-03-01T00:00:00Z");
  const clock = clockFromMillisFn(() => nowMs);
  const ledger: Array<Record<string, unknown>> = [];
  const asks: string[] = [];
  const landed: GardenLandOpts[] = [];
  const probed: string[] = [];
  let prState: PrState = "merged";
  ledger.push({ step: "model_trial.result", trial_id: "earlier-trial", status: "concluded", winner: null });
  const world = { root, table, trialsText, incumbent, vendor, ledger, asks, landed, probed, served: true,
    closePrs: () => { prState = "closed"; } };
  const ports: ModelAdoptionPorts = {
    probe: async (model) => { probed.push(model); return { served: world.served, detail: world.served ? "answered" : "the CLI does not know this model" }; },
    ledgerRows: () => ledger,
  };
  const deps: GardenerDeps = {
    stateDir, repoRoot: root, clock, log: (step, extra = {}) => { ledger.push({ step, ...extra }); }, prState: () => prState, mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, dispose: () => {}, land: (opts) => { landed.push(opts); return `https://github.com/o/r/pull/${landed.length}`; } }),
  };
  /** One day of the unattended fleet: the watch, then the garden's pass. */
  const day = async (): Promise<GardenLandOpts | undefined> => {
    nowMs += DAY_MS;
    const before = landed.length;
    await watchClaudeReleases({ checkoutRoot: root, statePath: join(stateDir, CLAUDE_RELEASE_STATE_FILENAME), clock,
      ledger: (row) => ledger.push(row), readDoc: async (url) => page(url), alert: (alert) => { asks.push(alert.model); return "https://github.test/issues/1"; } });
    await runGardenAsync(modelAdoptionGardenSpec(deps, ports), deps);
    return landed.length > before ? landed.at(-1) : undefined;
  };
  const verdict = (trialId: string, status: string, winner: string | null, defaultArm = winner ?? "baseline") =>
    ledger.push({ step: "model_trial.result", trial_id: trialId, status, winner, default_arm: defaultArm });
  return Object.assign(world, { day, verdict });
}

/** Every proof names a line that is in the changed table and was not in the one before it. */
function assertProofsDiscriminate(pr: GardenLandOpts, before: string, after: string): void {
  const criteria = parseAcceptanceBlock(pr.body);
  assert.ok(criteria.length > 0, pr.body);
  for (const { proof } of criteria) {
    const parsed = parseWhitelistedProof(proof);
    assert.equal(parsed?.kind, "grep", proof);
    const line = new RegExp(parsed!.args[2]!.replace(/\\\./g, "[.]"), "m");
    assert.match(after, line);
    assert.doesNotMatch(before, line);
  }
}

test("a made-up release at the same price is found, tried, adopted, rolled back and pruned with no person", async (t) => {
  const f = fleet(t);
  const start = f.table();
  const noTrial = f.trialsText();
  assert.equal(await f.day(), undefined, "with nothing released, nothing changes");

  // Released at the incumbent's price: one PR makes it servable and registers its trial, and moves no alias.
  f.vendor[OPUS_98] = { usd: 4 };
  const trialPr = await f.day();
  assert.ok(trialPr);
  assert.deepEqual(trialPr.paths, [".remudero/mounts.yaml", MODEL_TRIALS_FILE]);
  assert.equal(JSON.parse(f.trialsText()).version, "model-trials-v1", "the rest of the file is kept");
  assertProofsDiscriminate(trialPr, noTrial, f.trialsText());
  assert.equal(aliasLeadInTable(f.table(), "frontier"), f.incumbent);
  const ladder = loadMounts(mountsPath(f.root)).capabilities!;
  const at = ladder.claudeCandidates!.frontier!.indexOf(OPUS_98);
  assert.equal(ladder.claudeCandidates!.frontier![at + 1], f.incumbent, "the incumbent is its fallback");
  const record = parseModelTrials(readFileSync(join(f.root, MODEL_TRIALS_FILE), "utf8"))[0]!;
  assert.deepEqual(record.arms, { baseline: { modelId: f.incumbent }, candidate: { modelId: OPUS_98 } });
  assert.deepEqual(record.decision, { nonInferiorityMargin: 0.1, confidence: 0.95, minPerArm: 20, horizonHours: 72, stopOn: "2027-04-14", clearlyBetterMaxCostRatio: 3 },
    "as many days as the trial before it, under the cost rule for new trials");

  // While the trial's default is the incumbent, nothing moves.
  f.verdict(record.id, "running", null);
  assert.equal(await f.day(), undefined);

  // The trial makes the candidate its default, with the holdout still running: the alias lead and every exact pin of the incumbent move to it.
  const inTrial = f.table();
  f.verdict(record.id, "running", null, "candidate");
  const adoptPr = await f.day();
  assert.ok(adoptPr);
  assertProofsDiscriminate(adoptPr, inTrial, f.table());
  assert.equal(aliasLeadInTable(f.table(), "frontier"), OPUS_98);
  assert.equal(loadMounts(mountsPath(f.root)).architect.model, OPUS_98);

  // Later evidence turns, first with the holdout still running: the same rows move back, and then the loser leaves the table.
  f.verdict(record.id, "running", null, "baseline");
  assert.ok(await f.day());
  assert.equal(f.table(), inTrial, "the roll-back restores the table byte for byte");
  assert.equal(await f.day(), undefined, "a running trial keeps both its models in the table");
  f.verdict(record.id, "stopped-harm", "baseline");
  const prunePr = await f.day();
  assert.ok(prunePr);
  assertProofsDiscriminate(prunePr, inTrial, f.table());
  assert.doesNotMatch(f.table(), new RegExp(OPUS_98));
  assert.deepEqual(JSON.parse(f.trialsText()).trials.map((trial: ModelTrialRecord) => trial.closed), [true, undefined], "its record stays, closed");
  assert.equal(await f.day(), undefined, "a release that lost its trial is not tried again");

  assert.deepEqual(f.asks, [], "no person was asked anything");
  assert.equal(f.landed.length, 4);
});

test("a release the fleet cannot be served yet waits, and starts by itself once it can", async (t) => {
  const f = fleet(t);
  f.vendor[OPUS_98] = { usd: 4 };
  f.served = false;
  assert.equal(await f.day(), undefined);
  assert.equal(await f.day(), undefined);
  assert.deepEqual(f.probed, [OPUS_98, OPUS_98], "it is asked again each day");
  const card = f.ledger.findLast((row) => row.step === "model-adoption.scorecard");
  assert.match(JSON.stringify(card), /the CLI does not know this model/);
  f.served = true;
  assert.ok(await f.day());
});

test("a dearer release asks the operator and changes nothing", async (t) => {
  const f = fleet(t);
  f.vendor[OPUS_99] = { usd: 5 };
  assert.equal(await f.day(), undefined);
  assert.equal(await f.day(), undefined);
  assert.deepEqual(f.asks, [OPUS_99]);
  assert.deepEqual(f.probed, []);
});

test("a release waits while another trial of its capability is running", async (t) => {
  const f = fleet(t);
  f.verdict("earlier-trial", "running", null);
  f.vendor[OPUS_98] = { usd: 4 };
  assert.equal(await f.day(), undefined);
  f.verdict("earlier-trial", "underpowered", null);
  assert.ok(await f.day());
});

test("a trial PR a person closes is not opened again", async (t) => {
  const f = fleet(t);
  const start = f.table();
  f.vendor[OPUS_98] = { usd: 4 };
  assert.ok(await f.day());
  f.closePrs();
  writeFileSync(mountsPath(f.root), start);
  const trials = parseModelTrials(readFileSync(join(f.root, MODEL_TRIALS_FILE), "utf8"));
  writeFileSync(join(f.root, MODEL_TRIALS_FILE), JSON.stringify({ trials: trials.slice(1) }));
  assert.equal(await f.day(), undefined);
  assert.equal(await f.day(), undefined);
});

test("the capability that carries the reviews adopts only on a trial that compared reviews too", async (t) => {
  const f = fleet(t);
  const sonnet = "claude-sonnet-998";
  const own: ModelTrialRecord = { ...(parseModelTrials(f.trialsText())[0]!), id: "earlier-reviewed", capability: "balanced", reviews: true };
  writeFileSync(join(f.root, MODEL_TRIALS_FILE), JSON.stringify({ trials: [own] }));
  f.verdict(own.id, "underpowered", null);
  f.vendor[sonnet] = { usd: 4 };
  assert.ok(await f.day());
  const path = join(f.root, MODEL_TRIALS_FILE);
  const [record, earlier] = parseModelTrials(readFileSync(path, "utf8")) as ModelTrialRecord[];
  assert.equal(record!.reviews, true, "a trial of the reviewing capability is registered to compare reviews");
  const { reviews: _reviews, ...buildsOnly } = record!;
  writeFileSync(path, JSON.stringify({ trials: [earlier, buildsOnly] }));
  f.verdict(record!.id, "concluded", "candidate");
  assert.equal(await f.day(), undefined);
  assert.match(JSON.stringify(f.ledger.findLast((row) => row.step === "model-adoption.scorecard")), /compared no reviews/);
  writeFileSync(path, JSON.stringify({ trials: [earlier, record] }));
  assert.ok(await f.day());
  assert.equal(aliasLeadInTable(f.table(), "balanced"), sonnet);
});

/** A fleet whose frontier candidate has a trial at the mount's effort and a second one, behind it, at low effort. */
async function fleetWithTwoTrials(t: TestContext) {
  const f = fleet(t);
  f.vendor[OPUS_98] = { usd: 4 };
  assert.ok(await f.day());
  const path = join(f.root, MODEL_TRIALS_FILE);
  const [first, ...rest] = parseModelTrials(readFileSync(path, "utf8")) as ModelTrialRecord[];
  const low: ModelTrialRecord = { ...first!, id: `${first!.id}-low`, after: first!.id, pairedBuilds: true,
    arms: { ...first!.arms, candidate: { ...first!.arms.candidate, effort: "low" } } };
  writeFileSync(path, JSON.stringify({ trials: [first, low, ...rest] }));
  return Object.assign(f, { first: first!, low, started: f.table() });
}

test("a model that lost one trial stays in the table while a second trial of it runs or has won", async (t) => {
  const f = await fleetWithTwoTrials(t);
  f.verdict(f.first.id, "stopped-harm", "baseline");
  assert.equal(await f.day(), undefined, "the second trial has no result yet");
  f.verdict(f.low.id, "running", null);
  assert.equal(await f.day(), undefined, "the second trial still needs the model");
  f.vendor[OPUS_99] = { usd: 4 };
  assert.equal(await f.day(), undefined, "and the next release waits for it");
  delete f.vendor[OPUS_99];
  f.verdict(f.low.id, "concluded", "candidate");
  assert.equal(await f.day(), undefined, "the router still serves the second trial's winner");
  assert.equal(f.table(), f.started);

  const lost = await fleetWithTwoTrials(t);
  lost.verdict(lost.first.id, "stopped-harm", "baseline");
  lost.verdict(lost.low.id, "concluded", "baseline");
  assert.ok(await lost.day(), "with both trials lost the model leaves the table");
  assert.doesNotMatch(lost.table(), new RegExp(OPUS_98));
});

test("a trial at an effort of its own moves no alias, whichever way it goes", async (t) => {
  const f = await fleetWithTwoTrials(t);
  f.verdict(f.first.id, "concluded", "candidate");
  assert.ok(await f.day());
  const adopted = f.table();
  assert.equal(aliasLeadInTable(adopted, "frontier"), OPUS_98);
  for (const [status, winner, defaultArm] of [["running", null, "baseline"], ["stopped-harm", "baseline", "baseline"]] as const) {
    f.verdict(f.low.id, status, winner, defaultArm);
    assert.equal(await f.day(), undefined, `${status}: the winner at the mount's effort keeps the alias`);
  }
  assert.equal(f.table(), adopted);

  const won = await fleetWithTwoTrials(t);
  won.verdict(won.first.id, "underpowered", null, "baseline");
  won.verdict(won.low.id, "concluded", "candidate");
  assert.equal(await won.day(), undefined, "an alias would run the model at an effort that did not win");
  assert.match(JSON.stringify(won.ledger.findLast((row) => row.step === "model-adoption.scorecard")), /tries low effort, so it moves no alias/);
});

test("a retired model leaves the table unless something still runs on it", async (t) => {
  // A pin needs its model's tier, so the fixed table's older model gets one even after the committed table drops it.
  const fixed = fixedClaudeTable().replace(/^ {2}claude-opus-5: .*\n/m, "").replace("\ntiers:\n", "\ntiers:\n  claude-opus-5: 4\n");
  const f = fleet(t, fixed);
  const listed = loadMounts(mountsPath(f.root)).capabilities!.claudeCandidates!.frontier!;
  const old = "claude-opus-4-8";
  assert.ok(listed.includes(old) && old !== f.incumbent);
  f.vendor[old] = { usd: 4, state: "Retired" };
  assert.ok(await f.day());
  assert.ok(!loadMounts(mountsPath(f.root)).capabilities!.claudeCandidates!.frontier!.includes(old));

  const pinned = fleet(t, fixed);
  const held = "claude-opus-5";
  assert.ok(listed.includes(held) && held !== pinned.incumbent);
  writeFileSync(mountsPath(pinned.root), pinned.table().replace(/^( *retro: *\{ model: )claude-opus-[^,]+/m, `$1${held}`));
  assert.match(pinned.table(), new RegExp(`model: ${held}`));
  pinned.vendor[held] = { usd: 4, state: "Retired" };
  await pinned.day();
  assert.ok(pinned.ledger.some((row) => row.model === held && row.state === "retired"), "the watch did see it");
  assert.equal(pinned.landed.length, 0, "a pinned model is never pulled out from under its pin");
});

test("a retired model stays while anything still names it: an alias, a dated id, another list, a trial or a move in the same plan", (t) => {
  const table = `tiers:
  claude-opus-97: 4
capabilities:
  claude:
    claude-opus-97: frontier
    claude-opus-96: frontier
    claude-opus-95: frontier
  claude_candidates:
    balanced: [claude-sonnet-97, claude-sonnet-96]
    frontier: [claude-opus-97, claude-opus-96, claude-opus-95]
  claude_alias_lead:
    frontier: claude-opus-97
`;
  const rules = parseModelTrials(fleet(t).trialsText())[0]!;
  const trial = (candidate: string, baseline: string): ModelTrialRecord => ({ ...rules, id: `${candidate}-vs-${baseline}`, capability: "frontier",
    arms: { candidate: { ...rules.arms.candidate, modelId: candidate }, baseline: { ...rules.arms.baseline, modelId: baseline } } });
  const plan = (mounts: string, retired: string, extra: Partial<ModelAdoptionInventory> = {}): string[] => modelAdoptionCandidates({ releases: [], mounts, trials: [], verdicts: new Map(),
    probes: new Map(), retired: [{ capability: "frontier", model: retired, state: "Retired" } as unknown as ModelAdoptionInventory["retired"][number]], ...extra }).map((a) => `${a.class} ${a.target}`);
  const gone = ["prune frontier:claude-opus-96"];
  const pin = (value: string): string => `${table}judge: { model: ${value}, effort: high }\n`;
  assert.deepEqual(plan(table, "claude-opus-96"), gone, "nothing names it");
  assert.deepEqual(plan(`${table}# model: claude-opus-96\njudge: { model: opus } # was claude-opus-96\n`, "claude-opus-96"), gone, "a comment is no pin");
  assert.deepEqual(plan(pin("claude-opus-960"), "claude-opus-96"), gone, "a longer id is another model");

  assert.deepEqual(plan(table, "claude-opus-97"), [], "the opus alias starts at it");
  assert.deepEqual(plan(table.replace(/  claude_alias_lead:[^]*$/, ""), "claude-opus-97"), [], "the alias starts at the head of the list when no row names its lead");
  for (const value of ["claude-opus-96", '"claude-opus-96"', "'claude-opus-96'", "claude-opus-96-20270301"]) assert.deepEqual(plan(pin(value), "claude-opus-96"), [], value);
  assert.deepEqual(plan(`${table.replaceAll("claude-opus-96", "claude-opus-96-20270301")}judge: { model: claude-opus-96 }\n`, "claude-opus-96-20270301"), [], "a pin without the date");
  assert.deepEqual(plan(table.replace("claude-sonnet-96]", "claude-sonnet-96, claude-opus-96]"), "claude-opus-96"), [], "another capability lists it");
  assert.deepEqual(plan(table, "claude-opus-96", { trials: [trial("claude-opus-96", "claude-opus-97")] }), [], "a trial runs it");
  // The trial returned the default to a model the vendor has since retired: the pins must not move onto it.
  const returned = { trials: [trial("claude-opus-97", "claude-opus-96")], verdicts: new Map([["claude-opus-97-vs-claude-opus-96", { status: "concluded", winner: "baseline", defaultArm: "baseline" } as const]]) };
  assert.deepEqual(plan(table, "claude-opus-96", returned), gone);
  assert.deepEqual(plan(table, "claude-opus-95", returned), ["roll-back frontier:claude-opus-97->claude-opus-96", "prune frontier:claude-opus-95"], "a served one still takes them back");
  const lost = (id: string) => [id, { status: "concluded", winner: "baseline", defaultArm: "baseline" } as const] as const;
  assert.deepEqual(plan(table, "claude-opus-95", { trials: [trial("claude-opus-97", "claude-opus-96"), trial("claude-opus-96", "claude-opus-95")],
    verdicts: new Map([lost("claude-opus-97-vs-claude-opus-96"), lost("claude-opus-96-vs-claude-opus-95")]) }),
  ["roll-back frontier:claude-opus-97->claude-opus-96", "prune frontier:claude-opus-95"], "a model that lost an older trial stays when the pins move back to it");
  assert.deepEqual(plan(table.replace("claude-opus-96, ", ""), "claude-opus-95", returned), ["prune frontier:claude-opus-95"], "a model that already left the table takes nothing back");
});

test("a model counts as served only when it answered under its own name", async () => {
  const answers: Array<Partial<WorkerResult>> = [
    { servedModel: OPUS_98 }, { servedModel: `${OPUS_98}-20270301` }, { servedModel: "claude-opus-997" }, { servedModel: null, servedModelReason: "no message" },
    { servedModel: OPUS_98, isError: true, text: "model not found" },
  ];
  const asked: Array<string | undefined> = [];
  const probe = () => probeServedModel(OPUS_98, { repoRoot: REPO_ROOT, spawn: async (args) => {
    asked.push(args.model);
    return { isError: false, text: "OK", ...answers.shift() } as WorkerResult;
  } });
  assert.deepEqual(await probe(), { served: true, detail: `answered as ${OPUS_98}` });
  assert.equal((await probe()).served, true, "a dated id of the same model is that model");
  assert.deepEqual(await probe(), { served: false, detail: "answered as claude-opus-997" });
  assert.deepEqual(await probe(), { served: false, detail: "no message" });
  assert.deepEqual(await probe(), { served: false, detail: "model not found" });
  assert.deepEqual(new Set(asked), new Set([OPUS_98]));
  assert.deepEqual(await probeServedModel(OPUS_98, { repoRoot: REPO_ROOT, spawn: async () => { throw new Error("no headroom"); } }),
    { served: false, detail: "no headroom" });
});

test("the daemon runs the garden on its schedule", () => {
  assert.ok((REGISTERED_GARDEN_NAMES as readonly string[]).includes("model-adoption"));
});

test("a table the edits do not fit is refused by name, never guessed at", () => {
  assert.throws(() => withoutModel("capabilities:\n  claude:\n", "frontier", "claude-opus-1"), /has no capabilities\.claude_candidates\.frontier row/);
  assert.throws(() => withoutModel("capabilities:\n  claude_candidates:\n    frontier:\n", "frontier", "claude-opus-1"), /is not a one-line list/);
  assert.throws(() => withLeadMoved("capabilities:\n  claude_candidates:\n    frontier: [a]\n", "frontier", "a", "b"), /has no capabilities\.claude_alias_lead\.frontier row/);
  assert.equal(aliasLeadInTable("capabilities:\n", "frontier"), undefined);
  const bare = "capabilities:\n  claude:\n    a: frontier\n  claude_candidates:\n    frontier: [a, z]\n  codex:\n    x: 1\n";
  const added = withTrialCandidate(bare, "frontier", "b", "a");
  assert.equal(added, "capabilities:\n  claude:\n    b: frontier\n    a: frontier\n  claude_candidates:\n    frontier: [b, a, z]\n  claude_alias_lead:\n    frontier: a\n  codex:\n    x: 1\n");
  assert.equal(aliasLeadInTable(added, "frontier"), "a");
});

test("a release someone already listed still gets its trial, and its row is not written twice", async (t) => {
  const f = fleet(t);
  writeFileSync(mountsPath(f.root), withTrialCandidate(f.table(), "frontier", OPUS_98, f.incumbent));
  const listed = f.table();
  const noTrial = f.trialsText();
  f.vendor[OPUS_98] = { usd: 4 };
  const pr = await f.day();
  assert.deepEqual(pr?.paths, [MODEL_TRIALS_FILE]);
  assert.equal(f.table(), listed);
  assertProofsDiscriminate(pr!, noTrial, f.trialsText());
});

test("a new trial takes the tasks of a decided one, on the router's own path", async (t) => {
  const f = fleet(t);
  const route = () => routeModelTrial({ taskId: "W1-T1", model: "opus", workerClass: "implement", capabilities: loadMounts(mountsPath(f.root)).capabilities,
    stateDir: join(f.root, "state"), today: "2027-03-10", trials: () => parseModelTrials(f.trialsText()) });
  f.vendor[OPUS_98] = { usd: 4 };
  assert.ok(await f.day());
  const [first] = parseModelTrials(f.trialsText());
  assert.equal(route()?.assignment.id, first!.id);

  const decided = modelTrialResultPath(join(f.root, "state"), first!.id);
  mkdirSync(dirname(decided), { recursive: true });
  writeFileSync(decided, JSON.stringify({ status: "concluded", stage: "holdout", winner: "candidate" }));
  f.verdict(first!.id, "concluded", "candidate");
  assert.ok(await f.day());
  assert.deepEqual([route()?.assignment.id, route()?.model], [first!.id, OPUS_98]);

  f.vendor[OPUS_99] = { usd: 4 };
  assert.ok(await f.day());
  const [second] = parseModelTrials(f.trialsText());
  assert.deepEqual(second!.arms, { baseline: { modelId: OPUS_98 }, candidate: { modelId: OPUS_99 } });
  assert.deepEqual([route()?.assignment.id, route()?.assignment.drawn], [second!.id, true]);
});

test("the registered garden reads the trials' results from the fleet's own ledger", async (t) => {
  const f = fleet(t);
  const events: Array<Record<string, unknown>> = [];
  const pass = await buildRegisteredGarden("model-adoption", { config: { root: f.root, claudeBin: "/bin/true", overflow: "none" } as GardenBuildContext["config"],
    repoRoot: f.root, owner: "acme", repo: "remudero", log: (step, extra = {}) => { events.push({ step, ...extra }); }, raiseDuplicate: () => "" });
  await pass();
  assert.ok(events.some((e) => e.step === "model-adoption.scorecard"), JSON.stringify(events));

  // The control: a ledger it cannot read whole stops the pass, so the first pass did read it.
  writeFileSync(join(f.root, "state", "ledger.2027-01-01T00-00-00-000Z.ndjson.gz"), "not gzip");
  writeFileSync(mountsPath(f.root), `${f.table()}\n`);
  await pass();
  assert.ok(events.some((e) => e.step === "model-adoption.gardener_failed" && /incomplete ledger union/.test(String(e.error))), JSON.stringify(events));
});
