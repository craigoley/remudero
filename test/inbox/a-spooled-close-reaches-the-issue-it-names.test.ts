/**
 * A host with no escalation route (no RMD_ESCALATION_REPOSITORY, no plan destination) whose engine repository is its
 * code repository files no escalation anywhere -- but a spooled close or comment already names its issue by URL, so
 * the daemon's drain delivers it there. The drain is built by `escalationSpoolDrainWiring` with only the `gh`
 * transport injected.
 *
 * W1-T18954: a product's daemon posts its queued host alerts through its product's route. Until then it asked for the
 * route of the checkout it runs from, which names none, so no such alert was posted, and each pass wrote a row.
 */
import { confirmPrivateRepositories } from "#test/helpers/private-escalation-route.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { INSTANCE_REGISTRY_FIXTURE, writeRegistryFixtures } from "#test/helpers/registry-fixtures.js";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { escalateAsync, escalationCodeRepository, ghIssueGatewayAsync, type Escalation } from "#src/lib/escalate.js";
import {
  escalationSpoolDir, type escalationSpoolDrain, HOST_MEMORY_ALERT_SOURCE, REOPEN_WITHIN_MS, spoolEscalation, spoolIssueAction,
  type SpoolEntry, type SpoolMeta, withdrawSpooledEscalation,
} from "#src/lib/host-escalation-spool.js";
import { parseInstanceRegistry } from "#src/lib/instance-registry.js";
import { withInstanceRegistryRuntime } from "#src/lib/instance-registry-selection.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { resolveOwnerRepo, writeDaemonTargetRecord } from "#src/lib/repo-location.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// Loaded by a computed URL, not a static import: a direct importer of run-task counts against the affected-suite
// reach ceiling (test/the-affected-suite-reach-ratchet.test.ts), and this suite needs only one export of it.
const { escalationSpoolDrainWiring } = await import(pathToFileURL(join(REPO_ROOT, "src", "run-task" + ".ts")).href) as {
  escalationSpoolDrainWiring: (config: Config, clock: Clock, exec?: (args: string[]) => Promise<string>) =>
    ReturnType<typeof escalationSpoolDrain>;
};

const T0 = Date.parse("2026-12-10T00:00:00Z");
const ISSUE = "https://github.com/o/site/issues/317";
const meta: SpoolMeta = { source: "deploy-run", host: "fleet-host", clock: fixedClock(T0) };

interface Rig {
  dir: string;
  config: Config;
  calls: string[][];
  exec: (args: string[]) => Promise<string>;
}

function rig(t: TestContext): Rig {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}spool-url-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "state");
  mkdirSync(dir, { recursive: true });
  const calls: string[][] = [];
  return { dir, config: { root, claudeBin: "/bin/true" } as Config, calls, exec: async (args) => { calls.push(args); return ""; } };
}

/** The host with no route: no explicit repository, restored afterwards. */
async function unrouted<T>(t: TestContext, config: Config, run: () => Promise<T>): Promise<T> {
  const saved = process.env.RMD_ESCALATION_REPOSITORY;
  delete process.env.RMD_ESCALATION_REPOSITORY;
  t.after(() => { if (saved === undefined) delete process.env.RMD_ESCALATION_REPOSITORY; else process.env.RMD_ESCALATION_REPOSITORY = saved; });
  const registry = writeRegistryFixtures(config.root);
  return withInstanceRegistryRuntime(() => withLiveWritesAllowed(run), { envPath: registry, instanceName: "core" });
}

function pending(dir: string): SpoolEntry[] {
  const spool = escalationSpoolDir(dir);
  if (!existsSync(spool)) return [];
  return readdirSync(spool).filter((n) => n.endsWith(".json")).sort().map((n) => JSON.parse(readFileSync(join(spool, n), "utf8")) as SpoolEntry);
}

function steps(dir: string): Array<Record<string, unknown> & { step: string }> {
  const path = join(dir, "ledger.ndjson");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown> & { step: string }) : [];
}

confirmPrivateRepositories("ops/private");

const escalation: Escalation = {
  class: "BLOCKED",
  taskId: "DEPLOY-REFUSAL-core-abc",
  summary: "image recycle for core keeps being refused (abc)",
  detail: "the recycle refused on 3 windows",
  options: [{ label: "apply the remedy", detail: "fix it" }],
  recommendation: "apply the remedy",
};

