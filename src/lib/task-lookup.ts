import { createHash, hash } from "node:crypto";
import { join } from "node:path";
import { types } from "node:util";
import { preDispatchContractRevision } from "./dispatch-repair.js";
import { isSafeTaskId } from "./fleet-control.js";
import { defaultGitRunnerAsync, loadPlan, loadPlanAtRefAsync, loadPlanQuarantiningDuplicates, MOVED_FROM_VALUE, parseTasksFromJson, PlanError, TASK_RISKS, TASK_STATUSES, TASK_TYPES, taskIntentDigest, type Plan, type Task } from "./plan.js";
import { planDestinationRepository } from "./plan-destination.js";
import { readLastGoodOpsCatalogSnapshot, readOpsCatalogSnapshotAsync, type OpsCatalogApi, type OpsCatalogLastGood, type OpsCatalogReadOptions, type OpsCatalogSnapshot } from "./ops-catalog-source.js";
import type { PlanCriteriaAtHeadResult } from "./review.js";

/** Bind a detached fix to the full canonical ops record, independent of its checkout label. */
export function opsFixTaskContextDigest(task: Task): string {
  const fields = [taskIntentDigest(task), task.new_path_approval_ref ?? null, task.risk_ruling ?? null];
  return createHash("sha256").update("remudero:ops-fix-context-v1\0").update(JSON.stringify(fields)).digest("hex");
}

export interface TaskLookupOptions {
  stateDir?: string;
  api?: OpsCatalogApi;
  /** A dispatch plan whose task source labels carry the ops-blob provenance. */
  allowOpsSourceLabelLookup?: boolean;
  /** A caller that already read and pinned both catalogs can reuse that exact ops snapshot. */
  opsSnapshot?: OpsCatalogSnapshot;
  /** W1-T14564: where the ops reads keep their blobs and last good binding; omitted, as each read resolves it. */
  opsRead?: OpsCatalogReadOptions;
  /** W1-T14564: the last good snapshot reader a refused ops read falls back to; a test passes its own. */
  readLastGood?: typeof readLastGoodOpsCatalogSnapshot;
}
/** W1-T14564: an ops hit served from the last good snapshot: the refused read's reason and the snapshot's age. */
export interface TaskLookupLastGood { refusal: string; snapshotAgeMs: number }
export type TaskLookupResult =
  | { outcome: "found"; task: Task & { catalog?: "public" | "ops" }; catalog: "public" | "ops"; commit?: string;
    /** Present only when the fresh ops read was refused and the last good snapshot answered. */
    lastGood?: TaskLookupLastGood }
  | { outcome: "absent"; task?: undefined; catalog?: undefined }
  | { outcome: "unreadable"; reason: string; task?: undefined; catalog?: undefined };

// Keep the complete private snapshot off enumerable lookup results and serializers.
// Only the exact lookup result can recover the already-read Plan; no second reader is opened.
const opsLookupPlans = new WeakMap<object, Plan>();
const composedOpsIdsByIndex = new WeakMap<object, ReadonlySet<string>>();
export function opsPlanForLookup(result: TaskLookupResult): Plan | undefined {
  return result.outcome === "found" && result.catalog === "ops" ? opsLookupPlans.get(result) : undefined;
}

type CompositionRecordField = "id" | "title" | "repo" | "depends_on" | "type" | "risk" | "status" | "verify" | "dispatch_hold" | "priority";
export interface CompositionRecordFailure {
  taskId?: string;
  field: CompositionRecordField;
  side: "primary" | "secondary";
}

function invalidParsedTaskField(task: Task): CompositionRecordField | undefined {
  if (typeof task.id !== "string" || task.id.length === 0) return "id";
  if (typeof task.title !== "string" || task.title.length === 0) return "title";
  if (typeof task.repo !== "string" || task.repo.length === 0) return "repo";
  if (!Array.isArray(task.depends_on) || !task.depends_on.every(dependency => typeof dependency === "string")) return "depends_on";
  if (!TASK_TYPES.includes(task.type)) return "type";
  if (!TASK_RISKS.includes(task.risk)) return "risk";
  if (!TASK_STATUSES.includes(task.status)) return "status";
  if (task.verify !== "auto" && task.verify !== "human") return "verify";
  if (task.dispatch_hold !== undefined && typeof task.dispatch_hold !== "boolean") return "dispatch_hold";
  if (task.priority !== undefined && typeof task.priority !== "number") return "priority";
  return undefined;
}

/** W1-T13610: the canonical parser's verdict per serialized tasks content, so an unchanged plan is parsed once. Keyed
 *  on the content, never the object: an in-place change makes a new key. The public plan, the ops plan and one previous
 *  of each; the oldest entry goes first. A bound on entries, not on time. */
const KEPT_SNAPSHOT_VERDICTS = 4;
interface TaskVerdict { parsedId: string; snapshots: number }
interface SnapshotVerdict { valid: boolean; records: ReadonlyMap<string, TaskVerdict> }
const snapshotVerdicts = new Map<string, SnapshotVerdict>();
const taskVerdicts = new Map<string, TaskVerdict>();
let snapshotParses = 0;
let snapshotParsedTasks = 0;

