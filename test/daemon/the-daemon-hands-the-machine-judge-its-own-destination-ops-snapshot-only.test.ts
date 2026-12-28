import { confirmPrivateRepositories } from "#test/helpers/private-escalation-route.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
// The daemon and the live analytics cache import each other; the cache loads first (see the W1-T11769 tests).
import "#src/lib/live-analytics-snapshot-cache.js";
import { destinationOpsCatalog, GARDEN_OPS_CACHE_FLAG, type GardenBuildContext } from "#src/cli/commands/daemon.js";
import type { DaemonDeps } from "#src/lib/daemon.js";
import { GARDEN_PASS_STEP, gardenPacingPath, REGISTERED_GARDEN_NAMES, type GardenPassSpawn } from "#src/lib/garden-registry.js";
import { machineJudgeInputsAsync } from "#src/lib/machine-filing-judge.js";
import type { OpsCatalogApi, OpsCatalogShadowInput } from "#src/lib/ops-catalog-source.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim, type GhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildRegisteredGarden, daemonCommand, gardenCommand } from "#test/helpers/run-task-test.js";

// W1-T15247. The daemon hands the machine judge its own destination's cached ops snapshot, and no other.

const SLUG = "fixture-private/ops";
confirmPrivateRepositories(SLUG);
const JUDGE = "machine-judge";
const REFUSED_STEP = "machine_judge.ops_composition_refused";
const PUBLIC_PLAN = "- id: PUB-A\n  title: public A\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n";
const OPS_PLAN = "- id: OPS-T1\n  title: ops one\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n";
const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

/** The GitHub REST answers for one ops commit, keyed by request path. */
function opsCatalog(): { commit: string; routes: Map<string, unknown> } {
  const commit = sha1("commit"), tree = sha1("root"), planTree = sha1("plan");
  const blob = sha1(`blob ${Buffer.byteLength(OPS_PLAN)}\0${OPS_PLAN}`);
  const prefix = `repos/${SLUG}`;
  const entry = (path: string, sha: string, type: "tree" | "blob") => ({ path, sha, type, mode: type === "tree" ? "040000" : "100644" });
  return { commit, routes: new Map<string, unknown>([
    [prefix, { id: 42, full_name: SLUG, default_branch: "main" }],
    [`${prefix}/git/ref/heads/main`, { object: { type: "commit", sha: commit } }],
    [`${prefix}/git/commits/${commit}`, { sha: commit, tree: { sha: tree } }],
    [`${prefix}/git/trees/${tree}`, { sha: tree, truncated: false, tree: [entry("plan", planTree, "tree")] }],
    [`${prefix}/git/trees/${planTree}`, { sha: planTree, truncated: false, tree: [entry("tasks.yaml", blob, "blob")] }],
    [`${prefix}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: Buffer.byteLength(OPS_PLAN), content: Buffer.from(OPS_PLAN).toString("base64") }],
  ]) };
}

interface Fixture { root: string; stateDir: string; repoDir: string; shim: GhShim; opsCalls: () => string[]; rows: (step: string) => Array<Record<string, unknown>>; stamp: () => string }

/** A disposable instance: HOME and config, a public plan on origin/main, and a `gh` that serves `routes` only. */
function fixture(t: TestContext, routes: GhShimRoute[] = []): Fixture {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}judge-ops-view-`));
  const root = join(home, "Remudero"), stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  const { clone } = originWithClone(join(home, "clone"), { scope: t, seed: {
    "plan/tasks.yaml": PUBLIC_PLAN, "plan/policy.yaml": readFileSync(join(REPO_ROOT, "plan", "policy.yaml"), "utf8"),
  } });
  const shim = ghShim([...routes, { when: "", exit: 1, stderr: "fixture: GitHub is unavailable" }], { kind: "judge-ops-view-gh" });
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, RMD_INBOX_GARDENER_MODE: process.env.RMD_INBOX_GARDENER_MODE };
  process.env.HOME = home;
  process.env.PATH = `${shim.dir}:${saved.PATH ?? ""}`;
  process.env.RMD_INBOX_GARDENER_MODE = "off";
  const ledger = join(stateDir, "ledger.ndjson");
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const failed = existsSync(ledger) && readFileSync(ledger, "utf8").includes('"machine_judge.failed"');
    rmSync(shim.dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    assert.equal(failed, false, "no judge pass failed");
  });
  return {
    root, stateDir, repoDir: clone.dir, shim,
    opsCalls: () => shim.calls().filter((call) => call.includes(`repos/${SLUG}`)),
    rows: (step) => (existsSync(ledger) ? readFileSync(ledger, "utf8").split("\n").filter(Boolean) : [])
      .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === step),
    stamp: () => (JSON.parse(readFileSync(gardenPacingPath(stateDir, JUDGE), "utf8")) as { inputs: string }).inputs,
  };
}

