import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { renderKnowledgeMeasured, summarizeKnowledgeMeasured } from "#src/lib/digest.js";
import { escalate, type IssueGateway, type OpenIssue } from "#src/lib/escalate.js";
import { productionGardenerOverseerPorts, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { measurementCadenceChildLogPath, measurementCadenceChildMain, measurementCadenceChildRunner, type MeasurementCadenceRunResult } from "#src/lib/measurement-cadence.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-25T09:29:00Z");
const HEAP_ABORT = "<--- Last few GCs --->\n\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n----- Native stack trace -----\n 1: 0xe5c1f0";
const iso = (at: number): string => new Date(at).toISOString();

/** The real child runner, overseer and escalation over one state directory; only the child process, time and GitHub are fakes. */
function fleet(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}run-health-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "plan"));
  copyFileSync(join(REPO_ROOT, "plan", "policy.yaml"), join(dir, "plan", "policy.yaml"));
  const stateDir = join(dir, "state");
  const statePath = join(stateDir, "measurement-cadence-child.json");
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  const issues: Array<{ url: string; title: string; body: string; open: boolean; comments: string[] }> = [];
  const gateway: IssueGateway = {
    create: (title, body) => { const url = `https://github.com/o/r/issues/${issues.length + 1}`; issues.push({ url, title, body, open: true, comments: [] }); return url; },
    listOpen: () => { if (github.down) throw new Error("HTTP 502"); return issues.filter((i) => i.open).map((i, n): OpenIssue => ({ number: n + 1, url: i.url, title: i.title, body: i.body, labels: ["needs-human"] }) as OpenIssue); },
    comment: (url, body) => { issues.find((i) => i.url === url)!.comments.push(body); },
    ensureLabel: () => true,
  };
  const logs: Array<Record<string, unknown>> = [];
  const github = { down: false };
  let alive = false;
  let pid = 100;
  const at = (now: number) => ({
    start: (fire: boolean) => {
      const outcome = measurementCadenceChildRunner({ statePath, clock: fixedClock(now), pollMs: 1, isAlive: () => alive,
        spawn: () => { alive = true; return ++pid; } }).start({ fire });
      if (outcome.kind !== "none") void outcome.settled?.catch(() => undefined);
      return outcome;
    },
    oversee: () => {
      const ports = productionGardenerOverseerPorts({ stateDir, repoRoot: dir, owner: "o", repo: "r", clock: fixedClock(now), fetch: () => ({}), log: () => {},
        registeredGardenNames: () => [],
        escalate: (e) => escalate({ ...e, runId: "GARDEN-overseer-1" }, { issues: gateway, ledgerPath: join(stateDir, "ledger.ndjson"), runId: "GARDEN-overseer-1" }),
        closeIssue: (url, comment) => { const issue = issues.find((i) => i.url === url)!; issue.open = false; issue.comments.push(comment); } });
      runGardenerOverseer({ ...ports, log: (step, extra) => { logs.push({ step, ...extra }); } });
    },
  });
  const dies = (stderr: string, recycled = false): void => {
    alive = false;
    writeFileSync(measurementCadenceChildLogPath(statePath), stderr);
    const { runId, pid: dead } = JSON.parse(readFileSync(statePath, "utf8"));
    if (recycled) writeFileSync(join(stateDir, "measurement-cadence-child.recycled.json"), JSON.stringify({ runId, pid: dead, container: "core", at: "2026-12-26T10:20:51Z" }));
  };
  /** One due run whose two attempts both end the given way. */
  const lose = (now: number, ways: Array<"crash" | "container"> = ["crash", "crash"]): void => {
    at(now).start(true);
    for (const way of ways) {
      dies(way === "crash" ? HEAP_ABORT : "", way === "container");
      at(now + HOUR / 2).start(false);
    }
  };
  const finish = async (now: number): Promise<void> => {
    const started = at(now).start(true);
    assert.ok(started.kind !== "none");
    await measurementCadenceChildMain(statePath, started.runId, async () => ({}) as MeasurementCadenceRunResult);
    await started.settled; // the daemon that watches the run takes its result
    alive = false;
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.ok(Number.isFinite(Date.parse(state.finishedAt)), "a finished run records when it finished");
    writeFileSync(statePath, JSON.stringify({ ...state, finishedAt: iso(now + HOUR) }));
  };
  return { at, lose, finish, issues, logs, github };
}

