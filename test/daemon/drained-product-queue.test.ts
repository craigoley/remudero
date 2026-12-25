import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { daemonDrainedQueueDeps } from "#src/cli/commands/daemon.js";
import { fixedClock } from "#src/lib/clock.js";
import { PARK_MIN_WAIT_MS, runDaemon, type DaemonDeps, type DaemonOpts } from "#src/lib/daemon.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ratifyCliGateway } from "#src/lib/panel-graph.js";
import { loadPlan } from "#src/lib/plan.js";
import { ProductIntentStore } from "#src/lib/product-intent-store.js";
import {
  DRAINED_QUEUE_BRIEF_LIMITS, DRAINED_QUEUE_FAILED_RETRY_MS, DRAINED_QUEUE_IDLE_WINDOW_MS, PRODUCT_STEER_REFERENCE_PREFIX, drainedQueueBrief, drainedQueuePlanner, findRegisteredProduct,
  planExpandSpawn, readPlanDirection, type DrainedQueue, type DrainedQueuePlannerOptions,
} from "#src/lib/product-plan-operation.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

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

/** Merges files into `origin/main` as a fetch would show them: the checkout itself stays where it was. */
function mergeUpstream(checkout: string, files: Record<string, string | { linkTo: string }>) {
  if (!existsSync(join(checkout, ".git"))) { git(checkout, "init", "-q", "-b", "main"); git(checkout, "commit", "-q", "--allow-empty", "-m", "seed"); }
  const was = git(checkout, "rev-parse", "HEAD");
  if (git(checkout, "for-each-ref", "refs/remotes/origin/main") !== "") git(checkout, "reset", "-q", "--hard", "origin/main");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(checkout, path, ".."), { recursive: true });
    rmSync(join(checkout, path), { force: true });
    if (typeof content === "string") writeFileSync(join(checkout, path), content);
    else symlinkSync(content.linkTo, join(checkout, path));
  }
  git(checkout, "add", "-A");
  git(checkout, "commit", "-q", "-m", "merge");
  git(checkout, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(checkout, "reset", "-q", "--hard", was);
}
const briefOf = async (checkout: string, merged: DrainedQueue["merged"] = []) =>
  drainedQueueBrief(repository, await readPlanDirection(checkout), merged);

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
  git(checkout, "update-ref", "refs/remotes/origin/main", head);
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
    target, explicitPlan: false, engineRoot, root, checkout, ledgerPath, operatorUserIds: () => [OPERATOR], plays: { readJson: async () => ({ artifacts: [] }) },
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
async function drain(root: string, extra: Partial<DaemonDeps>, ticks = 1, opts: DaemonOpts = {}) {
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
  }, opts);
  return { summary, rows };
}

/** The hand-off's own row for a plan child that ended. */
const exited = (ledgerPath: string, operationId: string, code: number) =>
  appendLedger(ledgerPath, { run_id: "r", task_id: `product-plan:${operationId}`, step: "ratify.cli_exited", code });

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
    gateway: {}, expand: { async productPlan(call) { started.push(call.operationId); exited(f.ledgerPath, call.operationId, 0); return { outcome: "queued" }; } },
  });
  const more: DrainedQueue = { ...open, merged: [...open.merged, { id: "WRECK-T2", title: "Second" }] };
  assert.equal((await planner(open)).outcome, "started");
  assert.deepEqual([(await planner(open)).reason, (await planner(open)).hold], ["awaits_merged_task_or_steer", false]);
  const early = await planner(more);
  assert.deepEqual([early.reason, early.hold, early.dueAtMs], ["idle_window", true, nowMs + DRAINED_QUEUE_IDLE_WINDOW_MS], "only the clock holds it");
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
  row("ratify.cli_exited", { code: 0 });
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

