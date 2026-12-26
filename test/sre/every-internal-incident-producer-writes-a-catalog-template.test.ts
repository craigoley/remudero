// test/sre/every-internal-incident-producer-writes-a-catalog-template.test.ts — W1-T14647: every in-process incident
// producer writes a source-literal catalog template id, so the SRE lane admits the fleet's own incidents instead of
// refusing every one (W1-T13131 left them all refused). Each row here is built by its producer's real function and
// read through the lane's real reader (incidentEventFromLedgerRow), gate (admitTemplatedEvents) and pass (runSreLanePass).
// @census-reads: src/ — every src file that writes an incident.event row, and each catalog literal's quotedFrom file.
// @source-text-subject: criterion 3's census reads each incident.event writer's own source; that source text IS its subject.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { ciIncidentEventLedgerLine, ciIncidentEventsFromLog, fingerprintCiTest, recordCheckRunOutcome } from "#src/lib/ci-incidents.js";
import { fixedClock } from "#src/lib/clock.js";
import { costAnomalyIncidentEvent, runningLongIncidentEvent } from "#src/lib/cost-anomaly.js";
import { feedbackDir, listFeedback } from "#src/lib/feedback.js";
import { evaluateFleetFlowDetectors, type FleetFlowDetector, type FleetFlowFinding } from "#src/lib/fleet-flow-detectors.js";
import { evaluateForeignPauseDetectors, FOREIGN_PAUSE_DETECTOR_ID } from "#src/lib/foreign-pause-detector.js";
import { INCIDENT_RULE_INPUTS, invariantFindingLedgerLine } from "#src/lib/incident-invariants.js";
import {
  INCIDENT_TEMPLATE_CATALOG,
  incidentTemplateCatalogProblems,
  incidentTemplateFingerprint,
  resolveIncidentTemplate,
  type IncidentTemplate,
} from "#src/lib/incident-templates.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { interventionFingerprint, interventionIncidentEvent } from "#src/lib/operator-interventions.js";
import { PR_BLOCKERS } from "#src/lib/pr-blocker.js";
import { UNPUBLISHED_VIEW_INCIDENT } from "#src/lib/read-model-worker.js";
import { SERVE_MEMORY_DIP_RULE_ID, SERVE_MEMORY_RELIEF_RULE_ID } from "#src/lib/serve-memory.js";
import {
  admitTemplatedEvents,
  incidentEventFromLedgerRow,
  incidentFeedbackId,
  incidentFeedbackOrigin,
  runSreLanePass,
  sreLaneOffPath,
  sreLaneRoom,
  sreLaneStorePath,
  type IncidentLedgerEvent,
  type SreLaneInput,
} from "#src/lib/sre-lane.js";
import { evaluateStrandedTaskDetectors, STRANDED_TASK_DETECTOR_ID } from "#src/lib/stranded-task-detector.js";
import { prStageStallIncidentRow, reconcileGapIncidentRow, reconcileUnreadableIncidentRow } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function scratch(t: TestContext, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `rmd-w14647-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "state"), { recursive: true });
  return dir;
}

function template(id: string): IncidentTemplate {
  const found = INCIDENT_TEMPLATE_CATALOG.find((entry) => entry.id === id);
  assert.ok(found, `fixture: ${id} is a catalog template`);
  return found;
}

// ── one row from each producer, built by its real function ─────────────────────────────────────

const FLOW_POLICY = { minSamples: 1, maxSamples: 10, longMs: HOUR };

function flowFinding(measured: number): FleetFlowFinding {
  return { name: "queue-wait", subject: "task=W1-T1", measured, bound: undefined, population: "queue", message: "task=W1-T1 waited" };
}

/** The fleet-flow evaluator learns a population on its first pass and fires on the second, over its own store. */
async function fleetFlowRow(stateDir: string): Promise<LedgerLine> {
  const detector: FleetFlowDetector = {
    id: "queue-wait", inputs: ["run.start"], policy: FLOW_POLICY,
    evaluate: (_rows, nowMs) => [flowFinding(nowMs === NOW - MIN ? 1 : 10)],
  };
  const written: LedgerLine[] = [];
  const input = { stateDir, detectors: [detector], readRows: () => [], writeEvent: (row: LedgerLine) => written.push(row) };
  assert.deepEqual(await evaluateFleetFlowDetectors({ ...input, nowMs: NOW - MIN }), [], "fixture: the first pass only learns");
  const [row] = await evaluateFleetFlowDetectors({ ...input, nowMs: NOW });
  assert.ok(row, "fixture: the second pass fires");
  return row;
}

function singleFinding(id: string, finding: FleetFlowFinding): FleetFlowDetector {
  return { id, inputs: ["daemon.pause"], policy: { ...FLOW_POLICY, longMs: DAY }, evaluate: () => [finding] };
}

async function foreignPauseRow(stateDir: string): Promise<LedgerLine> {
  const finding = { name: "foreign-pause", subject: "instance=core hold=2026-12-19T10:00:00Z", measured: 7200, bound: 3600, population: "hold", message: "instance=core held 2h" };
  const [row] = await evaluateForeignPauseDetectors({ stateDir, nowMs: NOW, detectors: [singleFinding(FOREIGN_PAUSE_DETECTOR_ID, finding)], readRows: () => [], writeEvent: () => {} });
  assert.ok(row, "fixture: the foreign-pause detector fires");
  return row;
}

async function strandedTaskRow(stateDir: string): Promise<LedgerLine> {
  const finding = { name: "stranded-task", subject: "task=W1-T2 since=2026-12-19T09:00:00Z", measured: 3, bound: 1, population: "task", message: "task=W1-T2 stranded" };
  const [row] = await evaluateStrandedTaskDetectors({ stateDir, nowMs: NOW, detectors: [singleFinding(STRANDED_TASK_DETECTOR_ID, finding)], readRows: () => [], writeEvent: () => {} });
  assert.ok(row, "fixture: the stranded-task detector fires");
  return row;
}

const TAP_LOG = ["not ok 1 - a flaky title", "  ---", "  location: '/repo/test/flaky.test.ts:3:1'", "  ...", ""].join("\n");

function ciRows(): { failure: LedgerLine; flake: LedgerLine } {
  const check = { sha: "abc1234", branch: "feature", name: "test" };
  const failed = recordCheckRunOutcome({ pending: {}, knownBrokenOnMain: {} }, { ...check, conclusion: "failure", log: TAP_LOG });
  const passed = recordCheckRunOutcome(failed.state, { ...check, conclusion: "success" });
  assert.equal(failed.events[0]?.kind, "test_failure", "fixture: the failing run is a test_failure");
  assert.equal(passed.events[0]?.kind, "flake", "fixture: the same sha passing is a flake");
  return { failure: ciIncidentEventLedgerLine(failed.events[0], NOW), flake: ciIncidentEventLedgerLine(passed.events[0], NOW) };
}

function costRow(taskClass: string, taskId = "W1-T3"): LedgerLine {
  return costAnomalyIncidentEvent({ runId: `R-${taskId}`, taskId, taskClass, costUsd: 9, medianCostUsd: 1, multiplier: 3, sampleSize: 12 });
}

function runningLongRow(taskClass: string): LedgerLine {
  return runningLongIncidentEvent({ runId: "R-long", taskId: "W1-T4", taskClass, elapsedMs: 9000, medianMs: 1000, multiplier: 3, sampleSize: 12 });
}

function interventionRow(target: string, nowMs = NOW): LedgerLine {
  return interventionIncidentEvent({ at: new Date(nowMs).toISOString(), surface: "control", action: "pause", target, actor: "operator", cause_class: "stuck-queue", source: "rmd" }, nowMs);
}

const invariantRow = (ruleId: string, message = "measured"): LedgerLine => invariantFindingLedgerLine({ ruleId, message, longMs: HOUR, shortMs: HOUR / 12 }, NOW);
const stallRow = (blocker: (typeof PR_BLOCKERS)[number], prNumber = 7, diagnosis = "no progress") =>
  prStageStallIncidentRow({ blocker, prNumber, signature: "no progress", diagnosis });
const gapRow = (pipeline: "ci" | "image" | "deploy" | "failure-latch", target = "abc1234") =>
  reconcileGapIncidentRow({ pipeline, target, desired: `published image containing ${target}`, gap_id: JSON.stringify([pipeline, target]), reason: "no run" }, "SWEEP-1");
const unreadableRow = (reason = "ledger.1.ndjson unreadable") => reconcileUnreadableIncidentRow({ reason, fingerprint: sha256(reason), stateDir: "/state" }, "SWEEP-1");

/** One row per producer and rule, each named by the producer that wrote it. */
async function everyProducerRow(stateDir: string): Promise<Array<{ producer: string; row: Record<string, unknown> }>> {
  const ci = ciRows();
  return [
    ...[...Object.keys(INCIDENT_RULE_INPUTS), SERVE_MEMORY_RELIEF_RULE_ID, SERVE_MEMORY_DIP_RULE_ID].map((rule) => ({ producer: `incident-invariants:${rule}`, row: invariantRow(rule) })),
    { producer: "fleet-flow-detectors", row: await fleetFlowRow(stateDir) },
    { producer: "foreign-pause-detector", row: await foreignPauseRow(stateDir) },
    { producer: "stranded-task-detector", row: await strandedTaskRow(stateDir) },
    { producer: "operator-interventions", row: interventionRow("queue") },
    { producer: "ci-incidents:test_failure", row: ci.failure },
    { producer: "ci-incidents:flake", row: ci.flake },
    { producer: "cost-anomaly:cost", row: costRow("implement") },
    { producer: "cost-anomaly:running_long", row: runningLongRow("implement") },
    ...PR_BLOCKERS.map((blocker) => ({ producer: `sweep:pr-stage-stall:${blocker}`, row: stallRow(blocker) })),
    ...(["ci", "image", "deploy", "failure-latch"] as const).map((pipeline) => ({ producer: `sweep:reconcile.${pipeline}`, row: gapRow(pipeline) })),
    { producer: "sweep:reconcile.unreadable", row: unreadableRow() },
  ];
}

const at = (row: Record<string, unknown>, ms: number): Record<string, unknown> => ({ ...row, ts: new Date(ms).toISOString() });

function laneEvent(row: Record<string, unknown>, ms = NOW): IncidentLedgerEvent {
  const event = incidentEventFromLedgerRow(at(row, ms), "core");
  assert.ok(event, `the lane reads the row: ${String(row.name)}`);
  return event;
}

function laneDeps(root: string, rows: () => Array<Record<string, unknown>>, overrides: Partial<SreLaneInput> = {}): SreLaneInput {
  return {
    stateDir: join(root, "state"), root, clock: fixedClock(NOW), detectors: [], readFlowRows: () => [], writeFlowEvent: () => {},
    readRoutingHistory: async () => [],
    readEvents: () => rows().map((row) => incidentEventFromLedgerRow(row, "core")).filter((e): e is IncidentLedgerEvent => e !== undefined),
    hasOpenTask: () => false, framesFor: () => [], mergedPrsSince: () => [], readLandedEntry: () => null,
    mergedLastDay: () => 10, log: () => {},
    ...overrides,
  };
}

function allText(dir: string): string {
  if (!existsSync(dir)) return "";
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

// ── the census (criterion 3): a text scan of src/ for incident.event writers ──────────────────

interface WriterProblem { file: string; line: number; problem: string }

/** HTTP ingest resolves a CLIENT's id against the catalog and writes the resolved one: the one named exception. */
const CENSUS_EXCEPTIONS: readonly string[] = ["src/lib/incident-events.ts"];

const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** The `{ ... }` enclosing `index`, by brace depth (template-literal `${}` braces balance). */
function enclosingObject(text: string, index: number): string | undefined {
  let depth = 0;
  let start = -1;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (text[i] === "}") depth += 1;
    else if (text[i] === "{") {
      if (depth === 0) { start = i; break; }
      depth -= 1;
    }
  }
  return start < 0 ? undefined : objectFrom(text, start);
}

function objectFrom(text: string, start: number): string | undefined {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}" && (depth -= 1) === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

/** The expression after `template_id:`, up to the next comma or close at its own depth. */
function propertyValue(object: string, from: number): string {
  let depth = 0;
  for (let i = from; i < object.length; i += 1) {
    const c = object[i];
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return object.slice(from, i).trim();
      depth -= 1;
    } else if (c === "," && depth === 0) return object.slice(from, i).trim();
  }
  return object.slice(from).trim();
}

/** The string literals a template_id expression can evaluate to: a literal, a ternary of literals, or a lookup into a
 *  same-file `const` table whose every value is a literal. Undefined when the value is not from a source literal. */
function literalIds(value: string, fileText: string): string[] | undefined {
  const plain = /^"([^"\\]*)"$/.exec(value);
  if (plain) return [plain[1]];
  const ternary = /^[^?"]+\?\s*"([^"\\]*)"\s*:\s*"([^"\\]*)"$/.exec(value);
  if (ternary) return [ternary[1], ternary[2]];
  const lookup = /^([A-Za-z_$][\w$]*)\[[^\]]+\]$/.exec(value);
  if (!lookup) return undefined;
  const declared = new RegExp(`\\bconst\\s+${lookup[1]}\\b[^=]*=\\s*\\{`).exec(fileText);
  if (!declared) return undefined;
  const table = objectFrom(fileText, declared.index + declared[0].length - 1);
  if (table === undefined) return undefined;
  const body = table.slice(1, -1).split(",").map((entry) => entry.trim()).filter(Boolean);
  const ids = body.map((entry) => /^(?:"[^"]*"|[\w$]+)\s*:\s*"([^"\\]*)"$/.exec(entry)?.[1]);
  return ids.length > 0 && ids.every((id): id is string => id !== undefined) ? ids : undefined;
}

/** Every incident.event writer in `files` that writes no source-literal catalog template id, named by file and line. */
function incidentWriterProblems(files: ReadonlyArray<{ path: string; text: string }>, catalogIds: ReadonlySet<string>): { sites: string[]; problems: WriterProblem[] } {
  const constants = new Set<string>();
  for (const { text } of files) {
    for (const m of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*"incident\.event"/g)) constants.add(m[1]);
  }
  const stepValue = ["\"incident\\.event\"", ...constants].join("|");
  const sites: string[] = [];
  const problems: WriterProblem[] = [];
  for (const { path, text } of files) {
    if (CENSUS_EXCEPTIONS.includes(path)) continue;
    const found: Array<{ index: number; object: string | undefined }> = [];
    for (const m of text.matchAll(new RegExp(`\\bstep\\s*:\\s*(?:${stepValue})(?![\\w$.])`, "g"))) {
      found.push({ index: m.index, object: enclosingObject(text, m.index) });
    }
    for (const m of text.matchAll(/\b[\w$]+\(\s*"incident\.event"\s*,\s*\{/g)) {
      found.push({ index: m.index, object: objectFrom(text, m.index + m[0].length - 1) });
    }
    for (const { index, object } of found) {
      // Prose about a writer is no writer: a match inside a comment line (or after `//` on its line) is skipped.
      const lineStart = text.lastIndexOf("\n", index) + 1;
      const before = text.slice(lineStart, index);
      if (/^\s*(?:\*|\/\*)/.test(before) || before.includes("//")) continue;
      const line = lineOf(text, index);
      sites.push(`${path}:${line}`);
      if (object === undefined) { problems.push({ file: path, line, problem: "its row object could not be read" }); continue; }
      const property = /\btemplate_id\s*:\s*/.exec(object);
      if (!property) { problems.push({ file: path, line, problem: "writes no template_id" }); continue; }
      const ids = literalIds(propertyValue(object, property.index + property[0].length), text);
      if (!ids) { problems.push({ file: path, line, problem: "its template_id is not a source string literal" }); continue; }
      for (const id of ids) if (!catalogIds.has(id)) problems.push({ file: path, line, problem: `template_id ${id} is not in the catalog` });
    }
  }
  return { sites, problems };
}

