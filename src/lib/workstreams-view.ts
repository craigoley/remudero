/**
 * `workstreams`: the operator activity page as ONE materialized body across instances (arch Phase 4
 * design §1.1, P4-T11, W1-T5050).
 *
 * GET /v1/operator-activity folds the ledger on the request: 1.0 to 3.6 s warm and, as a boot prewarm,
 * 42 to 150 s cold (290 boots, 2026-09-26..10-01). This view answers the same body from the read
 * model's `activity_ring` (the newest rows of ANY step per instance; `fact` keeps only decision steps,
 * so it cannot) plus the instance checkout's plan, built off the request path in the read-model worker.
 *
 * AGREEMENT BY CONSTRUCTION: each instance's entry is {@link buildOperatorActivityProjection}, the very
 * function the route answers with, over the ring's rows. Its plan half reads what the route reads: the
 * plan, `projectPlan` over the live ledger and the persisted GitHub snapshot, and the dispatcher's frontier.
 *
 * A ring insert, a plan change or a GitHub snapshot re-save marks the body dirty; it is rebuilt once the
 * first unbuilt change is {@link WORKSTREAMS_DEBOUNCE_MS} old, so a burst of inserts costs one build.
 *
 * A build is staged (ring, plan, github, ledger, projection, assemble per instance) and `prepare` runs one
 * stage per step, so a cold plan parse or a projection holds the shared views thread for that stage only:
 * 2026-10-06 builds took 2.5 to 33 s in one go while the `host` view went 3 min without its 60 s re-probe.
 * Each stage's ms rides the worker's `read_model.slow_view` row.
 *
 * The projection stage re-derives only the tasks whose inputs moved ({@link createWorkstreamsProjectionReuse}): a ring
 * insert alone re-derived all ~3,400 tasks, ~85% of a warm rebuild. `workstreams.built` counts what it reused.
 * Sources: `ledger:<i>`, `plan:<i>` and `github:<i>` per instance.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { createLedgerRotationMemo, readLedgerUnionRecordsMemoized, type LedgerRotationMemo, type LedgerRotationHook } from "./ledger-union.js";
import { gitPlanBehind, nowPlanPath, planSource, planStamp, snapshotGeneration, snapshotGithub, type NowInstance, type PlanBehind } from "./now-view.js";
import { buildOperatorActivityProjection, OPERATOR_ACTIVITY_CONTRACT_VERSION, OPERATOR_ACTIVITY_ROTATION_DIGEST, operatorActivityCandidates, type OperatorActivityEnvelope } from "./panel-graph.js";
import { loadPlanQuarantiningDuplicates, type Plan } from "./plan.js";
import type { ReadModelDb } from "./read-model-db.js";
import { planReader } from "./repositories-view.js";
import { defaultCreditOverridePath, defaultCreditStorePath, projectPlan, readLedgerLines, readLedgerUnionBounded, SERVE_KEEPS_CREDITS_IN_MEMORY, STATUS_BOARD_MIN_ROTATIONS, STATUS_BOARD_WINDOW_MS, type LedgerFsDeps, type LedgerLines, type StatusProjection } from "./status.js";
import { serveBoardCatalogs, type BoardCatalogClient } from "./serve-plan-reload.js";
import { planFilesIdentity, threadPlan, threadPlanPin } from "./thread-plan.js";
import { judgeSource } from "./view-freshness.js";
import type { ShadowLegacy } from "./view-shadow.js";
import type { ViewSource } from "./views.js";
import { createViewHoldBook, type ThreadHolds } from "./worker-heaps.js";
import { createWorkstreamsProjectionReuse, WORKSTREAMS_REUSE_AUDIT_MS } from "./workstreams-projection-reuse.js";

export const WORKSTREAMS_VIEW_NAME = "workstreams";
export const WORKSTREAMS_VIEW_VERSION = 1;
/** How long a change waits before the body is rebuilt with it and every change after it (design §1.1). */
export const WORKSTREAMS_DEBOUNCE_MS = 1_000;

export interface WorkstreamsData {
  /** One entry per instance the worker projects, in its order: what GET /v1/operator-activity answers for it. */
  instances: Array<{ instance: string; activity: OperatorActivityEnvelope }>;
}

type Row = Record<string, unknown>;
type Gateway = Pick<ReturnType<typeof snapshotGithub>, "github" | "source">;

type WorkstreamsSlotState = { instance: string; newestTs: string | null; notInstalled?: true };

