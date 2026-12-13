/**
 * W1-T16797: the gardener overseer reads a gardener's filing PR in the repository its URL names, and finds a ci-friction
 * remedy whose record lives only in the plan destination's catalog.
 *
 * Since new tasks are filed in the plan destination, most gardener filing PRs are destination PRs. The overseer's
 * production `prInfo` took only the number from the URL and read it in the core repository (a 404, or an unrelated core
 * PR), and its remedy lookup read the core catalog alone, so no destination-filed remedy was ever measured for effect.
 *
 * The fixtures are production-shaped: a host root with `state/plan-destination.json` written as the host writes it, the
 * destination checkout at `<config.root>/repos/<name>` cloned from its own origin, a core checkout whose origin/main
 * carries the build's `Remudero-Task:` trailer commit, ledger rows shaped as `pr.opened` / `fix.dispatch` /
 * `ci-friction.scorecard` are written, and GitHub REST pull and files payloads.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { productionGardenerOverseerPorts, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { gardenEffectsPath, readGardenEffects } from "#src/lib/gardener.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CORE = { owner: "o", repo: "r" };
/** The destination's name; the overseer's rows must never carry its checkout path. */
const DEST_NAME = "r-ops";
const HOST_FILE = { repository: `o/${DEST_NAME}`, kinds: ["decision", "feedback", "task"] };
const OPS_URL = `https://github.com/o/${DEST_NAME}/pull/3638`;
const CORE_URL = "https://github.com/o/r/pull/7";

/** A ci-friction remedy shard, as the gardener files one. */
function shard(id: string, origin: string, status = "queued"): string {
  return `- id: ${id}\n  title: "fixture remedy"\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: low\n` +
    `  status: ${status}\n  attempts: 0\n  origin: "${origin}"\n  files:\n    - src/lib/owner.ts\n` +
    `  acceptance:\n    - claim: "c"\n      proof: "unit test: t"\n`;
}

function commitShards(repo: GitRepo, shards: Record<string, string>, message: string): void {
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  for (const [name, text] of Object.entries(shards)) writeFileSync(join(repo.dir, "plan", "tasks.d", name), text);
  repo.git("add", "plan");
  repo.git("commit", "-qm", message);
}

interface Host {
  root: string;
  stateDir: string;
  core: GitRepo;
  opsCheckout: string;
  /** The committer time of the core commit carrying `buildTrailer`, when one was made. */
  builtAt?: number;
}

/**
 * A host: a core checkout (its origin/main holds `publicShards` and, when `buildTrailer` is given, a build commit with
 * that trailer), a state directory, the host file, and (unless `clone: false`) the destination checkout of `opsShards`.
 */
function host(t: TestContext, opts: { publicShards?: Record<string, string>; buildTrailer?: string; opsShards?: Record<string, string>;
  clone?: boolean; hostFile?: unknown; coreIsGit?: boolean }): Host {
  const root = ownedFixtureDir(t, "overseer-host-root").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const core = gitRepo({ scope: t, kind: "overseer-core" });
  if (opts.publicShards) commitShards(core, opts.publicShards, "chore(plan): public remedies");
  let builtAt: number | undefined;
  if (opts.buildTrailer) {
    mkdirSync(join(core.dir, "src", "lib"), { recursive: true });
    writeFileSync(join(core.dir, "src", "lib", "owner.ts"), "export const fixed = true;\n");
    core.git("add", "src");
    core.git("commit", "-qm", `fix: the remedy (#22001)\n\n* the build\n\nRemudero-Task: ${opts.buildTrailer}`);
    builtAt = Date.parse(core.git("log", "-1", "--format=%cI").trim());
  }
  core.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const opsCheckout = join(root, "repos", DEST_NAME);
  if (opts.opsShards && opts.clone !== false) {
    const opsOrigin = gitRepo({ scope: t, kind: "overseer-ops-origin" });
    // An ops filing commit carries its task's trailer (hand filings on ops main do): it files the task, it builds nothing.
    commitShards(opsOrigin, opts.opsShards, `chore(plan): file ops remedies\n\nRemudero-Task: ${Object.keys(opts.opsShards)[0]!.split("-").slice(0, 2).join("-")}`);
    mkdirSync(join(root, "repos"), { recursive: true });
    opsOrigin.git("clone", "--quiet", opsOrigin.dir, opsCheckout);
  }
  if (opts.hostFile !== undefined) {
    writeFileSync(join(stateDir, "plan-destination.json"), typeof opts.hostFile === "string" ? opts.hostFile : JSON.stringify(opts.hostFile));
  }
  return { root, stateDir, core, opsCheckout, ...(builtAt !== undefined ? { builtAt } : {}) };
}

