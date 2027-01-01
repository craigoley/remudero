import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn, systemClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { runGardenAsync, type GardenerDeps, type GardenLandOpts } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import {
  classifyCodexReleases, modelAdoptionCandidates, modelAdoptionGardenSpec, withCodexHead, withCodexTrialCandidate, withoutCodexModel, type ModelAdoptionPorts,
} from "#src/lib/model-adoption-gardener.js";
import {
  CODEX_RELEASE_STATE_FILENAME, MAX_OPENAI_PRICING_BYTES, OPENAI_PRICING_URL, parseOpenAiPricing, readCodexReleaseState, routedModelIdsFromCheckout,
  watchSuccessorModels,
} from "#src/lib/model-availability.js";
import {
  codexTrialCostUsd, modelTrialArm, modelTrialResultPath, parseCodexModelTrials, parseModelTrials, readCodexModelTrials, readModelTrials,
  recordModelTrialResults, routeCodexModelTrial, type ModelTrial,
} from "#src/lib/model-trial.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { parseAcceptanceBlock, parseWhitelistedProof } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { selectCodexModel, spawnCodexWorker } from "#src/lib/worker-provider.js";
import { spawnWorker, workerLedgerFields, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TRIALS_PATH = ".remudero/model-trials.json";
// Made-up releases, far past any real one, so the committed table may move on without this test noticing.
const SOL = "gpt-998-sol";
const ASTRA = "gpt-998-astra";
const LUNA = "gpt-998-luna";
const DAY_MS = 24 * 3_600_000;
const EFFORTS = ["low", "medium", "high"] as const;
const PRICE = { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.2 };

type Prices = Record<string, number>;

/** OpenAI's page as this reads it: tiers in content panes, prices per million tokens. */
const pricingPage = (standard: Prices, batch: Prices = {}): string => {
  const table = (prices: Prices) => ["| Model | Input | Cached input | Output |", "| --- | --- | --- | --- |",
    ...Object.entries(prices).map(([model, input]) => `| ${model} | $${input.toFixed(2)} | $0.20 | $10.00 |`)];
  return ["# Pricing", "<div data-content-switcher-pane data-value=\"batch\">", ...table(batch), "</div>",
    "<div data-content-switcher-pane data-value=\"standard\">", ...table(standard), "</div>"].join("\n");
};

/** A fleet with no person in it: a checkout, its state, the account's catalog, the price page and a remote that merges. */
function fleet(t: TestContext, committed = readFileSync(mountsPath(REPO_ROOT), "utf8"), ports: Partial<ModelAdoptionPorts> = {}) {
  const { dir: root } = ownedFixtureDir(t, "codex-adoption");
  mkdirSync(join(root, ".remudero"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  writeFileSync(mountsPath(root), committed);
  const config = { root, claudeBin: "/bin/true", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexHome: join(root, "codex-home") } } as Config;
  // Days relative to today: the router reads the real clock, and no date here can pass.
  let nowMs = systemClock.now() - 10 * DAY_MS;
  const clock = clockFromMillisFn(() => nowMs);
  const day0 = clock.iso().slice(0, 10);
  writeFileSync(join(root, TRIALS_PATH), JSON.stringify({ version: "model-trials-v1", trials: [{
    id: "earlier-trial", capability: "balanced", startedOn: day0, pairedBuilds: true, reviews: true,
    arms: { baseline: { modelId: "claude-sonnet-1" }, candidate: { modelId: "claude-sonnet-2" } },
    decision: { nonInferiorityMargin: 0.9, confidence: 0.6, minPerArm: 8, horizonHours: 48, stopOn: new Date(nowMs + 400 * DAY_MS).toISOString().slice(0, 10) },
  }] }));
  const table = () => readFileSync(mountsPath(root), "utf8");
  const trialsText = () => readFileSync(join(root, TRIALS_PATH), "utf8");
  const rows = () => loadMounts(mountsPath(root)).capabilities!.codex;
  const incumbent = rows().balanced!.high![0]!;
  const heads = [...new Set(Object.values(rows()).flatMap((byEffort) => Object.values(byEffort).map((row) => row[0]!)))];
  const world = {
    listed: [...heads], azure: [] as string[],
    standard: Object.fromEntries(heads.map((model) => [model, PRICE.inputUsdPerMillion])) as Prices,
    batch: {} as Prices,
  };
  const ledger = ledgerPathFor(config);
  const rowsRead = () => readLedgerLines(ledger); // ledger-read-intent: live
  const landed: GardenLandOpts[] = [];
  const log: Array<Record<string, unknown>> = [];
  const deps: GardenerDeps = {
    stateDir, repoRoot: root, clock, log: (step, extra = {}) => { log.push({ step, ...extra }); }, prState: () => "merged", mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, dispose: () => {}, land: (opts) => { landed.push(opts); return `https://github.com/o/r/pull/${landed.length}`; } }),
  };
  /** One day of the unattended fleet: the successor watch, then the garden's pass. */
  const day = async (): Promise<GardenLandOpts | undefined> => {
    nowMs += DAY_MS;
    const before = landed.length;
    await watchSuccessorModels({ config, statePath: join(stateDir, "model-successor-watch.json"), routedModels: routedModelIdsFromCheckout(root),
      readCodex: async () => world.listed, readCash: async () => world.azure, ledger: (row) => { log.push(row); } });
    await runGardenAsync(modelAdoptionGardenSpec(deps, { probe: async () => assert.fail("a listed Codex model is not probed"), ledgerRows: rowsRead,
      readCodexPricing: async () => pricingPage(world.standard, world.batch), ...ports }), deps);
    return landed.length > before ? landed.at(-1) : undefined;
  };
  return Object.assign(world, { root, stateDir, config, deps, table, trialsText, rows, incumbent, ledger, rowsRead, landed, log, day });
}

