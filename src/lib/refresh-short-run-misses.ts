/**
 * W1-T17961 — THE REAL MISS RATE OF THE SHORT REFRESH RUN.
 *
 * ci.yml runs only the tests a pull request's change reaches when the head is a clean merge of main into a green head
 * (scripts/refresh-short-run.mjs). Each such run uploads the list of test files it ran. When main's own CI later fails a
 * file that a merged pull request's short run left out, this pass writes one row naming both, so the cost of the short
 * run is a measured number and not the selector's estimate. It changes no verdict and files nothing.
 *
 * A row is a CANDIDATE, not a verdict on the pull request: main's red run covers every merge since its last green run,
 * and the failure may be a flake or another change's. `suspects` says how many short-run merges shared the interval.
 */
import { join } from "node:path";

import { systemClock } from "./clock.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import type { GardenerDeps } from "./gardener.js";
import { ghJsonAsync } from "./github-transport.js";
import { mutationVerdictArtifactZipRestArgs, readMutationVerdictZip, zipTextMembers } from "./mutation-verdict-pull.js";
import type { SelectorShadowMainFailures } from "./selector-shadow-gardener.js";

export const REFRESH_SHORT_RUN_ARTIFACT = "refresh-short-run";
export const REFRESH_SHORT_RUN_MISS_STEP = "refresh_short_run.miss";
export const REFRESH_SHORT_RUN_REPORT_STEP = "refresh_short_run.scorecard";
export const REFRESH_SHORT_RUN_STATE_FILE = "refresh-short-run-misses.json";
/** The artifact's own retention in ci.yml, and one week more for a merge that comes late. */
const KEEP_MS = 21 * 24 * 60 * 60 * 1000;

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
}

/** The gardeners' own seam, plus what one GitHub repository's reads need. */
export type RefreshShortRunInput = Pick<GardenerDeps, "stateDir" | "log" | "clock"> & {
  owner: string;
  repo: string;
  /** Test files main's CI failed at a sha (garden-registry.ts's selectorShadowMainFailures). */
  mainFailures: SelectorShadowMainFailures;
  readJson?: (args: string[]) => Promise<unknown>;
  readZip?: (args: string[]) => Buffer;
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
  return { runs: parsed.runs ?? {}, unreadable: parsed.unreadable ?? {}, judged: parsed.judged ?? {}, written: parsed.written ?? {} };
}

interface MainRun { id: number; sha: string; createdAtMs: number }

/** One pass: read new short-run records, learn which merged, and match every new red run of main against them. */
export async function runRefreshShortRunMisses(deps: RefreshShortRunInput): Promise<RefreshShortRunReport> {
  const readJson = deps.readJson ?? ghJsonAsync;
  const readZip = deps.readZip ?? readMutationVerdictZip;
  const now = (deps.clock ?? systemClock).now();
  const base = `repos/${deps.owner}/${deps.repo}`;
  const path = join(deps.stateDir, REFRESH_SHORT_RUN_STATE_FILE);
  const state = readState(path);
  for (const kept of [state.unreadable, state.judged, state.written]) {
    for (const [key, at] of Object.entries(kept)) if (now - at > KEEP_MS) delete kept[key];
  }
  for (const [key, run] of Object.entries(state.runs)) if (now - run.seenAtMs > KEEP_MS) delete state.runs[key];

  const listed = await readJson(["api", `${base}/actions/artifacts?name=${REFRESH_SHORT_RUN_ARTIFACT}&per_page=100`,
    "--jq", "[.artifacts[] | select(.expired | not) | .id]"]);
  if (!Array.isArray(listed) || !listed.every((id) => Number.isInteger(id))) throw new Error("refresh short run: GitHub returned no artifact list");
  const readRecord = (id: number | string) => {
    const text = zipTextMembers(readZip(mutationVerdictArtifactZipRestArgs(deps.owner, deps.repo, Number(id))), (name) => name === "record.json")[0]?.text;
    return text === undefined ? undefined : parseRefreshShortRunRecord(text);
  };
  for (const id of listed as number[]) {
    const key = String(id);
    if (state.runs[key] !== undefined || state.unreadable[key] !== undefined) continue;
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
  writeAtomic(path, `${JSON.stringify(state)}\n`);
  const report: RefreshShortRunReport = { short_runs: Object.keys(state.runs).length, merged: merged.length, main_red_runs: redRuns, misses };
  deps.log(REFRESH_SHORT_RUN_REPORT_STEP, { ...report });
  return report;
}