/**
 * The ledger rotation the ci-friction rounds are read from: `count` fix rounds each side of `mergedAtMs`, every other one
 * a `check:test` round and the rest `check:lint`, so each cause's share is the same before and after (a debit).
 */
function writeRounds(stateDir: string, mergedAtMs: number, count = 10): void {
  const rows: Array<Record<string, unknown>> = [];
  const side = (fromMs: number, base: number) => {
    for (let i = 0; i < count; i++) {
      const runId = `run-W1-T${base + i}-${fromMs + i}`;
      const prUrl = `https://github.com/o/r/pull/${base + i}`;
      const at = fromMs + i * 4 * HOUR;
      const head = (base + i).toString(16).padStart(40, "0");
      rows.push({ ts: new Date(at).toISOString(), step: "pr.opened", run_id: runId, pr_url: prUrl, head_sha: head });
      rows.push({ ts: new Date(at + 20 * 60_000).toISOString(), step: "fix.dispatch", run_id: runId, repair_pr_url: prUrl, round: 1,
        mode: i % 2 === 0 ? "test" : "lint", head_sha: head, elapsed_ms: 15 * 60_000 });
    }
  };
  side(mergedAtMs - 3 * DAY, 9000);
  side(mergedAtMs + HOUR, 9500);
  writeFileSync(join(stateDir, "ledger.2026-12-01T00-00-00-000Z.ndjson"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

/** The ci-friction gardener's scorecard row for a filing PR, as `runGarden` writes it. */
function scorecard(prUrl: string, untracked: string, atMs: number): Record<string, unknown> {
  return { ts: new Date(atMs).toISOString(), step: "ci-friction.scorecard", causes: 2, total_minutes: 300, untracked, acting: ["draft"], actions: 1,
    pr_url: prUrl, awaiting: null };
}

/** A GitHub REST fake that records every path it is asked for. */
function restFake(merged: Record<string, { mergedAt: string; files: string[] }>, open: string[] = [], closed: string[] = []) {
  const calls: string[] = [];
  const fetch = (args: string[]): unknown => {
    const path = args[1]!;
    calls.push(path);
    for (const [pulls, pr] of Object.entries(merged)) {
      if (path === pulls) return { number: Number(pulls.split("/").pop()), state: "closed", merged: true, title: "chore(plan): file a ci-friction remedy", merged_at: pr.mergedAt };
      if (path === `${pulls}/files?per_page=100`) return pr.files.map((filename) => ({ filename, status: "added" }));
    }
    if (open.includes(path)) return { state: "open", merged: false, title: "open one", merged_at: null };
    for (const pulls of closed) {
      if (path === pulls) return { state: "closed", merged: false, title: "closed one", merged_at: null };
      if (path === `${pulls}/files?per_page=100`) return [];
    }
    throw new Error(`gh api ${path}: Not Found (HTTP 404)`);
  };
  return { calls, fetch };
}

type Logged = Array<{ step: string; extra?: Record<string, unknown> }>;

test("W1-T16797 criterion 1: a PR URL naming the plan destination is read in the plan destination, never in the core repository", (t) => {
  const h = host(t, { hostFile: HOST_FILE });
  const rest = restFake({ [`repos/o/${DEST_NAME}/pulls/3638`]: { mergedAt: "2026-12-10T01:00:00Z", files: ["plan/tasks.d/W1-T9101-remedy.yaml"] } });
  const logs: Logged = [];
  const ports = productionGardenerOverseerPorts({ stateDir: h.stateDir, repoRoot: h.core.dir, ...CORE, fetch: rest.fetch, log: (step, extra) => logs.push({ step, extra }) });
  assert.deepEqual(ports.prInfo?.(OPS_URL), { state: "merged", title: "chore(plan): file a ci-friction remedy", paths: ["plan/tasks.d/W1-T9101-remedy.yaml"], mergedAt: "2026-12-10T01:00:00Z" });
  assert.deepEqual(rest.calls, [`repos/o/${DEST_NAME}/pulls/3638`, `repos/o/${DEST_NAME}/pulls/3638/files?per_page=100`]);
  assert.equal(rest.calls.some((c) => c.startsWith("repos/o/r/")), false, "the core repository is never asked for a destination PR's number");
  assert.equal(logs.filter((l) => l.step === "gardener_overseer.pr_unreadable").length, 0);
});

test("W1-T16797 criterion 2: a PR URL naming any other repository is unreadable with no fetch, under a row naming the rule", (t) => {
  const named = host(t, { hostFile: HOST_FILE });
  const rest = restFake({ "repos/o/r/pulls/3638": { mergedAt: "2026-12-10T01:00:00Z", files: ["unrelated.ts"] } });
  const logs: Logged = [];
  const ports = productionGardenerOverseerPorts({ stateDir: named.stateDir, repoRoot: named.core.dir, ...CORE, fetch: rest.fetch, log: (step, extra) => logs.push({ step, extra }) });
  // A foreign owner, a foreign name under the core owner, and a foreign owner under the destination's name.
  for (const url of ["https://github.com/elsewhere/r/pull/3638", "https://github.com/o/unrelated/pull/3638", `https://github.com/elsewhere/${DEST_NAME}/pull/3638`]) {
    assert.equal(ports.prInfo?.(url), undefined, url);
  }
  assert.deepEqual(rest.calls, [], "a foreign repository's PR is never fetched");
  const unreadable = logs.filter((l) => l.step === "gardener_overseer.pr_unreadable");
  assert.equal(unreadable.length, 3);
  for (const row of unreadable) assert.match(String(row.extra?.reason), /neither this instance's repository nor its plan destination/);
  assert.deepEqual(unreadable.map((r) => r.extra?.pr_url), ["https://github.com/elsewhere/r/pull/3638", "https://github.com/o/unrelated/pull/3638", `https://github.com/elsewhere/${DEST_NAME}/pull/3638`]);

  // With no plan destination on this host, the destination's URL is a foreign repository too: never read in core.
  const off = host(t, {});
  const offRest = restFake({ "repos/o/r/pulls/3638": { mergedAt: "2026-12-10T01:00:00Z", files: ["unrelated.ts"] } });
  const offLogs: Logged = [];
  const offPorts = productionGardenerOverseerPorts({ stateDir: off.stateDir, repoRoot: off.core.dir, ...CORE, fetch: offRest.fetch, log: (step, extra) => offLogs.push({ step, extra }) });
  assert.equal(offPorts.prInfo?.(OPS_URL), undefined);
  assert.deepEqual(offRest.calls, []);
  assert.match(String(offLogs.find((l) => l.step === "gardener_overseer.pr_unreadable")?.extra?.reason), /neither this instance's repository nor its plan destination/);
});

test("W1-T16797 criterion 3: a remedy filed only in the destination catalog is found, dated by its core build, and keyed effect:v3", (t) => {
  const h = host(t, { hostFile: HOST_FILE, buildTrailer: "W1-T9101", opsShards: { "W1-T9101-remedy.yaml": shard("W1-T9101", "ci-friction:check:test", "merged") } });
  const builtAt = h.builtAt!;
  writeRounds(h.stateDir, builtAt);
  const now = builtAt + 4 * DAY;
  const filedAt = builtAt - 2 * DAY;
  const rest = restFake({ [`repos/o/${DEST_NAME}/pulls/3638`]: { mergedAt: new Date(filedAt + HOUR).toISOString(), files: ["plan/tasks.d/W1-T9101-remedy.yaml"] } });
  const logs: Logged = [];
  const ports = productionGardenerOverseerPorts({ stateDir: h.stateDir, repoRoot: h.core.dir, ...CORE, fetch: rest.fetch, clock: fixedClock(now),
    log: (step, extra) => logs.push({ step, extra }) });
  const rows = [scorecard(OPS_URL, "check:test", filedAt)];

  // The production effect reading, on the production remedy lookup.
  const tracked = { gardener: "ci-friction", actionClass: "draft", url: OPS_URL, openedAt: new Date(filedAt).toISOString(), mergedAt: new Date(filedAt + HOUR).toISOString() };
  const reading = ports.effectReading?.(tracked, rows);
  assert.equal(reading?.taskId, "W1-T9101", "the destination's remedy is the one judged");
  assert.equal(reading?.verdict, "debit");
  assert.match(reading?.reason ?? "", /^W1-T9101: did not fall: share of fix rounds 50\.0% \(5\/10\) before, 50\.0% \(5\/10\) after/);
  assert.equal(logs.filter((l) => l.step.endsWith("_unreadable")).length, 0, JSON.stringify(logs));

  // The whole pass: the scorecard names the PR, prInfo reads it in the destination, and the verdict is keyed by the remedy.
  runGardenerOverseer({ ...ports, readRows: () => rows });
  assert.deepEqual(readGardenEffects(gardenEffectsPath(h.stateDir, "ci-friction")).map((v) => v.id), ["effect:v3:W1-T9101"]);
  const verdict = logs.find((l) => l.step === "gardener_overseer.effect_verdict");
  assert.equal(verdict?.extra?.task_id, "W1-T9101");
  assert.equal(verdict?.extra?.pr_url, OPS_URL);

  // The date is the core build's: with no build commit on core main, the same destination remedy (status merged, its
  // filing commit carrying the trailer) stays unmeasured.
  const unbuilt = host(t, { hostFile: HOST_FILE, opsShards: { "W1-T9101-remedy.yaml": shard("W1-T9101", "ci-friction:check:test", "merged") } });
  writeRounds(unbuilt.stateDir, builtAt);
  const unbuiltPorts = productionGardenerOverseerPorts({ stateDir: unbuilt.stateDir, repoRoot: unbuilt.core.dir, ...CORE, fetch: rest.fetch, clock: fixedClock(now), log: () => {} });
  assert.equal(unbuiltPorts.effectReading?.(tracked, rows), undefined, "a destination filing or status flip never dates the build");
});

test("W1-T16797 criterion 4: core reads are unchanged, and an unreadable destination leaves only its own remedies unmeasured", (t) => {
  // A core PR URL: the same two endpoints, the same PrState mapping, with a destination named on this host.
  const named = host(t, { hostFile: HOST_FILE });
  const rest = restFake({ "repos/o/r/pulls/7": { mergedAt: "2026-12-10T01:00:00Z", files: ["plan/tasks.d/W1-T9201.yaml"] } }, ["repos/o/r/pulls/8"], ["repos/o/r/pulls/9"]);
  const logs: Logged = [];
  const ports = productionGardenerOverseerPorts({ stateDir: named.stateDir, repoRoot: named.core.dir, ...CORE, fetch: rest.fetch, log: (step, extra) => logs.push({ step, extra }) });
  assert.deepEqual(ports.prInfo?.(CORE_URL), { state: "merged", title: "chore(plan): file a ci-friction remedy", paths: ["plan/tasks.d/W1-T9201.yaml"], mergedAt: "2026-12-10T01:00:00Z" });
  assert.deepEqual(ports.prInfo?.("https://github.com/o/r/pull/8"), { state: "open", title: "open one", paths: [] });
  assert.deepEqual(ports.prInfo?.("https://github.com/o/r/pull/9"), { state: "closed", title: "closed one", paths: [] });
  assert.equal(ports.prInfo?.("https://github.com/o/r/pull/10"), undefined);
  assert.equal(ports.prInfo?.("not a pr url"), undefined);
  assert.deepEqual(rest.calls, ["repos/o/r/pulls/7", "repos/o/r/pulls/7/files?per_page=100", "repos/o/r/pulls/8", "repos/o/r/pulls/9", "repos/o/r/pulls/9/files?per_page=100", "repos/o/r/pulls/10"]);
  assert.deepEqual(logs.map((l) => [l.step, l.extra?.error]), [["gardener_overseer.pr_unreadable", "gh api repos/o/r/pulls/10: Not Found (HTTP 404)"]],
    "a failed core read is logged as before; an unparseable URL logs nothing");

  // A public remedy is found and dated by its core trailer commit, as before; the destination catalog is read beside it.
  const shards = { "W1-T9201.yaml": shard("W1-T9201", "ci-friction:check:lint", "merged") };
  const both = host(t, { hostFile: HOST_FILE, publicShards: shards, buildTrailer: "W1-T9201", opsShards: { "W1-T9101-remedy.yaml": shard("W1-T9101", "ci-friction:check:test") } });
  writeRounds(both.stateDir, both.builtAt!);
  const now = both.builtAt! + 4 * DAY;
  const lintRows = [scorecard(CORE_URL, "check:lint", both.builtAt! - 2 * DAY)];
  const tracked = { gardener: "ci-friction", actionClass: "draft", url: CORE_URL, openedAt: new Date(both.builtAt! - 2 * DAY).toISOString(), mergedAt: new Date(both.builtAt! - DAY).toISOString() };
  const bothLogs: Logged = [];
  const bothPorts = productionGardenerOverseerPorts({ stateDir: both.stateDir, repoRoot: both.core.dir, ...CORE, fetch: rest.fetch, clock: fixedClock(now), log: (step, extra) => bothLogs.push({ step, extra }) });
  const publicReading = bothPorts.effectReading?.(tracked, lintRows);
  assert.deepEqual([publicReading?.taskId, publicReading?.verdict], ["W1-T9201", "debit"]);
  assert.equal(bothLogs.length, 0, JSON.stringify(bothLogs));

  // With no plan destination at all, the public remedy reads exactly the same and nothing else is logged.
  const off = host(t, { publicShards: shards, buildTrailer: "W1-T9201" });
  writeRounds(off.stateDir, off.builtAt!);
  const offLogs: Logged = [];
  const offPorts = productionGardenerOverseerPorts({ stateDir: off.stateDir, repoRoot: off.core.dir, ...CORE, fetch: rest.fetch, clock: fixedClock(off.builtAt! + 4 * DAY), log: (step, extra) => offLogs.push({ step, extra }) });
  const offTracked = { ...tracked, openedAt: new Date(off.builtAt! - 2 * DAY).toISOString() };
  assert.deepEqual([offPorts.effectReading?.(offTracked, lintRows)?.taskId, offPorts.effectReading?.(offTracked, lintRows)?.verdict], ["W1-T9201", "debit"]);
  assert.equal(offLogs.length, 0);

  // A destination named for tasks with no checkout on this host: the public remedy is still measured, the destination's
  // remedy is unmeasured, and ONE row per pass names why without the checkout path or the repository's name.
  const broken = host(t, { hostFile: HOST_FILE, publicShards: shards, buildTrailer: "W1-T9201", opsShards: { "W1-T9101-remedy.yaml": shard("W1-T9101", "ci-friction:check:test") }, clone: false });
  writeRounds(broken.stateDir, broken.builtAt!);
  const brokenLogs: Logged = [];
  const brokenPorts = productionGardenerOverseerPorts({ stateDir: broken.stateDir, repoRoot: broken.core.dir, ...CORE, fetch: rest.fetch, clock: fixedClock(broken.builtAt! + 4 * DAY), log: (step, extra) => brokenLogs.push({ step, extra }) });
  const brokenTracked = { ...tracked, openedAt: new Date(broken.builtAt! - 2 * DAY).toISOString() };
  assert.deepEqual([brokenPorts.effectReading?.(brokenTracked, lintRows)?.taskId, brokenPorts.effectReading?.(brokenTracked, lintRows)?.verdict], ["W1-T9201", "debit"]);
  const opsTracked = { ...brokenTracked, url: OPS_URL };
  assert.equal(brokenPorts.effectReading?.(opsTracked, [scorecard(OPS_URL, "check:test", broken.builtAt! - 2 * DAY)]), undefined);
  const unreadable = brokenLogs.filter((l) => l.step === "gardener_overseer.remedy_plan_unreadable");
  assert.equal(unreadable.length, 1, "the destination read is attempted once per pass");
  assert.equal(unreadable[0]?.extra?.catalog, "destination");
  assert.match(String(unreadable[0]?.extra?.reason), /no checkout on this host/);
  assert.equal(JSON.stringify(unreadable).includes(broken.opsCheckout), false, "no checkout path in the row");
  assert.equal(JSON.stringify(unreadable).includes(DEST_NAME), false, "no repository name in the row");
});

test("W1-T16797 criterion 4: an unreadable core checkout still reads the destination, and names its unread build dates", (t) => {
  const h = host(t, { hostFile: HOST_FILE, opsShards: { "W1-T9101-remedy.yaml": shard("W1-T9101", "ci-friction:check:test") } });
  // The core root is not a git checkout: the public read and the core build-date read both fail, each named.
  const notGit = ownedFixtureDir(t, "overseer-core-not-git").dir;
  const logs: Logged = [];
  const ports = productionGardenerOverseerPorts({ stateDir: h.stateDir, repoRoot: notGit, ...CORE, fetch: () => ({}), clock: fixedClock(Date.now()), log: (step, extra) => logs.push({ step, extra }) });
  const tracked = { gardener: "ci-friction", actionClass: "draft", url: OPS_URL, openedAt: new Date().toISOString(), mergedAt: new Date().toISOString() };
  assert.equal(ports.effectReading?.(tracked, [scorecard(OPS_URL, "check:test", Date.now())]), undefined);
  assert.equal(ports.effectReading?.(tracked, [scorecard(OPS_URL, "check:test", Date.now())]), undefined);
  const unreadable = logs.filter((l) => l.step === "gardener_overseer.remedy_plan_unreadable");
  assert.equal(unreadable.length, 2, JSON.stringify(logs));
  assert.equal(typeof unreadable[0]?.extra?.error, "string", "the public read's failure is named as before");
  assert.deepEqual(unreadable[1]?.extra, { catalog: "destination", reason: "the build commits of the plan destination's remedies could not be read on core main" });
});
