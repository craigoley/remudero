// P1-12: every `/v1/views/<name>` body serve sends validates against the schema openapi/daemon.yaml
// declares for that route, STRICTLY -- a key the body carries that the schema never declares fails, so
// the console can pin the declared shape (docs/views.md). The bodies are the real ones: the read-model
// worker's ticker materializes them over a real ledger into the read model, and the assembled serve
// server warm-loads and answers them over HTTP.
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_VIEW_PARTS, createAgentView, type AgentProposalsBody, type AgentViewData } from "#src/lib/agent-view.js";
import { deriveAnalyticsSnapshot } from "#src/lib/analytics-route.js";
import { analyticsSourceBodies, type AnalyticsViewData } from "#src/lib/analytics-view.js";
import { systemClock, type Clock } from "#src/lib/clock.js";
import { buildAttentionCensus, listThreadViews } from "#src/lib/inbox-responder.js";
import { plainInboxMessage } from "#src/lib/inbox-plain.js";
import { daemonInstanceRegistryPath } from "#src/lib/deployer.js";
import { createHostView, type HostViewData } from "#src/lib/host-view.js";
import { writePersistedInbox } from "#src/lib/fleet-lane.js";
import { writeIncidentLifecycleStore } from "#src/lib/incident-lifecycle.js";
import { createIncidentsView, type IncidentsViewData } from "#src/lib/incidents-view.js";
import { createInstancesView, type InstancesData } from "#src/lib/instances-view.js";
import { createNowView, nowActions, type NowViewData } from "#src/lib/now-view.js";
import type { Plan } from "#src/lib/plan.js";
import { createReadModelTicker, ledgerSource, READ_MODEL_VIEWS, readModelSwitchesPath } from "#src/lib/read-model-worker.js";
import { createRepositoriesSourcePublisher, type RepositoriesData } from "#src/lib/repositories-view.js";
import { buildServeRoutes, buildServeServer, repositoriesSources, type ServeDeps } from "#src/lib/serve.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { FEEDBACK_VIEW_NAME, FEEDBACK_VIEW_VERSION, materializeFeedbackView } from "#src/lib/feedback-view.js";
import { INBOX_VIEW_NAME, INBOX_VIEW_VERSION, refreshInboxClassification } from "#src/lib/inbox-view.js";
import type { NeedsYouData } from "#src/lib/needs-you-view.js";
import { EMERGENCY_STOP_ISSUED_LEDGER_STEP } from "#src/lib/ledger.js";
import { OPERATOR_AGENT_PROPOSAL_STEP, OPERATOR_AGENT_SETTINGS_STEP } from "#src/lib/operator-agent.js";
import { VIEW_EVENTS_PATH, VIEW_VERSIONS_PATH } from "#src/lib/view-events.js";
import { VIEW_BATCH_PATH } from "#src/lib/views.js";
import { createWorkstreamsView, type WorkstreamsData } from "#src/lib/workstreams-view.js";
import { CODE_HEALTH_VIEW_NAME, createCodeHealthView, type CodeHealthViewData } from "#src/lib/code-health-view.js";
import { codeHealthRepositoryStateDir, publishCodeHealthSnapshot } from "#src/lib/code-health-store.js";
import type { CodeHealthProjectionInput } from "#src/lib/code-health-projection.js";
import { createActionsView, type ActionsData } from "#src/lib/actions-view.js";
import { changesDayKey, createChangesView, summaryDayPath, summaryDirectory, type ChangesDay, type ChangesOverview } from "#src/lib/changes-view.js";
import { createTaskView, taskViewKey, type TaskViewData } from "#src/lib/task-view.js";
import { createDemandBook, TASK_VIEW_NAME } from "#src/lib/view-demand.js";
import { createInboxThreadView, INBOX_THREAD_VIEW_NAME, inboxThreadViewKey } from "#src/lib/inbox-thread-view.js";
import { inboxThreadId } from "#src/lib/inbox-thread.js";
import { createInboxThreadsView, INBOX_THREADS_VIEW_NAME, type InboxThreadsViewData } from "#src/lib/inbox-threads-view.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { declaredBody, resolve, violations, type Schema } from "#test/helpers/openapi-strict.js";
import { createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { collectDailyProgress } from "#src/lib/daily-progress-collector.js";
import { DAILY_PROGRESS_VIEW_NAME, dailyProgressRequestKey } from "#src/lib/daily-progress-view.js";
import { acquireLease, flushReadModelTransactions, openReadModel } from "#src/lib/read-model-db.js";
import type { DailyProgressReport } from "#src/lib/daily-progress-contract.js";

const NOW = Date.parse("2026-09-30T12:00:00.000Z");
const SILENT_WORKER = new URL("data:text/javascript,setInterval(() => {}, 1000)");
const READ = { authorization: "Bearer r" };
type TestCtx = { after: (fn: () => void | Promise<void>) => void };

const clock: Clock = { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() };

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

const PLAN_YAML = ["W1-T1", "W1-T2", "W1-T3"].map((id) => `- id: ${id}
  title: task ${id}
  repo: craigoley/remudero
  depends_on: []
  type: implement
  verify: auto
  files: [src/x.ts]
  status: queued
  acceptance:
    - claim: c
      proof: "grep: x in y"
`).join("");

function plan(): Plan {
  const tasks = ["W1-T1", "W1-T2", "W1-T3"].map((id) => ({ id, title: `task ${id}`, repo: "craigoley/remudero", depends_on: [], type: "implement", risk: "medium", verify: "auto", status: "queued", attempts: 0 }) as Plan["tasks"][number]);
  return { tasks, byId: new Map(tasks.map((t) => [t.id, t])) };
}

/** Core with a week of work: a merge, a running task, spend and a heartbeat, in a registry naming its project. */
function fixture(t: TestCtx): { root: string; stateDir: string; deps: ServeDeps; runs: Array<() => void> } {
  const root = makeTempDir("every-view-schema");
  // The servers a test starts over this root write into it (source publishers, the read model) until they close, and
  // t.after hooks run in registration order, so this hook closes them first, then removes the root.
  const servers: Server[] = [];
  fixtureServers.set(t, servers);
  t.after(async () => {
    for (const server of servers.reverse()) await closeServer(server);
    assert.ok(servers.every((server) => !server.listening), "every server over the fixture root is closed before it is removed");
    await flushReadModelTransactions();
    rmSync(root, { recursive: true, force: true });
  });
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(root, ".remudero"), { recursive: true });
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(daemonInstanceRegistryPath(root), "instances:\n  core:\n    github_repo: craigoley/remudero\n    project: remudero\n");
  writeFileSync(join(root, "plan", "tasks.yaml"), PLAN_YAML);
  const rows: Array<Record<string, unknown>> = [
    { ts: iso(6 * 3_600_000), step: "run.start", run_id: "W1-T1-1", task_id: "W1-T1", repo: "craigoley/remudero", run_type: "implement" },
    { ts: iso(5 * 3_600_000), step: "pr.opened", run_id: "W1-T1-1", task_id: "W1-T1", pr_url: "https://github.com/craigoley/remudero/pull/1" },
    { ts: iso(4 * 3_600_000), step: "verdict", run_id: "W1-T1-1", task_id: "W1-T1", verdict: "merged", pr_url: "https://github.com/craigoley/remudero/pull/1" },
    { ts: iso(3 * 3_600_000), step: "implement.done", run_id: "W1-T1-1", billing_mode: "api", total_cost_usd: 1.5, served_model: "claude-opus-5-5", tokens: { input: 10, output: 5 } },
    { ts: iso(2 * 3_600_000), step: "run.start", run_id: "r2", task_id: "W1-T2", repo: "craigoley/remudero", run_type: "implement" },
    { ts: iso(90 * 60_000), step: "escalation.issue_opened", task_id: "W1-T3", issue_url: "https://github.com/craigoley/remudero/issues/9", class: "BLOCKED" },
    { ts: iso(60_000), step: "daemon.tick" },
    // W1-T5052: one reconciled external effect, so the actions view's results are validated, not an empty array.
    { ts: iso(30_000), step: "external_effect.reconciled", task_id: "W1-T1", external_effect: {
      version: "external-effect-v1", originatingActionId: "action-1", originatingReceiptId: "receipt-1", capabilityGrantId: "grant-1",
      connector: "provider", targetIdentity: "provider:account", requestedOperation: "rotate-secret", preconditionSnapshot: { status: "ready" },
      expectedPostconditions: [{ path: "status", equals: { state: "ready" } }], observation: { status: "fresh", observedAt: iso(30_000), maxAgeMs: 5_000 },
      idempotencyKey: "key-1", reconciliationState: "applied", retryPath: { kind: "none", allowed: false, reason: "applied" },
      evidenceReference: `sha256:${"0".repeat(64)}`, safeToComplete: true } },
  ];
  writeFileSync(join(stateDir, "ledger.ndjson"), rows.map((r) => `${JSON.stringify({ ...r, host: "h1" })}\n`).join(""));
  // One open decision of each store-backed kind, so `decisions` items are validated, not an empty array.
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  writeFileSync(join(root, "plan", "feedback", "fb-1.yaml"), `id: fb-1\nts: "${iso(3_600_000)}"\nraw: "which page first?"\nattachments: []\norigin: cli\nstatus: grilling\nproposal_pr: null\n`);
  writeFileSync(join(root, "plan", "questions.ndjson"), `${JSON.stringify({ ts: iso(1_800_000), task: "W1-T2", question: "keep the alias?", current_assumption: "yes", impact_if_wrong: "low" })}\n`);
  const runs: Array<() => void> = [];
  const ledgerPath = join(stateDir, "ledger.ndjson");
  const planPath = join(root, "plan", "tasks.yaml");
  const github = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
  const deps: ServeDeps = {
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath,
    issues: { close: () => {} },
    fleetControlRoot: root,
    questionsRoot: root,
    tokens: { read: "r", write: "w" },
    consoleSha: "aaaaaaaa",
    resolveCurrentSha: () => "aaaaaaaa",
    gatewayCheckout: async () => ({ state: "clean" }) as never,
    githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
    instances: { stateBase: join(root, "instances") },
    assistantRepository: "craigoley/remudero",
    readModel: { workerUrl: SILENT_WORKER, every: (run) => (runs.push(run), () => {}) },
  };
  return { root, stateDir, deps, runs };
}