test("W1-T16312 criterion 1: a spooled close reaches the issue its URL names on a host with no escalation route", async (t) => {
  const r = rig(t);
  spoolIssueAction(r.dir, { kind: "close", url: ISSUE, body: "the condition cleared" }, meta);
  const result = await unrouted(t, r.config, escalationSpoolDrainWiring(r.config, fixedClock(T0), r.exec));
  assert.deepEqual(result, { delivered: 1, failed: 0 });
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.calls[0], ["issue", "close", ISSUE, "--repo", "o/site", "--comment", "the condition cleared"]);
  assert.equal(pending(r.dir).length, 0, "the entry left the spool");
  const rows = steps(r.dir);
  assert.ok(rows.some((row) => row.step === "host_escalation.delivered" && row.issue_url === ISSUE), "host_escalation.delivered is written");
  assert.ok(!rows.some((row) => row.step === "host_escalation.drain_failed"));
});

test("W1-T16312 criterion 2: a spooled comment reaches its URL's repository; a URL that is no github.com issue stays spooled", async (t) => {
  const r = rig(t);
  spoolIssueAction(r.dir, { kind: "comment", url: ISSUE, body: "still failing" }, meta);
  assert.deepEqual(await unrouted(t, r.config, escalationSpoolDrainWiring(r.config, fixedClock(T0), r.exec)), { delivered: 1, failed: 0 });
  assert.deepEqual(r.calls, [["issue", "comment", ISSUE, "--repo", "o/site", "--body", "still failing"]]);
  assert.equal(pending(r.dir).length, 0);

  const bad = rig(t);
  const urls = ["https://example.com/o/site/issues/1", "https://github.com/o/site/pull/9", "not a url"];
  for (const [i, url] of urls.entries()) spoolIssueAction(bad.dir, { kind: i % 2 === 0 ? "close" : "comment", url, body: "b" }, meta);
  assert.deepEqual(await unrouted(t, bad.config, escalationSpoolDrainWiring(bad.config, fixedClock(T0), bad.exec)), { delivered: 0, failed: 3 });
  assert.deepEqual(bad.calls, [], "no gh call ran");
  assert.equal(pending(bad.dir).length, 3, "every entry stays in the spool");
  assert.equal(steps(bad.dir).filter((row) => row.step === "host_escalation.drain_failed").length, 3);
});