/** Name the plan destination, with dispatch of its ops tasks on unless `dispatch` is false. */
function nameDestination(fx: Fixture, dispatch = true): void {
  mkdirSync(join(fx.root, "repos", "ops", ".git"), { recursive: true });
  writeFileSync(join(fx.stateDir, "plan-destination.json"),
    JSON.stringify({ repository: SLUG, kinds: ["task"], ...(dispatch ? { dispatch_ops_tasks: true } : {}) }));
}

/** The real daemon command over the fixture; `during` runs where the daemon loop would. */
async function withDaemon(fx: Fixture, during: (wired: DaemonDeps, plan: Parameters<NonNullable<DaemonDeps["readOpsTaskDispatch"]>>[0]) => Promise<void>,
  opts: { args?: string[]; api?: OpsCatalogApi; gardenPassSpawn?: GardenPassSpawn } = {}): Promise<void> {
  let reached = false;
  const code = await daemonCommand(["--allow-self-target", "--max", "0", ...(opts.args ?? [])], {
    config: { root: fx.root, claudeBin: "/bin/true" }, repoRoot: fx.repoDir,
    ...(opts.api ? { opsCatalogApi: opts.api } : {}),
    ...(opts.gardenPassSpawn ? { gardenPassSpawn: opts.gardenPassSpawn } : { gardenPassesInProcess: true }),
    githubFactory: () => ({}) as never,
    startGithubAppRefresh: () => ({ armed: false }),
    applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
    daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
    checkPause: () => undefined, checkStop: () => undefined, readRunChildMode: () => "off",
    bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
    buildSweepHook: () => async () => {}, buildSweepLightHook: () => async () => {},
    runDaemon: async (plan, wired) => {
      reached = true;
      await during(wired, plan);
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  } as Parameters<typeof daemonCommand>[1]);
  assert.equal(code, 0);
  assert.ok(reached, "positive control: the command reached its runDaemon call");
}

async function until(seen: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !seen() && waited < 30_000; waited += 20) await delay(20);
  assert.ok(seen(), what);
}

/** Start the daemon's own machine-judge off-loop, wait for one pass to satisfy `seen`, and stop it. */
async function oneJudgePass(wired: DaemonDeps, seen: () => boolean): Promise<void> {
  const garden = wired.gardens![REGISTERED_GARDEN_NAMES.indexOf(JUDGE)]!(60 * 60 * 1000);
  try { await until(seen, "the judge's pass settled"); } finally { garden.stop(); }
}

/** A garden context as the daemon builds it, for the judge arm alone. */
const context = (fx: Fixture, extra: Partial<GardenBuildContext>, logged: Array<[string, Record<string, unknown> | undefined]> = []): GardenBuildContext => ({
  config: { root: fx.root, claudeBin: "/bin/true" }, repoRoot: fx.repoDir, owner: "acme", repo: "remudero",
  log: (step, fields) => void logged.push([step, fields]), raiseDuplicate: () => "", ...extra,
});

const today = (fx: Fixture) => machineJudgeInputsAsync(fx.repoDir, fx.stateDir, "origin/main");
const okView: OpsCatalogShadowInput = { outcome: "ok", opsCommit: "commit", identityDigest: "digest" };