/** One worker tick over core with every view switched to `serve`, so each materializes a body into the read model. */
async function materializeAll(root: string, stateDir: string, deps: ServeDeps): Promise<void> {
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { "nav-badge": "serve", repositories: "serve", now: "serve", instances: "serve", inbox: "serve", feedback: "serve", "needs-you": "serve", analytics: "serve", "daily-progress": "serve", "code-health": "serve", workstreams: "serve", actions: "serve", host: "serve", agent: "serve", incidents: "serve", task: "serve" } }));
  // W1-T5051: an operator-agent proposal and scoped settings, so the agent view's parts carry items to validate.
  appendFileSync(join(stateDir, "ledger.ndjson"), [
    { ts: iso(120_000), step: OPERATOR_AGENT_PROPOSAL_STEP, task_id: "operator-agent", proposal: { proposalId: "operator-agent:schema:fix:slow-runs", repo: "craigoley/remudero", proposalText: "t", confidence: 0.95, reasoning: "r", category: "fix", status: "pending", createdAt: iso(120_000), evidence: [] } },
    { ts: iso(110_000), step: OPERATOR_AGENT_SETTINGS_STEP, task_id: "operator-agent", settings: { enabled: true, confidenceThreshold: 0.9 }, scope: { kind: "repository", repository: "craigoley/remudero" } },
    // W1-T5054: an active emergency stop, so the incidents view's `emergency.active` items are validated.
    { ts: iso(100_000), step: EMERGENCY_STOP_ISSUED_LEDGER_STEP, task_id: "estop-schema", stop: { schema: "emergency-stop-v1", id: "estop-schema", scope: "fleet", reason: "r",
      issuedBy: "operator", issuedAt: iso(100_000), clearPolicy: "explicit-clear-required", affectedCapabilities: "*", affectedDelegationClasses: "*", incidentReceiptId: "incident-1" } },
  ].map((row) => `${JSON.stringify(row)}\n`).join(""));
  // One operator proposal and one feedback entry, so the slow lane's two views carry items to validate.
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: [{ id: "ruling:schema", summary: "a ruling", evidenceAnchors: [] }] }));
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  writeFileSync(join(root, "plan", "feedback", "fb-schema.yaml"), ["id: fb-schema", `ts: '${iso(60_000)}'`, "raw: a fixture note", "attachments: []", "origin: cli", "status: new", "proposal_pr: null", ""].join("\n"));
  createRepositoriesSourcePublisher({ stateDir, instances: () => repositoriesSources(deps) })();
  const cache = createBoardSnapshotCache(root, "craigoley", "remudero", { clock });
  cache.recordClosedAttempt!({ ok: true, persisted: cache.commitClosed([{ number: 1, url: "https://github.com/craigoley/remudero/pull/1", state: "MERGED",
    headRefName: "run-W1-T1-1234567890123", headRefOid: "a".repeat(40), body: "Remudero-Task: W1-T1", title: "Repair",
    autoMergeRequest: null, updatedAt: iso(0), mergedAt: iso(4 * 3_600_000) },
    { number: 2, url: "https://github.com/craigoley/remudero/pull/2", state: "MERGED", headRefName: "b", headRefOid: "c".repeat(40), body: "", title: "feat: an earlier one",
      autoMergeRequest: null, updatedAt: "2026-09-28T12:00:00.000Z", mergedAt: "2026-09-28T12:00:00.000Z" }]) });
  // W1-T19254: the text stored for that finished day.
  mkdirSync(summaryDirectory(stateDir), { recursive: true });
  writeFileSync(summaryDayPath(stateDir, "2026-09-28"), JSON.stringify({ day: "2026-09-28", repository: "craigoley/remudero", state: "written", attempts: [], input: { listed: [2], leftOut: 0 },
    summary: { headline: "It opens faster now", themes: [{ title: "Speed", what: "It opens faster.", prs: [2], impact: "internal" }], check: [], dropped: { statements: 0, unknownPrs: [] } } }));
  const db = openReadModel({ stateDir, instance: "daily-fixture", schemaVersion: 1 });
  try {
    const lease = acquireLease(db, { clock }); assert.ok(lease.ok);
    const collected = await collectDailyProgress({ stateDir, instances: [{ name: "core", repository: "craigoley/remudero", root, stateDir }] }, clock);
    assert.ok(collected);
    collected.commit(db, lease.lease);
  } finally { db.close(); }
  const now = createNowView({
    instances: [{ name: "core", ledgerDir: stateDir, repo: "craigoley/remudero", feedbackRoot: root }],
    clock, readPlan: plan, github: () => ({ github: fakeGitHub(), generation: "g", source: { asOf: iso(0), state: "fresh" } }),
    hostProbe: { rateLimit: () => 4321, diskFree: () => 10_000 },
  });
  const instances = createInstancesView({ instances: [{ name: "core", ledgerDir: stateDir }], repoPath: daemonInstanceRegistryPath(root), ledgerSource });
  // W1-T5053: the host view over core's account file, a skill and a measurement row, so its parts are populated.
  const accountFilePath = join(root, "claude.json");
  copyFileSync(new URL("./fixtures/account-usage/claude-json.json", import.meta.url), accountFilePath);
  mkdirSync(join(root, ".remudero", "skills"), { recursive: true });
  copyFileSync(new URL("../.remudero/skills/review.yaml", import.meta.url), join(root, ".remudero", "skills", "review.yaml"));
  const host = createHostView({ config: { controlRoot: root, ledgerPath: deps.ledgerPath, skillsRoot: root, accountFilePath }, ledgerSource, clock,
    rateLimit: async () => 4321, diskFree: () => 10_000, selfMeasurement: async () => ({ status: "ok", rows: [{ ts: iso(0), result: { autonomyRate: { status: "measured", zeroTouchRate: 0.5 } } }] }) });
  const workstreams = createWorkstreamsView({ instances: [{ name: "core", ledgerDir: stateDir, repo: "craigoley/remudero", planPath: deps.panelGraph.planPath }], ledgerSource });
  const actions = createActionsView({ instances: [{ name: "core", ledgerDir: stateDir }], ledgerSource });
  // W1-T19199: what merged, from the closed rows saved above; served with no switch entry.
  const changes = createChangesView({ instances: [{ name: "core", boardRoot: root, repo: "craigoley/remudero", ledgerDir: stateDir }, { name: "site", boardRoot: root, repo: "craigoley/site" }] });
  const agent = createAgentView({ instances: [{ name: "core", ledgerDir: stateDir, repo: "craigoley/remudero" }], ledgerSource });
  // W1-T5054: one incident record in core's lifecycle store, so the incidents view's store items are validated.
  writeIncidentLifecycleStore(stateDir, { fp1: { fingerprint: "fp1", title: "t", source: "daemon", kind: "invariant", status: "filed", firstSeenMs: NOW - 60_000, lastSeenMs: NOW, count24h: 2, feedbackId: null, pr: null } });
  const incidents = createIncidentsView({ instances: [{ name: "core", ledgerDir: stateDir }], ledgerSource });
  const demand = createDemandBook({ clock });
  demand.want(TASK_VIEW_NAME, taskViewKey("core", "W1-T1"));
  // W1-T11934: a demand view builds only while a key is held; serve's route wants the current day's key on a miss.
  demand.want(DAILY_PROGRESS_VIEW_NAME, dailyProgressRequestKey(new URLSearchParams({ repository: "all", date: "today" }), clock.now()));
  const task = createTaskView({ instances: [{ name: "core", ledgerDir: stateDir, planPath: deps.panelGraph.planPath, repo: "craigoley/remudero" }], ledgerSource, demand, clock });
  // The code-health view reads the configured repository list the repositories publisher saved above, and one
  // saved measurement with a finding, so the selected-repository body carries an assessment and an opportunity.
  const published = publishCodeHealthSnapshot({ stateDir: codeHealthRepositoryStateDir(stateDir, CODE_HEALTH_REPOSITORY), input: codeHealthInput(), expectedSnapshotId: null, clock });
  assert.equal(published.state, "published", JSON.stringify(published));
  demand.want(CODE_HEALTH_VIEW_NAME, CODE_HEALTH_QUERY.slice(1));
  const codeHealth = createCodeHealthView({ stateDir, keys: () => demand.keys(CODE_HEALTH_VIEW_NAME) });
  // W1-T13455: the inbox-thread view over the fixture's one operator proposal, built once the inbox pages below are held.
  demand.want(INBOX_THREAD_VIEW_NAME, inboxThreadViewKey(inboxThreadId("ruling:schema")));
  const inboxThread = createInboxThreadView({ inboxRoot: root, demand, clock });
  // W1-T13456: the inbox-threads list over the same persisted classification, built once the slow lane below has run.
  const inboxThreads = createInboxThreadsView({ inboxRoot: root });
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir }], views: [...READ_MODEL_VIEWS, now, instances, workstreams, actions, changes, host, agent, incidents, task, codeHealth, inboxThread, inboxThreads], demand, clock, holder: "schema-test", post: () => {} });
  ticker.tick();
  // W1-T5055: core's analytics refresh, committed as the slow lane hands it over, so the analytics body carries an instance's metrics.
  const analytics = deriveAnalyticsSnapshot([], clock.iso());
  assert.equal(ticker.acceptSnapshot({ instance: "core", ok: true, asOf: analytics.asOf!, bodies: analyticsSourceBodies(analytics) }), true);
  // The slow lane's views, built as its units build them and handed over as the worker does.
  const panel = { ...deps.panelGraph, inboxRoot: root, ratify: { approve: () => {}, reframe: () => {} }, inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true };
  ticker.accept({ view: INBOX_VIEW_NAME, version: INBOX_VIEW_VERSION, bodies: (await refreshInboxClassification(panel, {}, clock)).bodies });
  ticker.accept({ view: FEEDBACK_VIEW_NAME, version: FEEDBACK_VIEW_VERSION, bodies: materializeFeedbackView({ root, planPath: deps.panelGraph.planPath, stateRoot: root }, fakeGitHub(), clock) });
  // A shadow sample, so the read-model status body carries the comparator's readiness too.
  assert.equal(ticker.shadow({ view: "now", key: "instance=core", requests: 1 }), true);
  ticker.tick();
  ticker.release();
}