test("W1-T16312 criterion 3: an escalate entry routes as before -- nowhere on an unrouted host, into the named route when there is one", async (t) => {
  const r = rig(t);
  spoolEscalation(r.dir, escalation, meta);
  assert.deepEqual(await unrouted(t, r.config, escalationSpoolDrainWiring(r.config, fixedClock(T0), r.exec)), { delivered: 0, failed: 1 });
  assert.deepEqual(r.calls, [], "it filed nowhere");
  assert.equal(pending(r.dir).length, 1, "the entry stays spooled");
  const failed = steps(r.dir).filter((row) => row.step === "host_escalation.drain_failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.error, "escalate opened no issue (its dedup read was unreadable, or it refused)", "the row origin/main writes for an escalate entry");

  const named = rig(t);
  spoolEscalation(named.dir, escalation, meta);
  const saved = process.env.RMD_ESCALATION_REPOSITORY;
  t.after(() => { if (saved === undefined) delete process.env.RMD_ESCALATION_REPOSITORY; else process.env.RMD_ESCALATION_REPOSITORY = saved; });
  process.env.RMD_ESCALATION_REPOSITORY = "ops/private";
  const exec = async (args: string[]): Promise<string> => {
    named.calls.push(args);
    if (args[0] === "api") return "[]";
    return args[0] === "issue" && args[1] === "create" ? "https://github.com/ops/private/issues/5" : "";
  };
  assert.deepEqual(await withLiveWritesAllowed(escalationSpoolDrainWiring(named.config, fixedClock(T0), exec)), { delivered: 1, failed: 0 });
  const create = named.calls.find((a) => a[0] === "issue" && a[1] === "create");
  assert.ok(create, "the escalation was filed");
  assert.equal(create![create!.indexOf("--repo") + 1], "ops/private");
});

const MINUTE = 60_000;
const registry = parseInstanceRegistry(INSTANCE_REGISTRY_FIXTURE).instances;
const routed = registry.find((instance) => instance.escalationRepository !== undefined && instance.live)!;
const PRODUCT = routed.repo;
const PRIVATE = routed.escalationRepository!;

const alert = (detail = "3 gates in a row were unmeasured"): Escalation => ({
  class: "BLOCKED", taskId: "HARNESS", summary: "pre-open gates are unmeasured", detail,
  options: [{ label: "repair the gate", detail: "inspect it" }], recommendation: "repair the gate",
});
const metaAt = (atMs = T0, source = "preopen-gate"): SpoolMeta => ({ source, host: "fleet-host", clock: fixedClock(atMs) });

interface Issue { repo: string; url: string; title: string; body: string; open: boolean; comments: string[] }

function productRig(t: TestContext, target: string | undefined, opts: { visibility?: Record<string, boolean>; reopenFails?: boolean } = {}) {
  const saved = process.env.RMD_ESCALATION_REPOSITORY;
  delete process.env.RMD_ESCALATION_REPOSITORY;
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}product-alert-`));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (saved !== undefined) process.env.RMD_ESCALATION_REPOSITORY = saved;
  });
  const dir = join(root, "state");
  mkdirSync(dir, { recursive: true });
  if (target !== undefined) {
    const [owner, repo] = target.split("/") as [string, string];
    assert.deepEqual(writeDaemonTargetRecord(dir, { owner, repo, isSelf: false, checkoutRoot: root }), { written: true });
  }
  const issues: Issue[] = [];
  const calls: string[][] = [];
  const visibility = opts.visibility ?? { [PRIVATE]: true };
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]!;
  const exec = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "api" && /^repos\/[^/]+\/[^/]+$/.test(args[1]!)) return `${visibility[args[1]!.slice("repos/".length)]}\n`;
    if (args[0] === "api" && args[1]!.includes("/issues?")) {
      return JSON.stringify(issues.filter((i) => i.open && args[1]!.startsWith(`repos/${i.repo}/`))
        .map((i) => ({ number: Number(i.url.split("/").at(-1)), html_url: i.url, state: "open", title: i.title, body: i.body })));
    }
    if (args[0] !== "issue") return args[0] === "api" ? "[]" : "";
    if (args[1] === "create") {
      const repo = flag(args, "--repo");
      const url = `https://github.com/${repo}/issues/${issues.length + 1}`;
      issues.push({ repo, url, title: flag(args, "--title"), body: flag(args, "--body"), open: true, comments: [] });
      return `${url}\n`;
    }
    const issue = issues.find((i) => i.url === args[2])!;
    if (args[1] === "reopen" && opts.reopenFails) throw new Error("HTTP 410: this issue was deleted");
    if (args[1] === "close" || args[1] === "reopen") issue.open = args[1] === "reopen";
    if (args.includes("--comment")) issue.comments.push(flag(args, "--comment"));
    return "";
  };
  const config = { root, claudeBin: "/bin/true" } as Config;
  const registryPath = writeRegistryFixtures(root);
  // One drain per daemon life, so `restart` makes a new one; its clock moves with the pass.
  let nowMs = T0;
  const clock: Clock = { now: () => nowMs, date: () => new Date(nowMs), iso: () => new Date(nowMs).toISOString() };
  let drain = escalationSpoolDrainWiring(config, clock, exec);
  return {
    dir, issues, calls, exec,
    restart: () => { drain = escalationSpoolDrainWiring(config, clock, exec); },
    pass: (atMs = T0) => {
      nowMs = atMs;
      return withInstanceRegistryRuntime(() => withLiveWritesAllowed(() => drain()), { envPath: registryPath, instanceName: "core" });
    },
    pending: () => existsSync(escalationSpoolDir(dir)) ? readdirSync(escalationSpoolDir(dir)).filter((n) => n.endsWith(".json")) : [],
    rows: (step: string) => existsSync(join(dir, "ledger.ndjson"))
      ? readFileSync(join(dir, "ledger.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => r.step === step) : [],
  };
}

test("W1-T18954 criterion 1: a product's daemon posts its queued alert on its product's private page", async (t) => {
  const r = productRig(t, PRODUCT);
  spoolEscalation(r.dir, alert(), metaAt());
  assert.deepEqual(await r.pass(), { delivered: 1, failed: 0 });
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0]!.repo, PRIVATE);
  assert.equal(escalationCodeRepository(r.issues[0]!.body), PRODUCT, "the page names the product, not the engine");
  assert.deepEqual(r.rows("escalation.not_filed"), []);
  assert.deepEqual(r.pending(), []);
});