/** How many snapshot misses needed a canonical parse in this process. */
export function snapshotParseCount(): number {
  return snapshotParses;
}

/** How many task records reached the canonical parser, including refusals. */
export function snapshotParsedTaskCount(): number {
  return snapshotParsedTasks;
}

/** How many distinct task contents the retained snapshots can vouch for. */
export function keptTaskVerdictCount(): number {
  return taskVerdicts.size;
}

/** One container's keys in order, or an array's length. Equal shapes are one object, so a shape is compared by identity. */
type PlanShape = readonly string[] | { readonly length: number };
/** One plan's tasks as last checked: each container's shape, then what it holds, depth first. No task is held. */
interface CheckedPlan { cells: unknown[]; verdict: boolean }

/** W1-T19136: what each list of tasks held when its verdict was reached. An entry leaves with its list, or when
 *  {@link KEPT_SNAPSHOT_VERDICTS} newer lists have come. */
const checkedPlans = new WeakMap<readonly Task[], CheckedPlan>();
const checkedOrder: WeakRef<readonly Task[]>[] = [];

/** The shapes met while one plan is written down, by key list or by length. */
type PlanShapes = Map<string | number, PlanShape>;

const isPlainList = (value: object): value is unknown[] => Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
/** True when `value`'s own values decide its text: an ordinary object or array that brings no `toJSON`. */
const isPlainContainer = (value: object): boolean =>
  (Object.getPrototypeOf(value) === Object.prototype || isPlainList(value)) && (value as { toJSON?: unknown }).toJSON === undefined;

function shapeFor(shapes: PlanShapes, name: string | number, make: () => PlanShape): PlanShape {
  let shape = shapes.get(name);
  if (shape === undefined) shapes.set(name, shape = make());
  return shape;
}

/** Writes `value` onto `cells`. False when it holds anything other than plain data: a getter, a proxy, a class
 *  instance, a function. */
function writeCells(value: unknown, cells: unknown[], shapes: PlanShapes): boolean {
  if (typeof value === "function") return false;
  if (value === null || typeof value !== "object") { cells.push(value); return true; }
  if (types.isProxy(value) || !isPlainContainer(value)) return false;
  if (isPlainList(value)) {
    const { length } = value;
    cells.push(shapeFor(shapes, length, () => ({ length })));
    for (let index = 0; index < length; index++) if (!writeCells(value[index], cells, shapes)) return false;
    return true;
  }
  const keys = Object.keys(value);
  for (const key of keys) if (Object.getOwnPropertyDescriptor(value, key)?.get !== undefined) return false;
  cells.push(shapeFor(shapes, keys.map(key => `${key.length}:${key}`).join(), () => keys));
  for (const key of keys) if (!writeCells((value as Record<string, unknown>)[key], cells, shapes)) return false;
  return true;
}

/** Where `value` ends in `cells` when it still holds exactly what they say, from `at` on; -1 when it does not. */
function matchCells(value: unknown, cells: readonly unknown[], at: number): number {
  const cell = cells[at];
  if (value === null || typeof value !== "object") return Object.is(cell, value) ? at + 1 : -1;
  if (cell === null || typeof cell !== "object" || !isPlainContainer(value)) return -1;
  const shape = cell as PlanShape;
  let next = at + 1;
  if (isPlainList(value)) {
    if (Array.isArray(shape) || value.length !== shape.length) return -1;
    for (let index = 0; index < value.length && next >= 0; index++) next = matchCells(value[index], cells, next);
    return next;
  }
  if (!Array.isArray(shape)) return -1;
  let index = 0;
  for (const key in value) {
    if (shape[index++] !== key) return -1;
    next = matchCells((value as Record<string, unknown>)[key], cells, next);
    if (next < 0) return -1;
  }
  return index === shape.length ? next : -1;
}

function keepChecked(tasks: readonly Task[], verdict: boolean): void {
  const cells: unknown[] = [];
  if (!writeCells(tasks, cells, new Map())) { checkedPlans.delete(tasks); return; }
  if (!checkedPlans.has(tasks)) checkedOrder.push(new WeakRef(tasks));
  checkedPlans.set(tasks, { cells, verdict });
  if (checkedOrder.length <= KEPT_SNAPSHOT_VERDICTS) return;
  const oldest = checkedOrder.shift()!.deref();
  if (oldest !== undefined) checkedPlans.delete(oldest);
}

/** INVARIANT unchanged-plan-is-compared-whole (W1-T19136): the kept verdict answers only for tasks that still hold,
 *  at every depth, the values it was reached on. Anything else is serialized and hashed as before. */
function canonicalParseVerdict(tasks: readonly Task[]): boolean {
  const checked = checkedPlans.get(tasks);
  if (checked !== undefined && matchCells(tasks, checked.cells, 0) === checked.cells.length) return checked.verdict;
  const verdict = hashedParseVerdict(tasks);
  if (verdict !== undefined) keepChecked(tasks, verdict);
  return verdict ?? false;
}

