/**
 * W1-T17962: THE PRE-OPEN GATE ALSO RUNS ON GITHUB'S FREE RUNNER, AND ONE ROW COMPARES BOTH ANSWERS.
 *
 * The committed head goes to a scratch ref, and one `repository_dispatch` event starts .github/workflows/preopen-gate.yml.
 * W1-T18857: the answer decides the build, and the host runs its own gate only when there is none. runPreopenGate says when,
 * and {@link HostedGate.wait} waits. When the host's gate runs too, GitHub is asked once more after it, and a run still going
 * then is recorded as unfinished. Nothing here throws into the build: no answer is always a named {@link HostedGateOutcome}.
 *
 * A pushed commit is public for good, also when its ref is deleted. So every commit the push would publish is scanned
 * for secrets first ({@link findSecretInNewCommits}); a match, or a scan that fails, pushes nothing.
 *
 * The run's other parts test what the build is most likely to break (nearby-suites.ts). {@link HostedGate.suites} waits for
 * their reports, which are never part of the light gate's answer or of the comparison with the host's.
 *
 * The writes (push, event, delete) are the caller's ports, in a module the authority table names.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Clock } from "./clock.js";
import { workflowArtifactsForRunRestArgs, workflowArtifactZipRestArgs, workflowJobsForRunRestArgs } from "./coverage-improvement.js";
import { zipTextMembers } from "./mutation-verdict-pull.js";
import { readSuiteReport, type FailingSuite } from "./nearby-suites.js";

export const HOSTED_GATE_WORKFLOW = "preopen-gate.yml";
/** The event's type; also the first word of the run's name and of its artifact's. */
export const HOSTED_GATE_EVENT = "preopen-gate";
export const HOSTED_GATE_REF_PREFIX = "refs/rmd-gate/";
/** The light gate's job in that workflow. The run's other jobs run suites, and end after it. */
export const HOSTED_GATE_JOB = "preopen-gate-hosted";
/** The jobs that run the suites, each named by its part, `k/n`. */
const HOSTED_SUITES_JOB = /^preopen-suites-hosted \((\d\/\d)\)$/;
/** The one file in a suite part's artifact. */
const HOSTED_SUITES_FILE = "suites.json";
/** The artifact of part `k/n`. The workflow numbers it by the job's place, and the light gate's job is place 0. */
export const hostedSuitesArtifact = (gateId: string, part: string): string => `${HOSTED_GATE_EVENT}-${gateId}-suites-${part.split("/")[0]}`;

/** BACKSTOP: how long a finished host gate may be held while the answer is read and the ref deleted. */
export const HOSTED_GATE_READ_TIMEOUT_MS = 10_000;
/** When a waiting build first asks for the answer: the checkouts and the install alone take longer than this. */
export const HOSTED_GATE_FIRST_LOOK_MS = 90_000;
/** How often it asks again. */
export const HOSTED_GATE_LOOK_EVERY_MS = 20_000;
/** BACKSTOP: a scratch ref this old lost its builder; the workflow ends a run at 15 minutes. */
export const HOSTED_GATE_REF_MAX_AGE_MS = 60 * 60_000;
/** BACKSTOP: a larger artifact is not one the workflow uploads, and unpacking it would cost the host its memory. */
export const HOSTED_GATE_ARTIFACT_MAX_BYTES = 256 * 1024;
/** BACKSTOP: how many suites a row names as only recorded. */
const HOSTED_SUITES_RECORDED_MAX = 20;

export type HostedGateOutcome =
  | "answered" // the hosted gate ended and its summary was read
  | "not_pushed" // the host's own pre-push checks or the secret scan did not pass, so nothing was sent
  | "push_failed" | "event_refused"
  | "never_started" // no run holds this gate id
  | "unfinished" // the light gate was still going when the host's gate ended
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

/** The run as the last look saw it, so that its suites are read without asking for all of it again. */
interface HostedRunSeen { id: number; createdAt: unknown; jobs?: Record<string, unknown>[]; artifacts?: Record<string, unknown>[] }

export type HostedSuitesOutcome =
  | "failed" // the build broke at least one test that passes at its merge base with main
  | "passed" // every suite of every part passed
  | "recorded" // every suite was judged, and what fails is new or fails on main too
  | "late" // a part was still going when the wait ended
  | "incomplete" // a part has no usable report, or a suite was not judged
  | "no_run" // the last look found no run to wait for
  | "unread" // GitHub could not be asked
  | "stopped";

