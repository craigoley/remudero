// W1-T19032: ops tasks depend on core tasks by design. The Workstreams view read each plan alone, so every build of 2026-12-25
// refused the ops plan ("depends_on unknown task") after 4.4 s of reading it, and the page had no ops data.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { createReadModelTicker, ledgerSource, type ReadModelInstanceState, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import type { PrRef } from "#src/lib/status.js";
import { createWorkstreamsView, WORKSTREAMS_VIEW_NAME, type WorkstreamsData } from "#src/lib/workstreams-view.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

const NOW = Date.parse("2026-12-25T22:30:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const plan = (repo: string, id: string, dependsOn: string[]): string =>
  `- id: ${id}\n  title: a task\n  repo: ${repo}\n  type: implement\n  depends_on: ${JSON.stringify(dependsOn)}\n  status: queued\n`;

type ViewOptions = Parameters<typeof createWorkstreamsView<ReadModelInstanceState>>[0];

/** The real projector and view over core, whose one task is CORE-T1, and ops, whose one task depends on `opsDependsOn`. */
function fleet(t: TestContext, opsDependsOn: string[], github?: ViewOptions["github"]) {
  const root = readModelFixtureDir(t, "workstreams-core-dependency").dir;
  const instances = ["core", "ops"].map((name) => {
    const home = join(root, name), ledgerDir = join(home, "state");
    mkdirSync(ledgerDir, { recursive: true });
    mkdirSync(join(home, "plan"), { recursive: true });
    writeFileSync(join(ledgerDir, "ledger.ndjson"), `${JSON.stringify({ ts: iso(NOW - 60_000), step: "worker.activity", run_id: "r1", task_id: `${name.toUpperCase()}-T1` })}\n`);
    return { name, ledgerDir, repo: `acme/${name}`, planPath: join(home, "plan", "tasks.yaml") };
  });
  const [core, ops] = instances;
  let ms = NOW, stamp = 1_800_000_000;
  const write = (path: string, text: string): void => {
    writeFileSync(path, text);
    utimesSync(path, ++stamp, stamp);
  };
  /** Other text of the same length under the same size and time, so only a read of the file can tell. */
  const swap = (path: string, from: string, to: string): void => {
    const { mtime } = statSync(path);
    writeFileSync(path, readFileSync(path, "utf8").replace(from, to));
    utimesSync(path, mtime, mtime);
  };
  write(core!.planPath, plan(core!.repo, "CORE-T1", []));
  write(ops!.planPath, plan(ops!.repo, "OPS-T1", opsDependsOn));
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => iso(ms) };
  const refusals: string[] = [];
  const view = createWorkstreamsView<ReadModelInstanceState>({ instances, ledgerSource, debounceMs: 0, ...(github ? { github } : {}),
    log: (step, extra) => void (step === "workstreams.instance_unavailable" && refusals.push(`${String(extra.instance)}: ${String(extra.error)}`)) });
  const posted: ReadModelWorkerMessage[] = [];
  switchViewsOn(core!.ledgerDir, [WORKSTREAMS_VIEW_NAME]);
  const ticker = createReadModelTicker({ stateDir: core!.ledgerDir, instances, views: [view], clock, holder: "workstreams-core-dependency", oracle: "off", post: (m) => posted.push(m) });
  onReadModelClose(t, () => ticker.release());
  ticker.start();
  /** Logs one more ops row, so that a new body is due, and answers that body. */
  const nextBody = (): WorkstreamsData => {
    ms += 60_000;
    writeFileSync(join(ops!.ledgerDir, "ledger.ndjson"), `${JSON.stringify({ ts: iso(ms), step: "worker.activity", run_id: `r${ms}`, task_id: "OPS-T1" })}\n`, { flag: "a" });
    const before = posted.length;
    ticker.tick();
    const entry = posted.slice(before).flatMap((m) => m.type === "body" && m.entry.view === WORKSTREAMS_VIEW_NAME ? [m.entry] : []).at(-1);
    assert.ok(entry, "a new body was built");
    return entry.body.data as WorkstreamsData;
  };
  const opsOf = (data: WorkstreamsData) => data.instances.find(({ instance }) => instance === "ops")!.activity;
  return { nextBody, opsOf, refusals, core: core!, ops: ops!, write, swap,
    sample: (data: WorkstreamsData) => view.legacy("", ms, data) };
}