/** INVARIANT bounded-canonical-validation-memory (W1-T15570): tasks are serialized, hashed and visited one record at a
 *  time, so the scratch text never holds more than one task. The one-item array gives the task's text as a list element. */
function digestRecords(tasks: readonly Task[], visit?: (record: string, index: number) => void): string {
  const hash = createHash("sha256");
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index]!;
    const record = JSON.stringify([task]);
    hash.update(record, "utf8");
    visit?.(record, index);
  }
  return hash.digest("hex");
}

/** How many task ids the duplicate check holds at once, whatever the plan's size. */
const ID_CHUNK = 256;

/** True when two of the first `count` ids are equal. One chunk of ids is held at a time and compared with every later id. */
function hasRepeatedId(count: number, idAt: (index: number) => string): boolean {
  const chunk = new Set<string>();
  for (let start = 0; start < count; start += ID_CHUNK) {
    chunk.clear();
    for (let index = start; index < count; index++) {
      const id = idAt(index);
      if (chunk.has(id)) return true;
      if (index < start + ID_CHUNK) chunk.add(id);
    }
  }
  return false;
}

const canonicalRecordId = (record: string): string => parseTasksFromJson(record, "secondary catalog shadow snapshot")[0]!.id;

/** Only successful snapshots own record verdicts. Add their references before dropping an older snapshot's. */
function keepSnapshotVerdict(key: string, valid: boolean, records: Map<string, TaskVerdict>): void {
  if (!valid) records.clear();
  for (const [taskKey, record] of records) {
    record.snapshots++;
    taskVerdicts.set(taskKey, record);
  }
  snapshotVerdicts.set(key, { valid, records });
  if (snapshotVerdicts.size <= KEPT_SNAPSHOT_VERDICTS) return;
  const oldest = snapshotVerdicts.keys().next().value!;
  for (const [taskKey, record] of snapshotVerdicts.get(oldest)!.records) {
    if (--record.snapshots === 0) taskVerdicts.delete(taskKey);
  }
  snapshotVerdicts.delete(oldest);
}

/** Undefined when the tasks read differently a second time: they are refused, and nothing is kept for them. */
function hashedParseVerdict(tasks: readonly Task[]): boolean | undefined {
  const key = digestRecords(tasks);
  const kept = snapshotVerdicts.get(key);
  if (kept !== undefined) {
    snapshotVerdicts.delete(key);
    snapshotVerdicts.set(key, kept);
    return kept.valid;
  }
  let valid = true;
  let parsed = false;
  const records = new Map<string, TaskVerdict>();
  const rewrittenIds = new Map<number, string>();
  const inspected = digestRecords(tasks, (record, index) => {
    if (!valid) return;
    const taskKey = hash("sha256", record);
    let verdict = taskVerdicts.get(taskKey) ?? records.get(taskKey);
    try {
      if (verdict === undefined) {
        if (!parsed) {
          snapshotParses++;
          parsed = true;
        }
        snapshotParsedTasks++;
        verdict = { parsedId: canonicalRecordId(record), snapshots: 0 };
      }
      records.set(taskKey, verdict);
      if (verdict.parsedId !== tasks[index]!.id) rewrittenIds.set(index, verdict.parsedId);
    } catch (error: unknown) {
      // The parser refuses this text whenever it sees it, so its refusal is the verdict.
      void error;
      valid = false;
    }
  });
  // The parser sees one record at a time, so its duplicate check across records is made here.
  if (valid) valid = !hasRepeatedId(tasks.length, index => rewrittenIds.get(index) ?? tasks[index]!.id);
  // A snapshot that reads differently a later time is refused, and nothing is kept under either content.
  if (inspected !== key || (rewrittenIds.size > 0 && digestRecords(tasks) !== key)) return undefined;
  keepSnapshotVerdict(key, valid, records);
  return valid;
}

type MalformedComposition = { outcome: "malformed" } & (CompositionRecordFailure | { field?: undefined });

interface ValidatedPlan {
  tasks: Task[];
  byId: Map<string, Task>;
  records: readonly Task[];
}

const validatedPlans = new WeakMap<Plan, ValidatedPlan>();
const mapGet = Map.prototype.get;

/** Revision-store plans are frozen. A mutable record still needs the existing comparison at every depth. */
function isFrozenTaskData(value: unknown, seen: WeakSet<object>): boolean {
  if (value === null || typeof value !== "object") return typeof value !== "function";
  if (seen.has(value)) return true;
  if (types.isProxy(value) || !Object.isFrozen(value) || "toJSON" in value) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype && !isPlainList(value)) return false;
  seen.add(value);
  return Object.values(Object.getOwnPropertyDescriptors(value)).every(property =>
    "value" in property && isFrozenTaskData(property.value, seen));
}

function taskAt(tasks: Task[], index: number): Task | undefined {
  return Object.getOwnPropertyDescriptor(tasks, index)?.value as Task | undefined;
}