/** What the suite parts of a hosted run said. Only `broken` is for the worker. */
export interface HostedSuites {
  outcome: HostedSuitesOutcome;
  reason?: string;
  /** The suites that fail at the head and pass at its merge base with main. */
  broken?: FailingSuite[];
  /** The other suites that did not pass, each with why it is not handed back. */
  recorded?: string[];
  /** The run's creation to the end of its last part, by GitHub's clock. Absent when a part was still going. */
  tookMs?: number;
  /** How long the build waited for this when all its other checks were done. */
  waitedMs?: number;
}

export interface HostedGateRecord {
  outcome: HostedGateOutcome;
  reason?: string;
  gateId?: string;
  headSha?: string;
  runId?: number;
  verdict?: HostedGateVerdict;
  /** What the run uploaded, for the gate it decides. Never on the ledger. */
  files?: HostedGateFiles;
  /** The run that was looked at. Never on the ledger. */
  seen?: HostedRunSeen;
  /** What the run's suite parts said. Absent when nothing was sent, and for a run that has no such parts. */
  suites?: HostedSuites;
  /** W1-T18857: whose fast gate decided this build, and, when it was the host's, why. */
  decidedBy?: "hosted" | "host";
  hostDecides?: string;
  /** How long the build waited for the answer before it was decided, or before the host's own gate began. */
  waitedMs?: number;
  /** What the host's own fast gate came to, before its pre-push checks and filed proofs, which run on the host only. */
  hostResult?: string;
  /** The gate's own time, by its summary. */
  gateMs?: number;
  /** The light gate's job: created to started, and started to ended, by GitHub's own clock. */
  queueMs?: number;
  runMs?: number;
  /** The whole run, created to the end of its last job. Only a run that had ended when it was read has one. */
  totalMs?: number;
  /** What became of the scratch ref: "deleted", "absent", or why it is still there. */
  ref?: string;
  /** How long the host's finished gate was held for this record. */
  heldMs?: number;
}

export interface HostedGateWait { waitMs: number; signal?: AbortSignal; firstLookMs?: number; lookEveryMs?: number }

