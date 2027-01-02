/** Private component execution, separate from whole-fix adoption and causal efficacy. */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { basename, join as joinPath } from "node:path";
import { parse, type AnyNode } from "acorn";
import { ASSERTION_TEST_FILE, replacedPinHeld, type RefusedPin, type ReplacedPin } from "./fix-round-assertion-drop.js";
import { systemClock } from "./clock.js";
import { captureImportedModule, importedModuleOf, type ImportedModuleEvidence } from "./prevention-source-evidence.js";
import { fileURLToPath } from "node:url";
import type { RepairCostContext } from "./repair-cost-evidence.js";
import type { FixRoundCommentInput, FixRoundCommentResult, FixRoundCommentWriter } from "./fix-round-comment.js";

const COMPONENT = "ci-log-named-source-paths";
const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const time = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const token = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/.test(v);
const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const object = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const hashFunction = (fn: Function) => createHash("sha256").update(Function.prototype.toString.call(fn)).digest("hex");
const processInstanceId = randomUUID();

export interface CiRemedyComponent {
  caller: ImportedModuleEvidence;
  recorder: ImportedModuleEvidence;
  functionSha256: string;
  dependencies: { existsSyncSha256: string; joinSha256: string; importedModuleSha256: string; clockSha256: string; nodeVersion: string };
}
/** Capture the exact lexical function and imported dependencies once with the caller's source pin.
 * These hashes identify JS function representations; nodeVersion is not a binary attestation. */
export function captureCiRemedyComponent(caller: ImportedModuleEvidence | undefined,
  guard: Function, exists: Function, join: Function,
  recorder: ImportedModuleEvidence = captureImportedModule(fileURLToPath(import.meta.url),
    caller?.state === "observed" ? { source: "executing-module-git", revision: caller.revision } : undefined),
): CiRemedyComponent {
  return { caller: importedModuleOf(caller), recorder: importedModuleOf(recorder), functionSha256: hashFunction(guard),
    dependencies: { existsSyncSha256: hashFunction(exists), joinSha256: hashFunction(join),
      importedModuleSha256: hashFunction(importedModuleOf), clockSha256: hashFunction(systemClock.iso), nodeVersion: process.version } };
}

type Unavailable = { state: "unavailable"; reason: string };
export type CiRemedyExecution = { state: "observed"; version: "ci-remedy-execution-v1";
  component: typeof COMPONENT; lineageTask: "W1-T5801"; invocationId: string; at: string;
  processInstanceId: string; pid: number; callerRunId: string; identity: CiRemedyComponent;
  inputs: { failingChecks: number; matchedPaths: number; reachablePaths: number;
    ownership: "compared" | "no-base" | "unreadable" } } | Unavailable;

/** Call only after the real guard and main-ownership filter return, using their actual counts.
 * No log text, repository directory or named remedy path enters the evidence. */
export function recordCiRemedyExecution(identity: CiRemedyComponent, callerRunId: string,
  inputs: Extract<CiRemedyExecution, { state: "observed" }>["inputs"]): CiRemedyExecution {
  return ciRemedyExecutionOf({ state: "observed", version: "ci-remedy-execution-v1", component: COMPONENT,
    lineageTask: "W1-T5801", invocationId: randomUUID(), at: systemClock.iso(),
    processInstanceId, pid: process.pid, callerRunId, identity, inputs });
}