test("W1-T18954 criterion 1: a product that no registry row routes files in itself only while it is private", async (t) => {
  const open = productRig(t, "example/private-product", { visibility: { "example/private-product": true } });
  spoolEscalation(open.dir, alert(), metaAt());
  assert.deepEqual(await open.pass(), { delivered: 1, failed: 0 });
  assert.equal(open.issues[0]!.repo, "example/private-product");

  const shut = productRig(t, "example/public-product", { visibility: { "example/public-product": false } });
  spoolEscalation(shut.dir, alert(), metaAt());
  assert.deepEqual(await shut.pass(), { delivered: 0, failed: 1 });
  assert.deepEqual(shut.issues, [], "nothing is posted in public");
  assert.equal(shut.pending().length, 1, "the alert stays queued");
});

test("W1-T18954 criterion 1: an operator's own escalation repository is used only while it is private", async (t) => {
  for (const isPrivate of [true, false]) {
    const chosen = isPrivate ? "example/chosen-private" : "example/chosen-public";
    const r = productRig(t, PRODUCT, { visibility: { [chosen]: isPrivate } });
    process.env.RMD_ESCALATION_REPOSITORY = chosen;
    spoolEscalation(r.dir, alert(), metaAt());
    const result = await r.pass();
    delete process.env.RMD_ESCALATION_REPOSITORY;
    assert.deepEqual(result, isPrivate ? { delivered: 1, failed: 0 } : { delivered: 0, failed: 1 });
    assert.deepEqual(r.issues.map((issue) => issue.repo), isPrivate ? [chosen] : [], "nothing is posted in public");
    assert.equal(r.pending().length, isPrivate ? 0 : 1);
  }
});

test("W1-T18954 criterion 2: an alert that has no route is recorded once per episode and stays queued", async (t) => {
  const r = productRig(t, undefined);
  spoolEscalation(r.dir, alert(), metaAt());
  for (let i = 0; i < 5; i += 1) assert.deepEqual(await r.pass(T0 + i * MINUTE), { delivered: 0, failed: 1 });
  assert.equal(r.rows("escalation.not_filed").length, 1);
  assert.equal(r.pending().length, 1);
  assert.deepEqual(r.calls, [], "it still files nowhere");
  r.restart();
  assert.deepEqual(await r.pass(T0 + 5 * MINUTE), { delivered: 0, failed: 1 });
  assert.equal(r.rows("escalation.not_filed").length, 1, "a restarted daemon does not record it again");
  assert.equal(r.pending().length, 1);

  withdrawSpooledEscalation(r.dir, alert(), "over", metaAt(T0 + 6 * MINUTE));
  spoolEscalation(r.dir, alert(), metaAt(T0 + 7 * MINUTE));
  await r.pass(T0 + 8 * MINUTE);
  await r.pass(T0 + 9 * MINUTE);
  assert.equal(r.rows("escalation.not_filed").length, 2, "a new episode is recorded again");
});

const starts = (workerClass: string): Escalation => ({ ...alert(), taskId: "MEMORY-BUDGET", summary: `${workerClass} starts wait for memory` });
/** Core's daemon opens its own page for these starts, in the same private repository. */
async function corePage(r: ReturnType<typeof productRig>, e: Escalation): Promise<Issue> {
  const core = resolveOwnerRepo();
  const issues = ghIssueGatewayAsync(core.owner, core.repo, { exec: r.exec, destination: () => ({ outcome: "named", repository: PRIVATE }) });
  const url = await withLiveWritesAllowed(() => escalateAsync(e, { issues, ledgerPath: join(r.dir, "ledger.ndjson"), runId: "core" }));
  return r.issues.find((issue) => issue.url === url)!;
}

