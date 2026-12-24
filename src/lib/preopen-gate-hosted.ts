/**
 * W1-T17962: THE PRE-OPEN GATE ALSO RUNS ON GITHUB'S FREE RUNNER, AND ONE ROW COMPARES BOTH ANSWERS.
 *
 * The host's gate decides the build; this only records. The committed head goes to a scratch ref, one
 * `repository_dispatch` event starts .github/workflows/preopen-gate.yml, and when the host's gate has ended GitHub is
 * asked once for the answer. A run still going then is recorded as unfinished with its id, never waited for. Nothing
 * here throws into the build: every way to have no answer is a named {@link HostedGateOutcome}.
 *
 * A pushed commit is public for good, also when its ref is deleted. So every commit the push would publish is scanned
 * for secrets first ({@link findSecretInNewCommits}); a match, or a scan that fails, pushes nothing.
 *
 * The writes (push, event, delete) are the caller's ports, in a module the authority table names.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Clock } from "./clock.js";
import { workflowArtifactsForRunRestArgs, workflowArtifactZipRestArgs, workflowJobsForRunRestArgs } from "./coverage-improvement.js";
import { zipTextMembers } from "./mutation-verdict-pull.js";

export const HOSTED_GATE_WORKFLOW = "preopen-gate.yml";
/** The event's type; also the first word of the run's name and of its artifact's. */
export const HOSTED_GATE_EVENT = "preopen-gate";
export const HOSTED_GATE_REF_PREFIX = "refs/rmd-gate/";

/** BACKSTOP: how long a finished host gate may be held while the answer is read and the ref deleted. */
export const HOSTED_GATE_READ_TIMEOUT_MS = 10_000;
/** BACKSTOP: a scratch ref this old lost its builder; the workflow ends a run at 15 minutes. */
export const HOSTED_GATE_REF_MAX_AGE_MS = 60 * 60_000;
/** BACKSTOP: a larger artifact is not one the workflow uploads, and unpacking it would cost the host its memory. */
export const HOSTED_GATE_ARTIFACT_MAX_BYTES = 256 * 1024;

export type HostedGateOutcome =
  | "answered" // the hosted gate ended and its summary was read
  | "not_pushed" // the host's own pre-push checks or the secret scan did not pass, so nothing was sent
  | "push_failed" | "event_refused"
  | "never_started" // no run holds this gate id
  | "unfinished" // the run was still going when the host's gate ended
  | "no_summary" // the run ended without one: cut off, or stopped before the gate
  | "unreadable_summary" | "wrong_head" | "wrong_gate_id"
  | "unread"; // GitHub could not be asked, or did not answer in time

export interface HostedGateTarget { owner: string; repo: string; branch: string }

/** What a push publishes: the commits `head` reaches and `base`, main as this host last read it, does not. */
export interface NewCommits { base: string; head: string }

export interface HostedGatePorts {
  /** Where a secret pattern matches in the new commits, or undefined when none does; rejects when they were not all read. */
  findSecret(commits: NewCommits): Promise<string | undefined>;
  /** `git push origin <refspecs>`; rejects when git does. */
  push(refspecs: string[]): Promise<unknown>;
  /** Every scratch ref on origin now. */
  listRefs(): Promise<string[]>;
  sendEvent(payload: { gate_id: string; head_sha: string; head_branch: string }): Promise<unknown>;
  /** One GitHub read through the shared transport, which asks the read broker when one is live. */
  readJson(args: string[]): Promise<unknown>;
  readZip(args: string[]): Promise<Buffer>;
}

export interface HostedGateRun extends HostedGateTarget, HostedGatePorts {}

/** What the hosted job uploaded, each file as text; an absent one is undefined. */
export interface HostedGateFiles { exitCode: number | null; summary: string; stepLog?: string }
export interface HostedGateVerdict { result: "pass" | "fail" | "unmeasured"; failedSteps: string[]; reason?: string }

