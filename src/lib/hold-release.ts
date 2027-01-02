import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import type { Escalation } from "./escalate.js";
import type { TaskFileInput, TaskFilesLandingResult } from "./feedback-landing.js";
import { writeAtomic } from "./fs-race-safe.js";
import { heldQueuedShards, heldShardDir, heldShardPaths } from "./hold-readiness.js";
import { readOpsCheckoutAtMain } from "./ops-checkout-at-main.js";
import type { PlanDestinationRepository } from "./plan-destination.js";
import { VIEW_RETIREMENTS, type LatestViewRetirementReport } from "./view-retirement-gate.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/**
 * The fleet releases a hold whose own machine-readable condition is met.
 *
 * `dispatch_hold: true` waits on prose, and W1-T11094's observer only ledgers it: four tasks held for two pull
 * requests stayed held for two months after both merged. A record may now name what it waits for:
 *
 *   dispatch_hold: true
 *   dispatch_hold_until: ["remudero#13218", "W1-T17778"]
 *
 * An entry is a core pull request or a task id that must merge, or `open:run-<this task>-<ms>`: a build finished by hand,
 * held until its own pull request opens. An open pull request already keeps the fleet from starting that task, and a build
 * that rests for a day gets a row. `gate:view-retirement` waits until serve reports the record's own old routes safe to retire
 * (W1-T18500); the task is one of the retirements in serve's table or the entry is malformed. Every entry must be met. A record
 * with no such field waits for a person, a boot, a date or a measurement, and is never touched here.
 * A pull request that closed unmerged is reported, never read as met. A release is an edit of the record on the sealed landing.
 */

export const HOLD_RELEASE_STEP = "dispatch_hold.release";

/** bound kind: calibrated — a hold keeps its pull request's review pending, so the owner waits up to this long for it. */
export const HOLD_RELEASE_INTERVAL_MS = 600_000;

/** bound kind: calibrated — the interval starts again at each boot, so a daemon that restarts often would end no hold without an early first look. */
export const HOLD_RELEASE_FIRST_MS = 60_000;

/** bound kind: calibrated — a held build whose branch rests this long gets a row a day. It ends no hold: that takes an edit of the record. */
export const QUIET_BUILD_MS = 24 * 60 * 60_000;

export type HoldCondition =
  | { kind: "pull_request"; number: number; name: string }
  | { kind: "task"; id: string; name: string }
  | { kind: "own_build"; id: string; branch: string; name: string }
  | { kind: "view_retirement"; id: string; name: string };
/** The entry that names serve's report; it always means the record's own task. */
const VIEW_RETIREMENT_CONDITION = "gate:view-retirement";
/** bound kind: contract — serve reports at least once a day, so an older answer says that serve stopped measuring. */
const VIEW_RETIREMENT_MAX_AGE_MS = 2 * 86_400_000;
export type HoldConditionReading = "met" | "waiting" | "closed" | "unreadable";
/** `pullRequest` is the open pull request that met an own-build condition; `measured` is what a report that met one says. */
export interface HoldConditionAnswer { reading: HoldConditionReading; pullRequest?: number; measured?: string }
export interface HoldPullRequest { state: string; branch: string; draft: boolean; ownRepository: boolean }
export type OpenPullRequests = readonly { number: number; headRefName?: string }[];
/** What a condition is read from: core's git history, the open rows the daemon already holds, and one pull request by number. */
export interface HoldConditionSources {
  coreCheckout: string;
  /** `undefined`: the daemon's last list read failed. */
  openPullRequests: () => OpenPullRequests | undefined;
  pullRequest: (number: number) => Promise<HoldPullRequest | undefined>;
  /** Serve's newest answer for one retirement; `undefined`: none is kept, or it cannot be read. */
  viewRetirement?: (task: string) => Promise<LatestViewRetirementReport | undefined>;
  git?: Git;
  clock?: Clock;
}
type Shard = Record<string, unknown>;
type Git = (cwd: string, args: string[], opts?: { maxBuffer?: number }) => Promise<string>;