/** Each test's fixture servers, closed by the fixture's own teardown before it removes their root. */
const fixtureServers = new WeakMap<TestCtx, Server[]>();

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

async function listen(t: TestCtx, server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const owned = fixtureServers.get(t);
  if (owned) owned.push(server);
  else t.after(() => closeServer(server));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const CODE_HEALTH_REPOSITORY = "craigoley/remudero";
const CODE_HEALTH_QUERY = `?repository=${encodeURIComponent(CODE_HEALTH_REPOSITORY)}`;

/** One complete quality and coverage measurement of the fixture's repository at its current revision. */
function codeHealthInput(): CodeHealthProjectionInput {
  const sha = "a".repeat(40);
  const scans: CodeHealthProjectionInput["scans"] = (["quality", "coverage"] as const).map((kind) => ({
    kind, repository: CODE_HEALTH_REPOSITORY, scanId: `${kind}:schema`, analyzedSha: sha, observedAt: iso(3_600_000), state: "complete",
    scopeHash: "scope1", toolVersion: "tool1", rulesVersion: "rules1", configHash: "config1", exclusions: [], reason: null,
    findings: kind === "quality" ? [{ id: "41", ruleId: "js/repeated-work", status: "open", severity: "high", category: "maintainability", path: "src/first.ts",
      title: "Repeated work makes this function difficult to change.", effortMinutes: 10 }] : [],
    checks: [{ id: kind, met: kind !== "quality", reason: kind === "quality" ? "One open finding in the measured maintainability subset." : "Meets the configured coverage baseline." }],
  }));
  return { repository: CODE_HEALTH_REPOSITORY, currentSha: sha, analyzedSha: sha, observedAt: iso(3_000_000), nextDueAt: null, scans, baseline: null,
    registry: { version: "checks1", checks: [{ id: "quality", sourceKind: "quality", category: "maintainability", description: "No findings in the measured maintainability subset." },
      { id: "coverage", sourceKind: "coverage", category: "tests", description: "Meets the existing coverage baseline." }] } };
}

/** The query each routed view is read with; a view missing here fails the corpus check below. */
const QUERY: Record<string, string> = { [INBOX_THREADS_VIEW_NAME]: "", [INBOX_THREAD_VIEW_NAME]: `?${inboxThreadViewKey(inboxThreadId("ruling:schema"))}`, "nav-badge": "", "read-model": "", repositories: "", now: "?instance=core", instances: "", inbox: "?section=needsYou", feedback: "", "needs-you": "", analytics: "", "daily-progress": "?date=today", [CODE_HEALTH_VIEW_NAME]: CODE_HEALTH_QUERY, workstreams: "", actions: "", changes: "", host: "", agent: "?instance=core&part=history", incidents: "", task: `?${taskViewKey("core", "W1-T1")}` };

test("every registered view body validates against its declared schema", async (t) => {
  t.mock.method(systemClock, "now", clock.now);
  const { root, stateDir, deps, runs } = fixture(t);
  await materializeAll(root, stateDir, deps);
  const routed = buildServeRoutes(deps).filter((r) => r.path.startsWith("/v1/views/") && r.path !== VIEW_EVENTS_PATH && r.path !== VIEW_VERSIONS_PATH && r.path !== VIEW_BATCH_PATH)
    .map((r) => r.path.slice("/v1/views/".length)).sort();
  // CORPUS CONTROL: a view routed with no query here would pass by never being read.
  assert.deepEqual(routed, Object.keys(QUERY).sort(), "every routed view is read below, and nothing else");

  const url = await listen(t, buildServeServer(deps));
  for (const each of runs) each();
  const bodies = new Map<string, Record<string, unknown>>();
  for (const name of routed) {
    const res = await fetch(`${url}/v1/views/${name}${QUERY[name]}`, { headers: READ });
    assert.equal(res.status, 200, `${name} answers from the read model`);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.view, name);
    assert.deepEqual(violations(body, declaredBody(`/v1/views/${name}`, "GET", 200)), [], `${name} sent ${JSON.stringify(body)}`);
    bodies.set(name, body);
  }

  // W1-T13455 criterion 2: serve mounts /v1/views/inbox-thread and serves it with no switch entry (the switches file
  // above names every other view but not inbox-thread), so the read above answered 200 against InboxThreadView.
  assert.equal(bodies.get(INBOX_THREAD_VIEW_NAME)?.view, INBOX_THREAD_VIEW_NAME, "W1-T13455 criterion 2: inbox-thread answers 200 through serve with no switch entry");
  // W1-T13455 criterion 3: the view's key cannot omit the thread id.
  const noId = await fetch(`${url}/v1/views/${INBOX_THREAD_VIEW_NAME}`, { headers: READ });
  assert.equal(noId.status, 400, "W1-T13455 criterion 3: a read without an id is refused with 400");
  assert.match(await noId.text(), /needs \?id=/);

  // W1-T13456: the thread list is served with no switch entry and its rows were really validated, not an empty page.
  const threads = bodies.get(INBOX_THREADS_VIEW_NAME)!.data as InboxThreadsViewData;
  assert.equal(threads.state, "ok", JSON.stringify(threads));
  assert.deepEqual(threads.state === "ok" ? threads.threads.map((row) => row.proposalId) : [], ["ruling:schema"]);
  // W1-T13456: the view takes only a cursor.
  assert.equal((await fetch(`${url}/v1/views/${INBOX_THREADS_VIEW_NAME}?limit=100`, { headers: READ })).status, 400);

  // W1-T19199: the overview and one repository's day, both with no switch entry; a query the view does not take is refused.
  const changes = bodies.get("changes")!.data as ChangesOverview;
  assert.deepEqual(changes.repositories.map((r) => [r.instance, r.state]), [["core", "ok"], ["site", "unavailable"]]);
  const day = await (await fetch(`${url}/v1/views/changes?${changesDayKey("core", "2026-09-30")}`, { headers: READ })).json() as { data: ChangesDay };
  assert.deepEqual(day.data.changes.map((change) => [change.number, change.taskId]), [[1, "W1-T1"]]);
  assert.deepEqual(violations(day, declaredBody("/v1/views/changes", "GET", 200)), []);
  const finished = await (await fetch(`${url}/v1/views/changes?${changesDayKey("core", "2026-09-28")}`, { headers: READ })).json() as { data: ChangesDay };
  assert.equal(finished.data.written?.state, "written");
  assert.deepEqual(violations(finished, declaredBody("/v1/views/changes", "GET", 200)), []);
  assert.equal((await fetch(`${url}/v1/views/changes?${changesDayKey("core", "2026-09-29")}`, { headers: READ })).status, 404);
  assert.equal((await fetch(`${url}/v1/views/changes?limit=5`, { headers: READ })).status, 400);

  // CONTROL: the bodies are populated, so optional fields were really validated, not skipped.
  assert.equal(((bodies.get("read-model")!.data as { shadow?: unknown[] }).shadow ?? []).length, 1, "the status body carries shadow readiness");
  const now = bodies.get("now")!.data as NowViewData;
  assert.ok(now.board.tasks.length >= 3 && now.recent.entries.length > 0 && now.recent.mergedToday.count === 1, JSON.stringify(now));
  assert.deepEqual(now.decisions.map((d) => d.kind).sort(), ["escalation", "grill", "task_question"], JSON.stringify(now.decisions));
  assert.equal(now.health.rateLimitRemaining, 4300, "the gauge is rounded to two significant figures");
  const repos = bodies.get("repositories")!.data as RepositoriesData;
  assert.equal(repos.instances[0]?.summary?.repos.length, 1, JSON.stringify(repos));
  const instances = bodies.get("instances")!.data as InstancesData;
  assert.deepEqual(instances.instances.map((i) => [i.id, i.registered, i.served, i.project]), [["core", true, true, "remudero"]], JSON.stringify(instances));
  assert.deepEqual(repos.projects.map((p) => [p.project, p.worst.repoName]), [["remudero", "remudero"]]);
  assert.deepEqual((bodies.get("inbox")!.data as { items: Array<{ proposalId: string; lane?: string }> }).items.map((i) => [i.proposalId, i.lane]), [["ruling:schema", "notReady"]]);
  assert.deepEqual((bodies.get("feedback")!.data as { entries: Array<{ id: string }> }).entries.map((e) => e.id), ["fb-1", "fb-schema"]);
  const host = bodies.get("host")!.data as HostViewData;
  assert.deepEqual([host.skills.length, host.selfMeasurement.status, host.gauges.rateLimitRemaining, host.accountUsage.accountUuid !== undefined], [1, "ok", 4321, true], JSON.stringify(host));
  assert.deepEqual((bodies.get("analytics")!.data as AnalyticsViewData).coverage, { counted: 1, of: 1, missing: [] }, "the analytics body merges a committed snapshot");
  const daily = bodies.get("daily-progress")!.data as DailyProgressReport;
  assert.deepEqual(daily.totals.mergedChanges, { value: 1, precision: "exact" });
  assert.ok(daily.events.some(event => event.kind === "merged" && event.taskIds.includes("W1-T1")), "the served Daily schema validates persisted evidence");
  const workstreams = bodies.get("workstreams")!.data as WorkstreamsData;
  assert.deepEqual(workstreams.instances.map((i) => [i.instance, i.activity.state, "items" in i.activity && i.activity.items.length > 0]), [["core", "verified", true]], JSON.stringify(workstreams));
  const actions = bodies.get("actions")!.data as ActionsData;
  assert.deepEqual(actions.instances.map((i) => [i.instance, i.results.state, i.results.results?.length]), [["core", "verified", 1]], JSON.stringify(actions));
  const task = bodies.get(TASK_VIEW_NAME)!.data as TaskViewData;
  assert.deepEqual([task.instance, task.id, task.found, task.task?.title], ["core", "W1-T1", true, "task W1-T1"]);
  assert.deepEqual(task.runs.map((run) => [run.runId, run.verdict, run.pr?.url]), [["W1-T1-1", "merged", "https://github.com/craigoley/remudero/pull/1"]]);
  assert.ok(task.facts.length >= 3 && task.facts.every((fact) => fact.ts) && task.trace.runs === 1 && task.trace.lastVerdict === "merged", JSON.stringify(task));
  // W1-T5051: every agent part, not only the one read above, validates against the one AgentView schema.
  const parts = new Map<string, AgentViewData>();
  for (const part of Object.keys(AGENT_VIEW_PARTS)) {
    const body = (await (await fetch(`${url}/v1/views/agent?instance=core&part=${part}`, { headers: READ })).json()) as Record<string, unknown>;
    assert.deepEqual(violations(body, declaredBody("/v1/views/agent", "GET", 200)), [], `agent part ${part} sent ${JSON.stringify(body)}`);
    parts.set(part, body.data as AgentViewData);
  }
  assert.deepEqual((parts.get("history")!.body as { proposals: Array<{ proposalId: string }> }).proposals.map((p) => p.proposalId), ["operator-agent:schema:fix:slow-runs"]);
  assert.equal((parts.get("settings")!.scoped as { source: string }).source, "ledger", "the scoped settings read is populated");
  assert.ok(Array.isArray((parts.get("proposals")!.body as AgentProposalsBody).proposals), "the proposals part read the committed analytics snapshot");
  const incidents = bodies.get("incidents")!.data as IncidentsViewData;
  assert.deepEqual([incidents.store.state === "ok" && incidents.store.incidents.length, incidents.instances.map((i) => [i.instance, i.emergency.active.length, i.liveness.state])],
    [1, [["core", 1, "up"]]], JSON.stringify(incidents));
  // CONTROL: a measured repository body, so the assessment, summary and opportunity schemas were really validated.
  const codeHealth = bodies.get(CODE_HEALTH_VIEW_NAME)!.data as CodeHealthViewData;
  assert.deepEqual([codeHealth.repository, codeHealth.isCurrentSnapshot, codeHealth.assessment?.findings.length, codeHealth.opportunities.length,
    codeHealth.urgentFindings.value, codeHealth.repositories[0]?.summary === null], [CODE_HEALTH_REPOSITORY, true, 1, 1, 1, false], JSON.stringify(codeHealth));
  // The portfolio is the route's other body shape; its measured repository summary is validated too.
  const portfolio = (await (await fetch(`${url}/v1/views/${CODE_HEALTH_VIEW_NAME}`, { headers: READ })).json()) as Record<string, unknown>;
  assert.deepEqual(violations(portfolio, declaredBody(`/v1/views/${CODE_HEALTH_VIEW_NAME}`, "GET", 200)), [], JSON.stringify(portfolio));
  assert.deepEqual((portfolio.data as CodeHealthViewData).repositories.map((r) => [r.repository, r.snapshotId === codeHealth.snapshotId, r.summary !== null]),
    [[CODE_HEALTH_REPOSITORY, true, true]], "the portfolio summarizes the same measured snapshot");
  const needsYou = bodies.get("needs-you")!.data as NeedsYouData;
  assert.deepEqual([needsYou.decisions.map((d) => d.id), needsYou.inbox?.items.length, needsYou.instances[0]?.counts?.actions], [now.decisions.map((d) => d.id), 1, now.actions.length], JSON.stringify(needsYou));

  // P2-03: the versions map (the events stream's hello and fallback poll) names every served body.
  const versions = (await (await fetch(`${url}${VIEW_VERSIONS_PATH}`, { headers: READ })).json()) as { views: Record<string, unknown> };
  assert.deepEqual(violations(versions, declaredBody(VIEW_VERSIONS_PATH, "GET", 200)), [], JSON.stringify(versions));
  assert.deepEqual(Object.keys(versions.views).sort(), routed, "the versions body matches its declared schema with every view in it");

  // The kill switch: nav-badge `off` answers its Phase 0 computation, which must match the same schema.
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { "nav-badge": "off", analytics: "off" } }));
  for (const each of runs) each();
  const legacy = await fetch(`${url}/v1/views/nav-badge`, { headers: READ });
  const legacyBody = (await legacy.json()) as { sources: Array<{ name: string }> };
  assert.notDeepEqual(legacyBody.sources, (bodies.get("nav-badge") as { sources: unknown }).sources, "control: this is the legacy body, not the read model's");
  assert.deepEqual(violations(legacyBody, declaredBody("/v1/views/nav-badge", "GET", 200)), []);
  assert.equal((await fetch(`${url}/v1/views/now?instance=core`, { headers: READ })).status, 404, "now is dark again once not switched to serve");
  // W1-T5053: host `off` answers serve's computation over its routes' deps, under the same schema.
  const hostLegacy = (await (await fetch(`${url}/v1/views/host`, { headers: READ })).json()) as { data: HostViewData; sources: Array<{ name: string }> };
  assert.deepEqual(hostLegacy.sources.map((s) => s.name), ["account:core", "host-readings:core"], "control: serve's own computation, not the read model's body");
  assert.deepEqual(violations(hostLegacy, declaredBody("/v1/views/host", "GET", 200)), []);
  // W1-T5055: analytics `off` answers serve's own merge over its analytics caches, under the same schema.
  const analyticsLegacy = (await (await fetch(`${url}/v1/views/analytics`, { headers: READ })).json()) as { data: AnalyticsViewData; sources: Array<{ name: string; asOf: string | null }> };
  assert.equal(analyticsLegacy.data.coverage.of, 1);
  assert.notEqual(analyticsLegacy.sources.find((s) => s.name === "analytics:core")?.asOf, iso(0), "control: serve's own cache, not the read model's committed snapshot");
  assert.deepEqual(violations(analyticsLegacy, declaredBody("/v1/views/analytics", "GET", 200)), []);
});