export interface HostedGateRecord {
  outcome: HostedGateOutcome;
  reason?: string;
  gateId?: string;
  headSha?: string;
  runId?: number;
  verdict?: HostedGateVerdict;
  /** What the host's own fast gate came to, before its pre-push checks and filed proofs, which run on the host only. */
  hostResult?: string;
  /** The gate's own time, by its summary. */
  gateMs?: number;
  /** Created to started, and started to ended, by GitHub's own clock. */
  queueMs?: number;
  runMs?: number;
  /** What became of the scratch ref: "deleted", "absent", or why it is still there. */
  ref?: string;
  /** How long the host's finished gate was held for this record. */
  heldMs?: number;
}

export interface HostedGate {
  /** Ask once for the answer, delete the scratch ref, and say what was found. Never rejects; a second call joins the first. */
  finish(stopped?: boolean): Promise<HostedGateRecord>;
}

/**
 * The builds that have a hosted run: those of the core repository, wherever the task's record is kept. Runners are free
 * for a public repository only.
 */
export function hostedGateTarget(build: HostedGateTarget, core: { owner: string; repo: string }): HostedGateTarget | undefined {
  const { owner, repo, branch } = build;
  return `${core.owner}/${core.repo}`.toLowerCase() === `${owner}/${repo}`.toLowerCase() ? { owner, repo, branch } : undefined;
}

const line = (error: unknown): string => String((error as Error)?.message ?? error).trim().split("\n").slice(-1)[0]!.slice(0, 200);
const object = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" ? value as Record<string, unknown> : {});
const rows = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(object) : []);
const between = (from: unknown, to: unknown): number | undefined => {
  const ms = Date.parse(String(to)) - Date.parse(String(from));
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
};

/** `work`'s value, or `late` once `ms` have passed; the work then goes on alone. */
async function within<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(late), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** CI's own leak-grep, in the harness checkout: the one list of secret formats. */
const LEAK_GREP = fileURLToPath(new URL("../../.github/scripts/leak-grep.sh", import.meta.url));

/** The extended regular expressions in leak-grep's PATTERNS. Throws on a list it cannot read whole. */
export function leakGrepPatterns(script: string): string[] {
  const list = /^PATTERNS=\(\n([\s\S]*?)^\)/m.exec(script)?.[1] ?? "";
  const patterns = list.split("\n").filter((row) => /^\s*[^\s#]/.test(row)).map((row) => {
    const pattern = /^\s*'([^']+)'\s*(#.*)?$/.exec(row)?.[1];
    if (pattern === undefined) throw new Error("a leak-grep pattern could not be read");
    return pattern;
  });
  if (patterns.length === 0) throw new Error("leak-grep names no pattern");
  return patterns;
}

/**
 * The first new commit whose diff or message matches a secret pattern, named without the match. Each commit is read, so a
 * line added and removed again is found; so is a merge's own change, and a file git would call binary.
 */
export async function findSecretInNewCommits(
  git: (args: string[], env: NodeJS.ProcessEnv) => Promise<string>, { base, head }: NewCommits, script = readFileSync(LEAK_GREP, "utf8"),
): Promise<string | undefined> {
  const patterns = leakGrepPatterns(script);
  const matching = async (...search: string[]): Promise<string | undefined> => {
    // A replacement object would show another commit than the one the push sends.
    const found = await git(["log", "--format=%H", "--extended-regexp", ...search, `${base}..${head}`, "--"], { GIT_NO_REPLACE_OBJECTS: "1" });
    return found.trim().split(/\s/)[0] || undefined;
  };
  const [diff, message] = await Promise.all([
    matching("--text", "--diff-merges=separate", `-G${patterns.map((pattern) => `(${pattern})`).join("|")}`),
    matching(...patterns.map((pattern) => `--grep=${pattern}`)),
  ]);
  if (diff !== undefined) return `the diff of ${diff}`;
  return message === undefined ? undefined : `the message of ${message}`;
}