test("W1-T15897: the brief reads a roadmap first, never follows a link, and says when there is none", async (t) => {
  const dir = ownedFixtureDir(t, "drained-queue-brief").dir;
  const secret = join(ownedFixtureDir(t, "drained-queue-secret").dir, "secret");
  writeFileSync(secret, "host-only");
  mergeUpstream(dir, { "README.md": { linkTo: secret } });
  assert.match(await briefOf(dir), /- none yet[\s\S]*has no roadmap or README\./);
  assert.doesNotMatch(await briefOf(dir), /host-only/);
  mergeUpstream(dir, { "ROADMAP.md": "next: night mode" });
  const merged = Array.from({ length: 25 }, (_, n) => ({ id: `WRECK-T${n}`, title: `task ${n}` }));
  const brief = await briefOf(dir, merged);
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

test("W1-T18036: a daemon parks for a plan run that only the clock holds, and stays up for a live one", async (t) => {
  const f = fixture(t);
  const nowMs = hostIndependentDaemonDeps().now().getTime();
  const report = { instance: "i", route: "plan-expand" as const, outcome: "refused" as const, reason: "idle_window", hold: true };
  const park = async (dueAtMs?: number) => {
    const wakes: Array<number | undefined> = [];
    const { summary } = await drain(f.root, { idleStarvedSupervised: true, recordIdleBoundary: (_since, wakeAtMs) => { wakes.push(wakeAtMs); },
      drainedQueuePlan: async () => ({ ...report, ...(dueAtMs !== undefined ? { dueAtMs } : {}) }) }, 3);
    return [summary.stopReason, wakes];
  };
  assert.deepEqual(await park(), ["stopped", []]);
  assert.deepEqual(await park(nowMs + PARK_MIN_WAIT_MS / 2), ["stopped", []], "a boot costs more than so short a wait");
  assert.deepEqual(await park(nowMs + 2 * PARK_MIN_WAIT_MS), ["idle_starved", [nowMs + 2 * PARK_MIN_WAIT_MS]]);
});

test("W1-T15897: an unknown PR board, a held fleet or a failing planner starts nothing", async (t) => {
  const f = fixture(t);
  const asked: DrainedQueue[] = [];
  const spy = async (queue: DrainedQueue) => {
    asked.push(queue);
    return { instance: "i", route: "plan-expand" as const, outcome: "refused" as const, reason: queue.admissionHold() ?? "free", hold: false };
  };
  await drain(f.root, { drainedQueuePlan: spy, confirmedOpenPrCount: () => undefined });
  await drain(f.root, { drainedQueuePlan: spy, isCreditIndeterminate: () => true });
  assert.equal(asked.length, 0, "an unknown PR board, or unknown merge credit, is not a drained queue");
  const held = await drain(f.root, { drainedQueuePlan: spy, workerAdmissionHold: () => ({ control: "PAUSE", detail: "operator" }) });
  assert.match(String(held.rows[0]!.reason), /fleet PAUSE hold: operator/);
  const free = await drain(f.root, { drainedQueuePlan: spy });
  assert.equal(free.rows[0]!.reason, "free");
  const failed = await drain(f.root, { drainedQueuePlan: async () => { throw new Error("planner broke"); } });
  assert.deepEqual(failed.rows[0], { instance: "wreckterra", outcome: "refused", reason: "planner broke", dispatchable: 0, open_prs: 0 });
});

test("W1-T15897: the daemon wiring plans from its own root and configured operator", async (t) => {
  const f = fixture(t);
  product(f.root);
  const planner = f.wire().drainedQueuePlan;
  assert.ok(planner);
  const report = await planner({ merged: [], admissionHold: () => "test_hold" });
  assert.deepEqual(report, { instance: "craigoley/wreckterra", route: "product", outcome: "refused", reason: "test_hold", hold: true });
  assert.equal(existsSync(join(f.root, "state", "drained-queue-plan.craigoley.wreckterra.json")), false);
  assert.equal(f.spawned.length, 0);
});

test("W1-T17979: a product plans its next tasks while its pull requests are still open", async (t) => {
  const f = fixture(t);
  const open = { confirmedOpenPrCount: () => 2, openPrTitles: () => ["#127 plan: a world drive", "#130 feat: a live check"] };
  const { rows } = await drain(f.root, { ...f.wire(), ...open });
  assert.equal(f.spawned.length, 1, "a pull request that waits does not stop the next plan");
  assert.match(f.spawned[0]![2]!, /Open pull requests, already in progress\. Do not repeat this work[^\n]*\n- #127 plan: a world drive\n- #130 feat: a live check/);
  assert.deepEqual([rows[0]!.outcome, rows[0]!.dispatchable, rows[0]!.open_prs], ["started", 0, 2]);
});

test("W1-T17979 invariant: a product with a task left to start plans nothing", async (t) => {
  const f = fixture(t);
  const asked: DrainedQueue[] = [];
  const spy = async (queue: DrainedQueue) => { asked.push(queue); return { instance: "i", outcome: "refused" as const, reason: "asked", hold: false }; };
  const waiting = { drainedQueuePlan: spy, refreshMerged: () => () => false, confirmedOpenPrCount: () => 1 };
  await drain(f.root, { ...waiting, workerAdmissionHold: () => ({ control: "PAUSE", detail: "operator" }) });
  assert.equal(asked.length, 0, "the task that waits for a place is the next work");
  await drain(f.root, { ...waiting, isOpenPr: () => 9 });
  assert.equal(asked.length, 1, "a task whose pull request is open is no longer waiting to start");
});

test("W1-T17979: open pull requests that already hold builds back hold the plan too", async (t) => {
  const f = fixture(t);
  const holds: Array<string | undefined> = [];
  const spy = async (queue: DrainedQueue) => { holds.push(queue.admissionHold()); return { instance: "i", outcome: "refused" as const, reason: "asked", hold: false }; };
  for (const count of [10, 11]) {
    await drain(f.root, { drainedQueuePlan: spy, confirmedOpenPrCount: () => count, boardOpenPrCount: () => count }, 1,
      { buildBackoff: { startOpenPrs: 10, stopOpenPrs: 50, curveExponent: 1 } });
  }
  assert.deepEqual(holds, [undefined, "open_prs_hold_builds"]);
});

test("W1-T17979: a plan run that failed is tried again after the window, then once a day", async (t) => {
  const f = fixture(t);
  let nowMs = Date.parse("2026-12-09T00:00:00.000Z");
  let code = 1;
  let started = 0;
  const planner = () => drainedQueuePlanner({
    repository, stateDir: join(f.root, "state"), checkout: f.checkout, ledgerPath: f.ledgerPath, clock: { ...fixedClock(0), now: () => nowMs, iso: () => new Date(nowMs).toISOString() },
    findProduct: () => ({ state: "unregistered" }), proposeProduct: async () => { throw new Error("not a product"); },
    gateway: {}, expand: { async productPlan(call) { started++; exited(f.ledgerPath, call.operationId, code); return { outcome: "queued" }; } },
  });
  const ask = async () => { const { outcome, reason, hold } = await planner()(open); return [outcome, reason, hold]; };
  assert.deepEqual(await ask(), ["started", "queue_drained", true]);
  assert.deepEqual(await ask(), ["refused", "idle_window", true]);
  nowMs += DRAINED_QUEUE_IDLE_WINDOW_MS;
  assert.deepEqual(await ask(), ["started", "queue_drained", true], "nothing merged, but the first run gave no answer");
  nowMs += DRAINED_QUEUE_IDLE_WINDOW_MS;
  assert.deepEqual(await ask(), ["refused", "plan_run_failed_again", false], "an idle daemon may park until the daily retry");
  nowMs += DRAINED_QUEUE_FAILED_RETRY_MS;
  code = 0;
  assert.deepEqual(await ask(), ["started", "queue_drained", true]);
  nowMs += DRAINED_QUEUE_FAILED_RETRY_MS;
  assert.deepEqual(await ask(), ["refused", "awaits_merged_task_or_steer", false], "an answer, even an empty one, is not asked for again");
  assert.equal(started, 3);
});

/** A planner over a child that opens whatever rows `rows` returns and then exits with `code`, on a clock the test moves. */
function planRunFixture(t: TestContext, rows: (startedMs: number) => Array<Record<string, unknown>>, code: () => number | null) {
  const f = fixture(t);
  const clock = { nowMs: Date.parse("2026-12-09T00:00:00.000Z"), started: 0 };
  const planner = () => drainedQueuePlanner({
    repository, stateDir: join(f.root, "state"), checkout: f.checkout, ledgerPath: f.ledgerPath,
    clock: { ...fixedClock(0), now: () => clock.nowMs, iso: () => new Date(clock.nowMs).toISOString() },
    findProduct: () => ({ state: "unregistered" }), proposeProduct: async () => { throw new Error("not a product"); },
    gateway: {}, expand: { async productPlan(call) {
      clock.started++;
      for (const row of rows(clock.nowMs)) appendLedger(f.ledgerPath, { run_id: "PLAN-create-1", task_id: "PLAN-create", step: "pr.opened", ...row });
      appendLedger(f.ledgerPath, { run_id: "r", task_id: `product-plan:${call.operationId}`, step: "ratify.cli_exited", code: code(),
        ts: new Date(clock.nowMs + 60_000).toISOString() });
      return { outcome: "queued" };
    } },
  });
  const ask = async (queue: DrainedQueue = open) => { const { outcome, reason } = await planner()(queue); return `${outcome} ${reason}`; };
  return { clock, ask };
}

/** The row `rmd plan` writes once its plan pull request is open, `offsetMs` after the run was handed off. */
const planOpened = (startedMs: number, offsetMs = 30_000): Record<string, unknown> => ({ lane: "plan", plan_only: true,
  pr_url: "https://github.com/craigoley/wreckterra/pull/7", ts: new Date(startedMs + offsetMs).toISOString() });

test("W1-T18380: a run that opened its plan pull request is answered, whatever its exit code", async (t) => {
  for (const code of [1, 2, null]) {
    const { clock, ask } = planRunFixture(t, (startedMs) => [planOpened(startedMs)], () => code);
    assert.equal(await ask(), "started queue_drained");
    clock.nowMs += DRAINED_QUEUE_IDLE_WINDOW_MS;
    assert.equal(await ask(), "refused awaits_merged_task_or_steer", `exit code ${code}`);
    assert.equal(clock.started, 1);
    assert.equal(await ask({ ...open, merged: [...open.merged, { id: "WRECK-T2", title: "Second" }] }), "started queue_drained");
  }
});

test("W1-T18380 invariant: a failed run without a plan pull request is still tried again", async (t) => {
  const others: Array<[string, (startedMs: number) => Array<Record<string, unknown>>]> = [
    ["no pull request", () => []],
    ["another lane's plan-only pull request", (startedMs) => [{ ...planOpened(startedMs), lane: "triage" }]],
    ["a pull request that is not plan-only", (startedMs) => [{ ...planOpened(startedMs), plan_only: false }]],
    ["an earlier run's plan pull request", (startedMs) => [planOpened(startedMs, -1)]],
    ["a plan pull request opened after the exit", (startedMs) => [planOpened(startedMs, 60_001)]],
  ];
  for (const [name, rows] of others) {
    const { clock, ask } = planRunFixture(t, rows, () => 1);
    assert.equal(await ask(), "started queue_drained");
    clock.nowMs += DRAINED_QUEUE_IDLE_WINDOW_MS;
    assert.equal(await ask(), "started queue_drained", name);
    assert.equal(clock.started, 2);
  }
});

test("W1-T17980: the brief is led by a product's roadmap and by what its users notice", async (t) => {
  for (const path of ["ROADMAP.md", "docs/ROADMAP.md", "plan/roadmap.md"]) {
    const dir = ownedFixtureDir(t, "roadmap-brief").dir;
    mergeUpstream(dir, { "README.md": "what exists", [path]: "1. night mode" });
    const brief = await briefOf(dir);
    assert.ok(brief.includes(`blob/HEAD/${path}`) && brief.includes(`${path}:\n  1. night mode`), brief);
    assert.doesNotMatch(brief, /what exists/);
    assert.match(brief, /earliest roadmap goal that still has work left/);
    assert.match(brief, /something a user can see, do or rely on/);
    assert.match(brief, /docs or cleanup edit inside the task that makes it necessary, never in a task of its own/);
    assert.match(brief, /answer CLEAR/);
  }
});

test("W1-T17980: a changed roadmap asks for a new plan without waiting for a merged task", async (t) => {
  const f = fixture(t);
  const briefs: string[] = [];
  let nowMs = Date.parse("2026-12-09T00:00:00.000Z");
  const planner = drainedQueuePlanner({
    repository, stateDir: join(f.root, "state"), checkout: f.checkout, ledgerPath: f.ledgerPath, clock: { ...fixedClock(0), now: () => nowMs, iso: () => new Date(nowMs).toISOString() },
    findProduct: () => ({ state: "unregistered" }), proposeProduct: async () => { throw new Error("not a product"); },
    gateway: {}, expand: { async productPlan(call) { briefs.push(call.brief); exited(f.ledgerPath, call.operationId, 0); return { outcome: "queued" }; } },
  });
  const ask = async () => { nowMs += DRAINED_QUEUE_IDLE_WINDOW_MS; const { outcome, reason } = await planner(open); return `${outcome} ${reason}`; };
  assert.equal(await ask(), "started queue_drained");
  assert.equal(await ask(), "refused awaits_merged_task_or_steer");
  mergeUpstream(f.checkout, { "README.md": "a README is not a direction" });
  assert.equal(await ask(), "refused awaits_merged_task_or_steer");
  const long = "x".repeat(DRAINED_QUEUE_BRIEF_LIMITS.excerptBytes);
  for (const [path, text] of [["plan/roadmap.md", "1. night mode"], ["docs/ROADMAP.md", "1. fog lights"], ["ROADMAP.md", "1. wet roads"],
    ["ROADMAP.md", "1. rain"], ["ROADMAP.md", `${long} 1. rain`], ["ROADMAP.md", `${long} 2. snow`]] as const) {
    mergeUpstream(f.checkout, { [path]: text });
    assert.equal(existsSync(join(f.checkout, path)), false, "the running daemon's checkout has not moved");
    assert.equal(await ask(), "started queue_drained", `${path} changed`);
    assert.ok(briefs.at(-1)!.includes(`${path}:\n  ${text.slice(0, 13)}`), "the run is given the roadmap that merged");
    assert.equal(await ask(), "refused awaits_merged_task_or_steer", "the same roadmap is asked about once");
  }
});

test("W1-T17980 invariant: a linked roadmap is never read into the brief", async (t) => {
  const dir = ownedFixtureDir(t, "roadmap-link").dir;
  const secret = ownedFixtureDir(t, "roadmap-secret").dir;
  for (const name of ["secret", "ROADMAP.md"]) writeFileSync(join(secret, name), "host-only");
  mergeUpstream(dir, { "plan/roadmap.md": { linkTo: join(secret, "secret") }, docs: { linkTo: secret }, "README.md": "what exists" });
  const brief = await briefOf(dir);
  assert.doesNotMatch(brief, /host-only/);
  assert.match(brief, /README\.md:\n {2}what exists/);
});