type Fleet = ReturnType<typeof fleet>;

/** Every proof names a line that is in the changed file and was not in the one before it. */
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

/** One build through the real auction and router into the real Codex adapter; the child reports the model it was given. */
async function build(f: Fleet, taskId: string, model: "sonnet" | "opus", config: Config = f.config,
  over: Partial<Parameters<typeof spawnWorker>[0]> = {}) {
  const assignments: WorkerSelectionAssignment[] = [];
  let launched = "";
  const sessions = join(f.root, "codex-home", "sessions", ...systemClock.iso().slice(0, 10).split("-"));
  mkdirSync(sessions, { recursive: true });
  const result = await spawnWorker({
    cwd: f.root, permissionMode: "bypassPermissions", settingsFile: join(REPO_ROOT, "settings", "worker.json"),
    prompt: "fixture", model, effort: "high", taskId, runId: `run-${taskId}`, config, workerClass: "implement", ...over,
    providerRouting: {
      modelTrials: () => [],
      codexModelTrials: () => parseCodexModelTrials(f.trialsText()),
      readCodex: async (cfg, request) => selectCodexModel(
        f.listed.map((id) => ({ id, supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] })),
        { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } }, cfg, request.requestedModel, request.requestedEffort,
        request.capabilities, { preferredModel: request.preferredModel, preferenceSource: request.preferenceSource, taskId: request.taskId,
          codexCapability: request.codexCapability }),
      spawnCodex: (codexArgs, cfg, selection) => spawnCodexWorker({ ...codexArgs, containment: { spawn: (opts: { args: string[] }) => {
        launched = opts.args[opts.args.indexOf("--model") + 1]!;
        writeFileSync(join(sessions, "rollout-fixture-codex-trial.jsonl"), JSON.stringify({ type: "turn_context", payload: { model: launched } }) + "\n");
        const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
        setImmediate(() => {
          for (const event of [{ type: "thread.started", thread_id: "codex-trial" }, { type: "turn.started" },
            { type: "item.completed", item: { type: "agent_message", text: "done" } },
            { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100 } }]) child.stdout.write(JSON.stringify(event) + "\n");
          child.stdout.end();
          child.emit("exit", 0);
        });
        return { process: child as never, pid: 31353 };
      }, teardown: () => {} } }, cfg, selection as Parameters<typeof spawnCodexWorker>[2]),
      writeStatus: () => undefined,
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
  });
  return { assignment: assignments[0]!, launched, result };
}

