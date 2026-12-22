/**
 * W1-T12843: a garden that ledgered a failure in a row the overseer did not classify exited 0, so its pass counted as a
 * success and nobody was told. The config gardener's landing was refused that way on every day for three weeks.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { issueRevalidationGardenPass } from "#src/lib/garden-registry.js";
import { classifyGardenerStep, OVERSEER_STEP_PATTERN, productionGardenerOverseerPorts, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import type { IssueRevalidationPorts } from "#src/lib/issue-revalidation-garden.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { gitOrThrow } from "#scripts/lib/git.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import * as ratchet from "#scripts/write-only-ledger-step-ratchet.mjs";

const { scanLedgerSteps } = ratchet as unknown as {
  scanLedgerSteps: (sources: Array<{ path: string; text: string }>) => { emitted: Map<string, string[]> };
};
const HOUR = 3_600_000;
// The pass boundary that turns a classified failure into a non-zero exit is tested over these same rows in
// test/review/garden-domain-failure-is-not-success.test.ts, which already loads src/run-task.ts.
type Row = Record<string, unknown>;

/** Every step W1-T12843 names, and `plan.ops_landing_failed`, which came after it: [step, the garden's name, its kind]. */
const NOTICED: ReadonlyArray<readonly [step: string, name: string, kind: string]> = [
  ["flow.filing_failed", "flow", "filing_failed"],
  ["flake_incident.filing_failed", "flake_incident", "filing_failed"],
  ["evidence_coverage.filing_failed", "evidence_coverage", "filing_failed"],
  ["host_resource.file_failed", "host_resource", "filing_failed"],
  ["plan.ops_landing_failed", "plan", "filing_failed"],
  ["issue_revalidation.failed", "issue-revalidation", "failed"],
  ["issue_revalidation.action_failed", "issue-revalidation", "failed"],
  ["config.landing_refused", "config", "filing_failed"],
  ["redesign.garden_dispose_failed", "redesign", "failed"],
];

/** Failure-shaped steps of garden modules that fail no pass, each with the reason. `<name>` stands for any garden. */
const DELIBERATELY_UNCLASSIFIED: Readonly<Record<string, string>> = {
  "approve.release_refused": "the answer to an operator's own `rmd approve`, which the stuck-state garden reads and retries",
  "focus.flag_failed": "written by the daemon's focus reading, which is no registered garden and retries on its next reading",
  "garden.due_failed": "read from the registry's own row by name, beside garden.pass, so classifying it would count it twice",
  "garden.telemetry_failed": "a lost health event; the pass it describes still reports its own exit",
  "garden.unit_journal_failed": "a restart journal that could not be used; the units run again and the pass's result stands",
  "gardener_overseer.clear_failed": "the overseer never judges its own rows; the next pass retries the close",
  "gardener_overseer.overseer_failed": "the overseer never judges its own rows; the pass boundary reads this one by name",
  "host_resource.acr_login_failed": "a finding about a host, raised to the operator as its own issue",
  "host_resource.acr_login_clear_failed": "one issue left open; the next pass retries the close",
  "host_resource.state_backup_clear_failed": "one issue left open; the next pass retries the close",
  "host_resource.state_backup_failed": "a finding about a host, raised to the operator as its own issue",
  "queue_judge.escalation_close_failed": "one issue left open; the next pass retries the close",
  "queue_judge.row_refused": "one proposed row refused; a pass whose every row is refused writes queue-judge.gardener_failed",
  "scout.record_refused": "one drafted record left out; the pass files the others",
  "selector-shadow.cache_failed": "a warning from the log cache; the read goes to GitHub instead",
  "selector-shadow.pacing_failed": "the pass is done; only its next due time was not recorded",
  "selector-shadow.replay_failed": "the history replay is optional; its error is carried in the pass's own report",
  "test.evidence_failed": "the hourly feed is optional; its error is carried in the pass's own test.pass row",
  "<name>.garden_landing_preflight_refused": "the overseer reads the plan_pr.preflight_refused rows behind it as one class (W1-T12834)",
};