/** Scan `commits`, push their head to a scratch ref and send the event, beside whatever the caller does next. */
export function startHostedGate(
  run: HostedGateRun, commits: NewCommits, classify: (files: HostedGateFiles) => HostedGateVerdict,
  clock: Clock, timeoutMs = HOSTED_GATE_READ_TIMEOUT_MS,
): HostedGate {
  const gateId = `${clock.now()}-${randomBytes(6).toString("hex")}`;
  const ref = `${HOSTED_GATE_REF_PREFIX}${gateId}`;
  const headSha = commits.head;
  const known = { gateId, headSha };

  const start = async (): Promise<HostedGateRecord | undefined> => {
    try {
      const secret = await run.findSecret(commits);
      if (secret !== undefined) return { ...known, outcome: "not_pushed", reason: `a secret pattern matches ${secret}` };
    } catch (error) {
      return { ...known, outcome: "not_pushed", reason: `the new commits could not be scanned for secrets: ${line(error)}` };
    }
    try {
      await run.push([`${headSha}:${ref}`]);
    } catch (error) {
      return { ...known, outcome: "push_failed", reason: line(error) };
    }
    try {
      await run.sendEvent({ gate_id: gateId, head_sha: headSha, head_branch: run.branch });
    } catch (error) {
      return { ...known, outcome: "event_refused", reason: line(error) };
    }
    return undefined;
  };
  const started = start();

  const release = async (): Promise<string> => {
    // A push that is still going could land after its own deletion.
    await started;
    try {
      const refs = await run.listRefs().catch(() => [ref] /* An unreadable list still leaves this gate's own ref to delete. */);
      if (refs.includes(ref)) await run.push([`:${ref}`]);
      // A builder that was killed left its ref.
      const leftBefore = clock.now() - HOSTED_GATE_REF_MAX_AGE_MS;
      const left = refs.filter((found) => Number(found.slice(HOSTED_GATE_REF_PREFIX.length).split("-")[0]) < leftBefore);
      if (left.length > 0) await run.push(left.map((found) => `:${found}`)).catch(() => undefined /* Another gate may have deleted the same one first, and the next gate looks again. */);
      return refs.includes(ref) ? "deleted" : "absent";
    } catch (error) {
      // The row says why the ref is still there; the next gate sweeps it once it is old.
      return `not deleted: ${line(error)}`;
    }
  };

  const answer = async (): Promise<HostedGateRecord> => {
    const failed = await started;
    if (failed) return failed;
    try {
      return { ...known, ...await readHostedGate(run, gateId, headSha, classify) };
    } catch (error) {
      return { ...known, outcome: "unread", reason: line(error) };
    }
  };

  let finished: Promise<HostedGateRecord> | undefined;
  return {
    finish: (stopped = false) => finished ??= (async () => {
      const from = clock.now();
      const [record, left] = await Promise.all([
        stopped
          ? { ...known, outcome: "unread" as const, reason: "the build was stopped" }
          : within<HostedGateRecord>(answer(), timeoutMs, { ...known, outcome: "unread", reason: `no answer from GitHub in ${timeoutMs} ms` }),
        within(release(), timeoutMs, `not deleted in ${timeoutMs} ms; the deletion goes on`),
      ]);
      return { ...record, ref: left, heldMs: clock.now() - from };
    })(),
  };
}

type Answer = Omit<HostedGateRecord, "gateId" | "headSha">;

