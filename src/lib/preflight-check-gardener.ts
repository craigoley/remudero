import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { fixedClock, systemClock } from "./clock.js";
import { acquireDrainLock, DrainLockError } from "./drain-lock.js";
import { writeAtomic } from "./fs-race-safe.js";
import { prepareGardenTaskIds, type GardenAction, type GardenCheckout, type GardenerDeps, type GardenSpec, type GardenTaskIdMinter } from "./gardener.js";
import { machineShardLandingGuard, machineShardLintRefusal } from "./machine-filing.js";
import { resolveRepoLayout } from "./repo-layout.js";

export const PREFLIGHT_CHECK_GARDEN = "preflight-check";
// PRIMARY CONTROL: keep the newest measurements for each check independently.
export const PREFLIGHT_CHECK_HISTORY_LIMIT = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 30;
const MINIMUM_RUNS = 10;
// BACKSTOP: a paused writer gets at most a short wait from an author finishing a check.
const LOCK_RETRIES = 10;

export interface PreflightCheckEntry {
  check: string;
  at: string;
  durationMs: number | null;
  result: "passed" | "failed" | "not-measured";
  head: string;
  selection: string;
}

function isEntry(row: unknown): row is PreflightCheckEntry {
  if (!row || typeof row !== "object") return false;
  const { at, check, durationMs, result, head, selection } = row as Partial<PreflightCheckEntry>;
  return typeof check === "string" && check.length > 0 &&
    typeof at === "string" && Number.isFinite(Date.parse(at)) &&
    (durationMs === null || (typeof durationMs === "number" && Number.isSafeInteger(durationMs) && durationMs >= 0)) &&
    (result === "passed" || result === "failed" || result === "not-measured") &&
    typeof head === "string" && /^[a-f0-9]{40}$/.test(head) &&
    typeof selection === "string" && selection.length > 0;
}

export function preflightCheckHistoryPath(home = homedir()): string {
  return join(home, ".cache", "remudero", "author-preflight-check-history.json");
}

function readHistory(path: string): PreflightCheckEntry[] {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(raw) || !raw.every(isEntry)) throw new Error("invalid author check history entries");
  return raw;
}

const chronological = (left: PreflightCheckEntry, right: PreflightCheckEntry) => Date.parse(left.at) - Date.parse(right.at);

function entriesByCheck(entries: PreflightCheckEntry[]): Map<string, PreflightCheckEntry[]> {
  const checks = new Map<string, PreflightCheckEntry[]>();
  for (const entry of entries.sort(chronological)) {
    const rows = checks.get(entry.check);
    if (rows) rows.push(entry);
    else checks.set(entry.check, [entry]);
  }
  return checks;
}

function lockHistory(path: string) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      return acquireDrainLock(`${path}.lock`);
    } catch (error) {
      if (!(error instanceof DrainLockError) || attempt >= LOCK_RETRIES) throw error;
      Atomics.wait(wait, 0, 0, 25);
    }
  }
}