function srcFiles(dir = join(REPO_ROOT, "src")): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...srcFiles(full));
    else if (/\.(?:[cm]?ts|[cm]?js)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push({ path: relative(REPO_ROOT, full).split("\\").join("/"), text: readFileSync(full, "utf8") });
    }
  }
  return out;
}

const CATALOG_IDS = new Set(INCIDENT_TEMPLATE_CATALOG.map((entry) => entry.id));

// ── criterion 1 ────────────────────────────────────────────────────────────────────────────────

test("W1-T14647 criterion 1: every internal producer writes a source-literal template id that resolves for its row", async (t) => {
  const rows = await everyProducerRow(join(scratch(t, "c1"), "state"));
  for (const { producer, row } of rows) {
    assert.equal(typeof row.template_id, "string", `${producer}: writes a template_id`);
    const resolved = resolveIncidentTemplate({ templateId: row.template_id, kind: String(row.kind), source: row.source as string | undefined });
    assert.ok(resolved.ok, `${producer}: ${String(row.template_id)} resolves for kind ${String(row.kind)} and source ${String(row.source)}`);
  }
  // One entry per producer and rule: every invariant rule and every pr-stage-stall stage has its own template.
  const invariantIds = rows.filter((r) => r.producer.startsWith("incident-invariants:")).map((r) => r.row.template_id);
  assert.equal(new Set(invariantIds).size, Object.keys(INCIDENT_RULE_INPUTS).length + 2, "one template per invariant rule");
  const stallIds = rows.filter((r) => r.producer.startsWith("sweep:pr-stage-stall:")).map((r) => r.row.template_id);
  assert.equal(new Set(stallIds).size, PR_BLOCKERS.length, "one template per pr-stage-stall stage");
  assert.deepEqual(incidentTemplateCatalogProblems(INCIDENT_TEMPLATE_CATALOG), [], "the catalog stays well formed");
  // Each literal is quoted from its emitter: every fixed fragment between placeholders is in the quotedFrom file.
  for (const entry of INCIDENT_TEMPLATE_CATALOG) {
    const source = readFileSync(join(REPO_ROOT, entry.quotedFrom), "utf8");
    for (const fragment of entry.literal.split(/\{[a-z_]+\}/).map((f) => f.trim()).filter((f) => f.length > 2)) {
      assert.ok(source.includes(fragment), `${entry.id}: "${fragment}" is quoted from ${entry.quotedFrom}`);
    }
  }
  // The template id is a literal in each producer's own source (criterion 3's census, over the real tree).
  const { problems } = incidentWriterProblems(srcFiles(), CATALOG_IDS);
  assert.deepEqual(problems, [], "every writer names a catalog literal");
});

