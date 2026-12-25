import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireDrainLock, DrainLockError } from "./drain-lock.js";
import {
  ghIssueGatewayAsync, issueUrlRepository, labelledIssuesRestArgs, NEEDS_HUMAN_LABEL, parseLabelledIssuesRest,
  pooledIssueIsCodeRepositorys, splitConcatenatedJsonPages,
  type AsyncIssueGateway, type EscalationDestinationRead, type OpenIssue,
} from "./escalate.js";
import { writeAtomicAsync } from "./fs-race-safe.js";
import { mutationVerdictArtifactZipRestArgs, zipTextMembers } from "./mutation-verdict-pull.js";

const ARTIFACT_NAME = "rmd-workflow-alerts";
const ALERT_FILE = `${ARTIFACT_NAME}.jsonl`;
const STATE_FILE = "workflow-alert-intake.json";
/** `/` belongs to a source: clock-sweep names a suite by its path under test/, and most suites are in a folder. A source is
 *  only ever text in an issue marker, never a path that is opened. */
const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,255}$/;
const OBSERVATION_MARKER = /^<!-- workflow-alert-run:[1-9]\d*:[1-9]\d*:[1-9]\d* -->$/;
const WORKFLOW_SOURCES = new Map([
  ["clock-sweep", "clock-sweep"],
  ["coverage-nightly", "coverage-nightly"],
  ["fleet-heartbeat-watch", "fleet-heartbeat"],
  ["mutation-nightly", "mutation-nightly"],
  ["recovery-drill", "recovery-drill"],
]);
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
// Backstop for an outage backlog. Remaining artifacts wait for the next full sweep.
const MAX_ARTIFACTS_PER_PASS = 5;

type Position = { runNumber: number; attempt: number; index: number };
type Deferred = { id: number; workflow?: string };
type State = { version: 1; settled: number[]; positions: Record<string, Position>; deferred: Deferred[] };
type Artifact = { id: number; runId: number; sha: string; createdAt: string; bytes: number };
type Run = { workflow: string; runNumber: number; attempt: number; completed: boolean };
type Alert = { source: string; action: "raise" | "resolve"; title: string; body: string };

const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const markerFor = (source: string) => `<!-- needs-human:${source} -->`;

async function readState(path: string): Promise<State> {
  const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return { version: 1, settled: [], positions: {}, deferred: [] };
  const state = object(JSON.parse(raw));
  const positions = object(state?.positions);
  const deferred = state?.deferred === undefined ? [] : state.deferred;
  if (state?.version !== 1 || !Array.isArray(state.settled) || !state.settled.every(positiveInt) || !positions ||
      !Array.isArray(deferred) || deferred.some((entry) => {
        const row = object(entry);
        return row === undefined || !positiveInt(row.id) ||
          (row.workflow !== undefined && (typeof row.workflow !== "string" || !WORKFLOW_SOURCES.has(row.workflow)));
      }) ||
      Object.entries(positions).some(([source, position]) => {
        const p = object(position);
        return !SOURCE_PATTERN.test(source) || p === undefined || !positiveInt(p.runNumber) || !positiveInt(p.attempt) || !positiveInt(p.index);
      })) throw new Error("workflow alert intake state is unreadable");
  return { ...state, deferred } as unknown as State;
}

function artifactsFromPages(raw: string): Artifact[] {
  const pages = splitConcatenatedJsonPages(raw);
  if (pages.length === 0) throw new Error("workflow alert artifact list is empty or unreadable");
  const artifacts = new Map<number, Artifact>();
  for (const page of pages) {
    const entries = object(JSON.parse(page))?.artifacts;
    if (!Array.isArray(entries)) throw new Error("workflow alert artifact list is unreadable");
    for (const entry of entries) {
      const artifact = object(entry);
      const run = object(artifact?.workflow_run);
      if (!artifact || artifact.name !== ARTIFACT_NAME || artifact.expired !== false || !positiveInt(artifact.id) ||
          run?.head_branch !== "main" || !positiveInt(run.id) || typeof run.head_sha !== "string" ||
          !/^[a-f0-9]{40}$/.test(run.head_sha) || typeof artifact.created_at !== "string" ||
          !Number.isFinite(Date.parse(artifact.created_at)) || !positiveInt(artifact.size_in_bytes)) continue;
      artifacts.set(artifact.id, { id: artifact.id, runId: run.id, sha: run.head_sha, createdAt: artifact.created_at, bytes: artifact.size_in_bytes });
    }
  }
  return [...artifacts.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id);
}