test("the self machine judge reads its named destination's cached ops snapshot for its plan and its pacing stamp", async (t) => {
  const catalog = opsCatalog();
  // Most specific paths first: the shim answers the first route whose text the argv contains.
  const fx = fixture(t, [...catalog.routes].sort(([a], [b]) => b.length - a.length).map(([path, body]) => ({ when: `api ${path}`, stdout: JSON.stringify(body) })));
  nameDestination(fx);

  // In-process: the daemon's own context and getter build the judge, which reads nothing of its own.
  let readsByFeed = 0;
  const api: OpsCatalogApi = async (path) => { readsByFeed++; return catalog.routes.get(path); };
  await withDaemon(fx, async (wired) => {
    await wired.pendingOpsCatalogAnswer?.()?.settled;
    await oneJudgePass(wired, () => fx.rows(GARDEN_PASS_STEP).some((row) => row.name === JUDGE));
  }, { api });
  assert.ok(readsByFeed > 0, "positive control: the daemon's feed read the catalog");
  assert.match(fx.stamp(), new RegExp(`:ops=ok:${catalog.commit}:[0-9a-f]{64}$`), "the stamp names the daemon's cached view");
  assert.deepEqual(fx.opsCalls(), [], "the judge made no catalog read of its own");
  assert.deepEqual(fx.rows(REFUSED_STEP), [], "and composed its plan over that view");

  // Production: the pass is a child. The daemon's feed keeps its accepted snapshot, and the child reads that.
  rmSync(gardenPacingPath(fx.stateDir, JUDGE), { force: true });
  writeFileSync(gardenPacingPath(fx.stateDir, JUDGE), JSON.stringify({ lastPassAt: new Date().toISOString(), lastNewAt: "2020-01-01T00:00:00Z", inputs: "" }));
  const spawned: string[][] = [];
  let view: OpsCatalogShadowInput | undefined;
  await withDaemon(fx, async (wired, plan) => {
    await wired.pendingOpsCatalogAnswer?.()?.settled;
    await oneJudgePass(wired, () => spawned.length > 0);
    const read = wired.readOpsTaskDispatch!(plan);
    view = "source" in read ? read.source : undefined;
    await wired.pendingOpsCatalogAnswer?.()?.settled;
  }, { gardenPassSpawn: async (name, args) => { if (name === JUDGE) spawned.push([...args]); return 0; } });
  assert.deepEqual(spawned, [[GARDEN_OPS_CACHE_FLAG]], "the daemon tells the child its view answers");
  assert.equal(view?.outcome, "ok");

  const before = fx.opsCalls().length;
  assert.ok(before > 0, "positive control: the daemon's feed read through gh");
  assert.equal(await gardenCommand(["run", JUDGE, ...spawned[0]!], { repoRoot: fx.repoDir }), 0);
  assert.equal(fx.opsCalls().length, before, "the child composes its plan from the kept snapshot, with no catalog read");
  assert.deepEqual(fx.rows(REFUSED_STEP), []);
  assert.equal(fx.stamp(), `${await today(fx)}:ops=ok:${view!.opsCommit}:${view!.identityDigest}`, "the child stamps the daemon's identity");
  const probe = await buildRegisteredGarden(JUDGE, context(fx, { opsCatalog: () => view }));
  assert.equal(await probe.due!(), false, "so the daemon's due probe agrees with the child and the quiet wait holds");

  // Control: without the flag the child reads the destination itself.
  assert.equal(await gardenCommand(["run", JUDGE], { repoRoot: fx.repoDir }), 0);
  assert.ok(fx.opsCalls().length > before);
});

test("a managed non-self target's machine judge is built without an ops snapshot", async (t) => {
  const fx = fixture(t);
  nameDestination(fx);
  let asked = 0;
  const getter = () => { asked++; return okView; };
  const logged: Array<[string, Record<string, unknown> | undefined]> = [];
  await (await buildRegisteredGarden(JUDGE, context(fx, { isSelf: false, opsCatalog: getter }, logged)))();
  assert.equal(asked, 0, "the daemon's view is never asked");
  assert.ok(fx.opsCalls().length > 0, "the judge reads the destination itself, as it did before");
  // Positive control: the same context as the self target takes the view and reads nothing.
  const before = fx.opsCalls().length;
  await (await buildRegisteredGarden(JUDGE, context(fx, { opsCatalog: getter }, logged)))();
  assert.ok(asked > 0);
  assert.equal(fx.opsCalls().length, before);
});