/** `perArm` builds of each arm of `trialId`, ledgered as a run does; the arms in `merges` merge their pull request. */
async function buildCohort(f: Fleet, trialId: string, model: "sonnet" | "opus", perArm: number, merges: readonly string[], first: number): Promise<void> {
  const wanted = { baseline: perArm, candidate: perArm };
  const at = systemClock.now() - 5 * DAY_MS;
  for (let n = first; wanted.baseline + wanted.candidate > 0; n += 1) {
    const taskId = `W1-T${n}`;
    const arm = modelTrialArm(trialId, taskId);
    if (wanted[arm] === 0) continue;
    wanted[arm] -= 1;
    const { assignment, launched, result } = await build(f, taskId, model);
    const record = parseCodexModelTrials(f.trialsText()).find((trial) => trial.id === trialId)!;
    assert.equal(launched, record.arms[arm].modelId, "the arm's model is set ahead of the row's order");
    assert.deepEqual([assignment.routing.model_trial?.id, assignment.routing.model_trial?.arm], [trialId, arm]);
    assert.equal(result.notionalCostUsd, codexTrialCostUsd(record.arms[arm].price!, result.tokens), "the arm is costed at its registered price");
    const row = { task_id: taskId, run_id: `run-${taskId}` };
    appendLedger(f.ledger, { ...row, ts: new Date(at).toISOString(), step: "worker.assignment", worker_assignment: assignment });
    appendLedger(f.ledger, { ...row, ts: new Date(at + 60_000).toISOString(), step: "worker.attempt", ...workerLedgerFields(result) });
    if (merges.includes(arm)) appendLedger(f.ledger, { ...row, ts: new Date(at + 3_600_000).toISOString(), step: "verdict.merged" });
  }
}

test("a made-up Codex release at the same price is found, tried, adopted and pruned with no person", async (t) => {
  const f = fleet(t);
  const inc = f.incumbent;
  assert.equal(await f.day(), undefined, "with nothing released, nothing changes");

  // Listed at the incumbent's standard price (a dearer batch price is not read): one PR lists it behind the incumbent in
  // every row the family leads and registers one trial for them. A dearer, newer release beside it stays the operator's.
  const dearer = "gpt-1000-sol";
  f.listed.push(SOL, dearer);
  f.standard[SOL] = PRICE.inputUsdPerMillion;
  f.standard[dearer] = PRICE.inputUsdPerMillion + 1;
  f.batch[SOL] = 99;
  const noTrial = f.trialsText();
  const trialPr = await f.day();
  assert.ok(trialPr, JSON.stringify(f.log));
  assert.deepEqual(trialPr.paths, [".remudero/mounts.yaml", TRIALS_PATH]);
  assertProofsDiscriminate(trialPr, noTrial, f.trialsText());
  const assertRows = (head: readonly string[], why: string) => {
    for (const capability of ["balanced", "frontier"]) {
      for (const effort of EFFORTS) assert.deepEqual(f.rows()[capability]![effort]!.slice(0, head.length), head, `${capability}.${effort}: ${why}`);
    }
    assert.deepEqual(f.rows().economy, loadMounts(mountsPath(REPO_ROOT)).capabilities!.codex.economy, "another family's rows stay");
  };
  assertRows([inc, SOL], "no traffic moves");
  assert.deepEqual(parseModelTrials(f.trialsText()).map((trial) => trial.id), ["earlier-trial"], "no Claude-side reader sees a Codex trial");
  const [record] = parseCodexModelTrials(f.trialsText());
  assert.deepEqual([record!.id, record!.capability], [`${SOL}-vs-${inc}`, "balanced"], "registered where the work prefers Codex");
  assert.deepEqual(record!.arms, { baseline: { modelId: inc, price: PRICE }, candidate: { modelId: SOL, price: PRICE } });
  assert.deepEqual([record!.pairedBuilds, record!.reviews], [undefined, undefined], "nothing that runs Claude is copied");
  assert.equal(await f.day(), undefined, "a trial with no result moves nothing");

  // Tried: the router sets each task's arm ahead of the row, and the trial's own daily evaluation reads what those runs ledgered.
  const evaluate = async (trialId: string) => (await recordModelTrialResults({ stateDir: f.stateDir,
    trials: parseCodexModelTrials(f.trialsText()).filter((trial) => trial.id === trialId) })).map((r) => [r.status, r.winner]);
  await buildCohort(f, record!.id, "sonnet", 10, ["baseline", "candidate"], 1000);
  assert.deepEqual(await evaluate(record!.id), [["concluded", "candidate"]]);

  const inTrial = f.table();
  const adoptPr = await f.day();
  assert.ok(adoptPr, JSON.stringify(f.log));
  assert.deepEqual([adoptPr.title, adoptPr.paths], ["feat(mounts): the model adoption gardener adopts a trial's winner", [".remudero/mounts.yaml"]]);
  assertProofsDiscriminate(adoptPr, inTrial, f.table());
  assertRows([SOL, inc], "the winner leads and the older one trails");
  assert.equal((await build(f, "W1-T9000", "opus")).launched, SOL, "every new build takes the winner");

  // The next release is compared with the adopted one, loses, and leaves the rows.
  const next = "gpt-999-sol";
  f.listed.push(next);
  f.standard[next] = PRICE.inputUsdPerMillion;
  const adopted = f.table();
  assert.ok(await f.day());
  const [second] = parseCodexModelTrials(f.trialsText());
  assert.deepEqual([second!.arms.baseline.modelId, second!.arms.candidate.modelId], [SOL, next]);
  await buildCohort(f, second!.id, "sonnet", 10, ["baseline"], 5000);
  assert.deepEqual(await evaluate(second!.id), [["stopped-harm", "baseline"]]);
  const lost = f.table();
  const prunePr = await f.day();
  assert.ok(prunePr);
  assert.equal(prunePr.title, "chore(mounts): the model adoption gardener removes models that are gone");
  assertProofsDiscriminate(prunePr, lost, f.table());
  assert.equal(f.table(), adopted, "only the loser left");
  assert.deepEqual(parseCodexModelTrials(f.trialsText()).map((trial) => [trial.id, trial.closed]),
    [[second!.id, true], [record!.id, undefined]], "its record stays, closed");
  assert.equal(await f.day(), undefined, "a release that lost its trial is not tried again");
  assert.equal(f.landed.length, 4);
  assert.doesNotMatch(f.table() + f.trialsText(), new RegExp(dearer), "the dearer release reaches no file");
});