test("the strict view validator refuses an undeclared field and a wrong enum in a view body", () => {
  const schema = declaredBody("/v1/views/repositories", "GET", 200);
  const body = { view: "repositories", version: 2, generatedAt: iso(0), asOf: null, stale: false, sources: [],
    data: { instances: [], projects: [{ project: "p", repos: [{ id: "o/r", reponame: "r", instanceId: "i", state: "stale" }], worst: { state: "stale", repoId: "o/r", repoName: "r" } }] } };
  assert.deepEqual(violations(body, schema), []);
  assert.equal(violations({ ...body, data: { ...body.data, surprise: 1 } }, schema).length, 1, "an undeclared data field fails");
  assert.equal(violations({ ...body, data: { ...body.data, projects: [{ ...body.data.projects[0], worst: { ...body.data.projects[0].worst, state: "grim" } }] } }, schema).length, 1);
});

test("W1-T5739: every GET /v1/inbox lane item validates against its declared schema", async (t) => {
  const { stateDir, deps } = fixture(t);
  deps.panelGraph.inboxFromSlowLane = true;
  const content = {
    snapshotScope: { root: deps.fleetControlRoot },
    complete: true, mergedTaskIds: [], projectionIndeterminate: false, ledgerRows: [],
    proposals: ["ready", "drafting", "notReady", "declined"].map((lane) => ({ id: `ruling:${lane}`, summary: lane, evidenceAnchors: [] })),
    classifications: [
      { proposalId: "ruling:ready", state: "ready", reasons: [] },
      { proposalId: "ruling:drafting", state: "drafting", reasons: [], draftSpawnedAt: iso(60_000) },
      { proposalId: "ruling:notReady", state: "not_ready", reasons: [{ predicate: "drafted", detail: "no draft yet" }] },
      { proposalId: "ruling:declined", state: "declined", reasons: [], declinedReason: "operator declined" },
    ],
    stores: { fleetDecisions: {}, plainMessages: {} },
    attentionEvidence: { archiveLedger: "unavailable" as const, releases: [], judges: [] },
  };
  const views = listThreadViews(content.proposals.map((proposal, i) => ({ proposalId: proposal.id, summary: proposal.summary,
    plain: plainInboxMessage(proposal, {}), state: (["ready", "drafting", "notReady", "declined"] as const)[i]! })), new Map(), {});
  const attentionCensus = buildAttentionCensus({ classificationContent: content, views,
    classifications: content.classifications as never, taskFacts: new Map(), releasedTaskIds: new Set(), judgeByTask: new Map(),
    sources: { plan: "observed", registry: "observed", liveLedger: "observed", archiveLedger: "unavailable", githubProjection: "observed" } });
  writePersistedInbox(stateDir, { ...content, classifications: content.classifications as never, snapshotKey: attentionCensus.snapshotKey, attentionCensus }, Date.now());
  const url = await listen(t, buildServeServer(deps));
  const res = await fetch(`${url}/v1/inbox`, { headers: READ });
  assert.equal(res.status, 200);
  const body = await res.json() as { needsYou: Record<string, Array<Record<string, unknown>>> };
  const responseSchema = declaredBody("/v1/inbox", "GET", 200);
  const fullBodySchema = resolve((responseSchema.anyOf as Schema[])[0]!);
  const needsYouSchema = resolve((fullBodySchema.properties as Record<string, Schema>).needsYou!);
  const lanes = needsYouSchema.properties as Record<string, Schema>;
  const classifications = { ready: "ASK", drafting: "RECORD", notReady: "ASK", declined: "RECORD" };
  assert.deepEqual(Object.keys(body.needsYou).sort(), Object.keys(classifications).sort());
  for (const [lane, classification] of Object.entries(classifications)) {
    const items = body.needsYou[lane]!;
    assert.equal(items.length, 1, `${lane} is populated so its schema is exercised`);
    const item = items[0]!;
    assert.equal(item.proposalId, `ruling:${lane}`);
    assert.equal(item.classification, classification);
    const schema = lanes[lane]!.items as Schema;
    assert.deepEqual(violations(item, schema), [], `${lane} sent ${JSON.stringify(item)}`);
    assert.deepEqual(violations({ ...item, classification: "UNKNOWN" }, schema), [
      '$.classification: "UNKNOWN" is not in enum ["ASK","RECORD"]',
    ]);
    assert.deepEqual(violations({ ...item, surprise: true }, schema), ["$.surprise: sent, never declared"]);
  }
});