function trustedRun(value: unknown, artifact: Artifact, repository: string): Run | undefined {
  const run = object(value);
  if (!run || !positiveInt(run.id) || typeof run.path !== "string" || typeof run.head_sha !== "string" ||
      typeof run.head_branch !== "string" || typeof run.event !== "string" ||
      !positiveInt(run.run_number) || !positiveInt(run.run_attempt) || typeof run.status !== "string") {
    throw new Error("workflow alert run evidence is unreadable");
  }
  const workflow = /^\.github\/workflows\/([a-z-]+)\.yml$/.exec(run.path)?.[1];
  if (!workflow || !WORKFLOW_SOURCES.has(workflow) || run.id !== artifact.runId || run.head_sha !== artifact.sha || run.head_branch !== "main" ||
      (run.event !== "schedule" && run.event !== "workflow_dispatch") ||
      object(run.repository)?.full_name !== repository || object(run.head_repository)?.full_name !== repository) return undefined;
  return { workflow, runNumber: run.run_number, attempt: run.run_attempt, completed: run.status === "completed" };
}

function readAlerts(zip: Buffer, artifact: Artifact, run: Run): { attempt: number; alerts: Alert[] } {
  if (zip.length > MAX_ARTIFACT_BYTES) throw new Error("workflow alert ZIP exceeds its size limit");
  const members = zipTextMembers(zip, (name) => name === ALERT_FILE);
  if (members.length !== 1 || !members[0]!.text.endsWith("\n")) throw new Error("workflow alert archive has no complete, unique alert file");
  const sourcePrefix = WORKFLOW_SOURCES.get(run.workflow);
  let attempt: number | undefined;
  const alerts = members[0]!.text.trimEnd().split("\n").map((line): Alert => {
    const row = object(JSON.parse(line));
    const source = row?.source;
    const rowAttempt = typeof row?.attempt === "string" && /^[1-9]\d*$/.test(row.attempt) ? Number(row.attempt) : undefined;
    if (!row || row.version !== 1 || row.runId !== String(artifact.runId) || !positiveInt(rowAttempt) ||
        (attempt !== undefined && attempt !== rowAttempt) || typeof source !== "string" || !SOURCE_PATTERN.test(source) ||
        (source !== sourcePrefix && !source.startsWith(`${sourcePrefix}:`)) ||
        (row.action !== "raise" && row.action !== "resolve") || typeof row.title !== "string" ||
        !row.title.trim() || row.title.length > 256 || typeof row.body !== "string" || row.body.length > 60_000 ||
        !row.body.startsWith(`${markerFor(source)}\n`)) throw new Error("workflow alert row has invalid run identity or content");
    attempt = rowAttempt;
    return { source, action: row.action, title: row.title, body: row.body };
  });
  if (attempt === undefined || attempt > run.attempt) throw new Error("workflow alert attempt is invalid");
  return { attempt, alerts };
}

function isNewer(next: Position, prior: Position | undefined): boolean {
  if (!prior) return true;
  return next.runNumber !== prior.runNumber ? next.runNumber > prior.runNumber
    : next.attempt !== prior.attempt ? next.attempt > prior.attempt
    : next.index > prior.index;
}

function eventMarker(artifact: Artifact, position: Position): string {
  return `<!-- workflow-alert-run:${artifact.runId}:${position.attempt}:${position.index} -->`;
}