/** The conditions a record names, `undefined` when it names none, or the entry that cannot be read as one. */
export function holdConditions(shard: Shard): HoldCondition[] | { malformed: string } | undefined {
  const value = shard.dispatch_hold_until;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return { malformed: "dispatch_hold_until is not a list with an entry" };
  const conditions: HoldCondition[] = [];
  for (const entry of value) {
    const name = String(entry);
    const pull = /^remudero#([1-9]\d*)$/.exec(name), build = /^open:(run-([A-Z][A-Z0-9]*-T[1-9]\d*)-[1-9]\d*)$/.exec(name);
    // Only the task's own open pull request keeps the fleet from starting it, so another task's branch proves nothing.
    if (build && build[2] === shard.id) conditions.push({ kind: "own_build", id: build[2]!, branch: build[1]!, name });
    else if (pull) conditions.push({ kind: "pull_request", number: Number(pull[1]), name });
    else if (name === VIEW_RETIREMENT_CONDITION && VIEW_RETIREMENTS.some(({ task }) => task === shard.id)) conditions.push({ kind: "view_retirement", id: String(shard.id), name });
    else if (/^[A-Z][A-Z0-9]*-T[1-9]\d*$/.test(name)) conditions.push({ kind: "task", id: name, name });
    else return { malformed: name };
  }
  return conditions;
}

/** Whether core main holds the squash commit of this pull request, whose subject GitHub ends with `(#<n>)`. */
async function pullRequestOnMain(git: Git, core: string, number: number): Promise<boolean> {
  const subjects = await git(core, ["log", "origin/main", "--fixed-strings", `--grep=(#${number})`, "--format=%s"]);
  return subjects.split("\n").some((subject) => subject.trimEnd().endsWith(`(#${number})`));
}

/** A task is merged when core main holds a commit with its trailer that changes a path outside `plan/`: a filing is not a build. */
async function taskOnMain(git: Git, core: string, id: string): Promise<boolean> {
  const commits = await git(core, ["log", "origin/main", "--extended-regexp", `--grep=^Remudero-Task: ${id}[[:space:]]*$`, "--format=%H"]);
  for (const sha of commits.split("\n").filter(Boolean)) {
    const paths = await git(core, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha]);
    if (paths.split("\n").some((path) => path !== "" && !path.startsWith("plan/"))) return true;
  }
  return false;
}

/** Only a fresh `met` ends the hold. A time after now is not a measurement either. */
async function readViewRetirement(task: string, from: HoldConditionSources): Promise<HoldConditionAnswer> {
  const report = await from.viewRetirement?.(task);
  if (report === undefined) return { reading: "unreadable" };
  const age = (from.clock ?? systemClock).now() - Date.parse(report.asOf);
  if (report.answer !== "met" || !(age >= 0 && age <= VIEW_RETIREMENT_MAX_AGE_MS)) return { reading: "waiting" };
  const { views, paths } = VIEW_RETIREMENTS.find((entry) => entry.task === task)!;
  return { reading: "met", measured: `reported ${report.asOf}: since ${report.windowStart} serve answered ${views.join(", ")} without a break, the Console read each of them, and it read none of ${paths.join(", ")}. Still to check by the builder, after the removal: serve's memory and loop lag over 24 hours are no worse` };
}

export async function readHoldCondition(condition: HoldCondition, from: HoldConditionSources): Promise<HoldConditionAnswer> {
  if (condition.kind === "view_retirement") return readViewRetirement(condition.id, from);
  const git = from.git ?? hostWorktreeGitAsync;
  try {
    if (condition.kind === "pull_request" ? await pullRequestOnMain(git, from.coreCheckout, condition.number)
      : await taskOnMain(git, from.coreCheckout, condition.id)) return { reading: "met" };
  } catch {
    return { reading: "unreadable" }; // the caller ledgers it and keeps the hold
  }
  if (condition.kind === "task") return { reading: "waiting" };
  if (condition.kind === "pull_request") {
    const state = (await from.pullRequest(condition.number))?.state;
    // GitHub can say MERGED before this checkout has fetched the commit: that waits for the next pass.
    return { reading: state === undefined ? "unreadable" : state === "CLOSED" ? "closed" : "waiting" };
  }
  const open = from.openPullRequests();
  if (open === undefined) return { reading: "unreadable" };
  for (const { number } of open.filter((row) => row.headRefName === condition.branch)) {
    // The list names a branch, not whose it is or whether it is a draft, and a draft is not reviewed yet.
    const live = await from.pullRequest(number);
    if (live === undefined) return { reading: "unreadable" };
    if (live.state === "OPEN" && live.branch === condition.branch && live.ownRepository && !live.draft) return { reading: "met", pullRequest: number };
  }
  return { reading: "waiting" };
}

