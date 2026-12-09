import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { daemonCommand } from "#src/run-task.js";
import { daemonDrainedQueueDeps } from "#src/cli/commands/daemon.js";
import { fixedClock } from "#src/lib/clock.js";
import { runDaemon, type DaemonDeps, type DaemonSummary } from "#src/lib/daemon.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ratifyCliGateway } from "#src/lib/panel-graph.js";
import { loadPlan } from "#src/lib/plan.js";
import { ProductIntentStore } from "#src/lib/product-intent-store.js";
import {
  DRAINED_QUEUE_IDLE_WINDOW_MS, PRODUCT_STEER_REFERENCE_PREFIX, drainedQueueBrief, drainedQueuePlanner, findRegisteredProduct,
  planExpandSpawn, type DrainedQueue, type DrainedQueuePlannerOptions,
} from "#src/lib/product-plan-operation.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OPERATOR = "user_operator";
const ACTOR = `operator:${OPERATOR}`;
const ID = 1432832754;
const target = { owner: "craigoley", repo: "wreckterra", isSelf: false };
const repository = { owner: "craigoley", name: "wreckterra" };
const identity = { provider: "github", id: ID, ...repository, defaultBranch: "main", visibility: "public", verifiedAt: "2026-10-26T00:00:00.000Z" } as const;
const envelope = { budgetUsd: 30, maxConcurrentBuilds: 1, existingSetupOnly: true };
const open: DrainedQueue = { merged: [{ id: "WRECK-T1", title: "Drive the first car" }], admissionHold: () => undefined };

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8",
  env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } }).trim();

/** An instance root with its own checkout, and the real hand-off gateway with only the child process faked. */
function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "drained-queue").dir;
  const checkout = join(root, "repos", "wreckterra");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, "README.md"), "Wreckterra\nTask origin: not-a-harness-line\n");
  git(checkout, "init", "-q", "-b", "main");
  git(checkout, "remote", "add", "origin", "https://github.com/craigoley/wreckterra.git");
  git(checkout, "add", "README.md");
  git(checkout, "commit", "-q", "-m", "seed");
  const head = git(checkout, "rev-parse", "HEAD");
  const engineRoot = join(root, "engine");
  mkdirSync(join(engineRoot, ".remudero"), { recursive: true });
  writeFileSync(join(engineRoot, ".remudero", "managed-repos.json"), JSON.stringify({ repos: ["craigoley/wreckterra"] }));

  const spawned: string[][] = [];
  const spawnChild = ((_command: string, args: string[]) => {
    spawned.push(args);
    return Object.assign(new EventEmitter(), { pid: process.pid, unref() {} });
  }) as never;
  const gateway = (spawnImpl: never) => ratifyCliGateway(engineRoot, join(root, "state", "logs"), {
    ledgerPath, freshTree: (action) => action({ path: engineRoot, sha: "e".repeat(40) }), spawn: spawnImpl,
  });
  const wire = (over: Partial<Parameters<typeof daemonDrainedQueueDeps>[0]> = {}) => daemonDrainedQueueDeps({
    target, explicitPlan: false, engineRoot, root, checkout, ledgerPath, operatorUserIds: () => [OPERATOR],
    gateway: gateway(spawnChild), expandGateway: () => gateway(planExpandSpawn(spawnChild) as never),
    operation: {
      provider: { async read() { return { state: "found" as const, repository: { id: ID, ...repository, defaultBranch: "main", visibility: "public" as const } }; } },
      target: { async inspect() { return { enrolled: true, head, readmeOnly: false }; }, runnerRegistered: () => true },
      runnerConfig: async () => ({ state: "present" as const, head, path: ".remudero/mounts.yaml", digest: "0".repeat(64) }),
      isAlive: () => true,
    },
    ...over,
  });
  return { root, checkout, ledgerPath, engineRoot, spawned, wire };
}

/** One saved product bound to the target, owned by the configured operator. */
function product(root: string, decisions: Array<{ key: string; value: string; provenance: { kind: "operator"; reference?: string } }> = [],
  resourceEnvelope: typeof envelope | null = envelope) {
  const store = new ProductIntentStore({ root });
  const saved = store.write(ACTOR, { version: "product-intent-v1", requestId: "seed-product-00001", expectedRevision: 0,
    brief: { idea: "mobile car combat in real cities", name: "Wreckterra", decisions, ...(resourceEnvelope ? { resourceEnvelope } : {}) } });
  assert.ok(saved.ok, JSON.stringify(saved));
  const id = saved.value.receipt.productId;
  assert.ok(store.transition(ACTOR, { version: "product-intent-v1", requestId: "seed-bound-0000001", id,
    expectedRevision: 1, expectedObjectiveRevision: 1, repository: identity }).ok);
}