/** Strict projection: a name, a loaded function object or a missing field is not an execution. */
export function ciRemedyExecutionOf(value: unknown): CiRemedyExecution {
  const r = object(value), identity = object(r?.identity), dependencies = object(identity?.dependencies), inputs = object(r?.inputs);
  if (!r || !identity || !dependencies || !inputs) return { state: "unavailable", reason: "qualifying-component-execution-not-recorded" };
  const caller = importedModuleOf(identity.caller), recorder = importedModuleOf(identity.recorder);
  if (r?.state !== "observed" || r.version !== "ci-remedy-execution-v1" || r.component !== COMPONENT
    || r.lineageTask !== "W1-T5801" || !UUID.test(String(r.invocationId)) || !UUID.test(String(r.processInstanceId))
    || !count(r.pid) || r.pid === 0 || !token(r.callerRunId) || !time(r.at)
    || caller.state !== "observed" || caller.path !== "src/run-task.ts" || Date.parse(caller.capturedAt) > Date.parse(r.at)
    || recorder.state !== "observed" || recorder.path !== "src/lib/ci-remedy-execution.ts"
    || recorder.revision !== caller.revision || Date.parse(recorder.capturedAt) > Date.parse(r.at)
    || !SHA256.test(String(identity.functionSha256)) || !SHA256.test(String(dependencies.existsSyncSha256))
    || !SHA256.test(String(dependencies.joinSha256)) || !SHA256.test(String(dependencies.importedModuleSha256))
    || !SHA256.test(String(dependencies.clockSha256)) || typeof dependencies.nodeVersion !== "string"
    || !/^v\d+\.\d+\.\d+$/.test(dependencies.nodeVersion)
    || !count(inputs.failingChecks) || !count(inputs.matchedPaths) || !count(inputs.reachablePaths)
    || inputs.matchedPaths > 5 || inputs.reachablePaths > inputs.matchedPaths
    || (inputs.failingChecks === 0 && inputs.matchedPaths !== 0)
    || !["compared", "no-base", "unreadable"].includes(String(inputs.ownership))
    || (inputs.ownership === "unreadable" && inputs.reachablePaths !== 0))
    return { state: "unavailable", reason: "qualifying-component-execution-not-recorded" };
  return { state: "observed", version: "ci-remedy-execution-v1", component: COMPONENT, lineageTask: "W1-T5801",
    invocationId: String(r.invocationId), at: r.at, processInstanceId: String(r.processInstanceId), pid: r.pid,
    callerRunId: r.callerRunId, identity: { caller, recorder, functionSha256: String(identity!.functionSha256),
      dependencies: { existsSyncSha256: String(dependencies.existsSyncSha256), joinSha256: String(dependencies.joinSha256), importedModuleSha256: String(dependencies.importedModuleSha256), clockSha256: String(dependencies.clockSha256), nodeVersion: dependencies.nodeVersion } },
    inputs: { failingChecks: inputs.failingChecks, matchedPaths: inputs.matchedPaths, reachablePaths: inputs.reachablePaths,
      ownership: inputs.ownership as "compared" | "no-base" | "unreadable" } };
}

/** W1-T14628: a strike that answered red CI checks, through this component, reports its landed push on the PR's one
 *  fix-round comment. The site names the component, and each row the writer logs carries this execution's invocation
 *  id (or why none was recorded), so the comment row joins the `fix.remedy_path_execution` row of the same round.
 *  The fix round calls this once per landed push in place of its plain call, with the writer it was handed; the
 *  writer never throws. */
export function upsertCiRemedyRoundComment(execution: CiRemedyExecution, input: FixRoundCommentInput,
  log: (step: string, extra?: Record<string, unknown>) => void, upsertFixRoundComment: FixRoundCommentWriter): Promise<FixRoundCommentResult> {
  const remedy = execution.state === "observed" ? { remedy_invocation_id: execution.invocationId } : { remedy_execution: execution.reason };
  return upsertFixRoundComment({ ...input, round: { ...input.round, site: `${input.round.site} (${COMPONENT})` } },
    (step, extra) => log(step, { ...extra, ...remedy }));
}

interface ExecutionRow { step: string; ts: string | null; host: string | null; runId?: string | null;
  assignmentId: string | null; success: boolean | null; repair?: RepairCostContext; remedyExecution?: CiRemedyExecution }
/** BACKSTOP: per-pass retained component invocations. Overflow is explicit, never a fleet denominator. */
export const CI_REMEDY_EXECUTIONS_MAX = 128;

/** Uses the existing bounded ledger corpus. The registration's older whole-file identity remains
 * untouched. lineageTask is a historical reference, not certification that all of W1-T5801 runs. */
