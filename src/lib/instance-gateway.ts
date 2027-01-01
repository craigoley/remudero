/**
 * W1-T4228 — ONE GATEWAY SERVES EVERY INSTANCE.
 *
 * One `rmd serve` process loads ONE config root and ONE plan, so before this module it could only
 * ever show the core daemon. The W1-T4227 registry already names every instance; this module reads
 * it at startup and mounts, for each live instance, a route set built from THAT instance's own state
 * root (ledger, control flags) and THAT instance's own plan, under `/v1/i/<instance>/…`.
 *
 * - The core instance (the gateway's own state) is not rebuilt: its existing routes are mounted a
 *   second time under its prefix, sharing their handlers and read caches. The unprefixed routes are
 *   untouched and stay the core instance's.
 * - Every other instance gets its OWN route objects, so its read caches are its own and one
 *   instance's slow read never holds another's.
 * - An instance whose state or plan cannot be read answers every one of its routes with a 503
 *   naming the reason — never an empty board, never another instance's data, never a boot failure.
 *
 * Inside the gateway container an instance's state root is `<stateBase>/<name>` — the mount
 * `deploy/serve-container.sh` makes from the registry's `state_dir`. Its checkout (and plan) is
 * `repos/<repo>`, where the daemon clones every repo it manages (`join(config.root, "repos", repo)`).
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runtimeInstanceRegistryText } from "./instance-registry-selection.js";
import { observeSelectedRegistry, type SelectedRegistryObserver } from "./selected-registry-consumers.js";
import { access, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { coldAnalyticsSnapshot, createAnalyticsSnapshotCache, type AnalyticsSnapshot, type AnalyticsSnapshotCache } from "./analytics-route.js";
import { buildRecentRoute, buildStatusRoute, STALE_SOURCE_HEADER, type BoardDeps } from "./board.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { escalate, escalationDestinationAt, escalationIssueRepositories, escalationTaskId, ghIssueGateway, ghIssueGatewayAsync, issueUrlRepository, NEEDS_HUMAN_LABEL, operatorNotifyLogins, type AsyncIssueGateway, type IssueGateway } from "./escalate.js";
import { createLivenessRowReader, evaluateFleetLiveness, livenessEscalation, livenessTaskId, LivenessLedgerUnreadableError, readLivenessRows, recoveredSweepAtMs, type InstanceLiveness, type LivenessInstance, type ReadLastRows } from "./fleet-liveness.js";
import { ghExec } from "./github-transport.js";
import { appendLedger } from "./ledger.js";
import { parseInstanceRegistry, type RegistryInstance } from "./instance-registry.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { buildOperatorAgentAnswerRoute, readInboxAnswerEvidence } from "./operator-agent-answer.js";
import { INSTANCE_INBOX_SOURCE_PATHS, mountInstanceInboxRoutes } from "./instance-inbox-contract.js";
import { buildInstanceProposalRoutes } from "./instance-inbox-proposal.js";
import {
  buildInboxThreadReadRoute,
  buildInboxThreadReplyRoute,
  buildPanelReadRoutes,
  inboxThreadStorePath,
  type PanelGraphDeps,
  type RatifyCliGateway,
} from "./panel-graph.js";
import {
  buildAnswerQuestionRoute,
  buildApproveManualRoute,
  buildControlStatusRoute,
  buildEscalationMarkHandledRoute,
  buildEscalationReplyRoute,
  buildAssistantControlRoute,
  buildAssistantControlCapabilityRoute,
  buildAssistantControlReceiptRoute,
  buildAssistantActionDiscoveryRoute,
  buildPauseRoute,
  buildResumeRoute,
  buildStopRoute,
  sendJson,
  type ControlStatusDeps,
  type IssueCloser,
} from "./panel-actions.js";
import { buildEscalationConversationRoute, createEscalationConversationReader } from "./escalation-conversation.js";
import { buildEscalationConversationIndexRoute, createEscalationConversationIndexReader, type EscalationIndexBoard } from "./escalation-conversation-index.js";
import { taskTargetsRepo } from "./drain.js";
import { loadPlan, loadPlanKeepingUnseenDependencies, type Plan } from "./plan.js";
import { readBoardCatalogs, planSourceFailed, planSourceLoaded, type PlanSourceOutcome } from "./serve-plan-reload.js";
import { buildProductNoteRoutes } from "./product-notes.js";
import type { OpsCatalogApi } from "./ops-catalog-source.js";
import { buildRepoDashboardRoutes } from "./repo-dashboard-route.js";
import { buildGardenersRoute } from "./gardeners-route.js";
import { resolveRepoLayout } from "./repo-layout.js";
import type { Route } from "./service.js";
import type { GitHub } from "./status.js";
import { buildTaskCardRoute } from "./task-card.js";

/** The instance whose state IS the gateway's own config root. */
export const CORE_INSTANCE = "core";
/** Where `deploy/serve-container.sh` mounts each non-core instance's state root. */
export const DEFAULT_INSTANCE_STATE_BASE = "/home/node/rmd-instances";