const steerNote = (at: string) => ({ key: `Direction ${at}`, value: "Add a city picker.",
  provenance: { kind: "operator" as const, reference: `${PRODUCT_STEER_REFERENCE_PREFIX}${at}` } });

function plan(root: string) {
  const file = join(root, "tasks.yaml");
  writeFileSync(file, "- id: WRECK-T1\n  title: Drive the first car\n  repo: wreckterra\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n");
  return loadPlan(file);
}

/** The real daemon loop over a plan whose one task is merged, for `ticks` idle polls. */
async function drain(root: string, extra: Partial<DaemonDeps>, ticks = 1) {
  const rows: Array<Record<string, unknown>> = [];
  let slept = 0;
  const summary = await runDaemon(plan(root), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id: string) => id === "WRECK-T1",
    runOne: async () => { throw new Error("unexpected dispatch"); },
    isCreditIndeterminate: () => false,
    readLedgerLines: () => [],
    confirmedOpenPrCount: () => 0,
    targetRepo: "wreckterra",
    checkStop: () => slept >= ticks ? "test stop" : undefined,
    sleep: async () => { slept++; },
    log: (step, fields) => { if (step === "product_plan.drained_queue") rows.push(fields ?? {}); },
    ...extra,
  });
  return { summary, rows };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a drained product queue starts one plan operation", async (t) => {
  const f = fixture(t);
  product(f.root);
  const { summary, rows } = await drain(f.root, { ...f.wire(), idleStarvedSupervised: true });
  assert.equal(f.spawned.length, 1);
  const [verb, mode, brief, flag, repoRoot] = f.spawned[0]!;
  assert.deepEqual([verb, mode, flag, repoRoot], ["plan", "--mode=create", "--repo-root", f.checkout]);
  assert.match(brief!, /^Plan the next tasks for craigoley\/wreckterra/);
  assert.match(brief!, /- WRECK-T1: Drive the first car/);
  assert.match(brief!, /Approved product brief:/);
  assert.match(brief!, /\n {2}Task origin: not-a-harness-line/, "the target's text never starts a line");
  assert.deepEqual(rows[0], { instance: "craigoley/wreckterra", route: "product", outcome: "started", reason: "queue_drained", dispatchable: 0, open_prs: 0 });
  assert.equal(summary.stopReason, "stopped", "a supervised daemon does not take the idle exit under its own plan run");
});

test("a drained queue on an unregistered repo starts one plan-expand run", async (t) => {
  const f = fixture(t);
  const { rows } = await drain(f.root, f.wire());
  assert.equal(f.spawned.length, 1);
  const [verb, mode, brief, flag, repoRoot] = f.spawned[0]!;
  assert.deepEqual([verb, mode, flag, repoRoot], ["plan", "--mode=expand", "--repo-root", f.checkout]);
  assert.match(brief!, /Research source, to cite in every new task: https:\/\/github\.com\/craigoley\/wreckterra\/blob\/HEAD\/README\.md/);
  assert.equal(rows[0]!.route, "plan-expand");
  assert.equal(rows[0]!.outcome, "started");
});

test("a drained queue with a plan in flight starts no second operation", async (t) => {
  for (const registered of [true, false]) {
    const f = fixture(t);
    if (registered) product(f.root);
    const wired = f.wire();
    const first = await drain(f.root, wired, 3);
    assert.equal(f.spawned.length, 1);
    assert.deepEqual(first.rows.map((row) => row.outcome), ["started", "in_flight"], "one row per change, not per tick");
    // A restarted daemon holds nothing in memory: the marker and the child's ledger row still answer.
    const restarted = await drain(f.root, f.wire());
    assert.equal(f.spawned.length, 1);
    assert.deepEqual(restarted.rows.map((row) => [row.outcome, row.reason]), [["in_flight", "plan_run_live"]]);
  }
});