export function ciRemedyExecutionReport(rows: readonly ExecutionRow[], asOf: string) {
  type Work = { at: string; workerRunId: string; assignmentId: string; roundId: string; success: boolean };
  type Item = { host: string; execution: Extract<CiRemedyExecution, { state: "observed" }>; conflict: boolean;
    laterWork: { state: "observed"; outcomes: Work[] } | Unavailable };
  const records = new Map<string, Item>(), omitted = new Set<string>();
  const assignments = new Map<string, ExecutionRow[]>(), terminals = new Map<string, ExecutionRow[]>();
  const key = (row: ExecutionRow) => JSON.stringify([row.host, row.repair?.workerRunId, row.assignmentId,
    row.repair?.roundId, row.repair?.repo, row.repair?.number]);
  const validJoin = (row: ExecutionRow) => row.host !== null && row.assignmentId !== null && token(row.assignmentId)
    && row.repair?.rung === "fix" && token(row.repair.workerRunId) && token(row.repair.roundId)
    && row.repair.repo !== null && row.repair.number !== null && row.repair.assignmentObserved !== false;
  for (const row of rows) {
    if (!time(asOf) || !time(row.ts) || Date.parse(row.ts) > Date.parse(asOf) || row.host === null) continue;
    if (!["fix.remedy_path_execution", "worker.assignment"].includes(row.step)) continue;
    const execution = ciRemedyExecutionOf(row.remedyExecution);
    if (["fix.remedy_path_execution", "worker.assignment"].includes(row.step) && execution.state === "observed"
      && row.runId === execution.callerRunId && Date.parse(execution.at) <= Date.parse(row.ts)) {
      const id = JSON.stringify([row.host, execution.processInstanceId, execution.invocationId]);
      const old = records.get(id);
      if (old) old.conflict ||= JSON.stringify(old.execution) !== JSON.stringify(execution);
      else if (records.size < CI_REMEDY_EXECUTIONS_MAX) records.set(id, { host: row.host, execution, conflict: false,
        laterWork: { state: "unavailable", reason: "no-later-joined-worker-attempt" } });
      else omitted.add(id);
    }
  }
  // Index only assignments for the retained invocations, then only their terminals. Keeping
  // all fleet worker rows would duplicate the existing collector's largest join population.
  for (const row of rows) {
    if (row.step !== "worker.assignment" || !validJoin(row) || !time(row.ts) || Date.parse(row.ts) > Date.parse(asOf)) continue;
    const execution = ciRemedyExecutionOf(row.remedyExecution);
    if (execution.state !== "observed" || !records.has(JSON.stringify([row.host, execution.processInstanceId, execution.invocationId]))) continue;
    const group = assignments.get(key(row)) ?? []; group.push(row); assignments.set(key(row), group);
  }
  for (const row of rows) {
    if (row.step !== "worker.attempt" || !validJoin(row) || !time(row.ts) || Date.parse(row.ts) > Date.parse(asOf)
      || !assignments.has(key(row))) continue;
    const group = terminals.get(key(row)) ?? []; group.push(row); terminals.set(key(row), group);
  }
  for (const group of assignments.values()) {
    const assignment = group[0]!, execution = ciRemedyExecutionOf(assignment.remedyExecution);
    if (execution.state !== "observed" || assignment.runId !== execution.callerRunId
      || Date.parse(execution.at) > Date.parse(assignment.ts!)) continue;
    const item = records.get(JSON.stringify([assignment.host, execution.processInstanceId, execution.invocationId]));
    if (!item || item.conflict || execution.inputs.reachablePaths === 0) continue;
    if (group.some(row => row.ts !== assignment.ts || row.runId !== assignment.runId
      || JSON.stringify(ciRemedyExecutionOf(row.remedyExecution)) !== JSON.stringify(execution))) continue;
    const ends = terminals.get(key(assignment)) ?? [];
    if (new Set(ends.map(row => JSON.stringify([row.success, row.runId, Date.parse(row.ts!) >= Date.parse(assignment.ts!), ciRemedyExecutionOf(row.remedyExecution)]))).size !== 1) continue;
    const end = ends.find(row => row.runId === execution.callerRunId && typeof row.success === "boolean" && Date.parse(row.ts!) >= Date.parse(assignment.ts!)
      && JSON.stringify(ciRemedyExecutionOf(row.remedyExecution)) === JSON.stringify(execution));
    if (!end) continue;
    const outcome: Work = { at: end.ts!, workerRunId: end.repair!.workerRunId!, assignmentId: end.assignmentId!,
      roundId: end.repair!.roundId!, success: end.success! };
    if (item.laterWork.state !== "observed") item.laterWork = { state: "observed", outcomes: [] };
    item.laterWork.outcomes.push(outcome);
  }
  const items = [...records.values()].map(item => ({ host: item.host, execution: item.execution,
    eligible: item.execution.inputs.reachablePaths > 0, laterWork: item.conflict
      ? { state: "unavailable" as const, reason: "conflicting-component-execution-receipts" } : item.laterWork,
    basis: "named-component-invocation-and-joined-worker-attempt" as const, wholeFixAdoption: "not-certified" as const,
    efficacyClaim: "none" as const, history: "unavailable-retention-uncertified" as const }));
  return { state: items.length ? "observed-partial" : "unavailable", reason: !time(asOf) ? "invalid-observation-time"
    : items.length ? "component-execution-only-retention-uncertified" : "no-qualified-component-execution",
    omittedInvocations: omitted.size, records: items };
}

