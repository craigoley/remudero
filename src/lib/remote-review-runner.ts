/**
 * W1-T15440: a review runner for a host that holds no GitHub App key (the Mac agent account). It judges PRs nobody is
 * reviewing with `rmd review --record-only` (W1-T15438), copies each postable record into the posting host's spool and
 * runs `rmd review --post-record` (W1-T15439) there, inside the container that holds the App key.
 *
 * Admission follows measured headroom, never a count: one more review starts only when the host's free CPU cores,
 * free memory and free disk each cover what a review was MEASURED to cost here. With nothing in flight one review
 * always starts, so a cost can be learned. An unread reading or an unlearned cost starts nothing beside a review
 * already running. A review started since the last load reading is charged against the headroom it has not yet shown.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { headRepositoryRefusal } from "./open-prs-rest.js";
import { hostWorktreeGit } from "./worktree-git.js";

export interface HostCapacityReading {
  cpus?: number;
  load1?: number;
  memTotalMib?: number;
  memFreePct?: number;
  diskFreeMib?: number;
}

/** One review's measured cost here. `undefined` until a review has finished and been measured. */
export interface ReviewCost {
  cpuCores?: number;
  memMib?: number;
  diskMib?: number;
}

export interface ReviewCostSample { cpuCores: number; memMib: number; diskMib: number }

const finite = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value);

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The learned cost is the median of every measured review, so one outlier moves it by at most one rank. */
export function learnedReviewCost(samples: readonly ReviewCostSample[]): ReviewCost {
  return {
    cpuCores: median(samples.map((s) => s.cpuCores).filter(finite)),
    memMib: median(samples.map((s) => s.memMib).filter(finite)),
    diskMib: median(samples.map((s) => s.diskMib).filter(finite)),
  };
}

export type RemoteReviewAdmission = { admit: true; why: string } | { admit: false; reason: string };

export function admitRemoteReview(input: {
  reading: HostCapacityReading;
  cost: ReviewCost;
  inFlight: number;
  /** Reviews started since the load reading was taken: their cost is not in it yet. */
  startedSinceReading: number;
}): RemoteReviewAdmission {
  const { reading, cost, inFlight } = input;
  if (inFlight === 0) return { admit: true, why: "nothing in flight" };
  const unread = (["cpus", "load1", "memTotalMib", "memFreePct", "diskFreeMib"] as const).filter((key) => !finite(reading[key]));
  if (unread.length > 0) return { admit: false, reason: `unread ${unread.join(", ")}` };
  if (!finite(cost.cpuCores) || !finite(cost.memMib) || !finite(cost.diskMib)) return { admit: false, reason: "no review cost measured yet" };
  const pending = Math.max(0, input.startedSinceReading);
  const cpuFree = reading.cpus! - reading.load1! - pending * cost.cpuCores;
  if (cpuFree < cost.cpuCores) return { admit: false, reason: `cpu: ${cpuFree.toFixed(2)} free cores < ${cost.cpuCores.toFixed(2)} a review costs` };
  const memFree = (reading.memTotalMib! * reading.memFreePct!) / 100 - pending * cost.memMib;
  if (memFree < cost.memMib) return { admit: false, reason: `memory: ${Math.round(memFree)} MiB free < ${Math.round(cost.memMib)} MiB a review costs` };
  const diskFree = reading.diskFreeMib! - pending * cost.diskMib;
  if (diskFree < cost.diskMib) return { admit: false, reason: `disk: ${Math.round(diskFree)} MiB free < ${Math.round(cost.diskMib)} MiB a review costs` };
  return { admit: true, why: "measured headroom covers one more review" };
}

/** macOS readings: `sysctl -n hw.ncpu`, `sysctl -n vm.loadavg` ("{ 3.01 2.87 3.53 }"), `sysctl -n hw.memsize` (bytes),
 *  `memory_pressure -Q` ("System-wide memory free percentage: 66%"), `df -k <dir>` (POSIX, 1 KiB blocks). A field
 *  that does not parse stays unread. */