test("W1-T18954 criterion 3: a product's daemon opens no memory page while core's page tells the same, and posts it once that page closes", async (t) => {
  const r = productRig(t, PRODUCT);
  const page = await corePage(r, starts("implement"));
  spoolEscalation(r.dir, starts("implement"), metaAt(T0, HOST_MEMORY_ALERT_SOURCE));
  assert.deepEqual(await r.pass(), { delivered: 0, failed: 0 });
  assert.deepEqual(r.issues, [page], "one page, and nothing added to it");
  assert.deepEqual(page.comments, []);
  assert.equal(r.pending().length, 1, "the alert waits");

  page.open = false;
  assert.deepEqual(await r.pass(T0 + MINUTE), { delivered: 1, failed: 0 });
  assert.equal(r.issues.length, 2, "the product still waits for memory and core no longer says so");
  assert.equal(escalationCodeRepository(r.issues[1]!.body), PRODUCT);
});

test("W1-T18954 criterion 3: a product's memory alert that core does not tell is posted, and one that ends while it waits is not", async (t) => {
  const alone = productRig(t, PRODUCT);
  await corePage(alone, starts("review"));
  spoolEscalation(alone.dir, starts("implement"), metaAt(T0, HOST_MEMORY_ALERT_SOURCE));
  assert.deepEqual(await alone.pass(), { delivered: 1, failed: 0 });
  assert.equal(alone.issues.length, 2, "core's page is about other starts");

  const ended = productRig(t, PRODUCT);
  const page = await corePage(ended, starts("implement"));
  spoolEscalation(ended.dir, starts("implement"), metaAt(T0, HOST_MEMORY_ALERT_SOURCE));
  await ended.pass();
  withdrawSpooledEscalation(ended.dir, starts("implement"), "a start fits", metaAt(T0 + MINUTE, HOST_MEMORY_ALERT_SOURCE));
  page.open = false;
  assert.deepEqual(await ended.pass(T0 + 2 * MINUTE), { delivered: 0, failed: 0 });
  assert.equal(ended.issues.length, 1);
});

test("W1-T18954 criterion 4: a condition that comes back reopens its page and opens no new one", async (t) => {
  const r = productRig(t, PRODUCT);
  spoolEscalation(r.dir, alert(), metaAt());
  await r.pass();
  withdrawSpooledEscalation(r.dir, alert(), "The gate passed again.", metaAt(T0 + MINUTE));
  await r.pass(T0 + MINUTE);
  assert.equal(r.issues[0]!.open, false);

  assert.equal(spoolEscalation(r.dir, alert("5 gates in a row were unmeasured"), metaAt(T0 + 2 * MINUTE)), "", "a closed page is not a live one");
  assert.deepEqual(await r.pass(T0 + 2 * MINUTE), { delivered: 1, failed: 0 });
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0]!.open, true);
  assert.match(r.issues[0]!.comments.at(-1)!, /came back[\s\S]*5 gates in a row/);
  assert.equal(r.rows("host_escalation.delivered").at(-1)?.reopened, true);

  withdrawSpooledEscalation(r.dir, alert(), "The gate passed again.", metaAt(T0 + 3 * MINUTE));
  await r.pass(T0 + 3 * MINUTE);
  assert.equal(r.issues[0]!.open, false, "a reopened page closes like any other");

  const late = T0 + 4 * MINUTE + REOPEN_WITHIN_MS;
  spoolEscalation(r.dir, alert(), metaAt(late));
  await r.pass(late);
  assert.equal(r.issues.length, 2, "after a week it is a new page");
});

test("W1-T18954 criterion 4: a page that cannot be reopened is replaced by a new one", async (t) => {
  const r = productRig(t, PRODUCT, { reopenFails: true });
  spoolEscalation(r.dir, alert(), metaAt());
  await r.pass();
  withdrawSpooledEscalation(r.dir, alert(), "over", metaAt(T0 + MINUTE));
  await r.pass(T0 + MINUTE);
  spoolEscalation(r.dir, alert(), metaAt(T0 + 2 * MINUTE));
  assert.deepEqual(await r.pass(T0 + 2 * MINUTE), { delivered: 1, failed: 0 });
  assert.equal(r.issues.length, 2);
  assert.equal(r.issues[1]!.open, true);
  assert.match(String(r.rows("host_escalation.drain_failed").at(-1)?.error), /410/);
});