/** Existing issues and comments carry the operation key so a crash after a GitHub write can be replayed. */
async function applyAlert(issues: AsyncIssueGateway, open: OpenIssue[], closed: () => Promise<OpenIssue[]>, repository: string,
  alert: Alert, operation: string, createdAt: string): Promise<void> {
  const marker = markerFor(alert.source);
  const managed = (issue: OpenIssue) => {
    const header = issue.body?.split(/\r?\n/, 4);
    return issueUrlRepository(issue.url)?.toLowerCase() === repository.toLowerCase() &&
      header?.includes(marker) && header.some((line) => OBSERVATION_MARKER.test(line));
  };
  const matchingOpen = open.filter(managed);
  const existing = matchingOpen[0];
  if (alert.action === "resolve") {
    if (!existing) return;
    if (!issues.closeWithComment) throw new Error("private issue gateway has no close operation");
    await issues.closeWithComment(existing.url, `${operation}\n${alert.body}`);
    open.splice(open.indexOf(existing), 1);
    return;
  }
  const hasOperation = async (issue: OpenIssue) => {
    if (issue.body?.split(/\r?\n/, 4).includes(operation)) return true;
    if (!issues.listCommentsSince) throw new Error("private issue gateway has no replay-safe comment lookup");
    return (await issues.listCommentsSince(issue.url, createdAt)).some((comment) => comment.body.startsWith(`${operation}\n`));
  };
  for (const issue of matchingOpen) {
    if (await hasOperation(issue)) return;
  }
  // Closure is an operator action. A receipt from the same run still counts after closure.
  for (const issue of await closed()) {
    if (managed(issue) && await hasOperation(issue)) return;
  }
  if (!existing) {
    const body = `${marker}\n${operation}\n${alert.body.slice(marker.length + 1)}`;
    const url = await issues.create(alert.title, body, [NEEDS_HUMAN_LABEL]);
    if (issueUrlRepository(url)?.toLowerCase() !== repository.toLowerCase()) {
      throw new Error("workflow alert issue could not be filed in the verified private repository");
    }
    open.push({ number: Number(url.split("/").at(-1)), url, body });
    return;
  }
  if (!issues.comment) throw new Error("private issue gateway has no replay-safe comment operation");
  await issues.comment(existing.url, `${operation}\n${alert.body}`);
}

export interface WorkflowAlertIntake {
  owner: string;
  repo: string;
  stateDir: string;
  destination: EscalationDestinationRead;
  readJson(args: string[]): Promise<unknown>;
  readText(args: string[]): Promise<string>;
  readZip(args: string[]): Promise<Buffer>;
  makeIssues?(destination: EscalationDestinationRead): AsyncIssueGateway;
  log?(message: string): void;
}

type ArtifactRead = { outcome: "deferred"; workflow?: string; reason?: string } |
  { outcome: "refused"; reason: string } |
  { outcome: "ready"; runNumber: number; envelope: ReturnType<typeof readAlerts> };

async function readArtifact(input: WorkflowAlertIntake, repository: string, artifact: Artifact,
  earlierPending: (workflow: string) => boolean): Promise<ArtifactRead> {
  const runUrl = `repos/${repository}/actions/runs/${artifact.runId}`;
  let workflow: string | undefined;
  let phase = "source run evidence";
  try {
    const run = trustedRun(await input.readJson(["api", runUrl]), artifact, repository);
    if (!run || artifact.bytes > MAX_ARTIFACT_BYTES) return { outcome: "refused", reason: "source run or size was not admitted" };
    workflow = run.workflow;
    if (!run.completed || earlierPending(workflow)) return { outcome: "deferred", workflow };
    phase = "artifact download";
    const zip = await input.readZip(mutationVerdictArtifactZipRestArgs(input.owner, input.repo, artifact.id));
    let envelope: ReturnType<typeof readAlerts>;
    try { envelope = readAlerts(zip, artifact, run); }
    catch { return { outcome: "refused", reason: "malformed or mismatched alert file" }; }
    if (envelope.attempt !== run.attempt) {
      phase = "rerun attempt evidence";
      const earlier = trustedRun(await input.readJson(["api", `${runUrl}/attempts/${envelope.attempt}`]), artifact, repository);
      if (earlier === undefined || !earlier.completed || earlier.attempt !== envelope.attempt || earlier.workflow !== run.workflow ||
          earlier.runNumber !== run.runNumber) return { outcome: "refused", reason: "attempt could not be verified" };
    }
    return { outcome: "ready", runNumber: run.runNumber, envelope };
  } catch {
    return { outcome: "deferred", workflow, reason: `${phase} unavailable` };
  }
}

/** Process completed, trusted main runs only. A failed read or write leaves its observation replayable. */
export async function ingestWorkflowAlerts(input: WorkflowAlertIntake): Promise<{ more: boolean }> {
  const statePath = join(input.stateDir, STATE_FILE);
  const lock = (() => {
    try { return acquireDrainLock(`${statePath}.lock`); }
    catch (error) { if (!(error instanceof DrainLockError)) throw error; return undefined; }
  })();
  if (!lock) return { more: true };
  try {
    return await ingestWithLock(input, statePath);
  } finally {
    lock.release();
  }
}