export function parseMacCapacity(raw: { ncpu?: string; loadavg?: string; memsize?: string; memoryPressure?: string; df?: string }): HostCapacityReading {
  const num = (text: string | undefined): number | undefined => {
    const value = Number((text ?? "").trim());
    return text !== undefined && text.trim() !== "" && Number.isFinite(value) ? value : undefined;
  };
  const load = /\{?\s*([0-9.]+)/.exec(raw.loadavg ?? "");
  const free = /free percentage:\s*([0-9.]+)%/i.exec(raw.memoryPressure ?? "");
  const memBytes = num(raw.memsize);
  const dfLine = (raw.df ?? "").trim().split("\n").filter(Boolean).slice(1).at(-1)?.trim().split(/\s+/);
  const availableKib = dfLine !== undefined && dfLine.length >= 4 ? num(dfLine[3]) : undefined;
  return {
    cpus: num(raw.ncpu),
    load1: load ? Number(load[1]) : undefined,
    memTotalMib: memBytes === undefined ? undefined : memBytes / 1048576,
    memFreePct: free ? Number(free[1]) : undefined,
    diskFreeMib: availableKib === undefined ? undefined : availableKib / 1024,
  };
}

/** macOS `/usr/bin/time -l` stderr: "  12.34 real  5.67 user  1.23 sys" and "  123456789  maximum resident set size" (bytes). */
export function parseTimeUsage(stderr: string): { cpuCores: number; memMib: number } | undefined {
  const times = /([0-9.]+)\s+real\s+([0-9.]+)\s+user\s+([0-9.]+)\s+sys/.exec(stderr);
  const rss = /([0-9]+)\s+maximum resident set size/.exec(stderr);
  if (!times || !rss) return undefined;
  const real = Number(times[1]);
  if (!(real > 0)) return undefined;
  return { cpuCores: (Number(times[2]) + Number(times[3])) / real, memMib: Number(rss[1]) / 1048576 };
}

export interface ReviewCandidate { owner: string; repo: string; number: number; headSha: string; createdAt: string }

/** An open, non-draft PR is a candidate only when its head carries no remudero-review status at all: a pending one is
 *  another reviewer's claim, a terminal one is settled. Oldest first. */
export function reviewCandidates(
  pulls: ReadonlyArray<{ number: number; draft?: boolean; created_at: string; head: { sha: string } }>,
  reviewStatusOf: (headSha: string) => string | undefined,
  at: { owner: string; repo: string },
  skip: ReadonlySet<string>,
): ReviewCandidate[] {
  return pulls
    .filter((pull) => pull.draft !== true && reviewStatusOf(pull.head.sha) === undefined && !skip.has(candidateKey(at.owner, at.repo, pull.number, pull.head.sha)))
    .map((pull) => ({ ...at, number: pull.number, headSha: pull.head.sha, createdAt: pull.created_at }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.number - b.number);
}

export const candidateKey = (owner: string, repo: string, number: number, headSha: string): string => `${owner}/${repo}#${number}@${headSha}`;

export interface CommandResult { code: number; stdout: string; stderr: string }
export type RunCommand = (file: string, args: readonly string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<CommandResult>;
/** A git call into the runner's own checkout. */
export type CheckoutGit = (checkout: string, args: readonly string[]) => Promise<CommandResult>;

/** The real checkout git: the hardened host leaf (W1-T6123), folded to a result so it never throws, like {@link runCommand}. */
export const checkoutGit: CheckoutGit = async (checkout, args) => {
  try {
    return { code: 0, stdout: hostWorktreeGit(checkout, args), stderr: "" };
  } catch (error) {
    const e = error as { status?: number | null; stderr?: unknown; message?: string };
    return { code: typeof e.status === "number" ? e.status : 1, stdout: "", stderr: String(e.stderr ?? e.message ?? error) };
  }
};

/** The real seam: never throws, and a spawn failure is exit 127 with its message on stderr. */
export const runCommand: RunCommand = (file, args, options = {}) => new Promise((resolve) => {
  execFile(file, [...args], { cwd: options.cwd, env: options.env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error === null) { resolve({ code: 0, stdout, stderr }); return; }
    const code = typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? (error as unknown as { code: number }).code : 127;
    resolve({ code, stdout: stdout ?? "", stderr: `${stderr ?? ""}${stderr ? "" : String(error.message)}` });
  });
});

export interface RemotePostTarget {
  /** ssh destination, e.g. the `remudero` host alias. */
  sshHost: string;
  /** Host path of the spool directory, written by scp. */
  hostSpoolDir: string;
  /** The same directory as the container sees it. */
  containerSpoolDir: string;
  /** The container that holds the App key. */
  container: string;
  /** Where rmd runs inside the container, and the command there. */
  containerWorkdir: string;
  containerRmd: readonly string[];
}

export type RemoteReviewOutcome =
  | { outcome: "posted"; record: string; post: CommandResult }
  | { outcome: "post-refused"; record: string; post: CommandResult }
  | { outcome: "withheld" | "unrecorded"; review: CommandResult }
  | { outcome: "unshipped"; record: string; copy: CommandResult };

/** The posting host as `docs` gives it: `docker exec -w /home/node/Remudero/remudero remudero-daemon ./bin/rmd <verb>`, and the
 *  spool under the read-model mount (host /mnt/scratch/rmd/rmd-state2/read-model is the container's
 *  /home/node/rmd-scratch/read-model). */
export const AZURE_POST_TARGET: RemotePostTarget = {
  sshHost: "remudero",
  hostSpoolDir: "/mnt/scratch/rmd/rmd-state2/read-model/review-spool",
  containerSpoolDir: "/home/node/rmd-scratch/read-model/review-spool",
  container: "remudero-daemon",
  containerWorkdir: "/home/node/Remudero/remudero",
  containerRmd: ["./bin/rmd"],
};

/** One review: judge here with --record-only, ship the record, post it where the App key lives. The token file is read
 *  into the child's environment only; it is never logged or passed as an argument. */
export async function reviewOnce(input: {
  candidate: ReviewCandidate;
  rmd: readonly string[];
  cwd: string;
  localSpoolDir: string;
  target: RemotePostTarget;
  env: NodeJS.ProcessEnv;
  claudeTokenFile?: string;
  run?: RunCommand;
  readToken?: (path: string) => string;
  /** Names this attempt's spool record, so a retry never addresses a file an earlier attempt left. Random when not given. */
  attemptId?: string;
}): Promise<RemoteReviewOutcome & { usage?: { cpuCores: number; memMib: number } }> {
  const run = input.run ?? runCommand;
  const { candidate, target } = input;
  const attempt = input.attemptId ?? randomBytes(4).toString("hex");
  const name = `${candidate.owner}-${candidate.repo}-${candidate.number}-${candidate.headSha}-${attempt}.json`;
  const record = join(input.localSpoolDir, name);
  const env: NodeJS.ProcessEnv = { ...input.env };
  if (input.claudeTokenFile !== undefined) env.CLAUDE_CODE_OAUTH_TOKEN = (input.readToken ?? ((p) => readFileSync(p, "utf8")))(input.claudeTokenFile).trim();
  const review = await run("/usr/bin/time", ["-l", ...input.rmd, "review", String(candidate.number), "--repo", `${candidate.owner}/${candidate.repo}`,
    "--record-only", record], { cwd: input.cwd, env });
  const usage = parseTimeUsage(review.stderr);
  if (review.code === 2) return { outcome: "withheld", review, usage };
  if (review.code !== 0) return { outcome: "unrecorded", review, usage };
  const copy = await run("scp", ["-q", record, `${target.sshHost}:${join(target.hostSpoolDir, basename(record))}`]);
  if (copy.code !== 0) return { outcome: "unshipped", record, copy, usage };
  const post = await run("ssh", [target.sshHost, "docker", "exec", "-w", target.containerWorkdir, target.container, ...target.containerRmd, "review", String(candidate.number),
    "--repo", `${candidate.owner}/${candidate.repo}`, "--post-record", join(target.containerSpoolDir, basename(record))]);
  return { outcome: post.code === 0 ? "posted" : "post-refused", record, post, usage };
}

/** The real macOS readers. Each command that fails leaves its field unread. */
export async function readMacCapacity(diskDir: string, run: RunCommand = runCommand): Promise<HostCapacityReading> {
  const out = async (file: string, args: readonly string[]): Promise<string | undefined> => {
    const result = await run(file, args);
    return result.code === 0 ? result.stdout : undefined;
  };
  const [ncpu, loadavg, memsize, memoryPressure, df] = await Promise.all([
    out("sysctl", ["-n", "hw.ncpu"]), out("sysctl", ["-n", "vm.loadavg"]), out("sysctl", ["-n", "hw.memsize"]),
    out("memory_pressure", ["-Q"]), out("df", ["-k", diskDir]),
  ]);
  return parseMacCapacity({ ncpu, loadavg, memsize, memoryPressure, df });
}

/** Open PRs and each head's remudero-review status, read with the host's own gh login (reads only). */
export async function listReviewCandidates(at: { owner: string; repo: string }, skip: ReadonlySet<string>, run: RunCommand = runCommand): Promise<ReviewCandidate[]> {
  const pulls = await run("gh", ["api", "--paginate", `repos/${at.owner}/${at.repo}/pulls?state=open&per_page=100`,
    "--jq", ".[] | {number, draft, created_at, head: {sha: .head.sha, repo: .head.repo | {id, full_name}}, base: {repo: {id: .base.repo.id}}}"]);
  if (pulls.code !== 0) throw new Error(`gh pulls read failed: ${pulls.stderr.trim()}`);
  const rows = pulls.stdout.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as { number: number; draft?: boolean; created_at: string; head: { sha: string } })
    .filter((row) => headRepositoryRefusal(row, at.owner, at.repo) === undefined);
  const statuses = new Map<string, string | undefined>();
  for (const row of rows) {
    if (row.draft === true || skip.has(candidateKey(at.owner, at.repo, row.number, row.head.sha))) continue;
    const status = await run("gh", ["api", `repos/${at.owner}/${at.repo}/commits/${row.head.sha}/status`,
      "--jq", "[.statuses[] | select(.context == \"remudero-review\") | .state] | first // empty"]);
    // An unread status is never "nobody is reviewing": the head is skipped this tick.
    statuses.set(row.head.sha, status.code !== 0 ? "unread" : status.stdout.trim() === "" ? undefined : status.stdout.trim());
  }
  return reviewCandidates(rows, (sha) => statuses.has(sha) ? statuses.get(sha) : "unread", at, skip);
}

interface InFlightReview { startedAtMs: number; startDiskMib?: number; minDiskMib?: number; peakInFlight: number }

export interface RemoteReviewRunnerState {
  inFlight: Map<string, InFlightReview>;
  samples: ReviewCostSample[];
  /** pr@head keys judged here, whatever the outcome: a new head is a new key. */
  done: Set<string>;
}

export const initialRemoteReviewRunnerState = (): RemoteReviewRunnerState => ({ inFlight: new Map(), samples: [], done: new Set() });

export interface RemoteReviewRunnerConfig {
  repos: ReadonlyArray<{ owner: string; repo: string }>;
  /** The checkout the runner runs from: its code is the reviewer code. */
  checkout: string;
  rmd: readonly string[];
  localSpoolDir: string;
  target: RemotePostTarget;
  env: NodeJS.ProcessEnv;
  claudeTokenFile?: string;
  /** The one port to the outside world: every reading, read, review, copy and post is a command. */
  run: RunCommand;
  /** Git into `checkout`; the hardened leaf ({@link checkoutGit}) when not given. */
  git?: CheckoutGit;
  log: (step: string, extra?: Record<string, unknown>) => void;
  nowMs: () => number;
}

/** Brings the checkout to origin/main, with `npm ci` when the lockfile moved. Called only when nothing is in flight, so a
 *  running review never has its code changed under it. */
export async function refreshReviewerCode(config: Pick<RemoteReviewRunnerConfig, "checkout" | "run" | "git" | "log">): Promise<void> {
  const viaLeaf = config.git ?? checkoutGit;
  const git = (args: readonly string[]) => viaLeaf(config.checkout, args);
  const before = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await git(["fetch", "-q", "origin", "main"]);
  const main = (await git(["rev-parse", "origin/main"])).stdout.trim();
  if (main === "" || main === before) return;
  const lockChanged = (await git(["diff", "--quiet", before, main, "--", "package-lock.json"])).code !== 0;
  const checkout = await git(["checkout", "-q", "--detach", main]);
  if (checkout.code !== 0) { config.log("remote_review.reviewer_code_unmoved", { from: before, to: main, error: checkout.stderr.trim() }); return; }
  const ci = lockChanged ? await config.run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: config.checkout }) : undefined;
  config.log("remote_review.reviewer_code", { from: before, to: main, npm_ci: ci === undefined ? "skipped" : ci.code === 0 ? "ok" : "failed" });
}