function immutableRecords(tasks: Task[]): readonly Task[] | undefined {
  const frozen = Object.isFrozen(tasks);
  const records: Task[] = [];
  const seen = new WeakSet<object>();
  for (let index = 0; index < tasks.length; index++) {
    const task = taskAt(tasks, index);
    if (task === undefined || !isFrozenTaskData(task, seen)) return undefined;
    if (!frozen) records.push(task);
  }
  return frozen ? tasks : records;
}

function matchesValidatedPlan(checked: ValidatedPlan, tasks: Task[], byId: Map<string, Task>): boolean {
  const { records } = checked;
  if (checked.tasks !== tasks || checked.byId !== byId || records.length !== tasks.length) return false;
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (records !== tasks && taskAt(tasks, index) !== record) return false;
    // A Map's entries can change even when the Map itself is frozen.
    if (byId.get(record.id) !== record) return false;
  }
  return true;
}

function malformedSnapshot(value: unknown, side: CompositionRecordFailure["side"]): MalformedComposition | undefined {
  const structural = { outcome: "malformed" } as const;
  try {
    if (value === null || typeof value !== "object") return structural;
    const plan = value as Plan;
    const { tasks, byId } = plan;
    if (!Array.isArray(tasks) || !(byId instanceof Map) || byId.size !== tasks.length) return structural;
    const checked = validatedPlans.get(plan);
    let records: readonly Task[] | undefined;
    // Only individual records are serialized. The list may supply a toJSON function, but an accessor could have effects.
    if (!types.isProxy(plan) && Object.getOwnPropertyDescriptor(plan, "tasks")?.value === tasks &&
        Object.getOwnPropertyDescriptor(plan, "byId")?.value === byId &&
        !types.isProxy(tasks) && isPlainList(tasks) && Object.getOwnPropertyDescriptor(tasks, "toJSON")?.get === undefined &&
        !("toJSON" in Array.prototype) && !types.isProxy(byId) &&
        Object.getPrototypeOf(byId) === Map.prototype && !Object.hasOwn(byId, "get") && byId.get === mapGet) {
      if (checked !== undefined && matchesValidatedPlan(checked, tasks, byId)) return undefined;
      records = immutableRecords(tasks);
    }
    if (checked !== undefined) validatedPlans.delete(plan);
    // A manually constructed snapshot can bypass parse-time constraints such as not_before and precondition.
    // Revalidate a detached serialization through the canonical plan parser before trusting any task.
    const canonical = records === undefined ? canonicalParseVerdict(plan.tasks) : hashedParseVerdict(tasks) === true;
    const repeatsWithin = (count: number): boolean => hasRepeatedId(count, index => plan.tasks[index]!.id);
    for (let index = 0; index < plan.tasks.length; index++) {
      const task = plan.tasks[index]!;
      if (task === null || typeof task !== "object") return structural;
      const field = invalidParsedTaskField(task);
      if (field === "id") {
        if (repeatsWithin(index)) return structural;
        let indexedId: string | undefined;
        for (const [id, record] of plan.byId) {
          if (record === task) { indexedId = id; break; }
        }
        return { outcome: "malformed", field, side, ...(isSafeTaskId(indexedId) ? { taskId: indexedId } : {}) };
      }
      if (plan.byId.get(task.id) !== task) return structural;
      if (field !== undefined) {
        // An id repeated up to here is the earlier fault, so it is the one answered.
        if (repeatsWithin(index + 1)) return structural;
        return { outcome: "malformed", field, side, ...(isSafeTaskId(task.id) ? { taskId: task.id } : {}) };
      }
    }
    // Unique task ids, exact byId identity for each task, and equal sizes prove the map has no extra entries.
    if (!canonical || repeatsWithin(plan.tasks.length)) return structural;
    if (records !== undefined) validatedPlans.set(plan, { tasks, byId, records });
    return undefined;
  } catch (error: unknown) {
    // A hostile snapshot getter/proxy is malformed; never expose its value or partially trust it.
    void error;
    return structural;
  }
}

/** W1-T13749: why one task is held out of a composition. The codes keep the names the whole-catalog refusal had. */
export type CompositionHoldReason = "duplicate_task_id" | "invalid_cross_catalog_dependency";
/** The edge that holds a task: its own, or the one a task it depends on (directly or through another) is held by. */
export interface CompositionHold {
  reason: CompositionHoldReason;
  /** The record whose own edge is invalid: an id both catalogs hold, or the task naming the bad dependency. */
  task: string;
  /** The id that task's depends_on names: one neither catalog holds, or an ops id a public task names. */
  dependsOn?: string;
}
/** The edge as one line: `TASK -> DEPENDENCY`, or `TASK in both catalogs` for a duplicate. */
export function compositionHoldEdge(hold: CompositionHold): string {
  return hold.dependsOn === undefined ? `${hold.task} in both catalogs` : `${hold.task} -> ${hold.dependsOn}`;
}