test("a drained queue with an unanswered steer note plans in create mode", async (t) => {
  const f = fixture(t);
  product(f.root, [steerNote("2026-11-24T16:05:00.000Z")]);
  const { rows } = await drain(f.root, f.wire());
  assert.equal(rows[0]!.outcome, "started");
  assert.equal(f.spawned[0]![1], "--mode=create");
  assert.match(f.spawned[0]![2]!, /^New operator direction to plan now/);
  assert.doesNotMatch(f.spawned[0]![2]!, /Plan the next tasks for/, "the steer is planned before any next-tasks request");
});

test("W1-T15897: a finished run re-arms only after a merged task or a steer, and then waits the idle window", async (t) => {
  const f = fixture(t);
  let nowMs = Date.parse("2026-12-09T00:00:00.000Z");
  const started: string[] = [];
  const planner = drainedQueuePlanner({
    repository, stateDir: join(f.root, "state"), checkout: f.checkout, ledgerPath: f.ledgerPath, clock: { ...fixedClock(0), now: () => nowMs, iso: () => new Date(nowMs).toISOString() },
    findProduct: () => ({ state: "unregistered" }), proposeProduct: async () => { throw new Error("not a product"); },
    gateway: {}, expand: { async productPlan(call) { started.push(call.operationId); return { outcome: "queued" }; } }, isAlive: () => false,
  });
  const more: DrainedQueue = { ...open, merged: [...open.merged, { id: "WRECK-T2", title: "Second" }] };
  assert.equal((await planner(open)).outcome, "started");
  assert.deepEqual([(await planner(open)).reason, (await planner(open)).hold], ["awaits_merged_task_or_steer", false]);
  const early = await planner(more);
  assert.deepEqual([early.reason, early.hold], ["idle_window", true], "the daemon stays up until the window passes");
  nowMs += DRAINED_QUEUE_IDLE_WINDOW_MS;
  const held = await planner({ ...more, admissionHold: () => "governor:cost" });
  assert.deepEqual([held.outcome, held.reason, held.hold], ["refused", "governor:cost", true]);
  assert.equal((await planner(more)).outcome, "started");
  assert.equal(started.length, 2);
});

test("W1-T15897: a child that is gone or has exited is no longer in flight", async (t) => {
  const f = fixture(t);
  const taskIds: string[] = [];
  const options: DrainedQueuePlannerOptions = {
    repository, stateDir: join(f.root, "state"), checkout: f.checkout, ledgerPath: f.ledgerPath,
    findProduct: () => ({ state: "unregistered" }), proposeProduct: async () => { throw new Error("not a product"); },
    gateway: {}, expand: { async productPlan(call) { taskIds.push(`product-plan:${call.operationId}`); throw new Error("hand-off rejected"); } },
  };
  assert.equal((await drainedQueuePlanner(options)(open)).outcome, "started");
  await settle();
  const row = (step: string, extra: Record<string, unknown> = {}) => appendLedger(f.ledgerPath, { run_id: "r", task_id: taskIds[0]!, step, ...extra });
  row("ratify.cli_started", { pid: process.pid });
  assert.equal((await drainedQueuePlanner(options)(open)).outcome, "in_flight", "this process id is alive");
  row("ratify.cli_exited", { code: 1 });
  assert.equal((await drainedQueuePlanner(options)(open)).reason, "awaits_merged_task_or_steer");
  const unread = join(f.root, "unlistable");
  writeFileSync(unread, "");
  const blind = await drainedQueuePlanner({ ...options, ledgerPath: join(unread, "ledger.ndjson") })(open);
  assert.deepEqual([blind.outcome, blind.reason], ["in_flight", "ledger_unreadable"]);
});

test("W1-T15897: a newer steer note skips the re-arm gate and the idle window", async (t) => {
  const f = fixture(t);
  product(f.root);
  const calls: string[] = [];
  const planner = drainedQueuePlanner({
    repository, stateDir: join(f.root, "state"), checkout: f.checkout, ledgerPath: f.ledgerPath, gateway: {}, expand: {},
    findProduct: () => {
      const found = findRegisteredProduct(f.root, [ACTOR], repository);
      assert.equal(found.state, "registered");
      return calls.length === 0 || found.state !== "registered" ? found : { ...found,
        product: { ...found.product, brief: { ...found.product.brief, decisions: [steerNote("2026-12-09T00:00:00.000Z")] } } };
    },
    proposeProduct: async (_actor, command) => {
      calls.push(command.requestId);
      return { ok: true, value: { replayed: calls.length > 1, observation: { operationId: "a".repeat(64), requestedAt: new Date().toISOString(),
        state: calls.length > 1 ? "pending" : "refused" } as never } };
    },
  });
  assert.equal((await planner(open)).outcome, "started");
  assert.deepEqual([(await planner(open)).outcome, calls.length], ["in_flight", 2], "a pending replay is not a second start");
  assert.notEqual(calls[0], calls[1]);
});