/** W1-T15064: the marker scripts/expiring-fixture-census.mjs prints on a crossing the base already carries. */
const BASE_INHERITED_MARKER = "[inherited from the base -- NOT this diff]";
const CENSUS_HEADLINE = /^expiring-fixture-census: (?:BLOCKED|CLEAR|OK) -- /;
const CROSSINGS_HEADLINE = /^expiring-fixture-census: BLOCKED -- (\d+) fixture\(s\) CROSS /;
const CROSSING_LINE = /^\s*- \S+:\d+\s.*\sgoes red\s/;
/** A red the base never owns: a census population drop, a failed test, a type error. */
const OTHER_RED = /^\s*- \S+: measured \d+ stamp\(s\), recorded \d+ \(|^\s*not ok \d|^\s*✖ |\berror TS\d+/;
const EXIT_ANNOTATION = /^Process completed with exit code \d+\.?$/;
const LOG_PREFIX = /^[^\t\n]*\t[^\t\n]*\t\S+ ?|^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]/g;

/** True when one failing step's log is the census's crossing report and the base owns every crossing in it. Any doubt
 *  is false: a report shorter than the count it states, an unmarked crossing, or another red beside it. */
function censusRedIsInherited(log: string): boolean {
  const lines: string[] = [], errorHeads: string[] = [], exitScripts: string[] = [];
  let script: string[] = [], inScript = false;
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.replace(ANSI_ESCAPE, "").replace(LOG_PREFIX, "");
    if (line.startsWith("##[group]Run ")) [script, inScript] = [[line.slice("##[group]Run ".length)], true];
    else if (line === "##[endgroup]") inScript = false;
    else if (inScript) script.push(line);
    const annotation = /^(?:##\[error\]|::error(?: [^:]*)?::)(.*)$/.exec(line);
    if (!annotation) { lines.push(line); continue; }
    const decoded = annotation[1]!.replace(/%0D/g, "\r").replace(/%0A/g, "\n").replace(/%25/g, "%").split(/\r?\n/);
    errorHeads.push(decoded[0]!);
    if (EXIT_ANNOTATION.test(decoded[0]!)) exitScripts.push(script.join("\n"));
    lines.push(...decoded);
  }
  const counts = new Set(lines.filter((line) => CENSUS_HEADLINE.test(line)).map((line) => CROSSINGS_HEADLINE.exec(line)?.[1]));
  const crossings = new Set(lines.filter((line) => CROSSING_LINE.test(line)).map((line) => line.trim()));
  return counts.size === 1 && Number([...counts][0]) === crossings.size && crossings.size > 0
    && [...crossings].every((line) => line.includes(BASE_INHERITED_MARKER))
    && !lines.some((line) => OTHER_RED.test(line))
    && errorHeads.every((head) => CROSSINGS_HEADLINE.test(head) || EXIT_ANNOTATION.test(head))
    && exitScripts.length <= 1 && exitScripts.every((run) => /\bnode\s+scripts\/expiring-fixture-census\.mjs\b/.test(run));
}

export interface RedStep { name: string; logTail: string; jobId?: string }

/** W1-T15064: when every red step a round would answer is base-inherited, writes `fix.round_skipped` and returns the
 *  step names; undefined means the round dispatches. A census step is judged on its COMPLETE job log, because `logTail`
 *  keeps only a region of it; a log that cannot be read leaves the region. `alreadySkipped` is a head whose same jobs
 *  were already judged, so their logs are not read twice. */
