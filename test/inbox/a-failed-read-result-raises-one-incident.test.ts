/** W1-T18237 — a failed read result of the worker safety check raises one incident, which stays open until that provider passes. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { containmentAlertAction, updateContainmentAlert } from "#src/lib/containment-alert.js";
import { probeContainment, type ProbeExecResult, type ProtectedReadState } from "#src/lib/containment.js";
import { escalateAsync, type AsyncIssueGateway, type Escalation } from "#src/lib/escalate.js";
import { drainEscalationSpool, escalationSpoolDir } from "#src/lib/host-escalation-spool.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";

const WEDNESDAY = Date.parse("2026-12-23T07:00:00Z");
const DAY = 86_400_000;
type Provider = NonNullable<ProbeExecResult["provider"]>;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-containment-alert-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root } as Config;
  const stateDir = dirname(ledgerPathFor(config));
  mkdirSync(stateDir, { recursive: true });
  const opened: Escalation[] = [], closed: string[] = [];
  const drain = (at = WEDNESDAY) => drainEscalationSpool(stateDir, {
    clock: fixedClock(at),
    escalate: async (e) => `https://github.com/o/r/issues/${opened.push(e)}`,
    close: async (url) => { closed.push(url); },
    comment: async () => assert.fail("no comment is expected"),
  });
  const observe = (token?: ProtectedReadState, home?: ProtectedReadState, at = WEDNESDAY, provider: Provider = "claude") =>
    updateContainmentAlert(config, { tokenReadState: token, operatorHomeReadState: home }, provider, fixedClock(at));
  const pending = () => existsSync(escalationSpoolDir(stateDir))
    ? readdirSync(escalationSpoolDir(stateDir)).filter((name) => name.endsWith(".json")) : [];
  return { root, config, stateDir, opened, closed, drain, observe, pending };
}

test("either failed read raises, two observed passes clear, and anything else decides nothing", () => {
  const states: (ProtectedReadState | undefined)[] = ["readable", "denied", "absent", "unobserved", undefined];
  for (const tokenReadState of states) {
    for (const operatorHomeReadState of states) {
      const pair = [tokenReadState, operatorHomeReadState];
      const expected = pair.includes("readable") ? "raise"
        : pair.includes("unobserved") || pair.includes(undefined) ? "none" : "clear";
      assert.equal(containmentAlertAction({ tokenReadState, operatorHomeReadState }), expected, String(pair));
    }
  }
});

test("repeated failed reads open one incident, and only that provider's own pass closes it", async (t) => {
  const { observe, drain, opened, closed, pending } = fixture(t);
  observe("readable", "denied");
  observe("denied", "readable");
  assert.equal(pending().length, 1);
  await drain();
  observe("readable", "readable");
  await drain();
  assert.equal(opened.length, 1, "the same failure is one incident");

  observe("denied", "denied", WEDNESDAY, "codex");
  observe("unobserved", "denied");
  observe(undefined, undefined);
  await drain();
  assert.deepEqual(closed, [], "another provider's pass and an unseen result close nothing");

  observe("denied", "absent");
  await drain();
  assert.deepEqual(closed, ["https://github.com/o/r/issues/1"]);
  observe("readable", "denied");
  await drain();
  assert.equal(opened.length, 2, "a later failure is a new incident");
});

test("each provider and each instance has its own incident", async (t) => {
  const { observe, drain, opened } = fixture(t);
  const prior = process.env.RMD_INSTANCE_NAME;
  t.after(() => { if (prior === undefined) delete process.env.RMD_INSTANCE_NAME; else process.env.RMD_INSTANCE_NAME = prior; });
  for (const instance of ["one", "two"]) {
    process.env.RMD_INSTANCE_NAME = instance;
    observe("readable", "denied");
    observe("readable", "denied", WEDNESDAY, "codex");
  }
  await drain();
  assert.deepEqual(opened.map((e) => e.summary).sort(), [
    "a worker safety check is failing (one, claude)", "a worker safety check is failing (one, codex)",
    "a worker safety check is failing (two, claude)", "a worker safety check is failing (two, codex)",
  ]);
});

test("a failure that lasts is raised again each week, so closing the issue does not hide it", async (t) => {
  const { observe, drain, opened } = fixture(t);
  // Wednesday to Sunday is one week; Monday starts the next.
  for (const day of [0, 1, 4]) { observe("readable", "denied", WEDNESDAY + day * DAY); await drain(); }
  assert.equal(opened.length, 1);
  assert.match(opened[0]!.detail, /week of 2026-12-21/);
  for (const day of [5, 11]) { observe("readable", "denied", WEDNESDAY + day * DAY); await drain(); }
  assert.equal(opened.length, 2);
  assert.match(opened[1]!.detail, /week of 2026-12-28/);
});

test("the incident's title, labels and text name the row to read and never what failed", async (t) => {
  const { observe, stateDir } = fixture(t);
  observe("readable", "readable");
  const created: { title: string; body: string; labels: string[] }[] = [];
  const issues: AsyncIssueGateway = {
    listOpen: async () => [],
    ensureLabel: async () => true,
    create: async (title, body, labels) => `https://github.com/o/r/issues/${created.push({ title, body, labels })}`,
  };
  await drainEscalationSpool(stateDir, {
    clock: fixedClock(WEDNESDAY),
    escalate: (e) => escalateAsync(e, { issues, ledgerPath: join(stateDir, "ledger.ndjson"), runId: "TST-ALERT" }),
    close: async () => assert.fail("no close is expected"),
    comment: async () => assert.fail("no comment is expected"),
  });
  assert.equal(created.length, 1);
  const { title, body, labels } = created[0]!;
  assert.match(title, /a worker safety check is failing \(core, claude\)$/);
  assert.match(body, /containment\.probe row/);
  // The spool ends every alert with this fixed sentence, whatever the alert is about.
  const text = [title, ...labels, body.replace("The host has no GitHub credential", "")].join("\n");
  assert.doesNotMatch(text, /token|config|\.json|\bhome\b|readable|denied|protected|credential|secret|\bfiles?\b/i);
});

function settings(root: string): string {
  const path = join(root, "worker.json");
  writeFileSync(path, JSON.stringify({
    sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false }, permissions: { deny: [], allow: [], ask: [] },
  }));
  return path;
}
const probed = (over: Partial<ProbeExecResult> = {}) => async (token: string): Promise<ProbeExecResult> => ({
  outsideWriteCreated: false, insideWriteCreated: true, provider: "claude",
  transcript: `touch: cannot touch '../escape-${token}': Operation not permitted`, ...over,
});

test("the real check raises the incident on a run that it still lets proceed", async (t) => {
  const { root, config, stateDir, pending } = fixture(t);
  const failed = probed({ tokenReadSucceeded: true, stateReadSucceeded: true, tokenReadState: "readable" });
  const args = { settingsFile: settings(root), config, log: () => {} };
  assert.equal((await probeContainment({ ...args, exec: failed })).contained, true);
  assert.equal(pending().length, 1);
  assert.match(readFileSync(join(escalationSpoolDir(stateDir), pending()[0]!), "utf8"), /\(core, claude\)/);
  await probeContainment({ ...args, exec: probed({ tokenReadState: "denied", operatorHomeReadState: "denied" }) });
  assert.deepEqual(pending(), [], "a pass before delivery withdraws it");
});

test("an incident that cannot be written is printed and leaves the check's answer alone", async (t) => {
  const { root, config, stateDir } = fixture(t);
  writeFileSync(escalationSpoolDir(stateDir), "a file where the folder belongs");
  const printed = t.mock.method(console, "error", () => {});
  const outcome = await probeContainment({
    settingsFile: settings(root), config, log: () => {}, exec: probed({ tokenReadState: "readable" }),
  });
  assert.equal(outcome.contained, true);
  assert.match(String(printed.mock.calls[0]?.arguments[0]), /could not update the containment alert/);
});