async function ingestWithLock(input: WorkflowAlertIntake, statePath: string): Promise<{ more: boolean }> {
  const repository = `${input.owner}/${input.repo}`;
  const state = await readState(statePath);
  const artifacts = artifactsFromPages(await input.readText(
    ["api", `repos/${repository}/actions/artifacts?name=${ARTIFACT_NAME}&per_page=100`, "--paginate"]));
  const listedIds = new Set(artifacts.map(({ id }) => id));
  state.settled = state.settled.filter((id) => listedIds.has(id));
  const settled = new Set(state.settled);
  const pending = artifacts.filter(({ id }) => !settled.has(id));
  if (pending.length === 0) return { more: false };
  const pendingById = new Map(pending.map((artifact, index) => [artifact.id, { artifact, index }]));
  const indexOf = (id: number) => pendingById.get(id)!.index;
  const deferred = new Map(state.deferred.filter(({ id }) => pendingById.has(id)).map((row) => [row.id, row]));
  // Old failures get a rotating retry budget and cannot consume all slots while fresh work is waiting.
  const retryReserve = deferred.size > 0 ? 1 : 0;
  const fresh = pending.filter(({ id }) => !deferred.has(id)).slice(0, MAX_ARTIFACTS_PER_PASS - retryReserve);
  const retry = [...deferred.keys()].slice(0, MAX_ARTIFACTS_PER_PASS - fresh.length).map((id) => pendingById.get(id)!.artifact);
  const batch = [...fresh, ...retry].sort((a, b) => indexOf(a.id) - indexOf(b.id));
  const save = () => writeAtomicAsync(statePath, JSON.stringify({ ...state, deferred: [...deferred.values()] }), { mode: 0o600 });
  const route = input.destination();
  if (route.outcome !== "named" || route.repository.toLowerCase() === repository.toLowerCase()) {
    throw new Error("workflow alerts require a separate private escalation repository");
  }
  const target = object(await input.readJson(["api", `repos/${route.repository}`]));
  if (target?.private !== true || target.full_name !== route.repository) {
    throw new Error("workflow alert escalation repository was not verified private");
  }
  const issueGateway = input.makeIssues ?? ((destination) => ghIssueGatewayAsync(input.owner, input.repo, { destination }));
  const issues = issueGateway(() => route);
  let recentClosed: Promise<OpenIssue[]> | undefined;
  const closed = () => {
    const args = labelledIssuesRestArgs(route.repository, "", "all");
    args[1] += `&since=${encodeURIComponent(pending[0]!.createdAt)}`;
    return recentClosed ??= input.readText(args).then((raw) => {
      if (!raw.trim()) throw new Error("recent private issue listing returned no response");
      return parseLabelledIssuesRest(raw).filter((issue) =>
        issue.state === "closed" && pooledIssueIsCodeRepositorys(issue, repository, route.repository));
    });
  };
  let open: OpenIssue[] | undefined;
  for (const artifact of batch) {
    const result = await readArtifact(input, repository, artifact, (workflow) =>
      [...deferred.values()].some((row) => row.workflow === workflow && indexOf(row.id) < indexOf(artifact.id)));
    const earlier = deferred.get(artifact.id);
    deferred.delete(artifact.id);
    if (result.outcome === "deferred") {
      deferred.set(artifact.id, { id: artifact.id, workflow: result.workflow ?? earlier?.workflow });
      if (result.reason) input.log?.(`workflow alert artifact ${artifact.id} was deferred: ${result.reason}`);
      await save();
      continue;
    }
    if (result.outcome === "ready") {
      for (const [index, alert] of result.envelope.alerts.entries()) {
        const position = { runNumber: result.runNumber, attempt: result.envelope.attempt, index: index + 1 };
        if (!isNewer(position, Object.hasOwn(state.positions, alert.source) ? state.positions[alert.source] : undefined)) continue;
        if (!issues.listOpen) throw new Error("private issue gateway has no marker lookup");
        open ??= await issues.listOpen("");
        await applyAlert(issues, open, closed, route.repository, alert, eventMarker(artifact, position), artifact.createdAt);
        state.positions[alert.source] = position;
        await save();
      }
    } else {
      input.log?.(`workflow alert artifact ${artifact.id} was refused: ${result.reason}`);
    }
    state.settled.push(artifact.id);
    await save();
  }
  return { more: deferred.size > 0 || pending.length > batch.length };
}