export function appendPreflightCheckHistory(path: string, entries: readonly PreflightCheckEntry[]): void {
  if (entries.length === 0) return;
  if (!entries.every(isEntry)) throw new Error("invalid author check measurements");
  const lock = lockHistory(path);
  try {
    let previous: PreflightCheckEntry[];
    try {
      previous = readHistory(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      previous = [];
    }
    const checks = entriesByCheck([...previous, ...entries]);
    const kept = [...checks.values()].flatMap(rows => rows.slice(-PREFLIGHT_CHECK_HISTORY_LIMIT));
    writeAtomic(path, JSON.stringify(kept) + "\n", { mode: 0o600 });
  } finally {
    lock.release();
  }
}

interface CheckTotals {
  check: string;
  runs: number;
  measuredRuns: number;
  totalMs: number;
  catches: number;
  hostFailures: number;
}

function tallyChecks(entries: readonly PreflightCheckEntry[], since: number, now: number): CheckTotals[] {
  const recent = entries.filter(({ at }) => Date.parse(at) >= since && Date.parse(at) <= now);
  return [...entriesByCheck(recent)].map(([check, rows]) => {
    let catches = 0;
    let hostFailures = 0;
    for (const [index, row] of rows.entries()) {
      const next = rows[index + 1];
      if (row.result !== "failed" || next?.result !== "passed") continue;
      if (row.head === next.head) hostFailures++;
      else catches++;
    }
    return {
      check, runs: rows.length, measuredRuns: rows.filter(row => row.result !== "not-measured" && row.durationMs !== null).length,
      totalMs: rows.reduce((total, row) => total + (row.durationMs ?? 0), 0), catches, hostFailures,
    };
  }).sort((left, right) => right.totalMs - left.totalMs || left.check.localeCompare(right.check));
}

type Inventory = { windowStart: string } & ({ state: "readable"; checks: CheckTotals[] } | { state: "unreadable"; reason: string });
type Action = GardenAction<"file-finding"> & { origin: string };

export function renderPreflightCheckFinding(id: string, action: Pick<Action, "target" | "origin" | "reason">): string {
  const title = `Review the cost of the author preflight check ${action.target}`;
  return [
    `- id: ${id}`, `  title: ${JSON.stringify(title)}`, "  repo: remudero", "  depends_on: []",
    "  type: manual", "  verify: human", "  risk: low", "  status: queued", "  attempts: 0", "  author_class: machine",
    "  dispatch_hold: true", "  budget_usd: 0", "  files: []",
    `  origin: ${JSON.stringify(action.origin)}`,
    `  rationale: ${JSON.stringify(action.reason)}`,
    '  design: "Ask a person to judge whether the check earns its author time using this evidence."',
    "",
  ].join("\n");
}

export function preflightCheckGardenSpec(
  deps: GardenerDeps,
  mintTaskId: GardenTaskIdMinter,
  path = preflightCheckHistoryPath(),
): GardenSpec<"file-finding", Inventory, Action, GardenCheckout> {
  const clock = deps.clock ?? systemClock;
  const cutoff = () => (Math.floor(clock.now() / DAY_MS) - WINDOW_DAYS) * DAY_MS;
  return {
    name: PREFLIGHT_CHECK_GARDEN,
    classes: ["file-finding"],
    decision: ["file-finding"],
    preempt: () => true,
    cheapFingerprint: () => {
      try {
        const stat = statSync(path);
        return `${cutoff()}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      } catch (error) {
        const reason = String(error);
        return `${cutoff()}:${reason}`;
      }
    },
    inventory: () => {
      const since = cutoff();
      const windowStart = fixedClock(since).iso();
      try {
        return { state: "readable", windowStart, checks: tallyChecks(readHistory(path), since, clock.now()) };
      } catch (error) {
        return { state: "unreadable", windowStart, reason: String(error) };
      }
    },
    fingerprint: inventory => JSON.stringify(inventory),
    candidates: inventory => {
      const check = inventory.state === "readable"
        ? inventory.checks.find(row => row.measuredRuns >= MINIMUM_RUNS && row.catches === 0)
        : undefined;
      return check ? [{
        class: "file-finding", target: check.check, origin: `preflight-check:${check.check}`,
        reason: `${check.check} spent ${check.totalMs} ms over ${check.runs} runs with zero catches and ${check.hostFailures} host failures since ${inventory.windowStart}.`,
      }] : [];
    },
    scorecard: inventory => {
      if (inventory.state === "unreadable") return { history: inventory.state, reason: inventory.reason, window_start: inventory.windowStart };
      for (const check of inventory.checks) {
        deps.log("preflight-check.measurement", { ...check, window_start: inventory.windowStart });
      }
      return { history: inventory.state, window_start: inventory.windowStart, checks: inventory.checks };
    },
    landingRefusal: machineShardLandingGuard(deps),
    prepare: (workspace, plan, async) => prepareGardenTaskIds(workspace, plan.actions.length, mintTaskId, async),
    apply: (workspace, plan, _scorecard, heldIds) => {
      const action = plan.actions[0];
      if (!action) return undefined;
      const [id] = heldIds ?? prepareGardenTaskIds(workspace, 1, mintTaskId) as string[];
      const dir = join(resolveRepoLayout(workspace.root).planDir, "tasks.d");
      const shard = join(dir, `${id}-preflight-check-cost.yaml`);
      const rel = relative(workspace.root, shard);
      const contents = renderPreflightCheckFinding(id, action);
      const refused = machineShardLintRefusal(contents, rel);
      if (refused) throw new Error(`preflight check finding failed plan lint (${refused})`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(shard, contents);
      return {
        paths: [rel], title: "chore(plan): ask for a review of an author check's cost",
        body: `${action.reason}\n\n## Acceptance\n- claim: the costliest eligible check is filed for human review\n  proof: grep: verify: human in ${rel}`,
      };
    },
  };
}