test("a destination that is off, unreadable or names another repository gives the machine judge no ops snapshot", async (t) => {
  const fx = fixture(t);
  let asked = 0;
  const feed = () => ({ repository: SLUG, current: () => { asked++; return okView; } });
  const getter = destinationOpsCatalog(fx.stateDir, feed);
  assert.equal(getter(), undefined, "off");

  for (const [destination, refusal] of [[undefined, undefined], ["{not json", "destination-unreadable"]] as const) {
    if (destination !== undefined) writeFileSync(join(fx.stateDir, "plan-destination.json"), destination);
    assert.equal(getter(), undefined);
    const logged: Array<[string, Record<string, unknown> | undefined]> = [];
    await (await buildRegisteredGarden(JUDGE, context(fx, { opsCatalog: getter }, logged)))();
    assert.deepEqual(logged.filter(([step]) => step === REFUSED_STEP).map(([, fields]) => fields?.outcome), refusal === undefined ? [] : [refusal],
      "the judge answers as it does with no view");
    assert.equal(fx.stamp(), await today(fx));
  }

  nameDestination(fx);
  assert.equal(destinationOpsCatalog(fx.stateDir, () => ({ repository: "fixture-private/elsewhere", current: () => okView }))(), undefined);
  assert.equal(asked, 0, "no view is read for a destination that does not match");
  assert.equal(getter(), okView, "positive control: the matching repository is served");

  // The daemon over a feed of another repository tells the child nothing.
  nameDestination(fx, false);
  const catalog = opsCatalog();
  const elsewhere = "fixture-private/elsewhere";
  const api: OpsCatalogApi = async (path) => {
    const body = catalog.routes.get(path.replace(elsewhere, SLUG));
    return path === `repos/${elsewhere}` ? { ...(body as object), full_name: elsewhere } : body;
  };
  const spawned: string[][] = [];
  await withDaemon(fx, async (wired) => {
    await delay(200);
    await oneJudgePass(wired, () => spawned.length > 0);
  }, { args: ["--shadow-ops-catalog", elsewhere], api, gardenPassSpawn: async (name, args) => { if (name === JUDGE) spawned.push([...args]); return 0; } });
  assert.deepEqual(spawned, [[]]);
});

test("a cold ops feed does not hold the machine judge pass and the getter starts no read", async (t) => {
  const fx = fixture(t);
  nameDestination(fx);
  let reads = 0;
  const hung: OpsCatalogApi = () => { reads++; return new Promise<never>(() => {}); };
  await withDaemon(fx, async (wired) => {
    await delay(50);
    assert.equal(reads, 1, "positive control: the daemon's own refresh is in flight");
    await oneJudgePass(wired, () => fx.rows(GARDEN_PASS_STEP).some((row) => row.name === JUDGE));
    assert.equal(reads, 1, "asking the view started no refresh");
  }, { api: hung });
  assert.deepEqual(fx.opsCalls(), [], "nor a read by the judge");
  assert.deepEqual(fx.rows(REFUSED_STEP).map((row) => row.outcome), ["absent"], "the pass proceeded on the public plan");
  assert.equal(fx.stamp(), await today(fx));
});

test("a managed non-self target's machine judge carries no ops getter and today's pacing stamp", async (t) => {
  const fx = fixture(t);
  nameDestination(fx);
  let asked = 0;
  const pass = await buildRegisteredGarden(JUDGE, context(fx, { isSelf: false, opsCatalog: () => { asked++; return okView; } }));
  await pass();
  assert.equal(fx.stamp(), await today(fx), "the stamp has no ops segment");
  await pass.due!();
  assert.equal(asked, 0);
  // Positive control: the self target over the same getter does stamp the view.
  await (await buildRegisteredGarden(JUDGE, context(fx, { opsCatalog: () => { asked++; return okView; } })))();
  assert.ok(asked > 0);
  assert.equal(fx.stamp(), `${await today(fx)}:ops=ok:commit:digest`);
});