/** One instance's paths inside the gateway. */
export interface InstanceStateRoot {
  instance: string;
  /** The instance's config root: `state/` (ledger, control flags) and its checkout live under it. */
  root: string;
  ledgerPath: string;
  planPath: string;
  /** The registry's repository name: tasks of another repository may name dependencies this plan does not hold. */
  repo?: string;
}

export type InstanceAvailability = { ok: true; staleReason?: string } | { ok: false; reason: string };

export interface InstanceGatewayOptions {
  /** The core checkout whose managed set says which instances are products (W1-T18324). */
  engineRoot?: string;
  selectedRegistryObserver?: SelectedRegistryObserver;
  /** The repo-tracked registry; serve.ts defaults it to `daemonInstanceRegistryPath` of the checkout. */
  registryPath?: string;
  stateBase?: string;
  coreInstance?: string;
  /** Shared host-side action admission, wired by serve.ts from the core control root. */
  assistantClaimRoot?: string;
  assistantBootSha?: string;
  readText?: (path: string) => string;
  loadPlan?: (planPath: string) => Plan;
  opsCatalogApi?: OpsCatalogApi;
  /** The GitHub gateway for one instance's `owner/name`; serve.ts defaults it to a batched gateway. */
  github?: (repo: string) => GitHub;
  probe?: (root: InstanceStateRoot) => Promise<InstanceAvailability>;
  /** W1-T18570: one non-core instance's open escalations, from the board the read model keeps for it. */
  escalationBoard?: (instance: string) => EscalationIndexBoard;
  issues?: IssueCloser;
  controlStatus?: Omit<ControlStatusDeps, "root" | "ledgerPath">;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** Applied to each instance's raw read routes — serve.ts's per-route read cache and projection. */
  bound?: (routes: Route[], board: BoardDeps, instance?: string) => Route[];
  /** W1-T4418 liveness seams: the row reader, the `gh` runner behind its escalation, the clock, the timer. */
  readLastRows?: ReadLastRows;
  gh?: (args: string[]) => string;
  /** W1-T15282: `config.operatorGithubLogins`, the logins a DOWN alarm assigns; absent assigns nobody. */
  operatorGithubLogins?: readonly string[];
  clock?: Clock;
  every?: (run: () => void, ms: number) => () => void;
  /** Core's inbox root (serve's `fleetControlRoot`); defaults to `assistantClaimRoot`, the same root in serve. */
  coreInboxRoot?: string;
  /** W1-T5339: one non-core instance's conversation source routes; defaults to the panel routes over its own state. */
  inboxSources?: (root: InstanceStateRoot, repository: string, github: GitHub) => Route[];
  /** The serve lifecycle starts and stops each independent, instance-rooted projection. */
  onAnalyticsCache?: (cache: AnalyticsSnapshotCache, instance: { name: string; repo: string; ledgerPath: string }) => void;
}

export function instanceStateRoot(instance: RegistryInstance, stateBase: string): InstanceStateRoot {
  const root = join(stateBase, instance.name);
  const checkout = join(root, "repos", instance.repo.split("/")[1]);
  return {
    instance: instance.name,
    root,
    ledgerPath: join(root, "state", LEDGER_FILENAME),
    planPath: resolveRepoLayout(checkout).planMonolith,
    repo: instance.repo,
  };
}

/**
 * W1-T13826: how an instance's plan is read. loadPlan, except that a task of another repository (the ops catalog
 * holds core tasks that depend on core ids) keeps a depends_on id this plan does not hold, as W1-T13752 does for
 * the instance Inbox. The instance's own tasks still fail with loadPlan's PlanError text.
 */
export function instancePlanLoader(root: Pick<InstanceStateRoot, "repo">): (planPath: string) => Plan {
  const repo = root.repo;
  if (repo === undefined || repo.trim() === "") return loadPlan;
  return (planPath) => loadPlanKeepingUnseenDependencies(planPath, (task) => !taskTargetsRepo(task.repo, repo));
}

/** `/v1/status` → `/v1/i/<instance>/status`; undefined for anything outside `/v1/`. */
export function instancePath(instance: string, path: string): string | undefined {
  if (!path.startsWith("/v1/") || path.startsWith("/v1/i/")) return undefined;
  return `/v1/i/${instance}/${path.slice("/v1/".length)}`;
}