type SecondaryComposition =
  | { outcome: "ok"; plan: Plan; secondaryIds: ReadonlySet<string>; pendingMoveIds: ReadonlySet<string>;
    held: ReadonlyMap<string, CompositionHold> }
  | MalformedComposition;

/** One atomic graph rule shared by observation and explicit live selection.
 *  W1-T13680: an id both catalogs hold whose ops copy carries a valid moved_from is a PENDING MOVE: it is in neither
 *  the composed tasks nor secondaryIds, so neither copy is a dispatch candidate, and every other ops task still
 *  composes. A shared id without that provenance is still a duplicate.
 *  W1-T13749: a bad edge holds its own task, never the catalog. A duplicate holds both copies (duplicate_task_id); a
 *  public task naming an ops id, and an ops task naming an id neither catalog holds once pending moves are removed,
 *  are held (invalid_cross_catalog_dependency). Every task depending on a held one, directly or through another, is
 *  held by the same edge. A held id is in neither the composed tasks nor secondaryIds; every other task composes as
 *  before. Only a snapshot failing the canonical check still refuses the whole composition, as malformed. */
export function composeSecondaryPlan(primary: Plan, secondary: Plan): SecondaryComposition {
  const malformed = malformedSnapshot(primary, "primary") ?? malformedSnapshot(secondary, "secondary");
  if (malformed !== undefined) return malformed;
  const primaryIds = new Set(primary.tasks.map(task => task.id));
  const held = new Map<string, CompositionHold>();
  const pendingMoveIds = new Set<string>();
  for (const task of secondary.tasks) {
    if (!primaryIds.has(task.id)) continue;
    if (task.moved_from !== undefined && MOVED_FROM_VALUE.test(task.moved_from)) pendingMoveIds.add(task.id);
    else held.set(task.id, { reason: "duplicate_task_id", task: task.id });
  }
  const opsOnlyIds = new Set(secondary.tasks.filter(task => !primaryIds.has(task.id)).map(task => task.id));
  const candidates = [...primary.tasks.filter(task => !pendingMoveIds.has(task.id)),
    ...secondary.tasks.filter(task => opsOnlyIds.has(task.id))];
  for (const task of candidates) {
    if (held.has(task.id)) continue;
    const ops = opsOnlyIds.has(task.id);
    const bad = task.depends_on.find(id => ops ? !primaryIds.has(id) && !opsOnlyIds.has(id) : opsOnlyIds.has(id));
    if (bad !== undefined) held.set(task.id, { reason: "invalid_cross_catalog_dependency", task: task.id, dependsOn: bad });
  }
  // Close the held set over dependants until it stops growing; each inherits the edge of its first held dependency.
  for (let grew = held.size > 0; grew;) {
    grew = false;
    for (const task of candidates) {
      if (held.has(task.id)) continue;
      const via = task.depends_on.find(id => held.has(id));
      if (via !== undefined) { held.set(task.id, held.get(via)!); grew = true; }
    }
  }
  const tasks = candidates.filter(task => !held.has(task.id));
  const secondaryIds = new Set([...opsOnlyIds].filter(id => !held.has(id)));
  const byId = new Map(tasks.map(task => [task.id, task]));
  composedOpsIdsByIndex.set(byId, secondaryIds);
  return { outcome: "ok", secondaryIds, pendingMoveIds, held, plan: { tasks, byId } };
}

export function isOpsCatalogSourceLabel(path: Task["sourcePath"]): boolean {
  return typeof path === "string" && /^tasks(?:\.yaml|\.d\/[^/]+)$/.test(path);
}

/** Resolve a task from the supplied plan first. Only a miss can open the remote ops reader. */
export async function findTaskInCatalogs(taskId: string, sources: TaskLookupOptions & Pick<Plan, "byId">): Promise<TaskLookupResult> {
  let selected: Task | undefined;
  try { selected = sources.byId.get(taskId); }
  catch (error) {
    // The public read failed, not the task lookup: retain that distinction without echoing plan bytes.
    return { outcome: "unreadable", reason: error instanceof Error ? "public-plan-error" : "public-plan-thrown" };
  }
  if (selected !== undefined) {
    const selectedCatalog = (selected as Task & { catalog?: unknown }).catalog;
    if (!isOpsCatalogSourceLabel(selected.sourcePath)) return { outcome: "found", task: selected, catalog: "public" };
    const composedOps = composedOpsIdsByIndex.get(sources.byId)?.has(taskId) === true;
    if (selectedCatalog !== "ops" && !composedOps && sources.allowOpsSourceLabelLookup !== true) {
      return { outcome: "found", task: selected, catalog: "public" };
    }
    return bindComposedOpsTask(selected, sources);
  }
  const destination = planDestinationRepository(sources.stateDir);
  if (destination.outcome === "off") return { outcome: "absent" };
  if (destination.outcome === "unreadable") return { outcome: "unreadable", reason: "destination-unreadable" };
  const target = { repository: `${destination.owner}/${destination.repo}` };
  const snapshot = sources.opsSnapshot ?? await readOpsCatalogSnapshotAsync(target, sources.api, sources.opsRead);
  if (snapshot.outcome !== "ok" || snapshot.plan === undefined) {
    return lastGoodLookup(taskId, `ops-${snapshot.outcome}`, target, sources);
  }
  const task = snapshot.plan.byId.get(taskId);
  if (task === undefined) return { outcome: "absent" };
  return foundOpsTask(task, snapshot.plan, snapshot.binding?.commit);
}