export interface WorkstreamsViewOptions<S extends WorkstreamsSlotState> {
  instances: readonly NowInstance[];
  /** The worker's `ledger:<i>` source judge. */
  ledgerSource: (state: S, now: number) => ViewSource;
  debounceMs?: number;
  /** Times each build's stages for the worker's `read_model.slow_view` row. */
  clock?: Clock;
  log?: (step: string, extra: Record<string, unknown>) => void;
  /** @deprecated Build telemetry now emits when the counts change. */
  builtRowWindowMs?: number;
  /** Seams; production reads the checkout's plan, the persisted GitHub snapshot, the live ledger and git. */
  readPlan?: (instance: NowInstance) => Plan;
  catalogs?: BoardCatalogClient;
  github?: (instance: NowInstance) => Gateway;
  planBehind?: (instance: NowInstance) => PlanBehind;
}

/** What one instance's entry was built from, so the shadow's legacy side reads that build's inputs. */
interface Built {
  instance: NowInstance;
  plan: Plan;
  projection: ReadonlyMap<string, StatusProjection>;
  live: LedgerLines;
  githubReadFailed: boolean;
  githubFailureReason?: string;
  /** The ring's newest row: legacy reads the union up to it, so a row the projector had not applied is not a diff. */
  ringNewestMs: number;
  /** The live file's bytes the projector had applied when the ring was read ({@link readLiveApplied}). */
  liveApplied?: LiveApplied;
  /** W1-T19698: the ring's activity rows, kept only when the live file was half read: `legacy` checks that its files hold them. */
  halfReadRows?: Row[];
}

/**
 * The live file as far as the projector had applied it: its inode and the byte offset it stopped at. A writer
 * appends a row whose `ts` it stamped earlier (a `pr.stuck` lands 14 to 60 s after its `ts`), so a row at or
 * before the ring's newest `ts` can still sit past the projector's offset: the ring has not seen it yet.
 */
interface LiveApplied {
  ino: string;
  off: number;
  /** W1-T19698: whether the projector had read the file to the end it saw. */
  finished: boolean;
}