// ── criterion 2 ────────────────────────────────────────────────────────────────────────────────

test("W1-T14647 criterion 2: the lane admits one row from each producer and groups internal rows by template", async (t) => {
  const root = scratch(t, "c2");
  const rows = await everyProducerRow(join(root, "state"));
  const logs: string[] = [];
  const admission = admitTemplatedEvents(rows.map(({ row }) => laneEvent(row)), { stateDir: join(root, "state"), nowMs: NOW, log: (step) => logs.push(step) });
  assert.equal(admission.events.length, rows.length, "every producer's row is admitted");
  assert.deepEqual(admission.refused, { missing: 0, malformed: 0, unknown: 0, mismatched: 0 });
  assert.ok(!logs.includes("sre_lane.template_refused"), "no row is refused");

  // A gateway invariant row carried no fingerprint before; it is read and admitted, under its template's.
  const loopLag = invariantRow("loop-lag", "p99=900ms over 15 sample(s), bound=250ms");
  const loopLagTemplate = template("invariant.loop-lag");
  assert.equal(loopLag.fingerprint, incidentTemplateFingerprint(loopLagTemplate, "invariant"));
  assert.ok(admission.admitted.has(String(loopLag.fingerprint)), "the gateway invariant row is admitted, not dropped");

  // Two rows of one template with different rendered values are one incident; two templates are two.
  const pair = admitTemplatedEvents([laneEvent(costRow("implement")), laneEvent(costRow("review", "W1-T9")), laneEvent(runningLongRow("implement"))],
    { stateDir: join(root, "state"), nowMs: NOW, log: () => {} });
  const costFp = incidentTemplateFingerprint(template("anomaly.cost"), "anomaly");
  const longFp = incidentTemplateFingerprint(template("anomaly.running-long"), "anomaly");
  assert.notEqual(costRow("implement").fingerprint, costRow("review").fingerprint, "control: the producer's own fingerprints differ");
  assert.deepEqual([...pair.admitted.keys()].sort(), [costFp, longFp].sort(), "one incident per template");
  assert.equal(pair.events.filter((e) => e.fingerprint === costFp).length, 2, "both cost rows group under the cost template");

  // The read-model worker's unpublished-view row (noteUnpublishedRun) names its catalog literal; two units are one incident.
  const unpublished = (where: string): Record<string, unknown> => ({
    step: "incident.event", run_id: `INCIDENT-${UNPUBLISHED_VIEW_INCIDENT}-${where}`, task_id: "INCIDENT", source: "daemon", kind: UNPUBLISHED_VIEW_INCIDENT,
    name: `${UNPUBLISHED_VIEW_INCIDENT}:${where}`, template_id: "read-model.view-unpublished", fingerprint: sha256(where),
    message: `read-model unit ${where} has worked 5 view_builds windows without a ready build call; its longest healthy run is 2.`,
  });
  const views = admitTemplatedEvents([laneEvent(unpublished("fleet@all:views")), laneEvent(unpublished("board@all:projector"))],
    { stateDir: join(root, "state"), nowMs: NOW, log: () => {} });
  assert.deepEqual(views.refused, { missing: 0, malformed: 0, unknown: 0, mismatched: 0 }, "the read-model row is admitted, not refused");
  assert.deepEqual([...views.admitted.keys()], [incidentTemplateFingerprint(template("read-model.view-unpublished"), UNPUBLISHED_VIEW_INCIDENT)],
    "units with different rendered names group under one template");
});