test("a version 2 view body refuses every clock stamp version 1 carried in data", async (t) => {
  const { root, stateDir, deps, runs } = fixture(t);
  await materializeAll(root, stateDir, deps);
  const url = await listen(t, buildServeServer(deps));
  for (const each of runs) each();
  const read = async (path: string): Promise<{ version: number; data: Record<string, unknown> }> => (await (await fetch(`${url}${path}`, { headers: READ })).json()) as { version: number; data: Record<string, unknown> };
  const now = await read("/v1/views/now?instance=core");
  const repos = await read("/v1/views/repositories");
  assert.deepEqual([now.version, repos.version], [3, 2]);
  const nowSchema = declaredBody("/v1/views/now", "GET", 200);
  const reposSchema = declaredBody("/v1/views/repositories", "GET", 200);
  // CONTROL: the served bodies pass, so each refusal below is the stamp's alone.
  assert.deepEqual(violations(now, nowSchema), []);
  assert.deepEqual(violations(repos, reposSchema), []);
  const board = now.data.board as Record<string, unknown>;
  const health = now.data.health as Record<string, unknown>;
  const task = (board.tasks as Array<Record<string, unknown>>)[0]!;
  const stamped = [
    { ...now, data: { ...now.data, board: { ...board, generated_at: iso(0) } } },
    { ...now, data: { ...now.data, health: { ...health, sampledAt: iso(0) } } },
    { ...now, data: { ...now.data, health: { ...health, lastPollAgeMs: 1000 } } },
    { ...now, data: { ...now.data, board: { ...board, tasks: [{ ...task, elapsedMs: 1000 }] } } },
  ];
  assert.deepEqual(stamped.map((body) => violations(body, nowSchema).length), [1, 1, 1, 1]);
  assert.equal(violations({ ...now, data: { ...now.data, questions: { count: 1 } } }, nowSchema).length, 1, "version 3 carries decisions, never the old count");
  const instances = repos.data.instances as Array<Record<string, unknown>>;
  const summary = instances[0]!.summary as Record<string, unknown>;
  assert.equal(violations({ ...repos, data: { ...repos.data, instances: [{ ...instances[0], summary: { ...summary, generated_at: iso(0) } }] } }, reposSchema).length, 1);
});

