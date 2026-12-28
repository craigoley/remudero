/**
 * W1-T17961, W1-T18396 — THE REAL MISS RATE OF THE SHORT RUN, AND THE SWITCH BACK TO FULL RUNS.
 *
 * ci.yml runs only the tests a pull request's change reaches (scripts/refresh-short-run.mjs). Each such run uploads the
 * list of test files it ran. When main's own CI later fails a file that a merged pull request's short run left out, this
 * pass writes one row naming both, so the cost of the short run is a measured number and not the selector's estimate.
 *
 * When that happens more often than main went red while every pull request ran every test ({@link SWITCH_BOUNDS}, scaled
 * by how much merged), it creates {@link AFFECTED_TESTS_OFF_REF} and raises one notice. CI reads the ref and runs every test again until a
 * person deletes it. It changes no verdict on any pull request.
 *
 * A row is a CANDIDATE, not a verdict on the pull request: main's red run covers every merge since its last green run,
 * and the failure may be a flake or another change's. `suspects` says how many short-run merges shared the interval.
 */
import { join } from "node:path";

import { systemClock } from "./clock.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import type { Escalation } from "./escalate.js";
import type { GardenerDeps } from "./gardener.js";
import { ghJsonAsync } from "./github-transport.js";
import { mutationVerdictArtifactZipRestArgs, readMutationVerdictZip, zipTextMembers } from "./mutation-verdict-pull.js";
import type { SelectorShadowMainFailures } from "./selector-shadow-gardener.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

export const REFRESH_SHORT_RUN_ARTIFACT = "refresh-short-run";
export const REFRESH_SHORT_RUN_MISS_STEP = "refresh_short_run.miss";
export const REFRESH_SHORT_RUN_REPORT_STEP = "refresh_short_run.scorecard";
export const REFRESH_SHORT_RUN_STATE_FILE = "refresh-short-run-misses.json";
/** The artifact's own retention in ci.yml, and one week more for a merge that comes late. */
const KEEP_MS = 21 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const REFRESH_SHORT_RUN_SWITCH_STEP = "refresh_short_run.switched_to_full";
/** While this ref exists, scripts/refresh-short-run.mjs decides every run full. */
export const AFFECTED_TESTS_OFF_REF = "refs/rmd-switch/affected-tests-off";
/**
 * The most times main went red inside such a window from 2026-11-26 to 2026-12-23, when every pull request still ran
 * every test (2,240 runs of main, 19 red spells). Flaky tests and pull requests that only break each other cause that
 * many without any skipped test, so only more than that is evidence against the short run. A BACKSTOP: it fires only
 * after the test selection itself has already missed.
 *
 * `merges` is the most main took in one such window then, rounded down to five. Each merge can turn main red, so a
 * window with more merges allows proportionally more red spells ({@link switchLimit}). On 2026-12-28 the unscaled bound
 * switched short runs off after 1,075 merges in 3 days, where the old rate of 0.9 red spells per 100 merges alone gives 10.
 */
export const SWITCH_BOUNDS = [{ days: 3, worst: 7, merges: 470 }, { days: 7, worst: 10, merges: 845 }] as const;

/** How many red spells a window that took `merges` merges may hold: never fewer than `worst`, however little merged. */
export function switchLimit(bound: { worst: number; merges: number }, merges: number): number {
  return Math.max(bound.worst, Math.floor((bound.worst * merges) / bound.merges));
}

/** The commits main took between two times, from the checkout's own origin/main. Main takes one squash commit a merge.
 *  A checkout that is behind, or holds only part of the history, counts too few, which allows fewer red spells. */
export async function countMainMerges(repoRoot: string, sinceMs: number, untilMs: number): Promise<number> {
  const out = (await hostWorktreeGitAsync(repoRoot, ["rev-list", "--count", "--first-parent",
    `--max-age=${Math.floor(sinceMs / 1000)}`, `--min-age=${Math.floor(untilMs / 1000)}`, "refs/remotes/origin/main"])).trim();
  if (!/^\d+$/.test(out)) throw new Error("refresh short run: git gave no count of main's merges");
  return Number(out);
}

export interface RefreshShortRun {
  pr: number;
  headSha: string;
  runId: number;
  seenAtMs: number;
  /** Set once the pull request merged at this very head. A head that was replaced before the merge never gets one. */
  mergedAtMs?: number;
}