// ── criterion 3 ────────────────────────────────────────────────────────────────────────────────

test("W1-T14647 criterion 3: the census names each incident.event writer with no catalog literal by file and line", () => {
  const without = { path: "src/lib/fixture.ts", text: ["const row = {", "  task_id: \"INCIDENT\",", "  step: \"incident.event\",", "  kind: \"flow\",", "};"].join("\n") };
  assert.deepEqual(incidentWriterProblems([without], CATALOG_IDS).problems, [{ file: "src/lib/fixture.ts", line: 3, problem: "writes no template_id" }]);
  const withLiteral = { ...without, text: without.text.replace("kind: \"flow\",", "kind: \"flow\", template_id: \"pr-stage-stall.conflict\",") };
  assert.deepEqual(incidentWriterProblems([withLiteral], CATALOG_IDS).problems, [], "the same writer with a catalog literal passes");
  const unknown = { ...without, text: without.text.replace("kind: \"flow\",", "kind: \"flow\", template_id: \"no.such-template\",") };
  assert.deepEqual(incidentWriterProblems([unknown], CATALOG_IDS).problems.map((p) => p.problem), ["template_id no.such-template is not in the catalog"]);
  const computed = { ...without, text: without.text.replace("kind: \"flow\",", "kind: \"flow\", template_id: client.id,") };
  assert.deepEqual(incidentWriterProblems([computed], CATALOG_IDS).problems.map((p) => p.problem), ["its template_id is not a source string literal"]);
  // Prose naming the step is no writer.
  assert.deepEqual(incidentWriterProblems([{ path: "src/lib/e.ts", text: "/**\n * writes `step: \"incident.event\"` rows\n */\n// step: \"incident.event\"\n" }], CATALOG_IDS),
    { sites: [], problems: [] });
  // A step constant equal to incident.event, and a logger called with the step, are writers too.
  const viaConstant = { path: "src/lib/b.ts", text: "export const MY_STEP = \"incident.event\";\nconst r = { step: MY_STEP, name: \"x\" };\n" };
  const viaCall = { path: "src/lib/c.ts", text: "log(\"incident.event\", {\n  kind: \"flow\",\n});\n" };
  assert.deepEqual(incidentWriterProblems([viaConstant, viaCall], CATALOG_IDS).problems.map((p) => `${p.file}:${p.line}`), ["src/lib/b.ts:2", "src/lib/c.ts:1"]);
  const table = { path: "src/lib/d.ts", text: "const IDS = { a: \"ci.flake\", b: \"ci.test-failure\" };\nconst r = { step: \"incident.event\", template_id: IDS[k] };\n" };
  assert.deepEqual(incidentWriterProblems([table], CATALOG_IDS).problems, [], "a same-file literal table of catalog ids passes");
  // HTTP ingest is the one named exception.
  assert.deepEqual(incidentWriterProblems([{ ...without, path: "src/lib/incident-events.ts" }], CATALOG_IDS).problems, []);

  // Over the real tree: the census sees every producer (a positive control on its corpus) and refuses none of them.
  const { sites, problems } = incidentWriterProblems(srcFiles(), CATALOG_IDS);
  const writerFiles = new Set(sites.map((site) => site.split(":")[0]));
  for (const file of ["src/lib/incident-invariants.ts", "src/lib/fleet-flow-detectors.ts", "src/lib/cost-anomaly.ts", "src/lib/ci-incidents.ts",
    "src/lib/foreign-pause-detector.ts", "src/lib/stranded-task-detector.ts", "src/lib/operator-interventions.ts", "src/lib/sweep.ts"]) {
    assert.ok(writerFiles.has(file), `the census reads ${file}'s writer`);
  }
  assert.ok(writerFiles.has("src/lib/read-model-worker.ts"), "the census reads the read-model worker's writer (noteUnpublishedRun)");
  // No writer is exempt but HTTP ingest: every problem the census finds fails, the read-model worker's included.
  assert.deepEqual(problems, []);
});