test("of two same-price Codex releases the newest is tried first, and the older one once that has lost", async (t) => {
  const f = fleet(t);
  const newest = "gpt-999-sol";
  f.listed.push(SOL, newest);
  f.standard[SOL] = PRICE.inputUsdPerMillion;
  f.standard[newest] = PRICE.inputUsdPerMillion;
  assert.ok(await f.day());
  const [first] = parseCodexModelTrials(f.trialsText());
  assert.deepEqual(parseCodexModelTrials(f.trialsText()).map((trial) => trial.id), [`${newest}-vs-${f.incumbent}`], "one trial at a time");
  assert.equal(await f.day(), undefined, "the older one waits while that trial runs");
  appendLedger(f.ledger, { run_id: "trial", task_id: first!.id, step: "model_trial.result", trial_id: first!.id, status: "concluded",
    winner: "baseline", default_arm: "baseline" });
  assert.ok(await f.day());
  assert.ok(await f.day());
  assert.deepEqual(parseCodexModelTrials(f.trialsText()).map((trial) => [trial.id, trial.closed]),
    [[`${SOL}-vs-${f.incumbent}`, undefined], [first!.id, true]]);
  assert.deepEqual(f.rows().balanced!.high!.slice(0, 2), [f.incumbent, SOL]);
  assert.doesNotMatch(f.table(), new RegExp(newest));
});

test("a Codex winner is rolled back when later evidence turns against it", async (t) => {
  const f = fleet(t);
  f.listed.push(SOL);
  f.standard[SOL] = PRICE.inputUsdPerMillion;
  assert.ok(await f.day());
  const [record] = parseCodexModelTrials(f.trialsText());
  const inTrial = f.table();
  const verdict = (status: string, winner: string | null, default_arm: string) =>
    appendLedger(f.ledger, { run_id: "trial", task_id: record!.id, step: "model_trial.result", trial_id: record!.id, status, winner, default_arm });
  verdict("running", null, "candidate");
  assert.ok(await f.day(), "the trial's default moves the rows while its holdout still runs");
  const adopted = f.table();
  verdict("running", null, "baseline");
  const back = await f.day();
  assert.ok(back);
  assert.equal(back.title, "fix(mounts): the model adoption gardener returns to the model that won");
  assertProofsDiscriminate(back, adopted, f.table());
  assert.equal(f.table(), inTrial, "the roll-back restores the table byte for byte");
});

test("a release listed beside an unadopted winner is compared with it only once it leads", async (t) => {
  const f = fleet(t);
  f.listed.push(SOL);
  f.standard[SOL] = PRICE.inputUsdPerMillion;
  assert.ok(await f.day());
  const [record] = parseCodexModelTrials(f.trialsText());
  appendLedger(f.ledger, { run_id: "trial", task_id: record!.id, step: "model_trial.result", trial_id: record!.id, status: "concluded",
    winner: "candidate", default_arm: "candidate" });
  f.listed.push("gpt-999-sol");
  f.standard["gpt-999-sol"] = PRICE.inputUsdPerMillion;
  const adoptPr = await f.day();
  assert.deepEqual(adoptPr?.paths, [".remudero/mounts.yaml"], "the pass that moves the head registers nothing against the old one");
  assert.ok(await f.day());
  assert.deepEqual(parseCodexModelTrials(f.trialsText())[0]!.arms.baseline.modelId, SOL);
});