/** The record with its hold replaced by `hold_released`, or why the edit cannot be made without changing anything else. */
export function releasedRecordText(text: string, reason: string): { text: string } | { refused: string } {
  const before: unknown = parseYaml(text);
  if (!Array.isArray(before) || before.length !== 1) return { refused: "the file does not hold exactly one record" };
  const lines: string[] = [];
  let inConditions = false;
  for (const line of text.split("\n")) {
    if (inConditions && /^(?: {3,}|  -|  \])/.test(line)) continue;
    inConditions = /^ {2}dispatch_hold_until:/.test(line);
    if (inConditions || /^ {2}hold_released:/.test(line)) continue;
    lines.push(/^ {2}dispatch_hold: true\b/.test(line) ? `  hold_released: ${JSON.stringify(reason)}` : line);
  }
  const edited = lines.join("\n");
  const { dispatch_hold: _hold, dispatch_hold_until: _until, hold_released: _earlier, ...rest } = before[0] as Shard;
  let after: unknown;
  try { after = parseYaml(edited); } catch (error) { return { refused: `the edited record does not parse: ${String((error as Error).message)}` }; }
  return isDeepStrictEqual(after, [{ ...rest, hold_released: reason }]) ? { text: edited }
    : { refused: "removing the hold would change another field" };
}

export interface HoldReleasePorts extends HoldConditionSources {
  /** Read on each pass, so a host that names or drops its private catalog needs no restart. */
  destination: () => PlanDestinationRepository | undefined;
  /** When the daemon read the list `openPullRequests` answers with. A long tick leaves it old (W1-T18530). */
  openPullRequestsReadAtMs: () => number | undefined;
  /** The time of the newest commit on this core branch, `null` when origin has no such branch, `undefined` when it cannot be read. */
  branchMovedAtMs: (task: string, branch: string) => Promise<number | null | undefined>;
  /** One direct read of that list, asked only when the daemon's own is older than the interval. `undefined`: it failed. */
  readOpenPullRequests: () => Promise<OpenPullRequests | undefined>;
  /** The paths an earlier pass handed to the landing and that main does not hold yet. */
  staged: () => ReadonlySet<string>;
  /** Every ready record in one call, so one pass costs at most one pull request. */
  land: (at: PlanDestinationRepository, inputs: TaskFileInput[], pin: string) => Promise<TaskFilesLandingResult>;
  /** `about` names the facts the question rests on: the same facts are the same question, also after a restart. */
  report: (escalation: Escalation, about: string) => Promise<unknown>;
  log: (step: string, extra?: Record<string, unknown>) => void;
}

/**
 * `ask`, but once per question over the daemon's life. `settled` is memory: without this file each restart of the daemon
 * opened a question again that its owner had already closed. Only a question that was filed (`ask` gives its URL) is kept.
 */
export function askedOnce(file: string, ask: (escalation: Escalation) => Promise<string | null>): HoldReleasePorts["report"] {
  const asked = (): string[] => {
    if (!existsSync(file)) return [];
    try {
      const kept: unknown = JSON.parse(readFileSync(file, "utf8"));
      return Array.isArray(kept) ? kept.map(String) : [];
    } catch {
      return []; // unreadable: asking twice is better than never asking
    }
  };
  return async (escalation, about) => {
    const question = `${escalation.taskId} ${createHash("sha256").update(about).digest("hex")}`;
    if (asked().includes(question)) return null;
    const url = await ask(escalation);
    if (url) writeAtomic(file, `${JSON.stringify([...asked(), question])}\n`);
    return url;
  };
}