test("W1-T19032 criterion 1: an instance whose task depends on a core task has its workstreams and activity in the body", (t) => {
  const f = fleet(t, ["CORE-T1"]);
  const body = f.nextBody(), ops = f.opsOf(body);
  assert.ok("items" in ops, JSON.stringify(ops));
  assert.deepEqual(ops.items.filter(({ kind }) => kind === "workstream").map(({ taskId }) => taskId), ["OPS-T1"]);
  assert.ok(ops.items.some(({ kind, taskId }) => kind === "activity" && taskId === "OPS-T1"));
  assert.deepEqual(f.refusals, []);
  assert.deepEqual(f.sample(body)?.data, body, "the comparison's old side reads the same plan");
});

test("W1-T19032 criterion 2: an id that neither plan holds is still refused, with the instance and the id in the reason", (t) => {
  const f = fleet(t, ["CORE-T1", "NOPE-T9"]);
  const body = f.nextBody(), ops = f.opsOf(body);
  assert.equal(ops.state, "unavailable");
  assert.match(JSON.stringify(ops), /task OPS-T1: depends_on unknown task 'NOPE-T9'/);
  assert.deepEqual(f.refusals, ["ops: task OPS-T1: depends_on unknown task 'NOPE-T9'"]);
  assert.ok("items" in body.instances[0]!.activity, "core is still shown");
});

test("W1-T19032: an ops plan that no core task helps is shown while core's own plan cannot be read", (t) => {
  const f = fleet(t, []);
  f.write(f.core.planPath, "- id: [");
  assert.ok("items" in f.opsOf(f.nextBody()));
});

test("W1-T19032 criterion 3: a plan that cannot be read is not read again until its files change", (t) => {
  const f = fleet(t, ["NOPE-T9"]);
  const refused = /unknown task 'NOPE-T9'/;
  assert.match(JSON.stringify(f.opsOf(f.nextBody())), refused);
  f.swap(f.ops.planPath, "NOPE-T9", "CORE-T1");
  assert.match(JSON.stringify(f.opsOf(f.nextBody())), refused, "a second read would have found a plan that resolves");
  f.write(f.ops.planPath, readFileSync(f.ops.planPath, "utf8"));
  assert.ok("items" in f.opsOf(f.nextBody()), "the file changed, so it is read");
});

test("W1-T19032: when core's plan gains the missing task, the ops plan is checked again and not read again", (t) => {
  const f = fleet(t, ["CORE-T2"]);
  assert.equal(f.opsOf(f.nextBody()).state, "unavailable");
  f.swap(f.ops.planPath, "a task", "a TASK");
  f.write(f.core.planPath, plan(f.core.repo, "CORE-T1", []) + plan(f.core.repo, "CORE-T2", []));
  assert.match(JSON.stringify(f.opsOf(f.nextBody())), /OPS-T1: a task/);
});

test("W1-T19032: an ops task is blocked only while its core task is not merged, and unknown while core's merges cannot be read", (t) => {
  const stateOf = (merged: string[], failed = false) => {
    const url = "https://github.com/acme/core/pull/1";
    const pr = (id: string): PrRef => ({ number: 1, url, state: "MERGED", headRefName: `run-${id}-1`, body: `Remudero-Task: ${id}\n` });
    const core = fakeGitHub({
      prByRef: () => (merged[0] ? pr(merged[0]) : null), findMergedByTrailer: (id) => (merged.includes(id) ? pr(id) : null),
      headRefName: () => (merged[0] ? pr(merged[0]).headRefName : undefined), prBody: () => (merged[0] ? pr(merged[0]).body : undefined),
      readFailed: () => failed,
    });
    const f = fleet(t, ["CORE-T1"], (instance) => ({ github: instance.name === "core" ? core : fakeGitHub(), source: { asOf: iso(NOW), state: "fresh" } }));
    const body = f.nextBody(), ops = f.opsOf(body);
    assert.ok("items" in ops);
    assert.deepEqual(f.sample(body)?.data, body);
    return { state: ops.items.find(({ kind }) => kind === "workstream")!.state, reason: ops.reason };
  };
  assert.deepEqual(stateOf([]), { state: "blocked", reason: undefined });
  assert.deepEqual(stateOf(["CORE-T1"]), { state: "queued", reason: undefined });
  assert.deepEqual(stateOf(["CORE-T1"], true), { state: "unknown", reason: "the status of the core tasks that ops depends on could not be read" });
});