export async function skipBaseInheritedRound(failures: readonly RedStep[], readJobLog: (jobId: string) => Promise<string>,
  alreadySkipped: boolean, log: (step: string, extra?: Record<string, unknown>) => void,
  row: Record<string, unknown>): Promise<string[] | undefined> {
  if (failures.length === 0) return undefined;
  for (const failure of alreadySkipped ? [] : failures) {
    let text = failure.logTail;
    if (failure.jobId !== undefined && text.includes("expiring-fixture-census:")) {
      try {
        text = await readJobLog(failure.jobId);
      } catch (error) {
        log("fix.gate_read_error", { ...row, read: "base_inherited_job_log", check: failure.name, error: String(error) });
      }
    }
    if (!censusRedIsInherited(text)) return undefined;
  }
  const steps = [...new Set(failures.map((failure) => failure.name))];
  log("fix.round_skipped", { ...row, reason: "base_inherited", steps });
  return steps;
}

export const EXPECTATION_REWRITE = "fix-round-expectation-rewrite:";

/** Assertions whose second argument is the expected value; `throws` and `rejects` take a string there as a message. */
const COMPARISONS = new Set(["equal", "notEqual", "strictEqual", "notStrictEqual", "deepEqual", "notDeepEqual", "deepStrictEqual",
  "notDeepStrictEqual", "partialDeepStrictEqual", "match", "doesNotMatch", "throws", "doesNotThrow", "rejects", "doesNotReject"]);

/** One assertion: what it checks (`subject`), the values it expects (`values`), and where it sits. */
interface Expectation { title: string; subject: string; values: string[]; text: string }
/** What a name is computed from; `table` marks a loop or callback binding, whose rows are compared one by one. */
type Bindings = Map<string, { from: AnyNode; table: boolean } | undefined>;

const shapeOf = (node: unknown): string => JSON.stringify(node,
  (key, value) => ["start", "end", "raw"].includes(key) ? undefined : typeof value === "bigint" ? String(value) : value) ?? "";
const childrenOf = (node: AnyNode): AnyNode[] => Object.entries(node).flatMap(([key, value]) =>
  // A property name after `.`, or an object key, is not a read of a binding.
  (key === "property" && node.type === "MemberExpression" && !node.computed) || (key === "key" && node.type === "Property" && !node.computed)
    ? [] : (Array.isArray(value) ? value : [value]).filter((child): child is AnyNode => typeof child?.type === "string"));
const namesIn = (node: AnyNode): string[] => node.type === "Identifier" ? [node.name] : childrenOf(node).flatMap(namesIn);

/** The expected value and everything it is computed from: `const want = 2`, a table row, a constant derived from one. */
function valuesOf(node: AnyNode, bindings: Bindings, seen = new Set<string>()): string[] {
  return namesIn(node).flatMap((name) => {
    const bound = bindings.get(name);
    if (!bound || seen.has(name)) return [];
    seen.add(name);
    const direct = bound.from.type === "Identifier" ? bindings.get(bound.from.name)?.from : bound.from;
    // A table's rows stand alone, so a row the round adds keeps every expectation the table already stated.
    if (bound.table && direct?.type === "ArrayExpression") return [...direct.elements.map(shapeOf), ...valuesOf(direct, bindings, seen)];
    return [shapeOf(bound.from), ...valuesOf(bound.from, bindings, seen)];
  });
}

export type TypeScriptReadMode = "strip" | "transform";
const isTypeScriptPath = (path: string) => /\.[cm]?ts$/.test(path);

/** W1-T16627: how to read the sides of ONE comparison. Type stripping keeps offsets, so it goes first; Node's strip mode
 *  refuses syntax that emits code (a constructor parameter property), and then every side is read with `transform`, since
 *  it rewrites some syntax and a round that adds the first such construct must not read as a changed assertion. */
export function typeScriptReadMode(sides: readonly { source: string | undefined; path: string }[]): TypeScriptReadMode {
  for (const { source, path } of sides) {
    if (source === undefined || !isTypeScriptPath(path)) continue;
    try {
      stripTypeScriptTypes(source, { mode: "strip" });
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return "transform";
      // Any other failure is left for the parse that follows to report, as before.
    }
  }
  return "strip";
}

/** The JavaScript of a test file read in `mode`; a file that is not TypeScript is returned as it is. */
export function testSourceAsJs(source: string, path: string, mode: TypeScriptReadMode): string {
  return isTypeScriptPath(path) ? stripTypeScriptTypes(source, { mode }) : source;
}