async function bindComposedOpsTask(task: Task, sources: TaskLookupOptions): Promise<TaskLookupResult> {
  const unreadable = { outcome: "unreadable", reason: "composed-ops-source-unavailable" } as const;
  let snapshot: OpsCatalogSnapshot | OpsCatalogLastGood | undefined = sources.opsSnapshot;
  if (snapshot === undefined) {
    const destination = planDestinationRepository(sources.stateDir);
    if (destination.outcome !== "named") return unreadable;
    snapshot = await readLastGoodOpsCatalogSnapshot({ repository: `${destination.owner}/${destination.repo}` },
      sources.api, { stateDir: sources.stateDir, ...sources.opsRead });
  }
  if (snapshot.outcome !== "ok" || snapshot.binding === undefined || snapshot.plan === undefined) return unreadable;
  // The daemon's accepted binding and verified blobs are local to the instance. Compare the
  // full record and its label before using the binding. Child snapshots omit undefined fields.
  const boundTask = snapshot.plan.byId.get(task.id);
  if (boundTask === undefined || boundTask.sourcePath !== task.sourcePath ||
      preDispatchContractRevision(boundTask) !== preDispatchContractRevision(task)) {
    return unreadable;
  }
  return foundOpsTask(task, snapshot.plan, snapshot.binding.commit);
}

function foundOpsTask(task: Task, plan: Plan, commit: string | undefined): TaskLookupResult {
  const result: Extract<TaskLookupResult, { outcome: "found" }> = {
    outcome: "found", task: { ...task, catalog: "ops" }, catalog: "ops", commit,
  };
  opsLookupPlans.set(result, plan);
  return result;
}

/**
 * W1-T14564 (operator ruling 2026-11-23): a refused ops read never stops core work. The last good snapshot answers a
 * hit, with the refusal and the snapshot's age on the result. With no snapshot, or a miss in it (a task filed since
 * cannot be proved absent), the answer is today's unreadable: a refusal is never read as an empty catalog.
 */
async function lastGoodLookup(taskId: string, reason: string, target: { repository: string }, sources: TaskLookupOptions): Promise<TaskLookupResult> {
  const lastGood = await (sources.readLastGood ?? readLastGoodOpsCatalogSnapshot)(target, sources.api, sources.opsRead);
  const task = lastGood.outcome === "ok" ? lastGood.plan?.byId.get(taskId) : undefined;
  if (lastGood.outcome !== "ok" || lastGood.plan === undefined || task === undefined) return { outcome: "unreadable", reason };
  const result: Extract<TaskLookupResult, { outcome: "found" }> = {
    outcome: "found", task: { ...task, catalog: "ops" }, catalog: "ops", commit: lastGood.binding?.commit,
    lastGood: { refusal: reason, snapshotAgeMs: lastGood.ageMs },
  };
  opsLookupPlans.set(result, lastGood.plan);
  return result;
}

export type TaskReleasePlan =
  | { outcome: "found"; catalog: "public" | "ops"; plan: Plan }
  | { outcome: "held"; hold: CompositionHold }
  | Extract<TaskLookupResult, { outcome: "absent" | "unreadable" }>;

/**
 * W1-T13386: the plan an operator's release of `taskId` reads and pins from. A task the public plan holds keeps
 * that plan. A task only the ops catalog holds gets the plan the daemon's tick
 * dispatches from (`composeSecondaryPlan` over the same two plans), so the pinned record is the one the tick
 * hashes. Two plans the tick cannot compose (a malformed snapshot) are `unreadable` with the reason
 * `compose-<the tick's outcome code>`; the `compose-` prefix keeps that apart from a catalog read that failed
 * (`ops-<outcome>`). W1-T13749: an ops task the composition holds is `held` with its edge, so it is never released
 * while the tick holds it, and a sound ops task beside it is `found` as if the bad edge were absent.
 * W1-T13785: a public hit while a destination is named reads the ops catalog too, because the tick holds public
 * records as well (a duplicate's public copy, a public task naming an ops id, and their dependants). A public task
 * the composition holds is `held`. A sound public hit, an off destination, an unreadable ops catalog or a
 * malformed composition keeps the public plan. Approve selects the checkout with the strict loader, then checks
 * the public catalog view for holds before falling back to a strictly valid view of that checkout for a release.
 */