const FAILURE_SHAPED = /(?:_failed|_refused|\.failed|\.refused)$/;

test("W1-T12843 criterion 1: each listed failure row fails its pass and reaches the overseer's ladder under its garden", () => {
  for (const [step, name, kind] of NOTICED) {
    assert.deepEqual(classifyGardenerStep(step), { name, kind }, step);
    assert.match(JSON.stringify({ ts: "2026-12-17T00:00:00Z", step }), OVERSEER_STEP_PATTERN, `${step} passes the production prefilter`);
  }

  // The same rows, as the production reader takes them from the ledger: each garden is noticed, then healed.
  const root = makeTempDir("overseer-notices"), stateDir = join(root, "state"), now = Date.now();
  mkdirSync(stateDir);
  const observed: Row[] = [], escalations: Escalation[] = [];
  const write = (rows: Row[]): void => writeFileSync(join(stateDir, "ledger.ndjson"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const at = (ms: number): string => fixedClock(ms).iso();
  write(NOTICED.map(([step], i) => ({ ts: at(now - HOUR + i), step, error: "boom" })));
  const ports = productionGardenerOverseerPorts({ stateDir, repoRoot: root, owner: "o", repo: "r", fetch: () => ({}), log: (step, extra) => observed.push({ step, ...extra }) });
  const pass = (): void => void runGardenerOverseer({ stateDir, clock: fixedClock(now), readRows: ports.readRows, stateMtime: () => undefined,
    log: (step, extra) => observed.push({ step, ...extra }), escalate: (e) => { escalations.push(e); return "https://github.com/o/r/issues/1"; } });
  pass();
  const noticed = observed.filter((r) => r.step === "gardener_overseer.noticed");
  assert.deepEqual(noticed.map((r) => [r.gardener, r.kind]).sort(), [...new Set(NOTICED.map(([, name]) => name))].sort().map((name) => [name, "failure"]));

  // A refused landing also writes its scorecard, which must not read as the pass that clears the streak.
  rmSync(join(stateDir, "gardener-overseer.json"));
  observed.length = 0;
  write([{ ts: at(now - 2), step: "config.landing_refused", file: "plan/policy.yaml" }, { ts: at(now - 1), step: "config.scorecard", landing_refused: true }]);
  pass();
  assert.deepEqual(observed.filter((r) => r.step === "gardener_overseer.noticed").map((r) => r.gardener), ["config"]);
  assert.deepEqual(escalations, [], "a first notice is no escalation");
});

test("W1-T12843 criterion 1: the real issue-revalidation pass that only ledgers its failure is a failed pass", async () => {
  // The pass the registry builds, over ports whose issue list cannot be read: it ledgers the failure and returns normally.
  const stateDir = makeTempDir("overseer-real-pass"), rows: Row[] = [];
  const log = (step: string, extra?: Row): void => void rows.push({ step, ...extra });
  const ports = { policy: () => { throw new Error("the policy row is unreadable"); }, log } as unknown as IssueRevalidationPorts;
  await issueRevalidationGardenPass(stateDir, ports)();
  assert.deepEqual(rows.map((r) => [r.step, r.stage]), [["issue_revalidation.failed", "policy"]]);
  assert.equal(classifyGardenerStep(rows[0]!.step)?.kind, "failed");
});

test("W1-T12843 criterion 2: every step main classifies keeps its kind, and no other row is classified", () => {
  const kept: ReadonlyArray<readonly [string, string, string]> = [
    ["evidence_coverage.pass", "evidence_coverage", "pass"], ["selector-shadow.report", "selector-shadow", "pass"], ["flow.report", "flow", "pass"],
    ["machine_judge.failed", "machine_judge", "failed"], ["host_resource.failed", "host_resource", "failed"],
    ["retro.marker.advanced", "retro", "pass"], ["retro.no_op", "retro", "pass"], ["retro.error", "retro", "failed"], ["retro_aborted_integrity", "retro", "failed"],
    ["config.scorecard", "config", "pass"], ["config.gardener_failed", "config", "failed"], ["gate.garden_filing_failed", "gate", "filing_failed"],
    ["gate.garden_filing_escalated", "gate", "filing_escalated"], ["gate.gardener_judged", "gate", "judged"],
  ];
  for (const [step, name, kind] of kept) assert.deepEqual(classifyGardenerStep(step), { name, kind }, step);
  const clean = ["config.canary_expired", "flow.filing_deferred", "flow.regression_filed", "evidence_coverage.filed", "host_resource.filed", "host_resource.file_not_landed",
    "issue_revalidation.pass", "issue_revalidation.verdict", "plan.ops_landing", "gate.garden_refusal_attributed", "gardener_overseer.scorecard", "landing_refused",
    "fix.commit_refused", "sweep.fix.dispatch_failed", ...Object.keys(DELIBERATELY_UNCLASSIFIED).filter((step) => step !== "gardener_overseer.overseer_failed")];
  for (const step of clean) assert.equal(classifyGardenerStep(step.replace("<name>", "gate")), undefined, step);
});

/** Every failure-shaped step the garden modules of `sources` write; a name built from the garden's own reads `<name>`. */
function gardenFailureSteps(sources: Array<{ path: string; text: string }>): string[] {
  const garden = (path: string): boolean => /(?:^|\/)[^/]*garden[^/]*\.ts$/.test(path);
  const steps = new Set<string>();
  for (const [step, at] of scanLedgerSteps(sources).emitted) if (at.some(garden)) steps.add(step);
  for (const { text } of sources.filter(({ path }) => garden(path)))
    for (const [, suffix] of text.matchAll(/log\(`\$\{spec\.name\}\.([a-z_]+)`/g)) steps.add(`<name>.${suffix}`);
  return [...steps].filter((step) => FAILURE_SHAPED.test(step)).sort();
}
const unseen = (steps: readonly string[]): string[] =>
  steps.filter((step) => classifyGardenerStep(step.replace("<name>", "gate")) === undefined && !Object.hasOwn(DELIBERATELY_UNCLASSIFIED, step));

test("W1-T12843 criterion 3: every failure-shaped step a garden module writes is classified or listed with its reason", () => {
  const sources = gitOrThrow(["ls-files", "src"], { cwd: REPO_ROOT }).split("\n").filter((path: string) => path.endsWith(".ts"))
    .map((path: string) => ({ path, text: readFileSync(join(REPO_ROOT, path), "utf8") }));
  const written = gardenFailureSteps(sources);
  // Positive control: the census sees a plain literal, an exported constant and a name built from the garden's own.
  for (const step of ["evidence_coverage.filing_failed", "issue_revalidation.action_failed", "<name>.landing_refused", "<name>.gardener_failed"])
    assert.ok(written.includes(step), `the census reads ${step}`);
  assert.deepEqual(unseen(written), [], "classify it in src/lib/gardener-overseer.ts, or list it here with the reason it fails no pass");
  assert.deepEqual(Object.keys(DELIBERATELY_UNCLASSIFIED).filter((step) => !written.includes(step)), [], "a listed step nothing writes goes");
  for (const [step, reason] of Object.entries(DELIBERATELY_UNCLASSIFIED)) assert.ok(reason.trim().length > 20, `${step} says why`);

  // A new failure row in any garden module, by literal or by the garden's own name, is refused.
  const added = { path: "src/lib/new-gardener.ts", text: 'export const pass = (log: (s: string) => void, spec: { name: string }) => { log("new_garden.write_failed"); log(`${spec.name}.draft_refused`); };\n' };
  assert.deepEqual(unseen(gardenFailureSteps([...sources, added])), ["<name>.draft_refused", "new_garden.write_failed"]);
});