export function mountUnderInstance(routes: readonly Route[], instance: string): Route[] {
  const out: Route[] = [];
  for (const route of routes) {
    const path = instancePath(instance, route.path);
    if (path !== undefined) out.push({ ...route, path });
  }
  return out;
}

/** Both reads the instance's routes depend on, asked without blocking the event loop. */
export async function probeInstanceState(root: InstanceStateRoot): Promise<InstanceAvailability> {
  for (const [what, path] of [
    ["state directory", join(root.root, "state")],
    ["plan", root.planPath],
  ] as const) {
    try {
      await access(path);
    } catch (error) {
      return { ok: false, reason: `${what} ${path} is unreadable: ${(error as NodeJS.ErrnoException).code ?? String(error)}` };
    }
  }
  return { ok: true };
}

export function guardInstanceRoute(route: Route, instance: string, availability: () => Promise<InstanceAvailability>): Route {
  return {
    ...route,
    handler: async (req, res, ctx) => {
      const state = await availability();
      if (!state.ok) {
        sendJson(res, 503, { error: "instance_unavailable", status: "unavailable", instance, reason: state.reason });
        return;
      }
      if (state.staleReason) res.setHeader(STALE_SOURCE_HEADER, state.staleReason);
      await route.handler(req, res, ctx);
    },
  };
}

/** Approval is not part of the instance conversation contract; a source route that reached for it is refused. */
export const NO_INSTANCE_RATIFY: RatifyCliGateway = {
  approve() {
    throw new Error("approval is not served on an instance conversation route");
  },
  reframe() {
    throw new Error("reframing is not served on an instance conversation route");
  },
};

/** Selected panel reads and reversible writes over ONE instance's plan, ledger, checkout and inbox root. */
export function defaultInstanceInboxSources(root: InstanceStateRoot, repository: string, github: GitHub): Route[] {
  const deps: PanelGraphDeps = {
    root: join(root.root, "repos", repository.split("/")[1] ?? repository), planPath: root.planPath, ledgerPath: root.ledgerPath,
    inboxRoot: root.root, github: { prView: () => null }, statusGithub: github, ratify: NO_INSTANCE_RATIFY, inboxFromSlowLane: true, inboxBuildOffLoop: true,
    inboxSourceIdentity: { instance: root.instance, repository, root: join(root.root, "repos", repository.split("/")[1] ?? repository),
      planPath: root.planPath, ledgerPath: root.ledgerPath, inboxRoot: root.root },
    inboxAuditScope: { instance: root.instance, repository },
  };
  return [...buildPanelReadRoutes(deps).filter(r => INSTANCE_INBOX_SOURCE_PATHS.has(r.path)),
    buildInboxThreadReplyRoute(deps), buildInboxThreadReadRoute(deps),
    ...buildInstanceProposalRoutes({ stateDir: join(root.root, "state"), ledgerPath: root.ledgerPath })];
}

/** The route set one non-core instance answers, rooted entirely in its own state and plan. */
export function instanceRouteSet(
  root: InstanceStateRoot,
  board: BoardDeps,
  opts: InstanceGatewayOptions,
  repository: string,
  currentAnalyticsSnapshot: () => AnalyticsSnapshot = coldAnalyticsSnapshot,
): Route[] {
  const panel = { root: root.root, ledgerPath: root.ledgerPath, issues: opts.issues ?? { close() {} } };
  const [owner, name] = repository.split("/");
  const reads = [
    buildStatusRoute(board), buildRecentRoute(board), buildTaskCardRoute(board),
    buildGardenersRoute({ stateDir: join(root.root, "state"), repository }),
    ...buildRepoDashboardRoutes({
      root: root.root, ledgerPath: root.ledgerPath, planPath: root.planPath, instanceRepository: { owner, repo: name },
      controlRoot: root.root, incidentsDir: join(root.root, "state"), clock: opts.clock,
      readPlanSnapshot: () => board.plan,
      readCatalog: () => readBoardCatalogs(() => board.plan, dirname(root.ledgerPath), opts.opsCatalogApi, opts.clock),
    }),
  ];
  const assistantControl = opts.assistantClaimRoot
    ? { ...panel, claimRoot: opts.assistantClaimRoot, instance: root.instance, repository, bootSha: opts.assistantBootSha }
    : undefined;
  return [
    ...(opts.bound ? opts.bound(reads, board, root.instance) : reads),
    buildOperatorAgentAnswerRoute(() => ({
      repository,
      instance: root.instance,
      snapshot: currentAnalyticsSnapshot(),
      inbox: readInboxAnswerEvidence(inboxThreadStorePath(root.root)),
    })),
    buildControlStatusRoute({ ...panel, ...opts.controlStatus }),
    buildPauseRoute(panel),
    buildResumeRoute(panel),
    buildStopRoute(panel),
    // W1-T18324: the operator's feedback on this product, which its own daemon plans.
    ...buildProductNoteRoutes({ stateDir: join(root.root, "state"), ledgerPath: root.ledgerPath, repository, engineRoot: opts.engineRoot }),
    // The answer routes `now` names for this instance's own escalations (now-decisions.ts).
    buildApproveManualRoute(panel),
    buildEscalationMarkHandledRoute(panel),
    // W1-T13940: a held task's answer lands in this instance's ledger and its checkout's store, which its daemon reads.
    buildAnswerQuestionRoute({ ...panel, root: join(root.root, "repos", name ?? repository) }),
    ...instanceEscalationConversationRoutes(root, repository, panel, opts.escalationBoard),
    ...(assistantControl ? [buildAssistantControlRoute(assistantControl), buildAssistantControlCapabilityRoute(assistantControl),
      buildAssistantControlReceiptRoute(assistantControl), buildAssistantActionDiscoveryRoute(assistantControl)] : []),
  ];
}