/** One pass: read the host, then start candidates oldest first while measured headroom admits one more. Returns the
 *  started reviews' promises so a caller (or a test) can await them; the runner itself does not. */
export async function remoteReviewTick(state: RemoteReviewRunnerState, config: RemoteReviewRunnerConfig): Promise<{ started: Array<Promise<void>>; held?: string }> {
  const { log } = config;
  if (state.inFlight.size === 0) await refreshReviewerCode(config);
  const reading = await readMacCapacity(config.checkout, config.run);
  for (const entry of state.inFlight.values()) {
    if (finite(reading.diskFreeMib)) entry.minDiskMib = Math.min(entry.minDiskMib ?? reading.diskFreeMib, reading.diskFreeMib);
  }
  const skip = new Set([...state.done, ...state.inFlight.keys()]);
  let candidates: ReviewCandidate[];
  try {
    candidates = (await Promise.all(config.repos.map((at) => listReviewCandidates(at, skip, config.run)))).flat()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.number - b.number);
  } catch (error) {
    log("remote_review.candidates_unread", { error: String((error as Error)?.message ?? error) });
    return { started: [], held: "candidates unread" };
  }
  const started: Array<Promise<void>> = [];
  let startedSinceReading = 0;
  for (const candidate of candidates) {
    const key = candidateKey(candidate.owner, candidate.repo, candidate.number, candidate.headSha);
    const verdict = admitRemoteReview({ reading, cost: learnedReviewCost(state.samples), inFlight: state.inFlight.size, startedSinceReading });
    if (!verdict.admit) {
      log("remote_review.held", { reason: verdict.reason, in_flight: state.inFlight.size, waiting: candidates.length - started.length, ...reading });
      return { started, held: verdict.reason };
    }
    const entry: InFlightReview = { startedAtMs: config.nowMs(), startDiskMib: reading.diskFreeMib, minDiskMib: reading.diskFreeMib, peakInFlight: state.inFlight.size + 1 };
    state.inFlight.set(key, entry);
    for (const other of state.inFlight.values()) other.peakInFlight = Math.max(other.peakInFlight, state.inFlight.size);
    startedSinceReading += 1;
    log("remote_review.started", { pr: key, why: verdict.why, in_flight: state.inFlight.size, ...reading });
    started.push(reviewOnce({ candidate, rmd: config.rmd, cwd: config.checkout, localSpoolDir: config.localSpoolDir, target: config.target,
      env: config.env, claudeTokenFile: config.claudeTokenFile, run: config.run }).then((result) => {
      const usage = result.usage;
      if (usage !== undefined) {
        const diskMib = finite(entry.startDiskMib) && finite(entry.minDiskMib) ? Math.max(0, entry.startDiskMib - entry.minDiskMib) / entry.peakInFlight : 0;
        state.samples.push({ cpuCores: usage.cpuCores, memMib: usage.memMib, diskMib });
      }
      log("remote_review.finished", { pr: key, outcome: result.outcome, ms: config.nowMs() - entry.startedAtMs, ...(usage ?? {}) });
    }, (error: unknown) => {
      log("remote_review.failed", { pr: key, error: String((error as Error)?.message ?? error) });
    }).finally(() => {
      state.inFlight.delete(key);
      state.done.add(key);
    }));
  }
  return { started };
}
