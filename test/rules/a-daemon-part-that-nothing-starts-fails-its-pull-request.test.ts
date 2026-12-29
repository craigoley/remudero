/**
 * W1-T19769: `DaemonDeps` is full of optional ports, and an optional port that nothing sets fails in silence. #11234
 * dropped the one line that set `knowledgeGardener`; the opportunity ranking hung on it and did not run for eleven weeks,
 * while its own tests stayed green because they set the port themselves.
 *
 * This reads the interface and the one file that builds the live daemon's ports. A port that file never names must be on
 * the list below, with a reason. The check is by name, so a port that shares its name with another key of that file can
 * still hide here; it catches a removed or forgotten wire, not every one.
 */
// @source-text-subject: daemon port declarations and their production assignments.
// @census-reads: src/lib/daemon.ts src/cli/commands/daemon.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeOnly } from "#test/helpers/daemon-loop-walk.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DAEMON = "src/lib/daemon.ts";
const COMPOSITION = "src/cli/commands/daemon.ts";

/** Ports the live daemon leaves unset on purpose: `daemon.ts` supplies the live value itself, so a test alone sets them. */
const HAS_ITS_OWN_DEFAULT: Readonly<Record<string, string>> = {
  alertPoll: "the poll run-task.ts installs",
  bootCheckoutBlocked: "RMD_BOOT_CHECKOUT_BLOCKED",
  closedDependencyNotice: "live ports, which this only overrides",
  containerShed: "a rung over this cgroup",
  containerShedSeams: "the real reader, state directory and abort",
  detachedWorkHosts: "the hosts sweep.ts installs",
  detachedWorkMode: "the mode sweep.ts installs",
  flowAllocationInstance: "the identity in the flow policy",
  flowAllocationLocation: "the host's memory ledger",
  flowAllocationPolicyPath: "plan/policy.yaml",
  heapShadowSeams: "this process's heap and id",
  heapStatistics: "V8's own reading",
  hostHeadroomPage: "live ports, which this only overrides",
  laneGovernor: "real ports over the fleet lane's state directory",
  mirrorReviewReasons: "the live mirror pass",
  nearLimitHeapTelemetry: "a store in the state directory",
  projectRetroReadCost: "the retro trigger's companion",
  readFlowAllocation: "the host's allocation reader",
  readRetroHistory: "the retro trigger's companion",
  rebuildState: "a store in the state directory",
  runWipeTestCadence: "wipeTestCadenceChild, which is wired and runs the same pair in a child",
  selectionTimingNow: "the system clock",
  sreGovernor: "an enforcer over the live ledger",
  takeGhReadCadence: "this process's own tally",
};

/** Ports whose code never runs in production today, and the task that connects or removes each. Never add one to pass. */
const NOT_STARTED: Readonly<Record<string, string>> = {
  checkPauseHold: "W1-T19775",
  clearPauseHold: "W1-T19775",
  dispatchFix: "W1-T19775",
  observedByTask: "W1-T19775",
  onFleetAccountDivergence: "W1-T19775",
  onIndeterminate: "W1-T19775",
  onLifetimeCapExceeded: "W1-T19775",
  onPauseNeedsHuman: "W1-T19775",
  onSpawnInfraBlocked: "W1-T19777",
  onStaleReviewerNeedsHuman: "W1-T19775",
  readFleetAccounts: "W1-T19775",
  runInstall: "W1-T19775",
  secondaryPlanForShadow: "W1-T19775",
};

/** Optional members at the top level of `export interface DaemonDeps`. */
function optionalPorts(source: string): string[] {
  const start = source.indexOf("export interface DaemonDeps {");
  assert.notEqual(start, -1, "DaemonDeps is no longer declared in the form this test reads");
  const body = source.slice(start, source.indexOf("\n}", start));
  return [...body.matchAll(/^ {2}(\w+)\?[:(]/gm)].map((match) => match[1]!);
}

/** Every name that stands where an object key does: after `{` or `,` and before `:`, `,`, `(` or `}`. Comments and strings
 *  are blanked first. A read such as `deps.name`, or an optional type member, is not one. */
function keysSet(source: string): Set<string> {
  return new Set([...codeOnly(source).matchAll(/(?<=[{,]\s*)(\w+)(?=\s*[:,(}])/g)].map((match) => match[1]!));
}

const unset = (daemon: string, composition: string): string[] => {
  const keys = keysSet(composition);
  return optionalPorts(daemon).filter((port) => !keys.has(port)).sort();
};
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");
const listed = [...Object.keys(HAS_ITS_OWN_DEFAULT), ...Object.keys(NOT_STARTED)].sort();

test("W1-T19769 criterion 1: every optional daemon port is set by the daemon command or listed with a reason", () => {
  const ports = optionalPorts(read(DAEMON));
  assert.ok(ports.length > 150, `only ${ports.length} optional ports were read, so the interface was not`);
  const missing = unset(read(DAEMON), read(COMPOSITION)).filter((port) => !listed.includes(port));
  assert.deepEqual(missing, [], `${COMPOSITION} sets none of these ports, so the code behind them never runs. Set each one there, or remove it`);
});

test("W1-T19769 criterion 2: an entry goes in the same change that connects or removes its port", () => {
  const current = unset(read(DAEMON), read(COMPOSITION));
  assert.deepEqual(listed.filter((port) => !current.includes(port)), [], "these ports are set now, or gone: delete their entries here");
  assert.equal(new Set(listed).size, listed.length, "a port is on one list only");
  for (const task of Object.values(NOT_STARTED)) assert.match(task, /^W1-T\d+$/);
});

test("W1-T19769 criterion 3: dropping the one line that sets a port is caught", () => {
  const composition = read(COMPOSITION);
  const line = /^ +onStarvation: .*$/m;
  assert.match(composition, line);
  assert.ok(!unset(read(DAEMON), composition).includes("onStarvation"));
  assert.ok(unset(read(DAEMON), composition.replace(line, "")).includes("onStarvation"));
});

test("W1-T19769 criterion 4: a comment, a string, a type member or a read does not count as setting a port", () => {
  const daemon = "export interface DaemonDeps {\n  a?: () => void;\n  b?(): void;\n  c?: { inner?: number };\n  d?: number;\n  needed: number;\n}\n";
  assert.deepEqual(optionalPorts(daemon), ["a", "b", "c", "d"]);
  assert.deepEqual(unset(daemon, 'run({ // a: 1,\n x: "b: 2,", y: deps.c, z: deps.d });'), ["a", "b", "c", "d"]);
  assert.deepEqual(unset(daemon, "run({ a, b() {}, c: 1, ...{ d } });"), []);
});

test("W1-T19766 criterion 1: the daemon has no opportunity ranking and no old knowledge gardener port", () => {
  const daemon = codeOnly(read(DAEMON));
  const ports = daemon.match(/\b(?:opportunityIntake|opportunityOutcomes|knowledgeGardener)\b/g) ?? [];
  const rankingCalls = daemon.match(/\b(?:runOpportunityIntake|collectOpportunityCandidates|openOpportunityIntakePorts|openOpportunityOutcomePorts)\b/g) ?? [];
  assert.deepEqual([...new Set([...ports, ...rankingCalls])], []);
});