interface RefreshShortRunState {
  /** By artifact id. The file list stays in the artifact (about 70 KB each) and is read again only for a red main. */
  runs: Record<string, RefreshShortRun>;
  /** Artifacts that hold no readable record, kept so none is downloaded twice. */
  unreadable: Record<string, number>;
  /** Main's red runs already matched, by run id. */
  judged: Record<string, number>;
  /** Misses already written: a main that stays red fails the same file again in its next run. */
  written: Record<string, number>;
  /** Red spells of main that hold a miss: main's last green run before the spell, and when the spell began. */
  spells: Record<string, number>;
  /** When this pass last switched short runs off. Only spells after it count towards the next time. */
  switchedAtMs?: number;
}

/** The gardeners' own seam, plus what one GitHub repository's reads need. */
export type RefreshShortRunInput = Pick<GardenerDeps, "stateDir" | "log" | "clock"> & {
  owner: string;
  repo: string;
  /** Test files main's CI failed at a sha (garden-registry.ts's selectorShadowMainFailures). */
  mainFailures: SelectorShadowMainFailures;
  /** How many merges main took between two times ({@link countMainMerges}). Asked only past an unscaled bound. */
  mainMerges: (sinceMs: number, untilMs: number) => Promise<number>;
  readJson?: (args: string[]) => Promise<unknown>;
  readZip?: (args: string[]) => Buffer;
  /** Raises the one notice that short runs are off. */
  escalate: (escalation: Escalation) => Promise<string>;
};

export interface RefreshShortRunReport {
  short_runs: number;
  merged: number;
  main_red_runs: number;
  misses: number;
}

/** The record scripts/refresh-short-run.mjs wrote, or undefined when the text is not one. */
export function parseRefreshShortRunRecord(text: string): (Pick<RefreshShortRun, "pr" | "headSha" | "runId"> & { ran: string[] }) | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined; // The caller drops the artifact and says so; nothing is read from a broken record.
  }
  const r = value as { schema?: unknown; pr?: unknown; head_sha?: unknown; run_id?: unknown; ran?: unknown } | null;
  if (!r || r.schema !== 1 || !Number.isInteger(r.pr) || !Number.isInteger(r.run_id) ||
      typeof r.head_sha !== "string" || !/^[0-9a-f]{40}$/.test(r.head_sha) ||
      !Array.isArray(r.ran) || r.ran.length === 0 || !r.ran.every((file) => typeof file === "string")) return undefined;
  return { pr: r.pr as number, headSha: r.head_sha, runId: r.run_id as number, ran: r.ran as string[] };
}

function readState(path: string): RefreshShortRunState {
  const raw = readFileIfExists(path);
  const parsed = raw === undefined ? {} : JSON.parse(raw) as Partial<RefreshShortRunState>;
  return { runs: parsed.runs ?? {}, unreadable: parsed.unreadable ?? {}, judged: parsed.judged ?? {}, written: parsed.written ?? {},
    spells: parsed.spells ?? {}, ...(parsed.switchedAtMs === undefined ? {} : { switchedAtMs: parsed.switchedAtMs }) };
}

interface MainRun { id: number; sha: string; createdAtMs: number }

export interface ExceededSwitchBound { days: number; worst: number; count: number; merges: number; limit: number }

/** The first window that holds more red spells with a miss than its merges allow. Spells and merges are both counted from
 *  the last switch on, so merges from before it buy no spell after it. */
export async function exceededSwitchBound(spells: readonly number[], now: number, mainMerges: RefreshShortRunInput["mainMerges"],
  switchedAtMs = 0): Promise<ExceededSwitchBound | undefined> {
  for (const bound of SWITCH_BOUNDS) {
    const since = now - bound.days * DAY_MS;
    const count = spells.filter((at) => at <= now && at >= since && at > switchedAtMs).length;
    if (count <= bound.worst) continue; // no number of merges lowers the limit
    const merges = await mainMerges(Math.max(since, switchedAtMs), now);
    const limit = switchLimit(bound, merges);
    if (count > limit) return { days: bound.days, worst: bound.worst, count, merges, limit };
  }
  return undefined;
}