/** Every assertion in a test file: `assert(…)`, `assert.x(…)`, `t.assert.x(…)`, a named `node:assert` import and
 *  `expect(…).x(…)`. The failure message is not part of it. */
function expectationsOf(source: string, path: string, mode: TypeScriptReadMode): Expectation[] {
  const js = testSourceAsJs(source, path, mode);
  const program = parse(js, { ecmaVersion: "latest", sourceType: "module" });
  const imported = new Map<string, string>();
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || !/^(?:node:)?assert(?:\/strict)?$/.test(String(node.source.value))) continue;
    for (const spec of node.specifiers) {
      if (spec.type === "ImportSpecifier" && spec.imported.type === "Identifier") imported.set(spec.local.name, spec.imported.name);
    }
  }
  const found: Expectation[] = [];
  const walk = (node: AnyNode, outer: Bindings, title: string, callee?: AnyNode): void => {
    let bindings = outer;
    const bind = (pattern: AnyNode, from: AnyNode | null | undefined, table = false) => {
      for (const name of namesIn(pattern)) bindings.set(name, from ? { from, table } : undefined);
    };
    if (node.type === "Program" || node.type === "BlockStatement") {
      bindings = new Map(outer);
      for (const statement of node.body) {
        const declared = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
        if (declared?.type === "VariableDeclaration") for (const one of declared.declarations) bind(one.id, one.init);
      }
    } else if (node.type === "ForOfStatement" || node.type === "ForInStatement") {
      bindings = new Map(outer);
      bind(node.left.type === "VariableDeclaration" ? node.left.declarations[0]!.id : node.left, node.right, true);
    } else if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration") {
      bindings = new Map(outer);
      for (const param of node.params) bind(param, callee?.type === "MemberExpression" ? callee.object as AnyNode : undefined, true);
    }
    let inner = title;
    if (node.type === "CallExpression") {
      const target = node.callee;
      const [label] = node.arguments;
      const verb = target.type === "Identifier" ? target.name : "";
      if (["test", "it", "describe", "suite"].includes(verb) && label?.type === "Literal") inner = `${title} ${String(label.value)}`.trim();
      const member = target.type === "MemberExpression" && target.property.type === "Identifier" ? target.property.name : undefined;
      let receiver: AnyNode = target as AnyNode;
      while (receiver.type === "MemberExpression") receiver = receiver.object as AnyNode;
      const onAssert = target.type === "MemberExpression" && (receiver.type === "Identifier" && receiver.name === "assert"
        || (target.object.type === "MemberExpression" && target.object.property.type === "Identifier" && target.object.property.name === "assert"));
      const method = onAssert ? member : verb === "assert" ? "ok" : imported.get(verb);
      const expects = receiver.type === "CallExpression" && receiver.callee.type === "Identifier" && receiver.callee.name === "expect";
      const text = js.slice(node.start, node.end).replace(/\s+/g, " ");
      const add = (subject: string, expected: readonly AnyNode[]) => found.push({ title: inner, subject, text,
        values: expected.flatMap((value) => [shapeOf(value), ...valuesOf(value, bindings)]) });
      const args = node.arguments as AnyNode[];
      const [first, second] = args;
      if (expects) add(shapeOf(target), args);
      else if (method !== undefined && COMPARISONS.has(method)) {
        const message = /(?:throws|Throw|rejects|Reject)$/.test(method)
          && (second?.type === "TemplateLiteral" || (second?.type === "Literal" && typeof second.value === "string"));
        // `strictEqual` is `equal` under the strict module, so re-spelling one cannot hide a new expected value.
        add(`${method.replace("strictEqual", "equal").replace("StrictEqual", "Equal")} ${shapeOf(first)}`,
          message || !second ? [] : [second]);
      } else if (method === "ok" && first?.type === "BinaryExpression") {
        add(`ok ${first.operator} ${shapeOf(first.left)}`, [first.right]);
      } else if (method !== undefined) add(`${method} ${shapeOf(first)}`, []);
    }
    for (const child of childrenOf(node)) {
      walk(child, bindings, inner, node.type === "CallExpression" && child !== node.callee ? node.callee as AnyNode : undefined);
    }
  };
  walk(program, new Map(), "");
  return found;
}

const keeps = (after: Expectation, before: Expectation) =>
  after.subject === before.subject && before.values.every((value) => after.values.includes(value));
const keyOf = (one: Expectation) => JSON.stringify([one.subject, one.values]);