// ── criterion 4 ────────────────────────────────────────────────────────────────────────────────

test("W1-T14647 criterion 4: a missing, unknown, malformed or mismatched template is still refused, counted once, and redaction holds", async (t) => {
  const root = scratch(t, "c4-refuse");
  const ci = ciRows();
  const { template_id: _dropped, ...untemplated } = costRow("implement");
  const refusedRows = [
    at(untemplated, NOW - 50 * MIN),
    at({ ...costRow("review"), template_id: "anomaly.no-such" }, NOW - 40 * MIN),
    at({ ...costRow("plan"), template_id: 42 }, NOW - 30 * MIN),
    at({ ...ci.failure, kind: "flake" }, NOW - 20 * MIN),
    at({ ...invariantRow("loop-lag"), source: "daemon" }, NOW - 10 * MIN),
    // A lane-owned row keeps its own fingerprint, so an unpublishable one is still refused as malformed.
    at({ ...interventionRow("queue"), fingerprint: "not-hex" }, NOW - 5 * MIN),
  ];
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const ran: string[] = [];
  const deps = laneDeps(root, () => refusedRows, {
    log: (step, extra) => logs.push({ step, extra }),
    runbookPass: async (incident) => { ran.push(incident.fingerprint); return { outcome: "no_match", fileFeedback: true }; },
  });
  for (let pass = 0; pass < 3; pass++) assert.equal((await runSreLanePass(deps)).filed, undefined, `pass ${pass}: nothing refused is filed`);
  assert.deepEqual(logs.filter((l) => l.step === "sre_lane.template_refused").map((l) => l.extra),
    [{ refused: 6, missing: 1, unknown: 1, malformed: 2, mismatched: 2 }], "each refused row is counted once across passes");
  assert.deepEqual(ran, [], "a refusal never reaches a runbook");
  assert.equal(listFeedback(root).length, 0);

  // Publication: one template, its producer's message full of planted values, files the same bytes each time.
  const PLANTED_A = { secret: "k9Zq2x", path: "/home/alice/.ssh/id_rsa", branch: "feat/acme-launch", text: "customer acme overdue" };
  const PLANTED_B = { secret: "Qm7w1p", path: "/srv/bob/notes.txt", branch: "fix/globex-merger", text: "globex invoice disputed" };
  const filed: Array<{ raw: string; id: string; text: string }> = [];
  for (const [name, p] of [["c4-a", PLANTED_A], ["c4-b", PLANTED_B]] as const) {
    const scratchRoot = scratch(t, name);
    const planted = [
      at(costRow(`${p.text} ${p.path}`, `${p.branch}-${p.secret}`), NOW - 30 * MIN),
      at(costRow(`${p.secret} ${p.branch}`, p.path), NOW - 10 * MIN),
    ];
    const pass = await runSreLanePass(laneDeps(scratchRoot, () => planted));
    assert.equal(pass.filed, incidentTemplateFingerprint(template("anomaly.cost"), "anomaly"), `${name}: the cost anomaly is filed by its template`);
    const [entry] = listFeedback(scratchRoot);
    filed.push({ raw: entry.raw, id: entry.id, text: allText(feedbackDir(scratchRoot)) });
  }
  assert.equal(filed[0].raw, filed[1].raw, "changing a secret, a path, a branch or free text changes no published byte");
  assert.equal(filed[0].id, filed[1].id);
  assert.ok(filed[0].raw.includes(`Message template: ${template("anomaly.cost").literal}`), "control: the body is the resolved literal");
  for (const [i, p] of [PLANTED_A, PLANTED_B].entries()) {
    for (const value of Object.values(p)) assert.ok(!filed[i].text.includes(value), `no planted value is published: ${value}`);
  }
});