test("W1-T15897: a refused or unreadable request starts nothing and lets a supervised daemon take its idle exit", async (t) => {
  const f = fixture(t);
  product(f.root, [], null);
  const refused = await drain(f.root, { ...f.wire(), idleStarvedSupervised: true });
  assert.deepEqual([refused.rows[0]!.outcome, refused.rows[0]!.reason, refused.summary.stopReason], ["refused", "envelope_missing", "idle_starved"]);
  const planner = f.wire().drainedQueuePlan!;
  assert.equal((await planner(open)).reason, "envelope_missing");
  assert.equal((await planner(open)).reason, "envelope_missing", "a refusal is not retried inside the window");
  const anonymous = await f.wire({ operatorUserIds: () => [] }).drainedQueuePlan!(open);
  assert.equal(anonymous.reason, "product_registry_unreadable: operator_identity_missing");
  writeFileSync(join(f.root, "state", "drained-queue-plan.craigoley.wreckterra.json"), "{");
  assert.match((await planner(open)).reason, /^run_marker_unreadable: /);
  assert.equal(f.spawned.length, 0);
});

test("W1-T15897: an unreadable product record is never read as an unregistered repo", (t) => {
  const f = fixture(t);
  assert.deepEqual(findRegisteredProduct(f.root, [], repository), { state: "unregistered" });
  assert.deepEqual(findRegisteredProduct(f.root, [ACTOR], { owner: "craigoley", name: "other" }), { state: "unregistered" });
  product(f.root);
  assert.deepEqual(findRegisteredProduct(f.root, [ACTOR], { owner: "craigoley", name: "other" }), { state: "unregistered" });
  const directory = join(f.root, "state", "products", "v1");
  writeFileSync(join(directory, readdirSync(directory).find((name) => name.endsWith(".json"))!), "{", { mode: 0o600 });
  assert.equal(findRegisteredProduct(f.root, [ACTOR], repository).state, "unreadable");
  const broken = ownedFixtureDir(t, "drained-queue-broken").dir;
  mkdirSync(join(broken, "state", "products"), { recursive: true });
  writeFileSync(join(broken, "state", "products", "v1"), "");
  assert.equal(findRegisteredProduct(broken, [], repository).state, "unreadable");
});

test("W1-T15897: the brief reads a roadmap first, never follows a link, and says when there is none", (t) => {
  const dir = ownedFixtureDir(t, "drained-queue-brief").dir;
  assert.match(drainedQueueBrief(repository, dir, []), /- none yet[\s\S]*has no roadmap or README\./);
  writeFileSync(join(dir, "secret"), "host-only");
  symlinkSync(join(dir, "secret"), join(dir, "README.md"));
  assert.doesNotMatch(drainedQueueBrief(repository, dir, []), /host-only/);
  writeFileSync(join(dir, "ROADMAP.md"), "next: night mode");
  const merged = Array.from({ length: 25 }, (_, n) => ({ id: `WRECK-T${n}`, title: `task ${n}` }));
  const brief = drainedQueueBrief(repository, dir, merged);
  assert.match(brief, /ROADMAP\.md:\n {2}next: night mode/);
  assert.doesNotMatch(brief, /- WRECK-T4:/);
  assert.match(brief, /- WRECK-T5:[\s\S]*- WRECK-T24:/);
});

test("W1-T15897: only a dedicated managed target without a fixed plan is given a planner", async (t) => {
  const f = fixture(t);
  for (const over of [{ target: { ...target, isSelf: true } }, { target: { ...target, dryRun: true } }, { explicitPlan: true },
    { target: { ...target, repo: "remudero-ops" } }]) assert.deepEqual(f.wire(over), {});
  writeFileSync(join(f.engineRoot, ".remudero", "managed-repos.json"), "{");
  const { rows } = await drain(f.root, f.wire());
  assert.deepEqual([rows[0]!.instance, rows[0]!.outcome], ["craigoley/wreckterra", "refused"]);
  assert.match(String(rows[0]!.reason), /^managed_set_unreadable: /);
  assert.equal(f.spawned.length, 0);
});