/** Takes one entry of `left` that `one` pairs with: the same assertion in the same test, else (with `anywhere`) in any test. */
function takePair(left: Expectation[], one: Expectation, anywhere: boolean): boolean {
  const same = left.findIndex((other) => other.title === one.title && keyOf(other) === keyOf(one));
  const at = same >= 0 || !anywhere ? same : left.findIndex((other) => keyOf(other) === keyOf(one));
  if (at >= 0) left.splice(at, 1);
  return at >= 0;
}

/** W1-T17274: what main itself changed between its two versions, counted by copies, because two tests can hold one
 *  assertion and main may change only one of them. Copies in their own test are paired before any other. */
function mainsChange(oldMain: Expectation[], newMain: Expectation[]): { removed: Expectation[]; added: Expectation[] } {
  const added = [...newMain];
  const moved = oldMain.filter((one) => !takePair(added, one, false));
  return { removed: moved.filter((one) => !takePair(added, one, true)), added };
}

/** The assertions of `before` that `after` still makes with a different expected value. A deleted or added assertion is
 *  not a changed value. Across a merge (`oldMain`→`newMain`) the change main made is main's, not the round's. */
function changedExpectations(before: Expectation[], after: Expectation[], oldMain: Expectation[], newMain: Expectation[]): Expectation[] {
  const { removed, added } = oldMain.length > 0 ? mainsChange(oldMain, newMain) : { removed: [], added: [] };
  const kept = [...before], startTitles = new Set(before.map((one) => one.title));
  // Another test's equal copy is main's only when the start no longer has the test main changed.
  for (const one of removed) takePair(kept, one, !startTitles.has(one.title));
  const held = [...kept, ...added];
  const left = [...after];
  const take = (match: (one: Expectation) => boolean): Expectation | undefined => {
    const at = left.findIndex(match);
    return at >= 0 ? left.splice(at, 1)[0] : undefined;
  };
  // Unchanged in its own test first, so two tests holding one statement are told apart; then moved to another test.
  const missing = held.filter((one) => !take((other) => other.title === one.title && keeps(other, one)))
    .filter((one) => !take((other) => keeps(other, one)));
  const titles = new Set(after.map((one) => one.title));
  // Both sides' copies are expected, so a conflict resolved to one side's own text leaves nothing over to take here.
  return missing.filter((one) =>
    take((other) => other.subject === one.subject && (other.title === one.title || !titles.has(one.title))) !== undefined);
}

/** The strings the answered review finding is made of. */
const stringsIn = (value: unknown): string[] => typeof value === "string" ? [value]
  : value !== null && typeof value === "object" ? Object.values(value).flatMap(stringsIn) : [];

/** True when the finding names the test: its file by path or file name, or its title, as a `unit test:` proof does. */
function findingNames(finding: readonly string[], path: string, title: string): boolean {
  const file = new RegExp(`(?<![\\w.-])${basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
  return finding.some((text) => {
    const proof = /^\s*unit test:\s*(.+?)\s*$/i.exec(text.replace(/`/g, ""))?.[1];
    // A bare title counts only when it is long enough to be a title and not an ordinary word in the finding.
    return file.test(text) || (title !== "" && ((proof !== undefined && title.includes(proof)) || (title.length >= 24 && text.includes(title))));
  });
}

/** W1-T15067: what an `unread` report is about. `side` is set when git answered but that version of the test file does not
 *  parse, and `start` is then the file's text at the round's start; without `side`, the diff or the file was not read. */
export interface UnreadExpectation { cause: unknown; path?: string; side?: "start" | "round" | "main"; start?: string }

/**
 * W1-T15064 INVARIANT a-round-never-rewrites-a-test-expectation-unasked: the refusal for a round that changed an
 * existing test's expected value in a test `answered` (the review finding it answers) does not name, or undefined.
 * W1-T17631: an old expectation in a file a `replaces_pinned` entry names, holding that entry's value as a whole token, is
 * named by the task itself and is not refused.
 * The round runs from `base` to `head`, or to the worktree. A diff or file that cannot be read reports to `unread`, with
 * what was unread so the caller can refuse the round on it (W1-T15067). Each refused expectation is also added to `pins`.
 */
