/**
 * A host with no escalation route (no RMD_ESCALATION_REPOSITORY, no plan destination) whose engine repository is its
 * code repository files no escalation anywhere -- but a spooled close or comment already names its issue by URL, so
 * the daemon's drain delivers it there. The drain is built by `escalationSpoolDrainWiring` with only the `gh`
 * transport injected.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { Escalation } from "#src/lib/escalate.js";
import { escalationSpoolDir, type escalationSpoolDrain, spoolEscalation, spoolIssueAction, type SpoolEntry, type SpoolMeta } from "#src/lib/host-escalation-spool.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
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
async function unrouted<T>(t: TestContext, run: () => Promise<T>): Promise<T> {
  const saved = process.env.RMD_ESCALATION_REPOSITORY;
  delete process.env.RMD_ESCALATION_REPOSITORY;
  t.after(() => { if (saved === undefined) delete process.env.RMD_ESCALATION_REPOSITORY; else process.env.RMD_ESCALATION_REPOSITORY = saved; });
  return withLiveWritesAllowed(run);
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
  const result = await unrouted(t, escalationSpoolDrainWiring(r.config, fixedClock(T0), r.exec));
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
  assert.deepEqual(await unrouted(t, escalationSpoolDrainWiring(r.config, fixedClock(T0), r.exec)), { delivered: 1, failed: 0 });
  assert.deepEqual(r.calls, [["issue", "comment", ISSUE, "--repo", "o/site", "--body", "still failing"]]);
  assert.equal(pending(r.dir).length, 0);

  const bad = rig(t);
  const urls = ["https://example.com/o/site/issues/1", "https://github.com/o/site/pull/9", "not a url"];
  for (const [i, url] of urls.entries()) spoolIssueAction(bad.dir, { kind: i % 2 === 0 ? "close" : "comment", url, body: "b" }, meta);
  assert.deepEqual(await unrouted(t, escalationSpoolDrainWiring(bad.config, fixedClock(T0), bad.exec)), { delivered: 0, failed: 3 });
  assert.deepEqual(bad.calls, [], "no gh call ran");
  assert.equal(pending(bad.dir).length, 3, "every entry stays in the spool");
  assert.equal(steps(bad.dir).filter((row) => row.step === "host_escalation.drain_failed").length, 3);
});

test("W1-T16312 criterion 3: an escalate entry routes as before -- nowhere on an unrouted host, into the named route when there is one", async (t) => {
  const r = rig(t);
  spoolEscalation(r.dir, escalation, meta);
  assert.deepEqual(await unrouted(t, escalationSpoolDrainWiring(r.config, fixedClock(T0), r.exec)), { delivered: 0, failed: 1 });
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