test("an unread price page holds back no settled change, and fails the pass once none is left", async (t) => {
  let page = (): string => "";
  const f = fleet(t, undefined, { readCodexPricing: async () => page() });
  page = () => pricingPage(f.standard);
  f.listed.push(SOL);
  f.standard[SOL] = PRICE.inputUsdPerMillion;
  assert.ok(await f.day());
  const [record] = parseCodexModelTrials(f.trialsText());
  appendLedger(f.ledger, { run_id: "trial", task_id: record!.id, step: "model_trial.result", trial_id: record!.id, status: "concluded",
    winner: "candidate", default_arm: "candidate" });
  f.listed.push("gpt-999-sol");
  page = () => { throw new Error("the page moved"); };
  assert.deepEqual((await f.day())?.paths, [".remudero/mounts.yaml"], "the winner is adopted all the same");
  const card = f.log.findLast((row) => row.step === "model-adoption.scorecard");
  assert.match(String(card?.codexPricesUnread), /openai-pricing.*the page moved/);
  const adopted = [f.table(), f.trialsText()];
  await assert.rejects(f.day(), /the page moved/);
  assert.deepEqual([f.table(), f.trialsText()], adopted);
});

test("a cheaper economy release is tried by an economy-first fix, at its own price", async (t) => {
  const f = fleet(t);
  const luna = f.rows().economy!.medium![0]!;
  const cheaper = { inputUsdPerMillion: 1, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.2 };
  f.listed.push(LUNA);
  f.standard[LUNA] = cheaper.inputUsdPerMillion;
  assert.ok(await f.day());
  const [record] = parseCodexModelTrials(f.trialsText());
  assert.deepEqual([record!.id, record!.capability, record!.arms.candidate.price], [`${LUNA}-vs-${luna}`, "economy", cheaper]);
  const taskId = Array.from({ length: 50 }, (_, i) => `W1-T${i + 100}`).find((id) => modelTrialArm(record!.id, id) === "candidate")!;
  const { assignment, launched } = await build(f, taskId, "sonnet", f.config, { effort: "medium", workerClass: "fix",
    economyFirst: { codexCapability: "economy", reason: "fix-economy-first" } });
  assert.deepEqual([launched, assignment.routing.model_trial?.id], [LUNA, record!.id]);
});

test("a dearer, gated or Azure-only Codex release changes no file", async (t) => {
  // A row led by a human-gated family, so only the gate keeps its successor out.
  const committed = readFileSync(mountsPath(REPO_ROOT), "utf8").replace(/^( {4}frontier:\n {6}low: +\[)(gpt-6\.2-sol, .*\])$/m, "$1gpt-6-astra, $2");
  const f = fleet(t, committed);
  assert.equal(f.rows().frontier!.low![0], "gpt-6-astra");
  const [table, trials] = [f.table(), f.trialsText()];
  f.listed.push(SOL, ASTRA);
  f.azure.push(LUNA);
  Object.assign(f.standard, { [SOL]: PRICE.inputUsdPerMillion + 1, [ASTRA]: PRICE.inputUsdPerMillion, [LUNA]: PRICE.inputUsdPerMillion, "gpt-6-astra": PRICE.inputUsdPerMillion });
  assert.equal(await f.day(), undefined);
  assert.equal(await f.day(), undefined);
  assert.deepEqual([f.table(), f.trialsText()], [table, trials]);
  const card = f.log.findLast((row) => row.step === "model-adoption.scorecard") as { codexReleases: Array<Record<string, string>> };
  assert.deepEqual(card.codexReleases.map(({ model, capability, decision }) => [capability, model, decision]),
    [["balanced", SOL, "operator"]], "the dearer one is the operator's; the others are no release");

  // The control: at the incumbent's price the same release does change the files, and still only for its own family.
  f.standard[SOL] = PRICE.inputUsdPerMillion;
  assert.ok(await f.day());
  assert.doesNotMatch(f.table() + f.trialsText(), new RegExp(`${ASTRA}|${LUNA}`));
});