test("a now action of every kind and a missing instance query match what the now route declares", async (t) => {
  const actions = nowActions({
    blockedPrs: [{ kind: "blocked_pr", taskId: "W1-T1", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", disposition: "blocked-fixable", reason: "fix strikes 1/2" }],
    mergeHeld: [{ prNumber: 8, taskId: "W1-T2", by: "operator", reason: "hold" }],
  }, [{ step: "sweep.disposed", pr_number: 7, ts: iso(0) }, { step: "automerge.hold_engaged", pr_number: 8, ts: iso(0) }]);
  assert.ok(actions.some((a) => a.strike && a.sortAt) && actions.some((a) => a.kind === "merge_held" && a.sortAt), JSON.stringify(actions));
  const data = (resolve(declaredBody("/v1/views/now", "GET", 200)).properties as Record<string, Schema>).data!;
  assert.deepEqual(violations(actions, (data.properties as Record<string, Schema>).actions!), []);

  const { deps } = fixture(t);
  const url = await listen(t, buildServeServer(deps));
  const res = await fetch(`${url}/v1/views/now`, { headers: READ });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.deepEqual(body, { error: "invalid_request", detail: "the now view needs ?instance=" });
  assert.deepEqual(violations(body, declaredBody("/v1/views/now", "GET", 400)), []);
});