// ── criterion 5 ────────────────────────────────────────────────────────────────────────────────

test("W1-T14647 criterion 5: eligible producer incidents keep pause, pacing and dedupe over a 7-day replay", async (t) => {
  const loopLagFp = incidentTemplateFingerprint(template("invariant.loop-lag"), "invariant");
  const eligible = () => [at(invariantRow("loop-lag"), NOW - 20 * MIN)];
  const held = async (name: string, overrides: Partial<SreLaneInput>, before?: (root: string) => void) => {
    const root = scratch(t, `c5-${name}`);
    before?.(root);
    assert.equal((await runSreLanePass(laneDeps(root, eligible, overrides))).filed, undefined, `${name} holds an eligible producer incident`);
  };
  await held("paused", {}, (root) => writeFileSync(sreLaneOffPath(join(root, "state")), ""));
  await held("paced", { mergedLastDay: () => 0 });
  await held("open-task", { hasOpenTask: (fp) => fp === loopLagFp });
  await held("landed", {
    readLandedEntry: (id) => ({
      id, ts: new Date(NOW).toISOString(), raw: "landed", attachments: [], origin: incidentFeedbackOrigin(loopLagFp), status: "new",
      reply_to: null, proposal_pr: null, summary: null, expansion: null, submission_key: null, thread_id: null,
    }),
  });
  const openRoot = scratch(t, "c5-open");
  assert.equal((await runSreLanePass(laneDeps(openRoot, eligible))).filed, loopLagFp, "control: with no hold the producer incident files");
  assert.equal((await runSreLanePass(laneDeps(openRoot, eligible))).filed, undefined, "its own open feedback holds a second filing");

  // Replay: 7 days of producer rows, a pass every two hours, a fleet that merges two a day.
  const START = NOW - 7 * DAY;
  const ci = ciRows();
  const replay: Array<Record<string, unknown>> = [];
  const legacy = "5".repeat(64);
  for (let h = 0; h < 7 * 24; h += 1) {
    const ms = START + h * HOUR;
    if (h % 3 === 0) replay.push(at(invariantRow("loop-lag", `p99=${900 + h}ms`), ms));
    if (h % 5 === 0) replay.push(at({ ...ci.failure, fingerprint: fingerprintCiTest(`test/t${h}.test.ts`, `title ${h}`) }, ms));
    if (h % 12 === 0) replay.push(at(costRow(`class-${h}`), ms));
    if (h % 7 === 0) replay.push(at(stallRow(PR_BLOCKERS[h % PR_BLOCKERS.length], h, `diagnosis ${h}`), ms));
    if (h % 11 === 0) replay.push(at(gapRow("ci", `sha${h}`), ms));
    if (h % 4 === 0) replay.push(at({ task_id: "INCIDENT", step: "incident.event", fingerprint: legacy, kind: "http_5xx", source: "gateway", name: "Error", message: "legacy" }, ms));
  }
  const ciFp = incidentTemplateFingerprint(template("ci.test-failure"), "test_failure");
  const gapFp = incidentTemplateFingerprint(template("reconcile.ci"), "invariant");
  const root = scratch(t, "c5-replay");
  const storePath = sreLaneStorePath(join(root, "state"));
  writeFileSync(storePath, JSON.stringify({ [legacy]: { ts: "2026-11-01T00:00:00.000Z", count: 3 } }) + "\n");
  let clockMs = START;
  const filings: Array<{ ms: number; fp: string }> = [];
  const ran = new Set<string>();
  const deps = laneDeps(root, () => replay.filter((row) => Date.parse(String(row.ts)) <= clockMs), {
    clock: { now: () => clockMs } as SreLaneInput["clock"],
    mergedLastDay: () => 2,
    hasOpenTask: (fp) => fp === ciFp,
    readLandedEntry: (id) => (id === incidentFeedbackId(gapFp) ? {
      id, ts: new Date(START).toISOString(), raw: "landed", attachments: [], origin: incidentFeedbackOrigin(gapFp), status: "new",
      reply_to: null, proposal_pr: null, summary: null, expansion: null, submission_key: null, thread_id: null,
    } : null),
    runbookPass: async (incident) => { ran.add(incident.fingerprint); return { outcome: "no_match", fileFeedback: true }; },
  });
  for (clockMs = START + HOUR; clockMs <= NOW; clockMs += 2 * HOUR) {
    const store = existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf8")) as Record<string, { ts: string }> : {};
    const room = sreLaneRoom(2, Object.values(store).filter((d) => clockMs - Date.parse(d.ts) < DAY).length);
    const pass = await runSreLanePass(deps);
    if (pass.filed === undefined) continue;
    assert.ok(room > 0, `a pass files only with room under sreLaneRoom (at ${new Date(clockMs).toISOString()})`);
    filings.push({ ms: clockMs, fp: pass.filed });
  }
  for (const f of filings) {
    assert.ok(filings.filter((g) => g.ms > f.ms - DAY && g.ms <= f.ms).length <= 2, "never more filings a day than the fleet merged");
  }
  assert.ok(filings.length >= 10, `control: the pace, not a shortage of eligible incidents, bounded the replay (${filings.length} filings)`);
  const filedFps = filings.map((f) => f.fp);
  assert.equal(new Set(filedFps).size, filedFps.length, "a fingerprint with open feedback is never filed again");
  assert.ok(!filedFps.includes(ciFp), "a fingerprint with an open task is never filed");
  assert.ok(!filedFps.includes(gapFp), "a fingerprint with an open landed entry is never filed");
  assert.ok(!filedFps.includes(legacy) && !ran.has(legacy), "a refused legacy row is never filed and never starts a fix");
  assert.ok(filedFps.includes(loopLagFp) && filedFps.includes(incidentTemplateFingerprint(template("anomaly.cost"), "anomaly")),
    "control: the replay's eligible producer incidents do file");
  const store = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(store[legacy], { ts: "2026-11-01T00:00:00.000Z", count: 3 }, "a historical fingerprint's record is unchanged");
});