export interface HostedGate {
  /**
   * W1-T18857: ask until the light gate has ended, `waitMs` have passed or `signal` aborts, and say what was found last. Never rejects.
   * A run that could not be started is answered at once.
   */
  wait(options: HostedGateWait): Promise<HostedGateRecord>;
  /** Ask once for the answer, delete the scratch ref, and say what was found. Never rejects; a second call joins the first. */
  finish(stopped?: boolean): Promise<HostedGateRecord>;
  /**
   * Wait for the suite parts, until `waitMs` after the event was sent, `signal` aborts or all have ended, and read their
   * reports. It starts from what the light gate's last look saw. Never rejects. Undefined when there are no parts to wait for.
   */
  suites(options: Omit<HostedGateWait, "firstLookMs">): Promise<HostedSuites | undefined>;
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

/** Resolves after `ms`, or as soon as `signal` aborts. */
async function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return;
  let timer: NodeJS.Timeout | undefined;
  let stop = (): void => {};
  try {
    await new Promise<void>((resolve) => {
      stop = resolve;
      timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", stop, { once: true });
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** Resolves once `signal` aborts. */
const whenStopped = (signal: AbortSignal | undefined): Promise<"stopped"> => new Promise((resolve) => {
  if (signal?.aborted) resolve("stopped");
  else signal?.addEventListener("abort", () => resolve("stopped"), { once: true });
});

/** The outcomes a later look can still change. */
const MAY_STILL_ANSWER: ReadonlySet<HostedGateOutcome> = new Set(["never_started", "unfinished", "unread"]);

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
  let sentAt: number | undefined;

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
    sentAt = clock.now();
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

  const STOPPED: HostedGateRecord = { ...known, outcome: "unread", reason: "the build was stopped" };
  const look = () => within<HostedGateRecord>(answer(), timeoutMs, { ...known, outcome: "unread", reason: `no answer from GitHub in ${timeoutMs} ms` });
  const wait = async ({ waitMs, signal, firstLookMs = HOSTED_GATE_FIRST_LOOK_MS, lookEveryMs = HOSTED_GATE_LOOK_EVERY_MS }: HostedGateWait): Promise<HostedGateRecord> => {
    const from = clock.now();
    const after = async (record: HostedGateRecord): Promise<HostedGateRecord> => ({ ...record, waitedMs: clock.now() - from });
    // A stop must not wait for the scan and the push.
    const failed = await Promise.race([started, whenStopped(signal)]);
    if (failed === "stopped") return after(STOPPED);
    if (failed) return after(failed);
    let pauseMs = firstLookMs;
    for (;;) {
      await pause(pauseMs, signal);
      if (signal?.aborted) return after(STOPPED);
      const record = await look();
      if (record.outcome === "answered") answered = record;
      if (!MAY_STILL_ANSWER.has(record.outcome) || clock.now() - from >= waitMs) return after(record);
      pauseMs = lookEveryMs;
    }
  };

  let answered: HostedGateRecord | undefined;
  let last: Promise<HostedGateRecord> | undefined;
  // An answer the build waited for is this record's answer: it is not asked for again.
  const lastLook = (): Promise<HostedGateRecord> => last ??= answered ? Promise.resolve(answered) : look();

  const readSuites = async ({ waitMs, signal, lookEveryMs = HOSTED_GATE_LOOK_EVERY_MS }: Omit<HostedGateWait, "firstLookMs">): Promise<HostedSuites | undefined> => {
    const { seen, outcome, reason } = await lastLook();
    if (sentAt === undefined) return undefined;
    if (seen === undefined) return { outcome: "no_run", reason: `${outcome}: ${reason}` };
    const ask = async <T>(work: Promise<T>): Promise<T> => {
      const late = `no answer from GitHub in ${timeoutMs} ms`;
      const read = await within<{ value: T } | undefined>(work.then((value) => ({ value })), timeoutMs, undefined);
      if (read === undefined) throw new Error(late);
      return read.value;
    };
    let { jobs, artifacts } = seen;
    let fault: unknown;
    for (let first = true; ; first = false) {
      if (!first || jobs === undefined) {
        try {
          jobs = rows(object(await ask(run.readJson(workflowJobsForRunRestArgs(run.owner, run.repo, seen.id)))).jobs);
          artifacts = fault = undefined;
        } catch (error) {
          // The next look asks again. The last one's error is the row's reason.
          fault = error;
        }
      }
      const parts = suiteParts(jobs ?? []);
      if (jobs !== undefined && parts.length === 0) return undefined;
      const ended = jobs !== undefined && parts.every(({ job }) => job.status === "completed");
      if (ended || clock.now() - sentAt >= waitMs) break;
      await pause(lookEveryMs, signal);
      if (signal?.aborted) return SUITES_STOPPED;
    }
    if (jobs === undefined) throw fault;
    const parts = suiteParts(jobs);
    const ended = parts.filter(({ job }) => job.status === "completed");
    const late = parts.length - ended.length;
    if (ended.length > 0) artifacts ??= rows(object(await ask(run.readJson(workflowArtifactsForRunRestArgs(run.owner, run.repo, seen.id)))).artifacts);
    const read = await Promise.all(ended.map(async ({ part }) => {
      try {
        const artifact = artifacts!.find((candidate) => candidate.name === hostedSuitesArtifact(gateId, part) && candidate.expired !== true);
        if (typeof artifact?.id !== "number") throw new Error("it uploaded no report");
        if (!(Number(artifact.size_in_bytes) <= HOSTED_GATE_ARTIFACT_MAX_BYTES)) throw new Error(`its artifact is ${String(artifact.size_in_bytes)} bytes`);
        const zip = await ask(run.readZip(workflowArtifactZipRestArgs(run.owner, run.repo, artifact.id)));
        const text = zipTextMembers(zip, (name) => name === HOSTED_SUITES_FILE)[0]?.text;
        if (text === undefined) throw new Error(`its artifact has no ${HOSTED_SUITES_FILE}`);
        const report = readSuiteReport(text, { gate_id: gateId, head_sha: headSha, part });
        // A report has a reason when a suite of its part was not judged.
        return { report, reason: report.reason && `part ${part}: ${report.reason}` };
      } catch (error) {
        return { reason: `part ${part}: ${line(error)}` };
      }
    }));
    const lengths = ended.map(({ job }) => between(seen.createdAt, job.completed_at)).filter((ms) => ms !== undefined);
    return judgeSuites(read.flatMap(({ report }) => report ?? []), {
      late, reasons: [...parts.filter((part) => !ended.includes(part)).map(({ part }) => `part ${part} was still going`), ...read.flatMap(({ reason: why }) => why ?? [])],
      tookMs: late === 0 && lengths.length > 0 ? Math.max(...lengths) : undefined,
    });
  };

  let finished: Promise<HostedGateRecord> | undefined;
  return {
    wait,
    suites: async (options) => options.signal?.aborted ? SUITES_STOPPED : Promise.race([
      readSuites(options).catch((error): HostedSuites => ({ outcome: "unread", reason: line(error) })),
      whenStopped(options.signal).then(() => SUITES_STOPPED),
    ]),
    finish: (stopped = false) => finished ??= (async () => {
      const from = clock.now();
      const [record, left] = await Promise.all([
        stopped && answered === undefined ? STOPPED : lastLook(),
        within(release(), timeoutMs, `not deleted in ${timeoutMs} ms; the deletion goes on`),
      ]);
      return { ...record, ref: left, heldMs: clock.now() - from };
    })(),
  };
}

const SUITES_STOPPED: HostedSuites = { outcome: "stopped", reason: "the build was stopped" };

const suiteParts = (jobs: Record<string, unknown>[]): Array<{ part: string; job: Record<string, unknown> }> =>
  jobs.flatMap((job) => { const part = HOSTED_SUITES_JOB.exec(String(job.name))?.[1]; return part === undefined ? [] : [{ part, job }]; });

/** The parts' reports as one answer. Only a suite that passes at the merge base with main is the build's to repair. */
function judgeSuites(
  reports: ReturnType<typeof readSuiteReport>[], { late, reasons, tookMs }: { late: number; reasons: string[]; tookMs: number | undefined },
): HostedSuites {
  const failing = reports.flatMap((report) => report.failing);
  const broken = failing.filter(({ base }) => base === "passed");
  const others = [
    ...failing.filter(({ base }) => base === "absent").map(({ suite }) => `${suite}: not on main`),
    ...reports.flatMap((report) => report.main_failing).map(({ suite }) => `${suite}: main fails it too`),
    ...reports.flatMap((report) => report.unjudged).map(({ suite, reason }) => `${suite}: not judged: ${reason}`),
  ];
  const more = others.length - HOSTED_SUITES_RECORDED_MAX;
  const outcome = broken.length > 0 ? "failed" : late > 0 ? "late" : reasons.length > 0 ? "incomplete" : others.length > 0 ? "recorded" : "passed";
  return {
    outcome, ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}), ...(broken.length > 0 ? { broken } : {}),
    ...(others.length > 0 ? { recorded: [...others.slice(0, HOSTED_SUITES_RECORDED_MAX), ...(more > 0 ? [`and ${more} more`] : [])] } : {}),
    ...(tookMs === undefined ? {} : { tookMs }),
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
  const ended = found.status === "completed";
  const seen: HostedRunSeen = { id: runId, createdAt: found.created_at };
  const unfinished: Answer = { outcome: "unfinished", reason: `the run is ${String(found.status)}`, runId, seen };
  if (!ended && found.status !== "in_progress") return unfinished;

  // The suites beside the light gate can take longer than it does, and its answer does not wait for them.
  const jobs = seen.jobs = rows(object(await run.readJson(workflowJobsForRunRestArgs(owner, repo, runId))).jobs);
  const job = jobs.find((candidate) => candidate.name === HOSTED_GATE_JOB) ?? {};
  if (!ended && job.status !== "completed") return unfinished;
  const artifacts = seen.artifacts = rows(object(await run.readJson(workflowArtifactsForRunRestArgs(owner, repo, runId))).artifacts);
  const queueMs = between(found.created_at, job.started_at);
  const runMs = between(job.started_at, job.completed_at);
  const lengths = jobs.map((candidate) => between(found.created_at, candidate.completed_at)).filter((ms) => ms !== undefined);
  const totalMs = ended && lengths.length > 0 ? Math.max(...lengths) : undefined;
  const at = { runId, seen, ...(queueMs === undefined ? {} : { queueMs }), ...(runMs === undefined ? {} : { runMs }), ...(totalMs === undefined ? {} : { totalMs }) };
  const artifact = artifacts.find((candidate) => candidate.name === `${HOSTED_GATE_EVENT}-${gateId}` && candidate.expired !== true);
  // GitHub can list an artifact a moment after the job that uploaded it, so a run that goes on is asked again.
  if (typeof artifact?.id !== "number" && !ended) return unfinished;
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
    const files: HostedGateFiles = { exitCode: typeof receipt.exit_code === "number" ? receipt.exit_code : null, summary, stepLog: text.get("steps.ndjson") };
    return { outcome: "answered", ...(typeof measured.durationMs === "number" ? { gateMs: measured.durationMs } : {}), verdict: classify(files), files };
  } catch (error) {
    return { outcome: "unreadable_summary", reason: line(error) };
  }
}

/** The hosted fields on the `implement.preopen_gate` row. {@link hostedGateStanding} reads them back to say whether the next answer decides. */
export function hostedGateLedgerFields(record: HostedGateRecord | undefined): Record<string, unknown> {
  if (record === undefined) return {};
  const { verdict, hostResult, suites } = record;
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
    hosted_total_ms: record.totalMs,
    hosted_ref: record.ref,
    hosted_held_ms: record.heldMs,
    decided_by: record.decidedBy,
    host_decides: record.hostDecides,
    decision_wait_ms: record.waitedMs,
    suites_outcome: suites?.outcome,
    suites_reason: suites?.reason,
    suites_failed: suites?.broken?.map(({ suite }) => suite),
    suites_recorded: suites?.recorded,
    suites_ms: suites?.tookMs,
    suites_wait_ms: suites?.waitedMs,
  }).filter(([, value]) => value !== undefined));
}