/**
 * W1-T11110: the escalation conversation read, reply and mailbox index for ONE instance, built over
 * that instance's own repository, ledger and thread store. Core's handlers and message store are
 * never shared. W1-T18570: its board flags come from the instance's own `now` body (`escalationBoard`), so the
 * index never fans out to GitHub; without that reader the board source is explicitly unavailable.
 */
function instanceEscalationConversationRoutes(
  root: InstanceStateRoot, repository: string, panel: { root: string; ledgerPath: string; issues: IssueCloser },
  escalationBoard: InstanceGatewayOptions["escalationBoard"],
): Route[] {
  const threadStorePath = inboxThreadStorePath(root.root);
  // W1-T14998: this instance's escalations are filed where its own state directory routes them, beside its legacy ones.
  const issueRepositories = instanceEscalationIssueRepositories(root.ledgerPath, repository);
  const readEscalationConversation = createEscalationConversationReader({ repository, issueRepositories, threadStorePath, ledgerPath: root.ledgerPath });
  const readIndex = createEscalationConversationIndexReader({ repository, issueRepositories, threadStorePath,
    readBoard: () => escalationBoard?.(root.instance) ?? { state: "unavailable", reason: "no board reader for this instance" } });
  return [
    buildEscalationConversationRoute(readEscalationConversation),
    buildEscalationConversationIndexRoute(readIndex),
    buildEscalationReplyRoute({ ...panel, threadStorePath, readEscalationConversation, escalationFeedbackRepository: repository }),
  ];
}

/** W1-T14998 — the repositories an instance's escalation issues live in: where its state directory (the ledger's) routes
 *  them, then its own code repository's legacy ones. */
export function instanceEscalationIssueRepositories(ledgerPath: string, repository: string): string[] {
  const [owner, repo] = repository.split("/") as [string, string];
  return escalationIssueRepositories(owner, repo, escalationDestinationAt(dirname(ledgerPath)));
}

/** Core's routes under its prefix, its conversation routes replaced by the identity-checked contract over the SAME handlers. */
function coreInstanceRoutes(coreRoutes: readonly Route[], core: string, repository: string, opts: InstanceGatewayOptions): Route[] {
  const isInbox = (route: Route) => INSTANCE_INBOX_SOURCE_PATHS.has(route.path);
  const inboxRoot = opts.coreInboxRoot ?? opts.assistantClaimRoot;
  const sources = [...(inboxRoot === undefined ? [] : buildInstanceProposalRoutes({ stateDir: join(inboxRoot, "state"), ledgerPath: join(inboxRoot, "state", LEDGER_FILENAME) })), ...coreRoutes.filter(isInbox)];
  return [
    ...mountUnderInstance(coreRoutes.filter((route) => !isInbox(route)), core),
    ...mountInstanceInboxRoutes({ instance: core, repository, stateDir: inboxRoot === undefined ? undefined : join(inboxRoot, "state"), routes: sources }),
  ];
}

function registryInstances(opts: InstanceGatewayOptions): RegistryInstance[] {
  const selected = runtimeInstanceRegistryText();
  let text = selected;
  if (text === undefined) {
    if (opts.registryPath === undefined) return [];
    try {
      text = (opts.readText ?? ((p) => readFileSync(p, "utf8")))(opts.registryPath);
    } catch (error) {
      // No registry is the single-instance install: the gateway serves core alone, as before.
      opts.log?.("serve.instance_registry_absent", { path: opts.registryPath, reason: String(error) });
      return [];
    }
  }
  try {
    return parseInstanceRegistry(text).instances.filter((i) => i.live);
  } catch (error) {
    opts.log?.("serve.instance_registry_malformed", { path: selected === undefined ? opts.registryPath : undefined, reason: String((error as Error).message) });
    return [];
  }
}