/** One look at GitHub for this gate's run, its times and its summary. */
export async function readHostedGate(
  run: HostedGateTarget & Pick<HostedGatePorts, "readJson" | "readZip">, gateId: string, headSha: string,
  classify: (files: HostedGateFiles) => HostedGateVerdict,
): Promise<Answer> {
  const { owner, repo } = run;
  let listed: unknown;
  try {
    listed = await run.readJson(["api", `repos/${owner}/${repo}/actions/workflows/${HOSTED_GATE_WORKFLOW}/runs?event=repository_dispatch&per_page=30`]);
  } catch (error) {
    if (!/\b404\b|Not Found/i.test(String((error as Error)?.message ?? error))) throw error;
    return { outcome: "never_started", reason: "the default branch has no hosted gate workflow yet" };
  }
  const found = rows(object(listed).workflow_runs).find((candidate) => candidate.display_title === `${HOSTED_GATE_EVENT} ${gateId}`);
  if (found === undefined || typeof found.id !== "number") return { outcome: "never_started", reason: "no run holds this gate id" };
  const runId = found.id;
  if (found.status !== "completed") return { outcome: "unfinished", reason: `the run is ${String(found.status)}`, runId };

  const [jobs, artifacts] = await Promise.all([
    run.readJson(workflowJobsForRunRestArgs(owner, repo, runId)), run.readJson(workflowArtifactsForRunRestArgs(owner, repo, runId)),
  ]);
  const job = rows(object(jobs).jobs)[0] ?? {};
  const queueMs = between(found.created_at, job.started_at);
  const runMs = between(job.started_at, job.completed_at);
  const at = { runId, ...(queueMs === undefined ? {} : { queueMs }), ...(runMs === undefined ? {} : { runMs }) };
  const artifact = rows(object(artifacts).artifacts).find((candidate) => candidate.name === `${HOSTED_GATE_EVENT}-${gateId}` && candidate.expired !== true);
  if (typeof artifact?.id !== "number") return { outcome: "no_summary", reason: `the run ended ${String(found.conclusion)} with no artifact`, ...at };
  if (!(Number(artifact.size_in_bytes) <= HOSTED_GATE_ARTIFACT_MAX_BYTES)) {
    return { outcome: "unreadable_summary", reason: `the artifact is ${String(artifact.size_in_bytes)} bytes`, ...at };
  }
  const zip = await run.readZip(workflowArtifactZipRestArgs(owner, repo, artifact.id));
  return { ...readHostedArtifact(zip, gateId, headSha, classify), ...at };
}

/** The answer an artifact holds, refused when it is for another gate or another head. */
function readHostedArtifact(zip: Buffer, gateId: string, headSha: string, classify: (files: HostedGateFiles) => HostedGateVerdict): Answer {
  try {
    const text = new Map(zipTextMembers(zip).map((member) => [member.name, member.text]));
    const receipt = object(JSON.parse(text.get("receipt.json") ?? "null"));
    if (receipt.gate_id !== gateId) return { outcome: "wrong_gate_id", reason: `the artifact names gate ${String(receipt.gate_id)}` };
    const summary = text.get("summary.json");
    if (summary === undefined) return { outcome: "no_summary", reason: "the gate ended before it wrote its summary" };
    const measured = object(JSON.parse(summary));
    if (receipt.head_sha !== headSha || measured.headSha !== headSha) return { outcome: "wrong_head", reason: `the summary is for ${String(measured.headSha)}` };
    return {
      outcome: "answered", ...(typeof measured.durationMs === "number" ? { gateMs: measured.durationMs } : {}),
      verdict: classify({ exitCode: typeof receipt.exit_code === "number" ? receipt.exit_code : null, summary, stepLog: text.get("steps.ndjson") }),
    };
  } catch (error) {
    return { outcome: "unreadable_summary", reason: line(error) };
  }
}

/** The hosted fields on the `implement.preopen_gate` row, beside the host's own. They decide nothing. */
export function hostedGateLedgerFields(record: HostedGateRecord | undefined): Record<string, unknown> {
  if (record === undefined) return {};
  const { verdict, hostResult } = record;
  const measured = [hostResult, verdict?.result].every((result) => result === "pass" || result === "fail");
  return Object.fromEntries(Object.entries({
    hosted_outcome: record.outcome,
    hosted_reason: record.reason ?? verdict?.reason,
    hosted_gate_id: record.gateId,
    hosted_head: record.headSha,
    hosted_run_id: record.runId,
    hosted_result: verdict?.result,
    hosted_failed: verdict?.failedSteps,
    hosted_host_result: verdict === undefined ? undefined : hostResult,
    hosted_agrees: measured ? hostResult === verdict?.result : undefined,
    hosted_gate_ms: record.gateMs,
    hosted_queue_ms: record.queueMs,
    hosted_run_ms: record.runMs,
    hosted_ref: record.ref,
    hosted_held_ms: record.heldMs,
  }).filter(([, value]) => value !== undefined));
}