test("W1-T19132: two measurement runs in a row without a result raise one finding that the next loss updates", async (t) => {
  const f = fleet(t);
  await f.finish(T0);
  f.lose(T0 + 6 * HOUR);
  f.at(T0 + 7 * HOUR).oversee();
  assert.equal(f.issues.length, 0, "one lost run is no finding");

  f.lose(T0 + 12 * HOUR);
  f.github.down = true;
  f.at(T0 + 12.8 * HOUR).oversee();
  assert.equal(f.issues.length, 0);
  f.github.down = false; // a finding that could not be delivered is tried again
  for (let h = 13; h < 16; h++) f.at(T0 + h * HOUR).oversee();
  assert.equal(f.issues.length, 1);
  assert.match(f.issues[0]!.title, /measurement-run-unfinished: the fleet's measurement runs end without a result/);
  assert.match(f.issues[0]!.body, /last run that finished ended at 2026-12-25T10:29:00\.000Z/);
  assert.match(f.issues[0]!.body, /Runs lost since then: 2 \(2 crashed\), the first started at 2026-12-25T15:/);
  assert.match(f.issues[0]!.body, /FATAL ERROR: Reached heap limit Allocation failed/);
  assert.equal(f.issues[0]!.comments.length, 0, "a pass with nothing new says nothing");

  f.lose(T0 + 18 * HOUR);
  f.at(T0 + 19 * HOUR).oversee();
  assert.equal(f.issues.length, 1, "a further loss is no second finding");
  assert.match(f.issues[0]!.comments.join("\n"), /Runs lost since then: 3 \(3 crashed\)/);
});

test("W1-T19132: a run that finishes closes the finding, and a relapse opens its own", async (t) => {
  const f = fleet(t);
  await f.finish(T0);
  f.lose(T0 + 6 * HOUR);
  f.lose(T0 + 12 * HOUR);
  f.at(T0 + 13 * HOUR).oversee();
  assert.equal(f.issues.filter((i) => i.open).length, 1);
  await f.finish(T0 + 18 * HOUR);
  f.at(T0 + 20 * HOUR).oversee();
  assert.equal(f.issues.filter((i) => i.open).length, 0);
  assert.deepEqual(f.logs.filter((r) => r.step === "gardener_overseer.cleared").map((r) => [r.gardener, r.issue_url]), [["measurement-run", f.issues[0]!.url]]);
  assert.match(f.issues[0]!.comments.at(-1)!, /A measurement run finished at 2026-12-26T04:29:00\.000Z/);
  f.lose(T0 + 24 * HOUR);
  f.at(T0 + 25 * HOUR).oversee();
  assert.equal(f.issues.length, 1, "the count starts again after a finished run");
  f.lose(T0 + 30 * HOUR);
  f.at(T0 + 31 * HOUR).oversee();
  assert.deepEqual(f.issues.map((i) => i.open), [false, true]);
});

test("W1-T19132: a run stopped by a container change is counted and named apart from a crash", async (t) => {
  const f = fleet(t);
  await f.finish(T0);
  f.lose(T0 + 6 * HOUR, ["container", "container"]);
  f.lose(T0 + 12 * HOUR, ["container", "container"]);
  f.at(T0 + 13 * HOUR).oversee();
  assert.match(f.issues[0]!.body, /Runs lost since then: 2 \(2 stopped by a container change\)/);
  assert.match(f.issues[0]!.body, /stopped by a container change: container core recycled at 2026-12-26T10:20:51Z/);
  assert.doesNotMatch(f.issues[0]!.body, /crashed/);
  // The run of 2026-12-26 09:32Z: its first attempt crashed, and a container change stopped the second.
  f.lose(T0 + 18 * HOUR, ["crash", "container"]);
  f.at(T0 + 19 * HOUR).oversee();
  assert.match(f.issues[0]!.comments.at(-1)!, /Runs lost since then: 3 \(2 stopped by a container change, 1 crashed\)/);
});

test("W1-T19132: with no lost run on record, eighteen hours without a finished run raise the finding and the longest healthy gap does not", async (t) => {
  const f = fleet(t);
  f.at(T0).oversee();
  await f.finish(T0);
  f.at(T0 + 14.5 * HOUR).oversee();
  // The run finished an hour after it started.
  f.at(T0 + 19 * HOUR).oversee();
  assert.equal(f.issues.length, 0);
  f.at(T0 + 19.1 * HOUR).oversee();
  assert.equal(f.issues.length, 1);
  assert.match(f.issues[0]!.title, /no measurement run has finished for more than 18 hours/);
  assert.match(f.issues[0]!.body, /No run is recorded as lost, so a run hangs or none starts/);
  // The first run ever hangs, so there is no finished run to count from.
  const first = fleet(t);
  first.at(T0).start(true);
  first.at(T0 + 18 * HOUR).oversee();
  assert.equal(first.issues.length, 0);
  first.at(T0 + 18.1 * HOUR).oversee();
  assert.match(first.issues[0]!.title, /no measurement run has finished for more than 18 hours/);
  assert.match(first.issues[0]!.body, /No finished run is on record\. The first on record started at 2026-12-25T09:29:00\.000Z\./);
});

test("W1-T19132: the digest's knowledge line names the day of its measurement", () => {
  const row = (extra: Record<string, unknown>) => ({ step: "knowledge.measured", ts: "2026-12-25T10:12:00.000Z", window_days: 7, ...extra });
  assert.match(renderKnowledgeMeasured(summarizeKnowledgeMeasured([row({ status: "refused", refused_reason: "x" })] as never[])!), /^knowledge \(measured 2026-12-25, 7d\): refused: x$/);
});