function instancePlanFingerprint(path: string, metadata: unknown): string {
  return createHash("sha256").update(JSON.stringify({ path, metadata })).digest("hex");
}

/** Boot keeps the existing synchronous load; requests use the asynchronous version below. */
function initialInstancePlanIdentity(path: string): string {
  const dir = join(dirname(path), "tasks.d");
  let names: string[];
  try { names = readdirSync(dir).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; names = []; }
  const metadata = [path, ...names.map(name => join(dir, name))].map(file => {
    accessSync(file, constants.R_OK);
    const info = statSync(file);
    return [file, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.mode];
  });
  return instancePlanFingerprint(path, metadata);
}

/** Complete mounted-file identity, including permission changes after a failed parse. */
async function instancePlanIdentity(path: string): Promise<string> {
  const dir = join(dirname(path), "tasks.d");
  let names: string[];
  try { names = (await readdir(dir)).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; names = []; }
  const metadata = await Promise.all([path, ...names.map(name => join(dir, name))].map(async file => {
    await access(file, constants.R_OK);
    const info = await stat(file);
    return [file, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.mode];
  }));
  return instancePlanFingerprint(path, metadata);
}

/** One coalesced refresh per instance. The existing synchronous loader runs only when its verified source changes. */
function instancePlanReader(root: InstanceStateRoot, board: BoardDeps, opts: InstanceGatewayOptions): () => Promise<InstanceAvailability> {
  let source: PlanSourceOutcome | undefined;
  let attemptedIdentity: string | undefined;
  let lastFailure: string | undefined;
  let pending: Promise<InstanceAvailability> | undefined;
  let retryAfter = 0;
  const fail = (error: unknown, step: string): void => {
    const context = step === "serve.instance_unavailable" || source?.state === "unavailable" ? new Error(`plan ${root.planPath} is unreadable: ${String((error as Error)?.message ?? error)}`) : error;
    source = planSourceFailed(source, context, opts.clock);
    const reason = (source as Exclude<PlanSourceOutcome, { state: "loaded" }>).failure.reason;
    retryAfter = (opts.clock ?? systemClock).now() + LIVENESS_CHECK_MS;
    if (reason !== lastFailure) opts.log?.(step, { instance: root.instance, reason });
    lastFailure = reason;
  };
  try {
    // A writer rewriting the mounted plan while boot reads it is a race, not an unavailable instance:
    // re-read once against the settled files. A persistent failure still reaches fail() and is recorded.
    for (let attempt = 0; ; attempt++) {
      const before = initialInstancePlanIdentity(root.planPath);
      attemptedIdentity = before;
      const next = (opts.loadPlan ?? instancePlanLoader(root))(root.planPath);
      if (initialInstancePlanIdentity(root.planPath) !== before) {
        if (attempt === 0) continue;
        throw new Error("instance plan source changed during startup");
      }
      board.plan = next; source = planSourceLoaded(source, before, opts.clock);
      break;
    }
  } catch (error) {
    // fail preserves the reason in the unavailable source outcome returned by current().
    fail(error, "serve.instance_unavailable");
  }
  const current = (): InstanceAvailability => source?.state === "loaded" ? { ok: true }
    : source?.state === "stale" ? { ok: true, staleReason: "instance plan retained after a failed refresh" }
    : { ok: false, reason: source?.failure.reason ?? "instance plan has not been verified" };
  return () => {
    if (pending) return pending;
    pending = (async () => {
      let captured = false;
      try {
        const before = await instancePlanIdentity(root.planPath);
        captured = true;
        if (before !== attemptedIdentity || source?.state !== "loaded" && (opts.clock ?? systemClock).now() >= retryAfter) {
          attemptedIdentity = before;
          const next = (opts.loadPlan ?? instancePlanLoader(root))(root.planPath);
          if (await instancePlanIdentity(root.planPath) !== before) throw new Error("instance plan source changed during refresh");
          board.plan = next;
          source = planSourceLoaded(source, before, opts.clock);
          lastFailure = undefined;
          opts.log?.("serve.instance_plan_reloaded", { instance: root.instance, identity: before, tasks: next.tasks.length });
        }
      } catch (error) {
        // fail retains the last good plan and exposes a stale or unavailable outcome with its reason.
        if (!captured) attemptedIdentity = undefined;
        fail(error, "serve.instance_plan_reload_failed");
      }
      return current();
    })().finally(() => { pending = undefined; });
    return pending;
  };
}