function closedPrerequisiteReport(task: string, names: readonly string[]): Escalation {
  const release = "Decide whether the task still needs the hold";
  return {
    class: "MANUAL", taskId: `HOLD:${task}:${names.join("+")}`,
    summary: `${task} waits for ${names.join(", ")}, which closed without merging`,
    detail: `The hold on ${task} names ${names.join(", ")}. That pull request is closed and not merged, so the hold can never end by itself.`,
    options: [
      { label: release, detail: "Name the pull request that replaced it in dispatch_hold_until, or remove the hold.", kind: { type: "operator-only" } },
      { label: "Retire the task", detail: "Retire it if the closed pull request made it pointless.", kind: { type: "operator-only" } },
    ],
    recommendation: release,
    consequence: `${task} stays queued and is never built.`,
  };
}

function refusedReleaseReport(task: string, path: string, reason: string): Escalation {
  const repair = "Correct the record";
  return {
    class: "MANUAL", taskId: `HOLD:${task}:refused`,
    summary: `${task} stays on hold although every condition is met: its release was refused`,
    detail: `The fleet tried to end the hold in ${path}. The edit was refused: ${reason}`,
    options: [
      { label: repair, detail: "Fix what the refusal names. The next pass then ends the hold by itself.", kind: { type: "operator-only" } },
      { label: "End the hold by hand", detail: "Remove dispatch_hold and dispatch_hold_until from the record.", kind: { type: "operator-only" } },
    ],
    recommendation: repair,
    consequence: `${task} stays on hold, and so does the review of its pull request.`,
  };
}

function closedBuildReport(task: string, number: number): Escalation {
  const rebuild = "Let the fleet build it";
  return {
    class: "MANUAL", taskId: `HOLD:${task}:closed-build:${number}`,
    summary: `${task} can be built again: its pull request #${number} closed without merging`,
    detail: `The hold on ${task} ended when its finished build opened as #${number}. That pull request is now closed and not merged, so nothing keeps the fleet from building the task.`,
    options: [
      { label: rebuild, detail: "Do nothing if the closed build is no longer wanted.", kind: { type: "operator-only" } },
      { label: "Hold it again", detail: "Set dispatch_hold again if the closed build will be reopened.", kind: { type: "operator-only" } },
    ],
    recommendation: rebuild,
    consequence: `The fleet starts ${task} when its turn comes.`,
  };
}

/**
 * W1-T19787: a hold for a build by hand has no clock, so a build that was given up would hold its task for ever, unseen. One
 * row a day while it rests, for whoever watches the queue: no question, because its owner can't know whether a thread still
 * works on it. The branch name carries when the build began, which counts for a branch that was never pushed.
 */
async function noteQuietBuild(deps: HoldReleasePorts, settled: Map<string, string>, task: string, branch: string): Promise<void> {
  const nowMs = (deps.clock ?? systemClock).now(), key = `${task} ${branch}`;
  if (nowMs < Number(settled.get(key) ?? 0)) return;
  const movedMs = await deps.branchMovedAtMs(task, branch);
  if (movedMs === undefined) { deps.log(HOLD_RELEASE_STEP, { hold_task: task, outcome: "build_unread", branch }); return; }
  const lastMs = Math.max(...[Number(branch.slice(branch.lastIndexOf("-") + 1)), movedMs ?? 0].filter((ms) => ms <= nowMs));
  const quiet = nowMs - lastMs >= QUIET_BUILD_MS;
  settled.set(key, String((quiet ? nowMs : lastMs) + QUIET_BUILD_MS));
  if (!quiet) return;
  deps.log(HOLD_RELEASE_STEP, { hold_task: task, outcome: "build_quiet", branch, pushed: movedMs !== null, last_sign_of_life: fixedClock(lastMs).iso() });
}