test("W1-T15897: a restarted daemon does not repeat the row it last ledgered", async (t) => {
  const f = fixture(t);
  product(f.root, [], null);
  const ledger: Partial<DaemonDeps> = { log: (step, fields) => {
    if (step === "product_plan.drained_queue") appendLedger(f.ledgerPath, { run_id: "d", task_id: "DAEMON", step, ...fields });
  } };
  const rows = () => readFileSync(f.ledgerPath, "utf8").split("\n").filter((line) => line.includes('"product_plan.drained_queue"')).length;
  await drain(f.root, { ...f.wire(), ...ledger });
  assert.equal(rows(), 1);
  await drain(f.root, { ...f.wire(), ...ledger }, 3);
  assert.equal(rows(), 1, "the same refusal is not written again after a restart");
  await drain(f.root, { ...f.wire({ operatorUserIds: () => [] }), ...ledger });
  assert.equal(rows(), 2, "a different answer is written");
});

test("W1-T15897: an unknown PR board, a held fleet or a failing planner starts nothing", async (t) => {
  const f = fixture(t);
  const asked: DrainedQueue[] = [];
  const spy = async (queue: DrainedQueue) => {
    asked.push(queue);
    return { instance: "i", route: "plan-expand" as const, outcome: "refused" as const, reason: queue.admissionHold() ?? "free", hold: false };
  };
  await drain(f.root, { drainedQueuePlan: spy, confirmedOpenPrCount: () => undefined });
  await drain(f.root, { drainedQueuePlan: spy, confirmedOpenPrCount: () => 1 });
  await drain(f.root, { drainedQueuePlan: spy, isCreditIndeterminate: () => true });
  assert.equal(asked.length, 0, "an unknown or open PR board, or unknown merge credit, is not a drained queue");
  const held = await drain(f.root, { drainedQueuePlan: spy, workerAdmissionHold: () => ({ control: "PAUSE", detail: "operator" }) });
  assert.match(String(held.rows[0]!.reason), /fleet PAUSE hold: operator/);
  const free = await drain(f.root, { drainedQueuePlan: spy });
  assert.equal(free.rows[0]!.reason, "free");
  const failed = await drain(f.root, { drainedQueuePlan: async () => { throw new Error("planner broke"); } });
  assert.deepEqual(failed.rows[0], { instance: "wreckterra", outcome: "refused", reason: "planner broke", dispatchable: 0, open_prs: 0 });
});

test("W1-T15897: rmd daemon wires the planner from its own root and configured operator", async (t) => {
  const home = ownedFixtureDir(t, "drained-queue-home").dir;
  const root = join(home, "Remudero");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root,
    serve: { operatorIdentity: { issuer: "https://issuer.example.test", allowedOrigins: ["https://console.example.test"], operatorUserIds: [OPERATOR] } } }));
  const origin = join(home, "origin");
  mkdirSync(join(origin, "plan"), { recursive: true });
  writeFileSync(join(origin, "plan", "tasks.yaml"), "[]\n");
  git(origin, "init", "-q", "-b", "main");
  git(origin, "add", "plan");
  git(origin, "commit", "-q", "-m", "seed");
  mkdirSync(join(root, "repos"), { recursive: true });
  git(join(root, "repos"), "clone", "-q", origin, "wreckterra");
  product(root);
  const originalHomedir = os.homedir;
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  t.after(() => { os.homedir = originalHomedir; syncBuiltinESMExports(); });
  const reports: unknown[] = [];
  await daemonCommand(["--repo", "craigoley/wreckterra", "--max", "0"], {
    repoRoot: REPO_ROOT,
    runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
      assert.ok(deps.drainedQueuePlan);
      reports.push(await deps.drainedQueuePlan({ merged: [], admissionHold: () => "test_hold" }));
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  });
  assert.deepEqual(reports, [{ instance: "craigoley/wreckterra", route: "product", outcome: "refused", reason: "test_hold", hold: true }]);
  assert.equal(existsSync(join(root, "state", "drained-queue-plan.craigoley.wreckterra.json")), false);
});