function readLiveApplied(db: ReadModelDb): LiveApplied | undefined {
  if (db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'source_file'").get() === undefined) return undefined;
  const row = db.prepare("SELECT ino, off, size FROM source_file WHERE name = ?").get(LEDGER_FILENAME);
  return row ? { ino: String(row.ino), off: Number(row.off), finished: Number(row.off) >= Number(row.size) } : undefined;
}

/** The ring and the live offset it was applied to, read in one snapshot so a commit between them cannot split them. */
function readRingWithOffset(db: ReadModelDb): { ring: Row[]; applied?: LiveApplied } {
  const own = !db.inTransaction();
  if (own) db.exec("BEGIN");
  try {
    const ring = readActivityRing(db);
    const applied = readLiveApplied(db);
    return { ring, ...(applied ? { applied } : {}) };
  } finally {
    if (own) db.exec("COMMIT");
  }
}

/** W1-T19031: whether `livePath` is another file than the one the body was built from, or is gone: a rotation replaced it. */
function liveReplaced(livePath: string, applied: LiveApplied | undefined): boolean {
  if (applied === undefined) return false;
  const st = statSync(livePath, { bigint: true, throwIfNoEntry: false });
  return st === undefined || String(st.ino) !== applied.ino;
}

/**
 * Reads the live ledger only up to the bytes the projector had applied, while it is still the same file; a
 * rotation since (another inode) reads it whole, bounded by the ring's newest `ts` alone as before.
 */
function appliedLedgerFs(livePath: string, applied: LiveApplied): LedgerFsDeps {
  return {
    existsSync: (path) => existsSync(path),
    readFileSync: (path, encoding) => {
      if (path !== livePath) return readFileSync(path, encoding);
      const fd = openSync(path, "r");
      try {
        const st = fstatSync(fd, { bigint: true });
        if (String(st.ino) !== applied.ino) return readFileSync(fd, encoding);
        const buf = Buffer.alloc(Math.min(applied.off, Number(st.size)));
        readSync(fd, buf, 0, buf.length, 0);
        return buf.toString(encoding);
      } finally {
        closeSync(fd);
      }
    },
  };
}

interface Slot<S> {
  state: S;
  db?: ReadModelDb;
  instance: NowInstance;
}

/** One instance's values as its stages read them. */
interface Work {
  ring?: Row[];
  applied?: LiveApplied;
  plan?: Plan;
  gateway?: Gateway;
  live?: LedgerLines;
  projection?: ReadonlyMap<string, StatusProjection>;
  githubReadFailed?: boolean;
  githubFailureReason?: string;
}

/** A build in flight: every instance's entry is observed at its `now`, whichever pass finishes it. */
interface Pending {
  /** What the build started from; a change seen while it runs dates the next build's debounce. */
  fingerprint: string;
  dirtySince?: number;
  now: number;
  instances: NowInstance[];
  entries: Map<string, Built>;
  activities: OperatorActivityEnvelope[];
  /** The next stage to run: `instances[slot]`'s `STAGES[stage]`. */
  slot: number;
  stage: number;
  work: Work;
  /** Plan tasks the projection stages reused and re-derived, summed over instances. */
  reused: number;
  derived: number;
}

/** Whether the store holds the ring this view reads: a version-1 ring, with no `seq`, is one the projector has not rebuilt yet. */
function ringBuilt(db: ReadModelDb): boolean {
  return db.prepare("SELECT 1 AS ok FROM pragma_table_info('activity_ring') WHERE name = 'seq'").get() !== undefined;
}

/**
 * The ring's rows, oldest first and same-millisecond rows in the order the projector applied them; none for
 * a store that has not built the projection. {@link buildOperatorActivityProjection} ranks ties by their own
 * text, so this order and the route's union order give the same body.
 */
export function readActivityRing(db: ReadModelDb): Row[] {
  if (!ringBuilt(db)) return [];
  return db.prepare("SELECT body FROM activity_ring ORDER BY ts_ms, seq").all().map((r) => JSON.parse(String(r.body)) as Row);
}

/** Moves on any insert into the ring or trim of it, and when the projector has moved to another live file (W1-T19031) or
 *  has read it to its end (W1-T19698): neither need add a row, and without a build an idle project would skip every later comparison. */
function ringFingerprint(db: ReadModelDb): string {
  if (!ringBuilt(db)) return "none";
  const r = db.prepare("SELECT count(*) AS n, max(ts_ms) AS t, total(h) AS s FROM activity_ring").get();
  const applied = readLiveApplied(db);
  return `${String(r?.n)}:${String(r?.t)}:${String(r?.s)}:${applied?.ino ?? "-"}:${applied?.finished === false ? "part" : "all"}`;
}

function withMeta(rows: Row[], present: boolean): LedgerLines {
  return Object.assign(rows, { torn: 0, present }) as unknown as LedgerLines;
}

export function createLiveLedgerTail(path: string): () => LedgerLines {
  let held: { dev: number; ino: number; size: number; off: number; rows: Row[]; torn: number } | undefined;
  const parse = (text: string): LedgerLines => {
    // ledger-read-intent: live — reuse the whole-file parser for each newly read slice.
    return readLedgerLines(path, { existsSync: () => true, readFileSync: () => text });
  };
  return () => {
    try {
      let fd: number;
      try {
        fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        held = undefined;
        // ledger-read-intent: live — preserve the whole-file reader's absent-file metadata.
        return readLedgerLines(path);
      }
      let bytes: Buffer;
      let st: ReturnType<typeof fstatSync>;
      try {
        st = fstatSync(fd);
        if (!st.isFile()) throw new Error(`live ledger is not a regular file: ${path}`);
        if (!held || held.dev !== st.dev || held.ino !== st.ino || st.size < held.size) {
          held = { dev: st.dev, ino: st.ino, size: st.size, off: 0, rows: [], torn: 0 };
        }
        bytes = Buffer.alloc(st.size - held.off);
        let read = 0;
        while (read < bytes.length) {
          const count = readSync(fd, bytes, read, bytes.length - read, held.off + read);
          if (count === 0) throw new Error(`live ledger shrank during read: ${path}`);
          read += count;
        }
      } finally {
        closeSync(fd);
      }
      const end = bytes.lastIndexOf(10) + 1;
      const complete = parse(bytes.subarray(0, end).toString("utf8"));
      // An unterminated row is reported like readLedgerLines, but never committed to the held offset.
      const partial = parse(bytes.subarray(end).toString("utf8"));
      for (const row of complete) held.rows.push(row);
      held.torn += complete.torn;
      held.off += end;
      held.size = st.size;
      const out = held.rows.concat(partial);
      Object.defineProperty(out, "torn", { value: held.torn + partial.torn, configurable: true });
      Object.defineProperty(out, "present", { value: true, configurable: true });
      return out as LedgerLines;
    } catch (error) {
      held = undefined;
      console.error("workstreams: live ledger tail read failed", { path, error });
      // ledger-read-intent: live — retry whole after a failed tail read; an unreadable file still throws.
      return readLedgerLines(path);
    }
  };
}

/** The route's own failure body when a projection throws, so a broken instance reads as GET /v1/operator-activity would. */
function unavailable(now: number, error: unknown): OperatorActivityEnvelope {
  return {
    version: OPERATOR_ACTIVITY_CONTRACT_VERSION,
    state: "unavailable",
    source: "rmd:/v1/operator-activity",
    observedAt: fixedClock(now).iso(),
    reason: "projection-unavailable",
    detail: error instanceof Error ? error.message.slice(0, 240) : "The operator activity projection was unavailable.",
  };
}

/** The `workstreams` view as the read-model worker materializes it: one body, key `""`. */
export function createWorkstreamsView<S extends WorkstreamsSlotState>(opts: WorkstreamsViewOptions<S>): {
  name: string;
  version: number;
  prepare(ctx: { now: number; instances: ReadonlyArray<{ state: S; db?: ReadModelDb }> }, more: () => boolean): boolean;
  materialize(ctx: { now: number; instances: ReadonlyArray<{ state: S; db?: ReadModelDb }> }): Array<{ key: string; data: WorkstreamsData; sources: ViewSource[] }>;
  inputsFingerprint(ctx: { now: number; instances: ReadonlyArray<{ state: S; db?: ReadModelDb }> }): string;
  loadLegacy(key: string, data: unknown): Promise<void> | undefined;
  legacy(key: string, now: number, data: unknown): ShadowLegacy | undefined;
  stages(): Record<string, number> | undefined;
  heldSizes(): ThreadHolds;
} {
  const holds = createViewHoldBook();
  const debounceMs = opts.debounceMs ?? WORKSTREAMS_DEBOUNCE_MS;
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? (() => {});
  let lastLoggedBuild: { instances: number; reused: number; derived: number } | undefined;
  let repeats = 0;
  const noteBuilt = (instances: number, reused: number, derived: number): void => {
    if (lastLoggedBuild?.instances === instances && lastLoggedBuild.reused === reused && lastLoggedBuild.derived === derived) {
      repeats++;
      return;
    }
    log("workstreams.built", { instances, reused, derived, repeats, builds: repeats + 1 });
    lastLoggedBuild = { instances, reused, derived };
    repeats = 0;
  };
  const byName = new Map(opts.instances.map((i) => [i.name, i]));
  const ownerRepo = (instance: NowInstance): [string, string] => {
    const [owner, repo] = (instance.repo ?? "/").split("/");
    return [owner ?? "", repo ?? ""];
  };
  const publicPlans = new Map<string, Plan>();
  // W1-T19032: an ops task may depend on a core task, so another instance's plan is read against core's as well.
  const plans = planReader({
    stamp: (path) => threadPlanPin(path) || planFilesIdentity(path), own: threadPlan,
    keepingUnseen: (path) => loadPlanQuarantiningDuplicates(path, undefined, undefined, () => true).plan,
  });
  const core = opts.instances[0]; // serve.ts readModelInstances puts core first
  const readPlan = opts.readPlan ?? ((instance: NowInstance): Plan => {
    const path = nowPlanPath(instance);
    if (!path) throw new Error(`instance ${instance.name} names no repository, so it has no plan`);
    plans.resolveAgainst(core && nowPlanPath(core));
    const plan = plans.read(path);
    publicPlans.set(instance.name, plan);
    const catalog = opts.catalogs ? opts.catalogs.current(plan, instance.ledgerDir)
      : serveBoardCatalogs({ plan, ledgerPath: join(instance.ledgerDir, LEDGER_FILENAME) });
    return catalog?.outcome === "ok" ? catalog.plan ?? plan : plan;
  });
  const planKey = (instance: NowInstance): string => {
    if (opts.readPlan) return "injected";
    const path = nowPlanPath(instance);
    const plan = publicPlans.get(instance.name);
    const revision = opts.catalogs?.revision(instance.ledgerDir)
      ?? (plan ? serveBoardCatalogs({ plan, ledgerPath: join(instance.ledgerDir, LEDGER_FILENAME) })?.observedAt : undefined);
    return path ? `${planStamp(path)}${threadPlanPin(path)}:${revision ?? "off"}` : "none";
  };
  const github = opts.github ?? ((instance: NowInstance): Gateway => snapshotGithub(dirname(instance.ledgerDir), ...ownerRepo(instance)));
  const githubKey = (instance: NowInstance): string => (opts.github ? "injected" : snapshotGeneration(dirname(instance.ledgerDir), ...ownerRepo(instance)));
  const behindMemo = new Map<string, { heads?: string; result?: PlanBehind }>();
  const planBehind = opts.planBehind ?? ((instance: NowInstance): PlanBehind => {
    const path = nowPlanPath(instance);
    if (!path) return { reason: `instance ${instance.name} names no repository, so it has no plan` };
    const memo = behindMemo.get(instance.name) ?? {};
    behindMemo.set(instance.name, memo);
    return gitPlanBehind(path, memo);
  });
  const gatewaySources = new Map<string, Omit<ViewSource, "name">>();
  /** Keyed by the very `data` object a body published, as now-view's `shown`. */
  const shown = new WeakMap<WorkstreamsData, { builtMs: number; entries: Map<string, Built> }>();
  const legacyMemos = new Map<string, LedgerRotationMemo>();
  const legacyMemoOf = (instance: string): LedgerRotationMemo => {
    const memo = legacyMemos.get(instance) ?? createLedgerRotationMemo(operatorActivityCandidates, OPERATOR_ACTIVITY_ROTATION_DIGEST);
    legacyMemos.set(instance, memo);
    return memo;
  };
  const legacyCutoffMemos = new Map<string, { cutoff: number; memo: LedgerRotationMemo }>();
  const liveLedgerTail = new Map(opts.instances.map((i) => [i.name, createLiveLedgerTail(join(i.ledgerDir, LEDGER_FILENAME))]));
  const projectionReuse = createWorkstreamsProjectionReuse();
  /** When each instance's reuse was last audited (or first held), on the build clock. */
  const reuseAuditedAt = new Map<string, number>();
  let body: WorkstreamsData | undefined;
  /** How many bodies `materialize` has published: a new one is published exactly when a finished build is pending. */
  let published = 0;
  let builtFingerprint: string | undefined;
  let dirtySince: number | undefined;
  /** The build in flight: started by one `prepare`, advanced a stage at a time, published by `materialize`. */
  let pending: Pending | undefined;
  /** Whether this worker call began with `prepare`, so `materialize` does not clear the stages it timed. */
  let prepared = false;
  /** Each `<instance>.<stage>`'s ms in this worker call, for `read_model.slow_view` (W1-T5066's shape). */
  let ran: Record<string, number> = {};
  const lap = (name: string, stage: string, since: number): void => {
    ran[`${name}.${stage}`] = (ran[`${name}.${stage}`] ?? 0) + clock.now() - since;
  };

  /**
   * One instance's stages, in the order a one-pass build read them. Each is a step `prepare` may end a pass
   * after, so a cold plan parse or a projection holds the views thread for that stage alone, not the build.
   */
  const STAGES: ReadonlyArray<[string, (instance: NowInstance, w: Work, b: Pending, db: ReadModelDb | undefined) => void]> = [
    ["ring", (_instance, w, _b, db) => {
      const read = db ? readRingWithOffset(db) : { ring: [] };
      w.ring = read.ring;
      if (read.applied) w.applied = read.applied;
    }],
    ["plan", (instance, w) => void (w.plan = readPlan(instance))],
    ["github", (instance, w) => {
      w.gateway = github(instance);
      gatewaySources.set(instance.name, w.gateway.source);
    }],
    // ledger-read-intent: live — the frontier and projection read what /v1/plan/view and the route read.
    ["ledger", (instance, w) => void (w.live = liveLedgerTail.get(instance.name)!())],
    ["projection", (instance, w, b) => {
      const github = w.gateway!.github;
      const ledgerPath = join(instance.ledgerDir, LEDGER_FILENAME);
      const auditedAt = reuseAuditedAt.get(instance.name);
      const reuse = projectionReuse.pass(instance.name, {
        plan: w.plan!, github, live: w.live!,
        creditStorePath: defaultCreditStorePath(ledgerPath), creditOverridePath: defaultCreditOverridePath(ledgerPath),
      }, { audit: auditedAt !== undefined && b.now - auditedAt >= WORKSTREAMS_REUSE_AUDIT_MS });
      // No reader of this body reads `uncreditedBuild`, so the pass skips the warning and its walk of every merged PR.
      w.projection = projectPlan(w.plan!, {
        ledgerPath, github, readLedger: () => w.live!,
        writeCreditStore: SERVE_KEEPS_CREDITS_IN_MEMORY, skipUncreditedBuildWarning: true,
        reuseProjection: reuse.reuseProjection,
      });
      const held = reuse.capture(w.projection);
      b.reused += held.reused;
      b.derived += held.derived;
      if (auditedAt === undefined || held.audit) reuseAuditedAt.set(instance.name, b.now);
      if (held.audit) log("workstreams.reuse_audit", { instance: instance.name, ...held.audit });
      w.githubReadFailed = github.readFailed?.() === true;
      w.githubFailureReason = github.readFailureReason?.();
      const plan = w.plan!;
      const coreIds = instance === core ? [] : [...new Set(plan.tasks.flatMap((task) => task.depends_on))].filter((id) => !plan.byId.has(id));
      if (coreIds.length === 0 || w.githubReadFailed) return;
      // Only core's own entry knows its tasks and which are merged; without it, a task that waits for one is not called blocked.
      const built = b.entries.get(core!.name);
      if (!built || built.githubReadFailed) {
        w.githubReadFailed = true;
        w.githubFailureReason = `the status of the ${core!.name} tasks that ${instance.name} depends on could not be read`;
        return;
      }
      const withCore = <V>(own: ReadonlyMap<string, V>, cores: ReadonlyMap<string, V>): Map<string, V> =>
        new Map([...own, ...coreIds.flatMap((id) => cores.has(id) ? [[id, cores.get(id)!] as const] : [])]);
      w.plan = { ...plan, byId: withCore(plan.byId, built.plan.byId) };
      w.projection = withCore(w.projection, built.projection);
    }],
    ["assemble", (instance, w, b) => {
      const { ring, plan, projection, live, githubReadFailed, githubFailureReason } = w as Required<Work>;
      const liveApplied = w.applied;
      const ringNewestMs = Math.max(Number.NEGATIVE_INFINITY, ...ring.map((row) => Date.parse(String(row.ts))).filter(Number.isFinite));
      b.entries.set(instance.name, { instance, plan, projection, live, githubReadFailed, ...(githubFailureReason ? { githubFailureReason } : {}), ringNewestMs,
        ...(liveApplied ? { liveApplied } : {}), ...(liveApplied?.finished === false ? { halfReadRows: operatorActivityCandidates(ring) } : {}) });
      b.activities.push(buildOperatorActivityProjection({
        plan, projection, ledgerLines: withMeta(ring, live.present !== false), frontierLedgerLines: live,
        githubReadFailed, ...(githubFailureReason ? { githubFailureReason } : {}), now: () => b.now,
      }));
    }],
  ];

  const slotsOf = (instances: ReadonlyArray<{ state: S; db?: ReadModelDb }>): Slot<S>[] => instances.flatMap(({ state, db }) => {
    const instance = byName.get(state.instance);
    return instance ? [{ state, db, instance }] : [];
  });

  /** Runs the in-flight build's next stage; an instance whose stage throws answers unavailable and the build moves on. */
  const step = (b: Pending, slots: readonly Slot<S>[]): void => {
    const instance = b.instances[b.slot]!;
    const slot = slots.find((slot) => slot.instance === instance);
    const [stage, run] = STAGES[b.stage]!;
    const started = clock.now();
    try {
      if (b.stage === 0 && slot?.state.notInstalled) {
        // The projector confirmed there is no installation. The route answers at the ledger check.
        b.activities.push({
          version: OPERATOR_ACTIVITY_CONTRACT_VERSION,
          state: "unavailable",
          source: "rmd:/v1/operator-activity",
          observedAt: fixedClock(b.now).iso(),
          reason: "ledger-unavailable",
          detail: "The operator activity ledger was not present.",
        });
        b.stage = STAGES.length;
      } else {
        run(instance, b.work, b, slot?.db);
        b.stage++;
      }
    } catch (error) {
      // An instance whose plan, snapshot or ledger cannot be read answers as the route does then, and only it.
      log("workstreams.instance_unavailable", { instance: instance.name, error: (error as Error).message });
      b.activities.push(unavailable(b.now, error));
      b.stage = STAGES.length;
    }
    lap(instance.name, stage, started);
    if (b.stage < STAGES.length) return;
    b.slot++;
    b.stage = 0;
    b.work = {};
  };

  /** Notes a change, starts a build once one is due, and runs its stages while `more` allows; true once none is in flight. */
  const advance = (now: number, slots: readonly Slot<S>[], more: () => boolean): boolean => {
    const fingerprint = slots.map(({ instance, state, db }) => state.notInstalled
      ? `${instance.name}=not-installed`
      : `${instance.name}=${db ? ringFingerprint(db) : "-"}|${planKey(instance)}|${githubKey(instance)}`).join(";");
    // A build whose instances left the context is abandoned: the next is built over the ones there now.
    if (pending && pending.instances.map((i) => i.name).join(";") !== slots.map((s) => s.instance.name).join(";")) pending = undefined;
    if (fingerprint !== (pending?.fingerprint ?? builtFingerprint)) {
      if (pending) pending.dirtySince ??= now;
      else dirtySince ??= now;
    }
    if (!pending && (body === undefined || (dirtySince !== undefined && now - dirtySince >= debounceMs))) {
      pending = { fingerprint, now, instances: slots.map((s) => s.instance), entries: new Map(), activities: [], slot: 0, stage: 0, work: {}, reused: 0, derived: 0 };
      dirtySince = undefined;
    }
    while (pending && pending.slot < pending.instances.length && more()) step(pending, slots);
    return !pending || pending.slot >= pending.instances.length;
  };

  return {
    name: WORKSTREAMS_VIEW_NAME,
    version: WORKSTREAMS_VIEW_VERSION,
    /** One bounded stage per `more()`: the worker builds no body until every instance's stages are done. */
    prepare: ({ now, instances }, more) => {
      ran = {};
      prepared = true;
      return advance(now, slotsOf(instances), more);
    },
    /**
     * W1-T11976: what `materialize` would publish, read after `prepare` has run. The body changes only when a build
     * finishes (`pending`), and a build starts only once its debounced key moves: per instance the activity ring (an
     * insert or trim), the plan file's stamp and the persisted GitHub snapshot's file identity, or the projector's
     * confirmation that the instance is not installed. Everything else the
     * body holds (the live ledger, the credit files, the clock as `observedAt` and as the projection's aging) is read
     * by that build and not after it. THE RING HOLDS EVERY ROW THAT NAMES A STEP, and the activity feed shows the
     * newest 200 of them (`OPERATOR_ACTIVITY_MAX_ITEMS`), so any such row is an input of this body: only a row with no
     * step, or one outside these instances, leaves it skipped. The sources add the instances and how far each plan
     * is behind origin/main (`plan:<i>`, read from the ref files); `github:<i>` is the build's own, and the worker judges
     * it, and `plan:<i>`, against its budget at every pass, so an aged one rebuilds with no input moving.
     */
    inputsFingerprint: ({ instances }) => {
      const slots = slotsOf(instances);
      return JSON.stringify([
        // A finished build reads as the body it is about to publish, so the pass after it publishes it is skipped.
        pending ? [published + 1, pending.fingerprint] : [published, builtFingerprint ?? null],
        slots.map(({ instance, db }) => [instance.name, db !== undefined, planBehind(instance), gatewaySources.get(instance.name) ?? null]),
      ]);
    },
    /** Publishes a finished build; one with no `prepare` before it is built here in one go. */
    materialize: ({ now, instances }) => {
      if (!prepared) ran = {};
      prepared = false;
      const slots = slotsOf(instances);
      advance(now, slots, () => true);
      if (pending) {
        const b = pending;
        body = { instances: b.instances.map((instance, i) => ({ instance: instance.name, activity: b.activities[i]! })) };
        holds.account("workstreams:retained-body", body, body.instances.length, "instances");
        shown.set(body, { builtMs: b.now, entries: b.entries });
        builtFingerprint = b.fingerprint;
        dirtySince = b.dirtySince;
        pending = undefined;
        published++;
        noteBuilt(b.instances.length, b.reused, b.derived);
      }
      const sources = slots.flatMap(({ state, instance }) => {
        const gateway = gatewaySources.get(instance.name);
        const started = clock.now();
        const behind = planBehind(instance);
        lap(instance.name, "behind", started);
        return [
          opts.ledgerSource(state, now),
          planSource(`plan:${instance.name}`, behind, now),
          ...(gateway ? [judgeSource({ name: `github:${instance.name}`, ...gateway }, now)] : []),
        ];
      });
      return [{ key: "", data: body!, sources }];
    },
    /** `ReadModelView.stages`: each `<instance>.<stage>`'s ms in the last `materialize`, for `read_model.slow_view`. */
    stages: () => (Object.keys(ran).length > 0 ? { ...ran } : undefined),
    heldSizes: () => {
      for (const [name, map] of Object.entries({ instances: byName, "behind-memo": behindMemo, "gateway-sources": gatewaySources,
        "legacy-memo-index": legacyMemos, "legacy-cutoff-memo-index": legacyCutoffMemos, "live-ledger-tails": liveLedgerTail, "reuse-audits": reuseAuditedAt })) {
        if (map.size) holds.unsized(`workstreams:${name}`, map.size, "shared memo, source or closure state; exclusive bytes unavailable", "keys");
        else holds.forget(`workstreams:${name}`);
      }
      if (body) holds.unsized("workstreams:shown", 1, "one WeakMap of paired bodies; live key count and retained bytes unavailable", "container");
      holds.unsized("workstreams:projection-reuse", 1, "opaque reuse cache retains shared parsed rows and derived indexes", "container");
      holds.unsized("workstreams:stage-timings", 1, "mutable timing record; retained byte size not measured", "container");
      if (pending) holds.unsized("workstreams:pending-build", 1, "in-flight state aliases plans, gateways and activity rows", "container");
      else holds.forget("workstreams:pending-build");
      return holds.read();
    },
    /**
     * W1-T19201: gets each archive's rows that {@link legacy} is about to use, from the copies an earlier thread left on disk
     * where it can. The thread ends after each hourly comparison, so without them every comparison parsed a week of archives.
     */
    loadLegacy: (_key, data) => {
      const built = shown.get(data as WorkstreamsData);
      if (!built) return undefined;
      return (async () => {
        for (const [name, { instance }] of built.entries) {
          // The archives that readLedgerUnionBounded reads; the live file's rows are not needed to load them.
          await readLedgerUnionRecordsMemoized(instance.ledgerDir, legacyMemoOf(name), {
            liveFirst: true, order: "newest-first", rotationWindowMs: STATUS_BOARD_WINDOW_MS, minRotations: STATUS_BOARD_MIN_ROTATIONS, readLiveRecords: () => [],
          });
        }
      })();
    },
    /**
     * The shadow side: what GET /v1/operator-activity answers over the same build's plan half, with its
     * activity read the route's way (the memoized ledger union) up to the ring's newest row, and of the live
     * file only the bytes the projector had applied when the ring was read.
     *
     * W1-T19031: `unready` when a rotation came between the body and this read, or when an archive could not be read.
     * OBSERVED 2026-12-25 22:30:15Z: seven seconds after a rotation this read lacked the new archive's rows, and the 335
     * differences reset a correct view's count. {@link ringFingerprint} builds the next body from the new files.
     * W1-T19698: also when the projector had read only part of the live file and the ring holds a row that this read lacks.
     */
    legacy: (_key, _now, data) => {
      const view = data as WorkstreamsData;
      const built = shown.get(view);
      if (!built) return undefined;
      const unready: string[] = [];
      const instances = view.instances.map(({ instance, activity }) => {
        const b = built.entries.get(instance);
        if (!b) return { instance, activity };
        // Keep ordinary bounded archive candidates reusable across frozen cutoffs. Only an
        // archive crossing this cutoff needs a separately qualified reduction; a healthy
        // older archive must not be parsed again just because the ring advanced.
        const memo = legacyMemoOf(instance);
        const cutoff = b.ringNewestMs;
        const previous = legacyCutoffMemos.get(instance);
        const qualified = previous && Object.is(previous.cutoff, cutoff)
          ? previous.memo
          : createLedgerRotationMemo((rows) => operatorActivityCandidates(rows.filter((row) => !(Date.parse(String(row.ts)) > cutoff))));
        legacyCutoffMemos.set(instance, { cutoff, memo: qualified });
        const pass = memo.pass({ parseMissing: true });
        const cutoffPass = qualified.pass({ parseMissing: true });
        const rotationRecords: LedgerRotationHook = (entry, parse) => {
          // Both cold reductions share one actual parse, without retaining the full archive.
          let parsed: ReturnType<typeof parse> | undefined;
          const parseOnce = () => (parsed ??= parse());
          const ordinary = pass.rotationRecords(entry, parseOnce);
          return ordinary.rows.some((row) => Date.parse(String(row.ts)) > cutoff)
            ? cutoffPass.rotationRecords(entry, parseOnce)
            : ordinary;
        };
        const livePath = join(b.instance.ledgerDir, LEDGER_FILENAME);
        const unread: string[] = [];
        const replacedBefore = liveReplaced(livePath, b.liveApplied);
        const union = readLedgerUnionBounded(livePath, { rotationRecords, onUnreadArchive: (path) => void unread.push(basename(path)), ...(b.liveApplied ? { ledgerFs: appliedLedgerFs(livePath, b.liveApplied) } : {}) });
        pass.complete();
        cutoffPass.complete();
        if (replacedBefore || liveReplaced(livePath, b.liveApplied)) unready.push(`the ${instance} ledger was rotated after this body`);
        if (unread.length > 0) unready.push(`the ${instance} ledger archive ${unread.join(", ")} could not be read`);
        holds.known(`workstreams:legacy-rows@${instance}`, memo.retention().rows, memo.approxBytes());
        holds.known(`workstreams:legacy-cutoff-rows@${instance}`, qualified.retention().rows, qualified.approxBytes());
        const rows = operatorActivityCandidates(union.filter((row) => !(Date.parse(String(row.ts)) > b.ringNewestMs)));
        if (b.halfReadRows) {
          const held = new Set(rows.map((row) => JSON.stringify(row)));
          // An older row is only ranked out of the rows shown, not missing: the view may lack a row, which must stay a difference.
          const oldest = rows.reduce((least, row) => Math.min(least, Date.parse(String(row.ts))), rows.length > 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY);
          if (b.halfReadRows.some((row) => Date.parse(String(row.ts)) >= oldest && !held.has(JSON.stringify(row)))) unready.push(`the ${instance} ledger was only partly read when this body was built`);
        }
        return { instance, activity: buildOperatorActivityProjection({
          plan: b.plan, projection: b.projection, ledgerLines: withMeta(rows, union.present !== false), frontierLedgerLines: b.live,
          githubReadFailed: b.githubReadFailed, ...(b.githubFailureReason ? { githubFailureReason: b.githubFailureReason } : {}), now: () => built.builtMs,
        }) };
      });
      return { data: { instances }, asOfMs: built.builtMs, ...(unready.length === 0 ? {} : { unready: unready.join("; ") }) };
    },
  };
}