/** A task whose hold ended for its own open pull request is buildable again once that one closes unmerged: say so once. */
async function reportClosedBuilds(deps: HoldReleasePorts, at: PlanDestinationRepository, git: Git, settled: Map<string, string>): Promise<void> {
  const open = deps.openPullRequests();
  if (open === undefined) return;
  // `git grep` exits 1 on no match, so the id line, which every catalog holds, is asked for too.
  const listing = await git(at.checkoutDir, ["grep", "-n", "-E", "-e", "^  hold_released: .*open:run-", "-e", "^  retirement: ", "-e", "^- id:", "origin/main", "--", heldShardDir(at.checkoutDir)],
    { maxBuffer: 64 * 1024 * 1024 });
  // The fleet never builds a retired task again, so its closed pull request leaves nothing to decide.
  const retired = new Set([...listing.matchAll(/^(.+?):\d+:  retirement: /gm)].map(([, path]) => path));
  for (const [, path, task, pull] of listing.matchAll(/^(.+?):\d+:  hold_released: .*?open:run-([A-Z][A-Z0-9]*-T\d+)-\d+ as remudero#(\d+)/gm)) {
    if (retired.has(path)) continue;
    const number = Number(pull), key = `${task}#${number}`;
    if (settled.has(key) || open.some((row) => row.number === number)) continue;
    const state = (await deps.pullRequest(number))?.state;
    if (state !== "CLOSED" && state !== "MERGED") continue;
    settled.set(key, state);
    if (state === "MERGED") continue;
    deps.log(HOLD_RELEASE_STEP, { hold_task: task, outcome: "build_closed", buildable: true, pr_number: number });
    await deps.report(closedBuildReport(task!, number), key);
  }
}

/** What one pass saw. Unchanged answers are not ledgered again, so without this a silent pass and a missing one read alike. */
export interface HoldReleasePass { holds: number; ready: number; list: "daemon" | "direct" | "not_needed"; list_age_ms: number | null }

/** One pass. `settled` remembers each record whose answer cannot change until its bytes do, so it is ledgered once. */
export async function releaseFinishedHolds(deps: HoldReleasePorts, settled: Map<string, string>): Promise<HoldReleasePass | undefined> {
  const git = deps.git ?? hostWorktreeGitAsync;
  const at = deps.destination();
  if (at === undefined) return undefined;
  const listing = await git(at.checkoutDir, ["grep", "-n", "-e", "^  dispatch_hold: true", "-e", "^- id:", "origin/main", "--", heldShardDir(at.checkoutDir)],
    { maxBuffer: 64 * 1024 * 1024 });
  await reportClosedBuilds(deps, at, git, settled);
  const paths = heldShardPaths(listing.replace(/^origin\/main:/gm, ""));
  const pass: HoldReleasePass = { holds: 0, ready: 0, list: "not_needed", list_age_ms: null };
  if (paths.length === 0) return pass;
  const { sha, files } = await readOpsCheckoutAtMain(at.checkoutDir, { paths }, (args) => git(at.checkoutDir, args, { maxBuffer: 1 << 26 }));
  const staged = deps.staged();
  const refusals: Array<{ escalation: Escalation; text: string }> = [];
  const ready: Array<{ input: TaskFileInput; settle: (landed: TaskFilesLandingResult) => Promise<void> }> = [];
  let from: HoldConditionSources = deps;
  for (const { path, shard } of heldQueuedShards([...files].map(([path, file]) => ({ path, text: file.text })))) {
    const conditions = holdConditions(shard);
    if (conditions === undefined || staged.has(path)) continue;
    const text = files.get(path)!.text, task = String(shard.id);
    const answer = (outcome: string, fields: Record<string, unknown> = {}): void => {
      const digest = createHash("sha256").update(JSON.stringify([text, outcome, fields])).digest("hex");
      if (settled.get(task) === digest) return;
      settled.set(task, digest);
      deps.log(HOLD_RELEASE_STEP, { hold_task: task, path, outcome, ...fields });
    };
    if ("malformed" in conditions) { answer("malformed", { entry: conditions.malformed }); continue; }
    pass.holds += 1;
    if (pass.list === "not_needed" && conditions.some(({ kind }) => kind === "own_build")) {
      const readAtMs = deps.openPullRequestsReadAtMs();
      pass.list_age_ms = readAtMs === undefined ? null : (deps.clock ?? systemClock).now() - readAtMs;
      pass.list = pass.list_age_ms !== null && pass.list_age_ms <= HOLD_RELEASE_INTERVAL_MS ? "daemon" : "direct";
      if (pass.list === "direct") {
        const open = await deps.readOpenPullRequests() ?? deps.openPullRequests(); // a failed read leaves the older list
        from = { ...deps, openPullRequests: () => open };
      }
    }
    const readings = new Map<string, HoldConditionReading>(), met: string[] = [];
    for (const condition of conditions) {
      const { reading, pullRequest, measured } = await readHoldCondition(condition, from);
      readings.set(condition.name, reading);
      met.push(measured !== undefined ? `${condition.name} ${measured}` : pullRequest === undefined ? condition.name : `${condition.name} as remudero#${pullRequest}`);
    }
    const read = Object.fromEntries(readings);
    const closed = [...readings].filter(([, reading]) => reading === "closed").map(([name]) => name);
    if (closed.length > 0) {
      const known = settled.get(task);
      answer("prerequisite_closed", { conditions: read });
      if (settled.get(task) !== known) await deps.report(closedPrerequisiteReport(task, closed), text);
      continue;
    }
    if ([...readings.values()].some((reading) => reading !== "met")) {
      answer("waiting", { conditions: read });
      for (const c of conditions) if (c.kind === "own_build" && readings.get(c.name) === "waiting") await noteQuietBuild(deps, settled, task, c.branch);
      continue;
    }
    const day = (deps.clock ?? systemClock).iso().slice(0, 10);
    const reason = `${day}: every condition is met (${met.join(", ")})`;
    // The same bytes refuse again on each main, so the owner hears of them once.
    const reportRefusal = (why: string): void => {
      const key = `${task}:refused`;
      if (settled.get(key) === text) return;
      settled.set(key, text);
      refusals.push({ escalation: refusedReleaseReport(task, path, why), text });
    };
    const edited = releasedRecordText(text, reason);
    if ("refused" in edited) { answer("refused", { reason: edited.refused, conditions: read }); reportRefusal(edited.refused); continue; }
    ready.push({
      input: { relPath: path, content: edited.text, claim: `The hold on ${task} ends because every condition it names is met`,
        proof: `grep: hold_released: "${day} in ${path}` },
      settle: async (landed) => {
        const refusal = [...landed.refused, ...landed.setAside].find((entry) => entry.path === path);
        const accepted = landed.landed.includes(path) || landed.waiting.includes(path);
        if (refusal !== undefined && refusal.mainRed !== true) {
          let current;
          try {
            current = await readOpsCheckoutAtMain(at.checkoutDir, { paths: [path] }, (args) => git(at.checkoutDir, args, { maxBuffer: 1 << 26 }));
          } catch (error) {
            answer("refused", { reason: refusal.reason, conditions: read, main_read_error: String(error) });
            reportRefusal(refusal.reason);
            return;
          }
          if (current.files.get(path)?.text !== text) {
            answer("moved", { reason: refusal.reason, conditions: read });
            return;
          }
        }
        if (refusal !== undefined || !accepted) answer("refused", { reason: refusal?.reason ?? landed.error ?? "the landing staged nothing", conditions: read });
        // A red that main causes, or a failed push, can clear by itself; only the record's own refusal needs its owner.
        if (refusal !== undefined && refusal.mainRed !== true) reportRefusal(refusal.reason);
        if (refusal === undefined && accepted) answer("released", { reason, conditions: read, pr_url: landed.prUrl ?? null });
      },
    });
  }
  pass.ready = ready.length;
  if (ready.length > 0) {
    const landed = await deps.land(at, ready.map(({ input }) => input), sha);
    for (const { settle } of ready) await settle(landed);
  }
  for (const { escalation, text } of refusals) await deps.report(escalation, text);
  return pass;
}

/** The daemon's timer: a first pass soon after the start, then one per interval, and one row per pass. A pass still running makes the next tick a no-op, and a failed one is ledgered, never thrown. */
export function startHoldRelease(deps: HoldReleasePorts, intervalMs = HOLD_RELEASE_INTERVAL_MS): { close: () => void } {
  const settled = new Map<string, string>();
  let running = false;
  const look = (): void => {
    if (running) return;
    running = true;
    void releaseFinishedHolds(deps, settled)
      .then((pass) => { if (pass) deps.log(HOLD_RELEASE_STEP, { outcome: "pass", ...pass }); })
      .catch((error: unknown) => deps.log(HOLD_RELEASE_STEP, { outcome: "pass_failed", reason: String((error as Error)?.message ?? error).slice(0, 300) }))
      .finally(() => { running = false; });
  };
  const first = setTimeout(look, Math.min(HOLD_RELEASE_FIRST_MS, intervalMs)), timer = setInterval(look, intervalMs);
  first.unref();
  timer.unref();
  return { close: () => { clearTimeout(first); clearInterval(timer); } };
}