function switchNotice(repo: string, bound: ExceededSwitchBound): Escalation {
  return {
    class: "MANUAL",
    taskId: "affected-tests-switch",
    summary: "pull requests run every test again, because skipped tests broke main too often",
    detail: `Main went red ${bound.count} times in ${bound.days} days on a test that a merged pull request had skipped. ` +
      `The most it ever went red in ${bound.days} days while every pull request ran every test is ${bound.worst}. ` +
      `For the ${bound.merges} merges it took this time, the limit is ${bound.limit}. ` +
      `Every pull request in ${repo} now runs the whole suite. The \`${REFRESH_SHORT_RUN_MISS_STEP}\` ledger rows name each test and pull request.`,
    options: [
      { label: "keep-full-runs", detail: "Do nothing. Full runs stay until the switch is removed." },
      { label: "short-runs-again", detail: `Once the selection finds those tests, delete the switch: gh api -X DELETE repos/${repo}/git/${AFFECTED_TESTS_OFF_REF}` },
    ],
    recommendation: "keep-full-runs",
    consequence: "Nothing is blocked. Pull requests take about twice as long to test.",
    headDedup: "independent",
  };
}

/** One pass: read new short-run records, learn which merged, and match every new red run of main against them. */
export async function runRefreshShortRunMisses(deps: RefreshShortRunInput): Promise<RefreshShortRunReport> {
  const readJson = deps.readJson ?? ghJsonAsync;
  const readZip = deps.readZip ?? readMutationVerdictZip;
  const now = (deps.clock ?? systemClock).now();
  const base = `repos/${deps.owner}/${deps.repo}`;
  const path = join(deps.stateDir, REFRESH_SHORT_RUN_STATE_FILE);
  const state = readState(path);
  for (const kept of [state.unreadable, state.judged, state.written, state.spells]) {
    for (const [key, at] of Object.entries(kept)) if (now - at > KEEP_MS) delete kept[key];
  }
  for (const [key, run] of Object.entries(state.runs)) if (now - run.seenAtMs > KEEP_MS) delete state.runs[key];

  // Newest first, so the first page without a new record ends the read. A busy day makes more than one page.
  const listed: number[] = [];
  for (let page = 1; ; page++) {
    const ids = await readJson(["api", `${base}/actions/artifacts?name=${REFRESH_SHORT_RUN_ARTIFACT}&per_page=100&page=${page}`,
      "--jq", "[.artifacts[] | select(.expired | not) | .id]"]);
    if (!Array.isArray(ids) || !ids.every((id) => Number.isInteger(id))) throw new Error("refresh short run: GitHub returned no artifact list");
    const fresh = (ids as number[]).filter((id) => state.runs[String(id)] === undefined && state.unreadable[String(id)] === undefined && !listed.includes(id));
    listed.push(...fresh);
    if (fresh.length === 0) break;
  }
  const readRecord = (id: number | string) => {
    const text = zipTextMembers(readZip(mutationVerdictArtifactZipRestArgs(deps.owner, deps.repo, Number(id))), (name) => name === "record.json")[0]?.text;
    return text === undefined ? undefined : parseRefreshShortRunRecord(text);
  };
  for (const id of listed) {
    const key = String(id);
    const record = readRecord(id);
    if (record === undefined) {
      state.unreadable[key] = now;
      deps.log("refresh_short_run.record_unreadable", { artifact_id: id });
    } else state.runs[key] = { pr: record.pr, headSha: record.headSha, runId: record.runId, seenAtMs: now };
  }

  const pending = Object.values(state.runs).filter((run) => run.mergedAtMs === undefined);
  if (pending.length > 0) {
    const closed = await readJson(["api", `${base}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
      "--jq", "[.[] | select(.merged_at) | {number, merged_at, head: .head.sha}]"]);
    if (!Array.isArray(closed)) throw new Error("refresh short run: GitHub returned no list of merged pull requests");
    for (const pull of closed as Array<{ number: number; merged_at: string; head: string }>) {
      for (const run of pending) if (run.pr === pull.number && run.headSha === pull.head) run.mergedAtMs = Date.parse(pull.merged_at);
    }
  }

  const mainRuns = async (status: "success" | "failure"): Promise<MainRun[]> => {
    const rows = await readJson(["api", `${base}/actions/workflows/ci.yml/runs?branch=main&event=push&status=${status}&per_page=100`,
      "--jq", "[.workflow_runs[] | {id, sha: .head_sha, at: .created_at}]"]);
    if (!Array.isArray(rows)) throw new Error(`refresh short run: main's ${status} runs are unreadable`);
    return (rows as Array<{ id: number; sha: string; at: string }>).map((r) => ({ id: r.id, sha: r.sha, createdAtMs: Date.parse(r.at) }));
  };
  const merged = Object.entries(state.runs).filter(([, r]) => r.mergedAtMs !== undefined);
  let redRuns = 0;
  let misses = 0;
  if (merged.length > 0) {
    const green = await mainRuns("success");
    const red = (await mainRuns("failure")).filter((r) => now - r.createdAtMs <= KEEP_MS && state.judged[String(r.id)] === undefined);
    for (const run of red.sort((a, b) => a.createdAtMs - b.createdAtMs)) {
      const since = Math.max(0, ...green.filter((g) => g.createdAtMs < run.createdAtMs).map((g) => g.createdAtMs));
      const suspects = merged.filter(([, m]) => m.mergedAtMs! > since && m.mergedAtMs! <= run.createdAtMs);
      if (suspects.length > 0) {
        const failed = await deps.mainFailures(run.sha);
        if (failed === undefined) continue; // Not settled yet: the next pass asks again.
        for (const [artifactId, suspect] of failed.length === 0 ? [] : suspects) {
          const again = readRecord(artifactId);
          if (again === undefined) throw new Error(`refresh short run: artifact ${artifactId} no longer holds its record`);
          const ran = new Set(again.ran);
          for (const file of failed.filter((name) => !ran.has(name))) {
            state.spells[String(since)] ??= run.createdAtMs;
            const key = `${suspect.pr}:${suspect.headSha}:${file}`;
            if (state.written[key] !== undefined) continue;
            state.written[key] = now;
            misses++;
            deps.log(REFRESH_SHORT_RUN_MISS_STEP, { pr: suspect.pr, file, ci_run_id: suspect.runId, head_sha: suspect.headSha,
              main_run_id: run.id, main_sha: run.sha, suspects: suspects.length });
          }
        }
      }
      redRuns++;
      state.judged[String(run.id)] = now;
    }
  }
  const bound = await exceededSwitchBound(Object.values(state.spells), now, deps.mainMerges, state.switchedAtMs);
  if (bound !== undefined) {
    // The state is written last: a failed create or notice is tried again, on a ref that then already exists.
    const matching = `${base}/git/matching-refs/${AFFECTED_TESTS_OFF_REF.slice("refs/".length)}`;
    const readSwitch = async (): Promise<boolean> => {
      const refs = await readJson(["api", matching, "--jq", "[.[].ref]"]);
      if (!Array.isArray(refs)) throw new Error("refresh short run: GitHub returned no answer about the switch");
      return refs.includes(AFFECTED_TESTS_OFF_REF);
    };
    if (!(await readSwitch())) {
      const tip = await readJson(["api", `${base}/git/ref/heads/main`, "--jq", "{sha: .object.sha}"]) as { sha?: unknown } | null;
      if (typeof tip?.sha !== "string") throw new Error("refresh short run: main's commit is unreadable");
      await readJson(["api", "--method", "POST", `${base}/git/refs`, "-f", `ref=${AFFECTED_TESTS_OFF_REF}`, "-f", `sha=${tip.sha}`]);
      if (!(await readSwitch())) throw new Error("refresh short run: the switch was created but cannot be read back");
    }
    const issueUrl = await deps.escalate(switchNotice(`${deps.owner}/${deps.repo}`, bound));
    state.switchedAtMs = now;
    deps.log(REFRESH_SHORT_RUN_SWITCH_STEP, { ref: AFFECTED_TESTS_OFF_REF, spells: bound.count, days: bound.days, worst_before: bound.worst,
      merges: bound.merges, limit: bound.limit, issue_url: issueUrl });
  }
  writeAtomic(path, `${JSON.stringify(state)}\n`);
  const report: RefreshShortRunReport = { short_runs: Object.keys(state.runs).length, merged: merged.length, main_red_runs: redRuns, misses };
  deps.log(REFRESH_SHORT_RUN_REPORT_STEP, { ...report });
  return report;
}