// ── criterion 6 ────────────────────────────────────────────────────────────────────────────────

test("W1-T14647 criterion 6: each producer keeps its own fingerprint and lane-owned rows group as before", async (t) => {
  const root = scratch(t, "c6");
  const ci = ciRows();
  // The CI flake fingerprint, the cost-anomaly class, the pr-stage-stall name hash, the reconcile gap id and the
  // reconcile.unreadable dedupe each keep origin/main's value, beside the template id the row now names.
  assert.deepEqual([ci.failure.template_id, ci.failure.fingerprint], ["ci.test-failure", fingerprintCiTest("/repo/test/flaky.test.ts", "a flaky title")]);
  assert.deepEqual([ci.flake.template_id, ci.flake.fingerprint], ["ci.flake", fingerprintCiTest("/repo/test/flaky.test.ts", "a flaky title")]);
  const cost = costRow("implement");
  assert.deepEqual([cost.template_id, cost.fingerprint], ["anomaly.cost", sha256("anomaly\u0000cost.anomaly:implement")]);
  assert.equal(cost.message, "task W1-T3 (run R-W1-T3) cost $9 against class \"implement\"'s median $1 (×3, n=12)", "the producer's message is unchanged");
  const long = runningLongRow("implement");
  assert.deepEqual([long.template_id, long.fingerprint], ["anomaly.running-long", sha256("anomaly\u0000run.running_long:implement")]);
  const stall = stallRow("conflict");
  assert.deepEqual([stall.template_id, stall.fingerprint, stall.message],
    ["pr-stage-stall.conflict", sha256("flow\u0000pr-stage-stall:conflict:no progress"), "pr=7 conflict: no progress"]);
  const gap = gapRow("image");
  assert.deepEqual([gap.template_id, gap.fingerprint], ["reconcile.image", sha256(JSON.stringify(["image", "abc1234"]))]);
  const unreadable = unreadableRow("history unreadable");
  assert.deepEqual([unreadable.template_id, unreadable.fingerprint], ["reconcile.unreadable", sha256("history unreadable")]);
  assert.equal(unreadable.message, "history unreadable — the fleet reconciler repairs nothing until it can read its history; move the named file out of the state dir (/state)");

  // Lane-owned flow and intervention rows name their lane template and are grouped by their OWN fingerprint, as before.
  const flow = await fleetFlowRow(join(root, "state"));
  assert.deepEqual([flow.template_id, flow.fingerprint], ["sre-lane.flow-finding", sha256("flow\u0000queue-wait")]);
  const intervention = interventionRow("queue");
  assert.deepEqual([intervention.template_id, intervention.fingerprint], ["sre-lane.intervention", interventionFingerprint("stuck-queue")]);
  const admission = admitTemplatedEvents([laneEvent(flow), laneEvent(intervention)], { stateDir: join(root, "state"), nowMs: NOW, log: () => {} });
  assert.deepEqual([...admission.admitted.keys()].sort(), [String(flow.fingerprint), String(intervention.fingerprint)].sort());

  // W1-T12836: an intervention class is re-filed when its count doubles, under its own fingerprint.
  const laneRoot = scratch(t, "c6-doubling");
  const keyed = (i: number) => at({ ...interventionRow(`target-${i}`, NOW - (10 - i) * MIN), intervention_key: `key-${i}` }, NOW - (10 - i) * MIN);
  const rows = [keyed(0), keyed(1)];
  const first = await runSreLanePass(laneDeps(laneRoot, () => rows));
  assert.equal(first.filed, intervention.fingerprint, "the intervention class files under its own fingerprint");
  rows.push(keyed(2), keyed(3));
  const second = await runSreLanePass(laneDeps(laneRoot, () => rows));
  assert.equal(second.filed, intervention.fingerprint, "its count doubled, so it is re-filed");
  assert.deepEqual(listFeedback(laneRoot).map((e) => e.id).sort(),
    [incidentFeedbackId(String(intervention.fingerprint)), `${incidentFeedbackId(String(intervention.fingerprint))}-n4`].sort());
});