test("a withheld Codex release reaches no file and no pull request", async (t) => {
  const f = fleet(t, undefined, { withheld: (model) => model === SOL });
  f.listed.push(SOL);
  f.standard[SOL] = PRICE.inputUsdPerMillion;
  assert.equal(await f.day(), undefined);
  assert.doesNotMatch(f.table() + f.trialsText(), new RegExp(SOL));
});

test("an operator's own Codex model outranks a Codex trial", async (t) => {
  const f = fleet(t);
  f.listed.push(SOL);
  f.standard[SOL] = PRICE.inputUsdPerMillion;
  assert.ok(await f.day());
  const [balanced] = parseCodexModelTrials(f.trialsText());
  const taskId = Array.from({ length: 50 }, (_, i) => `W1-T${i + 100}`).find((id) => modelTrialArm(balanced!.id, id) === "candidate")!;
  const pinned = { ...f.config, workerProviders: { ...f.config.workerProviders, codexModels: { balanced: [f.incumbent] } } } as Config;
  const { assignment, launched } = await build(f, taskId, "sonnet", pinned);
  assert.equal(launched, f.incumbent);
  assert.equal(assignment.routing.model_trial, undefined);
});

test("a Codex trial assigns only where its family leads the row, and only its winner once it has ended", (t) => {
  const { dir: stateDir } = ownedFixtureDir(t, "codex-trial-route");
  const trial: ModelTrial = { id: "b-vs-a-balanced", capability: "balanced", provider: "codex", startedOn: "2027-01-01",
    arms: { baseline: { modelId: "a" }, candidate: { modelId: "b" } },
    decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 2, horizonHours: 1, stopOn: "2027-02-01" } };
  const spawn = { taskId: "W1-T1", workerClass: "implement", row: ["a", "b"], stateDir, today: "2027-01-02", trials: () => [trial] };
  const route = (change: Partial<typeof spawn> = {}) => routeCodexModelTrial({ ...spawn, ...change });
  assert.equal(route()?.assignment.drawn, true);
  assert.equal(route({ row: ["b", "a"] })?.assignment.drawn, true, "it follows its family's rows after adoption");
  for (const change of [{ row: ["c", "a", "b"] }, { row: ["a"] }, { row: undefined }, { workerClass: "review" },
    { taskId: undefined }, { today: "2026-12-31" }, { today: "2027-02-02" }]) assert.equal(route(change as never), undefined, JSON.stringify(change));
  assert.equal(route({ trials: () => [{ ...trial, closed: true }] }), undefined);

  const decided = modelTrialResultPath(stateDir, trial.id);
  const end = (status: string, winner: string | null, default_arm: string) => {
    mkdirSync(join(decided, ".."), { recursive: true });
    writeFileSync(decided, JSON.stringify({ status, stage: "holdout", winner, default_arm }));
    const found = route({ today: "2027-03-01" });
    return found && [found.model, found.assignment.drawn];
  };
  assert.deepEqual(end("concluded", "candidate", "candidate"), ["b", false]);
  assert.deepEqual(end("stopped-harm", "baseline", "baseline"), ["a", false]);
  assert.deepEqual(end("underpowered", null, "candidate"), ["b", false]);
  assert.equal(end("underpowered", null, "baseline"), undefined);

  writeFileSync(decided, "torn");
  const said: string[] = [];
  t.mock.method(console, "error", (line: string) => { said.push(line); });
  assert.equal(route(), undefined, "an unreadable result never stops work");
  assert.match(said.join(), /model_trial\.unreadable/);
});

test("the Codex trials are registered under their own key, read from the checkout", (t) => {
  const { dir: root } = ownedFixtureDir(t, "codex-trial-file");
  mkdirSync(join(root, ".remudero"));
  assert.deepEqual(readCodexModelTrials(root), []);
  const trial = { id: "b-vs-a", capability: "balanced", provider: "codex", startedOn: "2027-01-01", arms: { baseline: { modelId: "a" }, candidate: { modelId: "b" } },
    decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 2, horizonHours: 1, stopOn: "2027-02-01" } };
  writeFileSync(join(root, TRIALS_PATH), JSON.stringify({ trials: [], codex_trials: [trial] }));
  assert.deepEqual([readCodexModelTrials(root).map((r) => r.id), readModelTrials(root)], [["b-vs-a"], []]);
  writeFileSync(join(root, TRIALS_PATH), JSON.stringify({ trials: [] }));
  assert.deepEqual(readCodexModelTrials(root), []);
  assert.throws(() => parseCodexModelTrials(JSON.stringify({ codex_trials: [{ ...trial, provider: undefined }] })), /b-vs-a has an invalid provider/);
});