export async function findReleasePlanInCatalogs(
  taskId: string, publicPlan: Plan, sources: TaskLookupOptions = {}, mode: "release" | "fix-dispatch" = "release",
): Promise<TaskReleasePlan> {
  const lookup = await findTaskInCatalogs(taskId, { ...sources, byId: publicPlan.byId });
  if (lookup.outcome !== "found") return lookup;
  if (lookup.catalog === "public") {
    const composition = await readReleaseComposition(publicPlan, sources);
    if (mode === "fix-dispatch" && composition?.outcome === "ok" && composition.pendingMoveIds.has(taskId)) {
      return { outcome: "unreadable", reason: "pending-catalog-move" };
    }
    const hold = composition?.outcome === "ok" ? composition.held.get(taskId) : undefined;
    return hold === undefined ? { outcome: "found", catalog: "public", plan: publicPlan } : { outcome: "held", hold };
  }
  // W1-T14564: a release pins the record the tick hashes, so one from the last good snapshot keeps the refusal.
  if (lookup.lastGood !== undefined) return { outcome: "unreadable", reason: lookup.lastGood.refusal };
  // An ops hit always kept its snapshot; were one ever missing, the composer reads it as malformed.
  const composition = composeSecondaryPlan(publicPlan, opsPlanForLookup(lookup) as Plan);
  if (composition.outcome !== "ok") return { outcome: "unreadable", reason: `compose-${composition.outcome}` };
  const hold = composition.held.get(taskId);
  if (hold !== undefined) return { outcome: "held", hold };
  return { outcome: "found", catalog: "ops", plan: composition.plan };
}

/** W1-T14641: the plan the verify-human cadence judges and releases from, and why it holds no ops record when it does not. */
export interface VerifyHumanCadencePlan {
  /** Every public record as the public plan holds it, plus each ops record the dispatch tick composes. */
  plan: Plan;
  /** The ops records in `plan`; empty when the ops catalog is off or refused. */
  opsIds: ReadonlySet<string>;
  /** The destination's checkout, where an ops record's filing history is read. */
  opsCheckoutDir?: string;
  /** Present only when a destination is named and its catalog is not judged this pass: the refusal's name. */
  opsRefusal?: string;
}

/**
 * W1-T14641: the verify-human cadence's shard source. A named destination's ops snapshot is composed with the public
 * plan by {@link composeSecondaryPlan}, the rule the dispatch tick composes by, so a release written against a record
 * here pins the record the tick's release reader hashes. Each ops record it composes joins the public records, which
 * stay exactly as the public plan holds them. INVARIANT unreadable-ops-judges-public-only: an unreadable destination, a
 * refused snapshot or a malformed composition answers the public plan itself, with the refusal named. The snapshot's
 * fields stay in this host's memory: nothing here writes a record anywhere.
 */
export async function readVerifyHumanCadencePlan(publicPlan: Plan, sources: TaskLookupOptions = {}): Promise<VerifyHumanCadencePlan> {
  const publicOnly = (opsRefusal: string | undefined): VerifyHumanCadencePlan =>
    ({ plan: publicPlan, opsIds: new Set(), ...(opsRefusal === undefined ? {} : { opsRefusal }) });
  const destination = planDestinationRepository(sources.stateDir);
  if (destination.outcome === "off") return publicOnly(undefined);
  if (destination.outcome === "unreadable") return publicOnly("destination-unreadable");
  const snapshot = sources.opsSnapshot
    ?? await readOpsCatalogSnapshotAsync({ repository: `${destination.owner}/${destination.repo}` }, sources.api, sources.opsRead);
  if (snapshot.outcome !== "ok" || snapshot.plan === undefined) return publicOnly(`ops-${snapshot.outcome === "ok" ? "unreadable" : snapshot.outcome}`);
  const composition = composeSecondaryPlan(publicPlan, snapshot.plan);
  if (composition.outcome !== "ok") return publicOnly(`compose-${composition.outcome}`);
  const tasks = [...publicPlan.tasks, ...snapshot.plan.tasks.filter(task => composition.secondaryIds.has(task.id))];
  return { plan: { tasks, byId: new Map(tasks.map(task => [task.id, task])) }, opsIds: composition.secondaryIds, opsCheckoutDir: destination.checkoutDir };
}

async function readReleaseComposition(publicPlan: Plan, sources: TaskLookupOptions): Promise<SecondaryComposition | undefined> {
  const destination = planDestinationRepository(sources.stateDir);
  if (destination.outcome !== "named") return undefined;
  const snapshot = sources.opsSnapshot ?? await readOpsCatalogSnapshotAsync({ repository: `${destination.owner}/${destination.repo}` }, sources.api);
  if (snapshot.outcome !== "ok" || snapshot.plan === undefined) return undefined;
  return composeSecondaryPlan(publicPlan, snapshot.plan);
}

/**
 * W1-T13785: the strict public loader's dependency check over a plan read with deferred dependencies. Deferring lets a
 * public hold reach its held answer. The strict loader's fallback may still supply a valid plan for a sound neighbour.
 */