export async function readExpectationRewriteRefusal(
  git: (args: string[]) => Promise<string>, worktree: string, base: string, head: "HEAD" | undefined, answered: unknown,
  unread: (error: string, detail: UnreadExpectation) => void, replaced: readonly ReplacedPin[] = [], pins: RefusedPin[] = [],
): Promise<string | undefined> {
  const finding = stringsIn(answered);
  try {
    const optional = (args: string[]) => git(args).then((out) => out.trim(), () => undefined /* deliberate: git exits 1 when the ref is absent */);
    const tip = await optional(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]);
    const incoming = head ?? await optional(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]) ?? base;
    // Unreadable main ancestry excuses nothing: the round is then compared with `base` alone.
    const mainAt = async (ref: string) => tip === undefined ? undefined : await optional(["merge-base", ref, tip]);
    const [oldRef, newRef] = [await mainAt(base), await mainAt(incoming)];
    // A merge can undo main's change and leave a file as it was at `base`, so a merged main is diffed too.
    const changed = new Map<string, string>();
    for (const rev of newRef !== undefined && newRef !== oldRef ? [base, newRef] : [base]) {
      const status = (await git(["diff", "--name-status", "-z", "-M", "--diff-filter=MR", rev, ...(head ? [head] : []), "--"])).split("\0");
      for (let i = 0; i + 1 < status.length;) {
        const kind = status[i++]!, from = status[i++]!, path = kind.startsWith("R") ? status[i++]! : from;
        if (ASSERTION_TEST_FILE.test(from) && ASSERTION_TEST_FILE.test(path) && !changed.has(from)) changed.set(from, path);
      }
    }
    const at = async (ref: string | undefined, path: string) => ref === undefined || !(await git(["ls-tree", ref, "--", path])).trim()
      ? undefined : await git(["show", `${ref}:${path}`]);
    const refused: string[] = [];
    for (const [from, path] of changed) {
      try {
        const afterSource = head ? await at(head, path) : await readFile(joinPath(worktree, path), "utf8");
        const [start, oldSource, newSource] = [await at(base, from), await at(oldRef, from), await at(newRef, from)];
        // Both sides of the comparison are read in one mode.
        const mode = typeScriptReadMode([{ source: afterSource, path }, ...[start, oldSource, newSource].map((source) => ({ source, path: from }))]);
        const read = (side: UnreadExpectation["side"], source: string | undefined, file: string): Expectation[] | undefined => {
          try {
            return source === undefined ? [] : expectationsOf(source, file, mode);
          } catch (cause) {
            // Preserve the parser failure in the unread detail for a fail-closed refusal.
            unread(`${path}: ${String(cause)}`, { cause, path, side, start });
            return undefined;
          }
        };
        const before = read("start", start, from);
        const after = before && read("round", afterSource, path);
        if (before === undefined || after === undefined) continue;
        const oldMain = read("main", oldSource, from);
        const newMain = oldMain && read("main", newSource, from);
        // An unparseable main version excuses nothing: the round is then compared with its own start alone.
        const gone = changedExpectations(before, after, newMain ? oldMain ?? [] : [], newMain ?? [])
          .filter((one) => !findingNames(finding, from, one.title) && !findingNames(finding, path, one.title))
          // W1-T17631: a pinned value the task's replaces_pinned names in this file counts as named.
          .filter((one) => !replaced.some((pin) => replacedPinHeld(from, one.text, pin) || replacedPinHeld(path, one.text, pin)));
        refused.push(...gone.map((one) => `${from}: "${one.text}"`));
        // Counted by copies: a test that holds an assertion twice and keeps one of them replaced the other.
        const copies = (side: readonly Expectation[], one: Expectation) => side.filter((other) => other.title === one.title && other.text === one.text).length;
        pins.push(...gone.map((one) => ({ path: from, value: one.text,
          ...(copies(after, one) >= copies(before, one) ? { textStays: true as const } : {}) })));
      } catch (cause) {
        // Report each unreadable file so the caller can refuse the round with its read errors.
        unread(`${path}: ${String(cause)}`, { cause, path });
      }
    }
    return refused.length === 0 ? undefined
      : `${EXPECTATION_REWRITE} the round changes a test's expected value the answered finding does not name at ${refused.join("; ")}`;
  } catch (cause) {
    // The caller refuses an unreadable diff with the reason reported through `unread`.
    unread(String(cause), { cause });
    return undefined;
  }
}