test("the Codex row edits keep the incumbent leading until adoption, and a release is compared tier by tier", () => {
  const table = "capabilities:\n  codex:\n    balanced:\n      low:    [gpt-1-sol, gpt-0-sol] # keep\n      high:   [gpt-0.5-sol]\n  cash:\n    x: 1\n";
  const listed = withCodexTrialCandidate(table, "gpt-2-sol", "gpt-1-sol");
  assert.equal(listed, table.replace("[gpt-1-sol, gpt-0-sol]", "[gpt-1-sol, gpt-2-sol, gpt-0-sol]"), "a row another model leads is left alone");
  const adopted = withCodexHead(listed, "gpt-1-sol", "gpt-2-sol");
  assert.match(adopted, /low: {4}\[gpt-2-sol, gpt-1-sol, gpt-0-sol\] # keep/);
  assert.equal(withCodexHead(adopted, "gpt-2-sol", "gpt-1-sol"), listed, "a roll back restores the table byte for byte");
  assert.equal(withoutCodexModel(listed, "gpt-2-sol"), table);
  assert.equal(withCodexHead("capabilities:\n", "a", "b"), "capabilities:\n");

  const tier = (input: number, cached?: number) => ({ inputUsdPerMillion: input, outputUsdPerMillion: 10, ...(cached === undefined ? {} : { cachedInputUsdPerMillion: cached }) });
  const decide = (price: ReturnType<typeof tier>[], incumbentPrice = [tier(2, 0.2)]) =>
    classifyCodexReleases(table, ["gpt-2-sol"], new Map([["gpt-1-sol", incumbentPrice], ["gpt-2-sol", price]])).map((r) => r.decision);
  assert.deepEqual(decide([tier(2, 0.2)]), ["trial"]);
  assert.deepEqual(decide([tier(1, 0.1)]), ["trial"], "cheaper counts as the same price or less");
  assert.deepEqual(decide([tier(2, 0.5)]), ["operator"], "a dearer cached read is dearer");
  assert.deepEqual(decide([tier(2)]), ["operator"], "no cached price reads as the input price");
  assert.deepEqual(decide([tier(2, 0.2), tier(4, 0.4)]), ["operator"], "a different tier count is not comparable");
  assert.deepEqual(decide([]), ["wait"]);
  assert.deepEqual(decide([tier(2)], []), ["wait"]);

  // A newer release with no price, or a dearer one, hides no older one that qualifies.
  const codexReleases = classifyCodexReleases(table, ["gpt-2-sol", "gpt-5-sol", "gpt-4-sol", "gpt-3-sol"],
    new Map([["gpt-1-sol", [tier(2, 0.2)]], ["gpt-2-sol", [tier(2, 0.2)]], ["gpt-3-sol", [tier(1, 0.1)]], ["gpt-4-sol", [tier(9, 0.9)]]]));
  assert.deepEqual(codexReleases.map((r) => [r.model, r.decision]),
    [["gpt-5-sol", "wait"], ["gpt-4-sol", "operator"], ["gpt-3-sol", "trial"], ["gpt-2-sol", "trial"]]);
  const earlier: ModelTrial = { id: "earlier-trial", capability: "balanced", startedOn: "2027-01-01",
    arms: { baseline: { modelId: "claude-sonnet-1" }, candidate: { modelId: "claude-sonnet-2" } },
    decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 2, horizonHours: 1, stopOn: "2027-02-01" } };
  const starts = (...declined: string[]) => modelAdoptionCandidates(
    { releases: [], retired: [], mounts: table, trials: [earlier], verdicts: new Map(), probes: new Map(), codexReleases },
    declined.map((target) => ({ class: "start-trial", target, prNumber: 1, declinedAt: "2027-01-02T00:00:00Z" }))).map((a) => [a.class, a.target]);
  assert.deepEqual(starts(), [["start-trial", "codex:gpt-3-sol"]], "one trial at a time against an incumbent");
  assert.deepEqual(starts("codex:gpt-3-sol"), [["start-trial", "codex:gpt-2-sol"]], "a declined release leaves the place to the next");
  assert.deepEqual(starts("codex:gpt-3-sol", "codex:gpt-2-sol"), []);
});