export function publicReleaseDependencyError(plan: Plan): PlanError | undefined {
  for (const task of plan.tasks) {
    for (const dependency of task.depends_on) {
      if (!plan.byId.has(dependency)) return new PlanError(`task ${task.id}: depends_on unknown task '${dependency}'`);
    }
  }
  return undefined;
}

/** Which public plan a release composed against: the checkout's origin/main, or its working tree and why. */
export type ReleasePublicPlan =
  | { plan: Plan; read: "origin/main" }
  | { plan: Plan; read: "working_tree"; reason: string };

/** A public-to-ops dependency must reach approve's composition so it can hold the task and its dependants. */
export function loadLocalReleasePlan(path: string, stateDir: string): Plan {
  return planDestinationRepository(stateDir).outcome === "named" ? loadPublicPlanWithDeferredDependencies(path) : loadPlan(path);
}

/** Read the local release record while retaining edges that catalog composition still needs to check. */
export function loadPublicPlanWithDeferredDependencies(path: string): Plan {
  try {
    return loadPlan(path);
  } catch (error) {
    if (!(error instanceof PlanError) || !/^task .*: depends_on unknown task /.test(error.message)) throw error;
    // The quarantine reader and loadPlan share the public parser. Keep unseen edges only if it read every record.
    const { plan, quarantined } = loadPlanQuarantiningDuplicates(path, undefined, undefined, () => true);
    if (quarantined.length !== 0) throw error;
    return plan;
  }
}

/**
 * The public view for release composition. Pin origin/main before reading its blobs so the refusal row can name
 * that commit. A working-tree fallback records its digest with no commit.
 */
export async function readReleasePublicPlan(
  checkoutRoot: string, { keepUnseenDependencies = false } = {},
): Promise<ReleasePublicPlan & { commit?: string }> {
  const keepsUnseenDependency = keepUnseenDependencies ? () => true : undefined;
  try {
    const runGit = defaultGitRunnerAsync(checkoutRoot);
    const commit = (await runGit(["rev-parse", "--verify", "origin/main"])).trim();
    return { read: "origin/main", commit, plan: await loadPlanAtRefAsync(checkoutRoot, "plan/tasks.yaml", commit, runGit, keepsUnseenDependency) };
  } catch (error) {
    const reason = error instanceof Error ? "origin-main-unreadable" : "origin-main-thrown";
    const path = join(checkoutRoot, "plan", "tasks.yaml");
    const plan = keepsUnseenDependency ? loadPublicPlanWithDeferredDependencies(path) : loadPlan(path);
    return { plan, read: "working_tree", reason };
  }
}

/**
 * W1-T13749: the release plan `rmd approve` uses for `taskId`; `undefined` keeps the local plan's own public record.
 * A local miss composes against `readPublic()` (readReleasePublicPlan of the checkout). A local hit that origin/main
 * no longer holds (an id moved to the ops catalog after the boot) is resolved through the catalogs, and released
 * from the ops catalog when that is where it lives now; any other local hit is released as before.
 * W1-T13785: a local hit the public view still holds is `held` when the composition over that view holds it, and
 * `undefined` for a sound public record, retaining its local pin. Lookup answers over parsed plans are per-record.
 */
export async function findApproveReleasePlan(taskId: string, localPlan: Plan, readPublic: (keepUnseenDependencies?: boolean) => Promise<ReleasePublicPlan>,
  sources: TaskLookupOptions = {}): Promise<TaskReleasePlan | undefined> {
  const localHit = localPlan.byId.has(taskId);
  const named = planDestinationRepository(sources.stateDir).outcome === "named";
  if (!named) return localHit ? undefined : findReleasePlanInCatalogs(taskId, (await readPublic(false)).plan, sources);
  const publicView = await readPublic(true);
  if (localHit && publicView.read === "working_tree" && !publicView.plan.byId.has(taskId)) return undefined;
  const release = await findReleasePlanInCatalogs(taskId, publicView.plan, sources);
  if (!localHit || release?.outcome === "held" || (release?.outcome === "found" && release.catalog === "ops")) return release;
  return undefined;
}

export type CatalogTaskContract = PlanCriteriaAtHeadResult & { taskCatalog?: "public" | "ops" };

/** Private contract for review/fix, never a PR-body or status serializer. */
export function catalogTaskContract(result: Extract<TaskLookupResult, { outcome: "found" }>): CatalogTaskContract {
  const task = result.task;
  return {
    taskCatalog: result.catalog, taskId: task.id, criteria: task.acceptance ?? [], taskDeclaredFiles: task.files,
    taskRisk: task.risk, taskBudgetUsd: task.budget_usd,
    ...(task.replaces_pinned === undefined ? {} : { taskReplacesPinned: task.replaces_pinned }),
    taskNarrative: {
      ...(task.design === undefined ? {} : { design: task.design }),
      ...(task.amendment === undefined ? {} : { amendment: task.amendment }),
      ...(task.narrativeUnavailable ? { narrativeUnavailable: true as const } : {}),
    },
    source: `${result.catalog} catalog task ${task.id}` + (result.commit ? ` at ${result.commit}` : ""),
  };
}