/**
 * Every `/v1/i/<instance>/…` route. `coreRoutes` are the gateway's own, already-built routes; each
 * other instance is built here from its own state root. Never throws for one instance's state.
 */
export function buildInstanceGatewayRoutes(coreRoutes: readonly Route[], opts: InstanceGatewayOptions): Route[] {
  const selectedRegistryObserver = opts.selectedRegistryObserver;
  const core = opts.coreInstance ?? CORE_INSTANCE;
  const stateBase = opts.stateBase ?? DEFAULT_INSTANCE_STATE_BASE;
  const out: Route[] = [];
  for (const instance of registryInstances(opts)) {
    const observe = (route: Route): Route => selectedRegistryObserver === undefined ? route : { ...route,
      handler: (req, res, context) => observeSelectedRegistry(selectedRegistryObserver, "serve-topology",
        { instanceName: instance.name, repository: instance.repo }, () => route.handler(req, res, context)) };
    if (instance.name === core) {
      out.push(...coreInstanceRoutes(coreRoutes, core, instance.repo, opts).map(observe));
      continue;
    }
    const root = instanceStateRoot(instance, stateBase);
    const plan: Plan = { tasks: [], byId: new Map() };
    let startupReason: string | undefined;
    const github: GitHub = opts.github ? opts.github(instance.repo) :
      { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
    const board: BoardDeps = { plan, ledgerPath: root.ledgerPath, github };
    const readPlan = instancePlanReader(root, board, opts);
    let currentAnalyticsSnapshot: () => AnalyticsSnapshot = coldAnalyticsSnapshot;
    if (startupReason === undefined) {
      try {
        // No core snapshot or core reader is passed across this boundary. Each cache reads only
        // the mounted instance's state/ ledger union and owns its own 15-minute refresh timer.
        const cache = createAnalyticsSnapshotCache({
          // W1-T13685: each instance's fold runs on the shared analytics worker, not serve's request loop.
          offThread: true,
          stateDir: join(root.root, "state"),
          log: (step, extra) => opts.log?.(step, { ...extra, instance: instance.name, repository: instance.repo }),
        });
        currentAnalyticsSnapshot = cache.current;
        opts.onAnalyticsCache?.(cache, { name: instance.name, repo: instance.repo, ledgerPath: root.ledgerPath });
      } catch (error) {
        startupReason = `analytics projection for ${instance.name} could not be initialized: ${String((error as Error).message ?? error)}`;
        opts.log?.("serve.instance_unavailable", { instance: instance.name, reason: startupReason });
      }
    }
    const probe = opts.probe ?? probeInstanceState;
    const availability = async (): Promise<InstanceAvailability> => {
      if (startupReason !== undefined) return { ok: false, reason: startupReason };
      const plan = await readPlan();
      if (!plan.ok) return plan;
      const state = await probe(root);
      return state.ok ? plan : state;
    };
    const routes = [
      ...mountUnderInstance(instanceRouteSet(root, board, opts, instance.repo, currentAnalyticsSnapshot), instance.name),
      // W1-T5339: built from this instance's own state; never core's handlers or core's data.
      ...mountInstanceInboxRoutes({
        instance: instance.name, repository: instance.repo, stateDir: join(root.root, "state"),
        routes: (opts.inboxSources ?? defaultInstanceInboxSources)(root, instance.repo, github),
      }),
    ];
    out.push(...routes.map((route) => observe(guardInstanceRoute(route, instance.name, availability))));
  }
  return out;
}

/** W1-T4418 — how often the gateway judges the fleet: once per daemon poll interval (60 s), the
 *  finest cadence at which a sweep can be missed. */
export const LIVENESS_CHECK_MS = 60_000;

/** Every live registry instance except core, at its gateway mount. The core is watched per HOST. */
export function livenessInstances(opts: InstanceGatewayOptions): LivenessInstance[] {
  const core = opts.coreInstance ?? CORE_INSTANCE;
  const stateBase = opts.stateBase ?? DEFAULT_INSTANCE_STATE_BASE;
  return registryInstances({ ...opts, log: undefined })
    .filter((instance) => instance.name !== core)
    .map((instance) => ({ name: instance.name, repo: instance.repo, stateDir: join(stateBase, instance.name, "state") }));
}

const realGh = (args: string[]): string => ghExec(args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The escalation's issue transport, assigning each issue it opens to the configured operator logins
 *  (W1-T15282: never the repo owner, an organization here); with no list nobody is assigned. */
function operatorIssues(repo: string, gh: (args: string[]) => string, log: InstanceGatewayOptions["log"],
  operatorLogins: readonly string[] | undefined): IssueGateway {
  const [owner, name] = repo.split("/");
  const assignees = operatorNotifyLogins(operatorLogins);
  return ghIssueGateway(owner, name, {
    exec: (args) => {
      const out = gh(args);
      if (args[0] !== "issue" || args[1] !== "create" || assignees.length === 0) return out;
      try {
        gh(["issue", "edit", out.trim(), "--repo", issueUrlRepository(out) ?? repo, "--add-assignee", assignees.join(",")]);
      } catch (error) {
        log?.("fleet.liveness_assign_failed", { repo, issue_url: out.trim(), reason: String((error as Error).message ?? error) });
      }
      return out;
    },
  });
}

/** W1-T17725: what the watch remembers about closing DOWN pages. `settled`: the page is gone, so nothing is asked again
 *  until the next outage. `closing`: one attempt in flight. `failed`: the last failure ledgered, with its page, so an
 *  outage of GitHub writes one row per page and not one a minute. All three start empty with the gateway, which then asks once per instance. */
export interface LivenessPages {
  settled: Set<string>;
  closing: Map<string, Promise<void>>;
  failed: Map<string, string>;
}

export function createLivenessPages(): LivenessPages {
  return { settled: new Set(), closing: new Map(), failed: new Map() };
}

/** Close every open DOWN page of an instance that sweeps again. Off the serve loop: each `gh` call is awaited.
 *  A failure settles nothing, so the next check tries again. */
async function closeRecoveredPages(judged: InstanceLiveness, sweepAtMs: number, pages: LivenessPages,
  deps: InstanceGatewayOptions & { ledgerPath: string }): Promise<boolean> {
  const taskId = livenessTaskId(judged.instance);
  const row = { run_id: `LIVENESS-${(deps.clock ?? systemClock).now()}`, task_id: taskId, instance: judged.instance };
  const sweptAt = fixedClock(sweepAtMs).iso();
  let url: string | undefined;
  try {
    const [owner, name] = judged.repo.split("/");
    const gh = deps.gh;
    const issues: AsyncIssueGateway = ghIssueGatewayAsync(owner!, name!, gh === undefined ? {} : { exec: async (args) => gh(args) });
    if (!issues.listOpen || !issues.closeWithComment) throw new Error("issue gateway cannot list or close issues");
    for (const issue of await issues.listOpen(NEEDS_HUMAN_LABEL)) {
      if (escalationTaskId(issue.body) !== taskId) continue;
      url = issue.url;
      await issues.closeWithComment(url, `Instance ${judged.instance} is sweeping again (last sweep ${sweptAt}). Closing automatically; a new outage opens its own page.`);
      appendLedger(deps.ledgerPath, { ...row, step: "escalation.auto_resolved", issue_url: url, evidence: `last sweep ${sweptAt}` });
      url = undefined;
    }
    pages.failed.delete(judged.instance);
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const failure = `${url ?? "list"} ${reason}`;
    if (pages.failed.get(judged.instance) !== failure) {
      pages.failed.set(judged.instance, failure);
      appendLedger(deps.ledgerPath, { ...row, step: "escalation.auto_resolve_observation_failed", issue_url: url ?? null, reason });
    }
    return false;
  }
}

/** Start closing a recovered instance's page unless that is settled or in flight. An outage during the close drops the
 *  attempt from `closing`, so its end settles nothing and the new outage's page is closed by a later check. */
function settleRecoveredPage(judged: InstanceLiveness, nowMs: number, pages: LivenessPages, deps: InstanceGatewayOptions & { ledgerPath: string }): void {
  const name = judged.instance;
  if (judged.state === "down") {
    pages.settled.delete(name);
    pages.closing.delete(name);
    pages.failed.delete(name);
    return;
  }
  const sweepAtMs = recoveredSweepAtMs(judged, nowMs);
  if (sweepAtMs === undefined || pages.settled.has(name) || pages.closing.has(name)) return;
  const attempt: Promise<void> = closeRecoveredPages(judged, sweepAtMs, pages, deps).then((closed) => {
    if (pages.closing.get(name) !== attempt) return;
    pages.closing.delete(name);
    if (closed) pages.settled.add(name);
  });
  pages.closing.set(name, attempt);
}

/** The folder beside the gateway's ledger that names each instance whose ledger it has read, so a restart still knows. */
const INSTANCES_READ_DIR = "fleet-instances-read";
const readMarker = (instance: LivenessInstance, ledgerPath: string): string => join(dirname(ledgerPath), INSTANCES_READ_DIR, instance.name);

function rememberRead(instance: LivenessInstance, ledgerPath: string): void {
  const marker = readMarker(instance, ledgerPath);
  try {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "", { flag: "a" });
  } catch (error) {
    void error; // Reason: the liveness judgement never depends on this memory, and the next tick tries again.
  }
}

/**
 * True when this host has no folder for the instance and its ledger was never read here: only an install creates the
 * folder. OBSERVED 2026-12-25: a project registered before its install wrote 1,438 `fleet.instance_unreadable` rows in one
 * day. The read model already says that such a project is not installed. An instance that was read before is at fault.
 */
function notInstalledHere(instance: LivenessInstance, ledgerPath: string): boolean {
  return !existsSync(dirname(instance.stateDir)) && !existsSync(readMarker(instance, ledgerPath));
}

/**
 * One judgement of every watched instance. A DOWN instance escalates ONCE — `down` remembers it
 * across ticks, and escalate()'s open-issue dedup covers a gateway restart. Coming back up ledgers
 * `fleet.instance_recovered`. An unreadable ledger is logged and judged nothing, but one that is absent because its
 * instance is not installed ({@link notInstalledHere}) is no fault and is not logged. With `pages` (W1-T17725), an instance
 * that sweeps again has its page closed, also one an earlier gateway opened.
 */
export function checkInstanceLiveness(
  roots: readonly LivenessInstance[],
  deps: InstanceGatewayOptions & { ledgerPath: string; down: Set<string>; pages?: LivenessPages },
): InstanceLiveness[] {
  const clock = deps.clock ?? systemClock;
  const read = deps.readLastRows ?? ((instance, sinceMs) => readLivenessRows(instance, sinceMs));
  const unreadable = new Set<string>();
  const guardedRead: ReadLastRows = (instance, sinceMs) => {
    try {
      const rows = read(instance, sinceMs);
      rememberRead(instance, deps.ledgerPath);
      return rows;
    } catch (error) {
      unreadable.add(instance.name);
      if (error instanceof LivenessLedgerUnreadableError && notInstalledHere(instance, deps.ledgerPath)) return [];
      deps.log?.("fleet.instance_unreadable", { instance: instance.name, reason: String((error as Error).message ?? error) });
      return [];
    }
  };
  const nowMs = clock.now();
  const results = evaluateFleetLiveness(roots, guardedRead, nowMs).filter((r) => !unreadable.has(r.instance));
  for (const r of results) {
    if (deps.pages) settleRecoveredPage(r, nowMs, deps.pages, deps);
    if (r.state === "down" && !deps.down.has(r.instance)) {
      const issues = operatorIssues(r.repo, deps.gh ?? realGh, deps.log, deps.operatorGithubLogins);
      let url = "";
      try {
        url = escalate(livenessEscalation(r), { issues, ledgerPath: deps.ledgerPath, runId: `LIVENESS-${clock.now()}` });
      } catch (error) {
        deps.log?.("fleet.liveness_escalation_failed", { instance: r.instance, reason: String((error as Error).message ?? error) });
      }
      // An empty url opened nothing (an unreadable dedup read): judge it again next tick.
      if (url !== "") deps.down.add(r.instance);
    } else if (r.state === "up" && deps.down.delete(r.instance)) {
      appendLedger(deps.ledgerPath, {
        run_id: `LIVENESS-${clock.now()}`,
        task_id: `FLEET-${r.instance}`,
        step: "fleet.instance_recovered",
        instance: r.instance,
        last_sweep_age_ms: r.lastSweepAgeMs,
        boots_last_hour: r.bootsLastHour,
      });
    }
  }
  return results;
}

/** Start the gateway's liveness watch; returns its stop. A registry naming no other instance starts nothing. */
export function watchInstanceLiveness(opts: InstanceGatewayOptions & { ledgerPath: string }): () => void {
  const selectedRegistryObserver = opts.selectedRegistryObserver;
  const roots = livenessInstances(opts);
  if (roots.length === 0) return () => {};
  const down = new Set<string>();
  const pages = createLivenessPages();
  // W1-T16866: one reader for the watch's life, so each check reads only what changed since the last.
  const readLastRows = opts.readLastRows ?? createLivenessRowReader();
  const every =
    opts.every ??
    ((run: () => void, ms: number) => {
      const timer = setInterval(run, ms);
      timer.unref();
      return () => clearInterval(timer);
    });
  return every(() => {
    try {
      checkInstanceLiveness(roots, { ...opts, readLastRows, down, pages });
    } catch (error) {
      // A timer callback that throws would take the whole gateway down with it.
      opts.log?.("fleet.liveness_check_failed", { reason: String((error as Error).message ?? error) });
    }
    // Independent identity evidence at this actual tick; no second legacy scan, new timer or effect permission.
    if (selectedRegistryObserver) for (const root of roots) void observeSelectedRegistry(selectedRegistryObserver, "serve-liveness",
      { instanceName: root.name, repository: root.repo }, () => undefined);
  }, LIVENESS_CHECK_MS);
}