test("the price reader takes the standard tier only, across context lengths, links and notes", () => {
  const page = [
    "## Text tokens", "### Batch", "| Model | Input | Output |", "| - | - | - |", "| gpt-9-sol | $1.00 | $5.00 |",
    "### Standard", "#### Flagship", "| Model | Short context input | Cached input | Cache write input | Short context output | Long context input | Long context output |",
    "| - | - | - | - | - | - | - |",
    "| [gpt-9-sol](https://developers.openai.com/m) <sup>1</sup> | $2.00 | $0.20 | $2.50 | $10.00 | $4.00 | $15.00 |",
    "| `gpt-9-luna` (<272K context length) | $0.10 | - | - | $0.50 | - | - |",
    "| gpt-9-luna (>272K context length) | $0.20 | - | - | $0.75 | - | - |",
    "| Web search | $10.00 | - | - | $1.00 | - | - |",
    "", "| Model | Input | Output |", "| - | - | - |", "| gpt-9-sol | $7.00 | $70.00 |", "| gpt-9-terra | $1,000 | $5.00 |",
    "", "| Model | Training |", "| - | - |", "| gpt-9-mini | $3.00 |",
    "## Fine-tuning", "| Model | Input | Output |", "| - | - | - |", "| gpt-9-nano | $1.00 | $5.00 |",
  ].join("\n");
  assert.deepEqual(Object.fromEntries(parseOpenAiPricing(page)), {
    "gpt-9-sol": [{ inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.2 }, { inputUsdPerMillion: 4, outputUsdPerMillion: 15 }],
    "gpt-9-luna": [{ inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5 }, { inputUsdPerMillion: 0.2, outputUsdPerMillion: 0.75 }],
  });
});

test("the watch records the account's catalog and the garden reads the public price page by default, and nothing starts when the page moves", async (t) => {
  const f = fleet(t, undefined, { readCodexPricing: undefined });
  const codexBin = join(f.root, "codex-fixture");
  const listed = [...f.listed, SOL];
  writeFileSync(codexBin, `#!/bin/sh
printf '%s\\n' '{"id":1,"result":{}}' '{"id":2,"result":{}}' '{"id":3,"result":{"data":${JSON.stringify(listed.map((id) => ({ id })))}}}'
sleep 2
`);
  chmodSync(codexBin, 0o700);
  const statePath = join(f.stateDir, "model-successor-watch.json");
  const reading = await watchSuccessorModels({ config: { ...f.config, workerProviders: { enabled: ["codex"], codexBin } } as Config,
    routedModels: routedModelIdsFromCheckout(f.root), statePath });
  assert.equal(reading.status, "measured");
  const recorded = join(f.stateDir, CODEX_RELEASE_STATE_FILENAME);
  assert.deepEqual(readCodexReleaseState(recorded)?.listed, [...listed].sort());

  let answer: () => Response;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, OPENAI_PRICING_URL);
    return answer();
  });
  const pass = () => runGardenAsync(modelAdoptionGardenSpec(f.deps, { probe: async () => assert.fail("not probed"), ledgerRows: f.rowsRead }), f.deps);
  const [table, trials] = [f.table(), f.trialsText()];
  let reads = 0;
  for (const [response, reason] of [
    [() => new Response("", { status: 503 }), /HTTP 503/],
    [() => new Response("x".repeat(MAX_OPENAI_PRICING_BYTES + 1)), /exceeds/],
    [() => new Response(pricingPage({ "gpt-7-other": 2 })), /prices no model the fleet routes/],
  ] as const) {
    answer = () => { reads += 1; return response(); };
    // A changed table file makes the garden look again, as the next day's catalog read does.
    writeFileSync(recorded, JSON.stringify({ readAt: String(reads), listed }));
    await assert.rejects(pass(), reason, "an unread page fails the pass, which its driver ledgers as gardener_failed");
    assert.deepEqual([f.table(), f.trialsText()], [table, trials]);
  }
  answer = () => new Response(pricingPage({ ...f.standard, [SOL]: PRICE.inputUsdPerMillion }));
  writeFileSync(recorded, JSON.stringify({ readAt: "good", listed }));
  await pass();
  assert.deepEqual(parseCodexModelTrials(f.trialsText()).map((trial) => trial.id), [`${SOL}-vs-${f.incumbent}`]);
  writeFileSync(recorded, "torn");
  assert.equal(readCodexReleaseState(recorded), undefined);
});
