import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { systemClock, type Clock } from "./clock.js";
import { acquireDrainLock, DrainLockError } from "./drain-lock.js";
import { isLandingRef, stagedTaskFileOrigins } from "./feedback-landing.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import {
  gardenLedgerBucket, prepareGardenTaskIds, runGardenAsync,
  type GardenAction, type GardenCheckout, type GardenerDeps, type GardenSpec, type GardenTaskIdMinter, type PrState,
} from "./gardener.js";
import { ledgerLineDigests, ledgerRowsFor } from "./ledger-union.js";
import { machineShardLandingGuard, renderMachineShard } from "./machine-filing.js";
import type { PlanOpsRead } from "./plan-gardener.js";
import { isCanonicalRepoPath, loadPlanAtRefAsync, newTestPath } from "./plan.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

export const WORKER_PAPERCUT_STEP = "worker.papercut";
const ACCEPTED_FILING_STEP = "task_files_landing.opened";
const LANDING_CLASS = "file-root-cause";
const SHADOW_MS = 7 * 24 * 60 * 60 * 1_000;

type PapercutTool = { name: string; owner: string };
export type PapercutToolResolver = (name: string, provider?: string) => PapercutTool | undefined;
export type LoadPapercutToolResolver = (publicCommit?: string) => PapercutToolResolver | Promise<PapercutToolResolver>;

const PROVIDER_OWNER = "src/lib/worker-provider.ts";
const TOOL_OWNERS = new Map([
  ["apply_patch", PROVIDER_OWNER],
  ["bash", PROVIDER_OWNER],
  ["gh", "src/lib/github-transport.ts"],
  ["git", "src/lib/worktree-git.ts"],
  ["node", "scripts/native-test-run.mjs"],
  ["npm", "scripts/test-run.mjs"],
  ["rmd", "src/run-task.ts"],
]);

export function isPapercutRepositoryPath(path: string): boolean {
  return isCanonicalRepoPath(path) && !/\.d\.m?ts$/.test(path) &&
    /^(?:scripts\/(?:[\w.-]+\/)*[\w.-]+\.(?:mjs|mts|ts|py|sh)|\.github\/workflows\/[\w.-]+\.ya?ml)$/.test(path);
}

/** Read tracked identities at the selected checkout revision. Only ordinary blobs can own findings. */
export async function readPapercutRepositoryPaths(
  repoRoot: string,
  revision = "HEAD",
  pathspec: readonly string[] = ["scripts/", ".github/workflows/"],
): Promise<ReadonlySet<string>> {
  const files = await hostWorktreeGitAsync(
    repoRoot, ["ls-tree", "-r", "-z", "--full-tree", revision, "--", ...pathspec],
    { env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" } },
  ).catch(() => {
    // An unreadable local tree leaves path claims unresolved. Known commands still resolve.
    return "";
  });
  const paths = new Set<string>();
  for (const file of files.split("\0")) {
    const path = /^100(?:644|755) blob [0-9a-f]+\t(.+)$/.exec(file)?.[1];
    if (path !== undefined && isPapercutRepositoryPath(path)) paths.add(path);
  }
  return paths;
}

/** Treat a tool name as evidence only when it resolves to a repository-owned identity. No
 * provider prose, arbitrary paths, arguments or hashes of them cross the ledger boundary. */
export function papercutToolResolver(
  repoRoot: string,
  isRmdVerb: (name: string) => boolean,
  workerTools: { claude: readonly string[]; cash: Readonly<Record<string, { name: string }>>; repositoryPaths?: ReadonlySet<string> },
): PapercutToolResolver {
  const claudeNames = new Set(workerTools.claude.map(name => name.toLowerCase()));
  const cashAliases = new Map(Object.entries(workerTools.cash).map(([alias, tool]) => [alias.toLowerCase(), tool.name]));
  const cashNames = new Set(cashAliases.values());
  return (value, provider) => {
    const name = value.trim();
    const verb = /^rmd[ \t]+([a-z][a-z0-9-]*)$/i.exec(name)?.[1]?.toLowerCase();
    if (verb && isRmdVerb(verb)) {
      const module = `src/cli/commands/${verb === "run-task" ? "run-task-verb" : verb}.ts`;
      return { name: `rmd ${verb}`, owner: existsSync(join(repoRoot, module)) ? module : "src/run-task.ts" };
    }
    const lower = name.toLowerCase();
    // The Codex adapter reports shell calls as Bash. Cash's shared declared names
    // refer to its separate wire tools when a Cash worker reports them.
    const canonical = lower === "exec_command" ? "bash" : lower;
    const alias = provider === "cash" || !claudeNames.has(canonical) ? cashAliases.get(canonical) : undefined;
    const cashName = alias ?? canonical;
    if (cashNames.has(cashName)) return { name: cashName, owner: PROVIDER_OWNER };
    const owner = TOOL_OWNERS.get(canonical) ?? (claudeNames.has(canonical) ? "src/lib/worker.ts" : undefined);
    if (owner) return { name: canonical, owner };
    if (workerTools.repositoryPaths?.has(name) && isPapercutRepositoryPath(name)) return { name, owner: name };
    return undefined;
  };
}

const fingerprintOf = (name: string): string => createHash("sha256").update(name).digest("hex");
const originOf = (fingerprint: string): string => `papercut:${fingerprint}`;
const filingKey = (fingerprint: string): string => fingerprint.slice(0, 16);

export function workerPapercutRows(
  parsed: { tools: readonly string[]; missingTool: number },
  identifyTool: PapercutToolResolver,
  context: { taskClass: string; provider: string },
): { rows: Array<{ tool: string; tool_fingerprint: string; task_class: string; provider: string }>; refused: number } {
  const rows: Array<{ tool: string; tool_fingerprint: string; task_class: string; provider: string }> = [];
  let refused = parsed.missingTool;
  for (const name of parsed.tools) {
    const tool = identifyTool(name, context.provider);
    if (tool === undefined) {
      refused++;
      continue;
    }
    rows.push({
      tool: tool.name, tool_fingerprint: fingerprintOf(tool.name),
      task_class: context.taskClass, provider: context.provider,
    });
  }
  return { rows, refused };
}

interface Recurrence {
  tool: Pick<PapercutTool, "name">;
  fingerprint: string;
  runs: Set<string>;
}
interface EligibleRecurrence extends Recurrence {
  tool: PapercutTool;
}
interface PapercutInventory {
  shadow: boolean;
  recurring: Recurrence[];
  unfiled: EligibleRecurrence[];
}
interface PapercutAction extends GardenAction<typeof LANDING_CLASS> {
  finding: EligibleRecurrence;
  origin: string;
}
interface PapercutGardenPorts {
  identifyTool: LoadPapercutToolResolver;
  readOpsPlan: () => PlanOpsRead | Promise<PlanOpsRead>;
  prepareMinter: () => GardenTaskIdMinter | Promise<GardenTaskIdMinter>;
}

const shadowStartPath = (stateDir: string): string => join(stateDir, "papercuts-shadow-started-at");

function readShadowStart(stateDir: string, clock: Clock): number | undefined {
  const saved = readFileIfExists(shadowStartPath(stateDir));
  if (saved === undefined) return undefined;
  const startedAt = Date.parse(saved.trim());
  if (!Number.isFinite(startedAt) || startedAt > clock.now()) {
    throw new Error("papercuts: shadow start timestamp is unreadable");
  }
  return startedAt;
}

function startShadow(stateDir: string, clock: Clock): void {
  writeAtomic(shadowStartPath(stateDir), clock.iso() + "\n");
}

function findRecurrences(rows: readonly Record<string, unknown>[], identifyTool: PapercutToolResolver): Recurrence[] {
  const byFingerprint = new Map<string, Recurrence>();
  for (const row of rows) {
    if (row.step !== WORKER_PAPERCUT_STEP || typeof row.tool !== "string" || typeof row.run_id !== "string" || !/^[\w.-]+$/.test(row.run_id)) continue;
    const name = row.tool;
    // Path receipts were checked against the install tree at intake. Their historical
    // identity survives removal; filing checks the current owner separately.
    if (!isPapercutRepositoryPath(name) && identifyTool(name)?.name !== name) continue;
    const fingerprint = fingerprintOf(name);
    if (row.tool_fingerprint !== fingerprint) continue;
    let found = byFingerprint.get(fingerprint);
    if (!found) {
      found = { tool: { name }, fingerprint, runs: new Set() };
      byFingerprint.set(fingerprint, found);
    }
    found.runs.add(row.run_id);
  }
  return [...byFingerprint.values()].filter((item) => item.runs.size >= 2)
    .sort((a, b) => a.tool.name.localeCompare(b.tool.name));
}

/** Remember accepted shared-lane filings after their spool or rotated ledger can disappear. */
function acceptedFilingKeys(stateDir: string, rows: readonly Record<string, unknown>[]): Set<string> {
  const path = join(stateDir, "papercuts-accepted-filings.json");
  const saved = readFileIfExists(path);
  const prior: unknown = saved === undefined ? [] : JSON.parse(saved);
  if (!Array.isArray(prior) || !prior.every(key => typeof key === "string" && /^[a-f0-9]{16}$/.test(key))) {
    throw new Error("papercuts: accepted filing keys are unreadable");
  }
  const keys = new Set<string>(prior);
  const before = keys.size;
  for (const row of rows) {
    if (row.step !== ACCEPTED_FILING_STEP || typeof row.branch !== "string" ||
      !/^task-files-landing(?:-|$)/.test(row.branch) || !isLandingRef(row.branch) ||
      typeof row.pr_url !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(row.pr_url) ||
      !Array.isArray(row.files)) continue;
    for (const file of row.files) {
      if (typeof file !== "string") continue;
      const key = /^plan\/tasks\.d\/W1-T\d+-papercut-([a-f0-9]{16})\.yaml$/.exec(file)?.[1];
      if (key !== undefined) keys.add(key);
    }
  }
  if (keys.size !== before) writeAtomic(path, JSON.stringify([...keys].sort()) + "\n");
  return keys;
}

async function readPapercutInventory(
  deps: GardenerDeps<GardenCheckout, PrState | Promise<PrState>>,
  ports: PapercutGardenPorts,
  clock: Clock,
): Promise<PapercutInventory> {
  const previousStart = readShadowStart(deps.stateDir, clock);
  const shadow = previousStart === undefined || clock.now() < previousStart + SHADOW_MS;
  // The spool may be cleared once an edit lands or is set aside. Snapshot it before
  // reading any later receipt or catalog that could still reflect the earlier state.
  const stagedOrigins = shadow ? [] : stagedTaskFileOrigins(join(deps.stateDir, "..")).map((file) => file.origin);
  const steps = [WORKER_PAPERCUT_STEP, ACCEPTED_FILING_STEP];
  const rotationLines = ledgerLineDigests(deps.stateDir, { holder: "papercuts", version: "2", steps });
  const evidence = await ledgerRowsFor(deps.stateDir, { steps }, { refuseIncomplete: true, rotationLines });
  if (!evidence.ok) throw new Error("papercuts: the worker report ledger is incomplete");
  if (previousStart === undefined) startShadow(deps.stateDir, clock);
  const identifyCommand = await ports.identifyTool();
  const recurring = findRecurrences(evidence.rows, identifyCommand);
  if (shadow) return { shadow, recurring, unfiled: [] };
  const accepted = acceptedFilingKeys(deps.stateDir, evidence.rows);
  if (recurring.length === 0) return { shadow, recurring, unfiled: [] };

  // Public spool entries can disappear as soon as the landing fetches their merged bytes.
  // Read the fetched ref after the staged snapshot, even if this child's checkout still lags.
  const publicMain = (await hostWorktreeGitAsync(deps.repoRoot, ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"])).trim();
  const resolveOwner = recurring.some(item => isPapercutRepositoryPath(item.tool.name))
    ? await ports.identifyTool(publicMain) : identifyCommand;
  const eligible: EligibleRecurrence[] = [];
  for (const item of recurring) {
    const tool = resolveOwner(item.tool.name);
    if (tool?.name === item.tool.name) eligible.push({ ...item, tool });
  }
  if (eligible.length === 0) return { shadow, recurring, unfiled: [] };

  const ops = await ports.readOpsPlan();
  if (ops.outcome === "unavailable") throw new Error(`papercuts: the ops plan is unavailable (${ops.reason})`);
  const publicPlanPath = relative(deps.repoRoot, resolveRepoLayout(deps.repoRoot).planMonolith);
  const plan = await loadPlanAtRefAsync(deps.repoRoot, publicPlanPath, publicMain);
  const tasks = ops.outcome === "ok" ? [...plan.tasks, ...ops.tasks] : plan.tasks;
  const alreadyFiled = new Set([...tasks.map((task) => task.origin), ...stagedOrigins]);
  const unfiled = eligible.filter((item) => !accepted.has(filingKey(item.fingerprint)) && !alreadyFiled.has(originOf(item.fingerprint)));
  return { shadow, recurring, unfiled };
}

function renderFiling(state: PapercutAction, taskId: string): string {
  const { tool, runs, fingerprint } = state.finding;
  const regressionTitle = `${taskId}: reproduces and resolves the recurring ${tool.name} failure`;
  const preservationTitle = `${taskId}: existing successful use of ${tool.name} is preserved`;
  const regressionFile = newTestPath(`papercut-${fingerprint.slice(0, 16)}`, [tool.owner], "papercuts");
  const rendered = renderMachineShard({
    taskId,
    title: `Fix the recurring worker tool problem with ${tool.name}`,
    origin: state.origin,
    files: [tool.owner, regressionFile],
    cost: runs.size,
    design: "Find the original reports through the run IDs, reproduce the shared cause with an isolated regression test, and fix that cause. Return to the plan for rescoping if the observations prove distinct causes or a different owner.",
    rationale: [
      `Independent implement runs reporting friction with ${tool.name}: ${[...runs].sort().join(", ")}.`,
      "The reports establish recurrence; inspect their evidence before choosing a repair.",
    ],
    acceptance: [{ claim: "The common tool failure in the cited runs is reproduced and repaired", proof: `unit test: ${regressionTitle}` }],
    invariants: { declared: [{
      slug: "successful-tool-use", statement: "The tool still works for its already-supported successful uses.",
      claim: "Existing successful use of the tool is preserved", proof: `unit test: ${preservationTitle}`, guard: true,
    }] },
  });
  if (rendered.refused) throw new Error(`papercuts: drafted task failed lint: ${rendered.refused}`);
  return rendered.text;
}

type PapercutGarden = GardenSpec<typeof LANDING_CLASS, PapercutInventory, PapercutAction, GardenCheckout>;

export function papercutGardenSpec(
  deps: GardenerDeps<GardenCheckout, PrState | Promise<PrState>>,
  ports: PapercutGardenPorts,
): PapercutGarden {
  const clock = deps.clock ?? systemClock;
  return {
    name: "papercuts",
    classes: [LANDING_CLASS],
    decision: [LANDING_CLASS],
    cheapFingerprint: () => {
      const start = readShadowStart(deps.stateDir, clock);
      const filing = start !== undefined && clock.now() >= start + SHADOW_MS;
      return `${gardenLedgerBucket(clock)}:${filing}`;
    },
    inventory: () => { throw new Error("papercuts: inventory requires the async ledger reader"); },
    inventoryAsync: () => readPapercutInventory(deps, ports, clock),
    fingerprint: (inventory) => JSON.stringify([
      inventory.shadow,
      inventory.recurring.map((item) => [item.fingerprint, [...item.runs].sort()]),
      inventory.unfiled.map((item) => item.fingerprint),
    ]),
    unfinished: (inventory) => inventory.unfiled.length > 0,
    candidates: (inventory, _rng, declined = []) => {
      const refused = new Set(declined.map((target) => target.target));
      return inventory.unfiled.filter((item) => !refused.has(item.fingerprint)).map((finding) => ({
        class: LANDING_CLASS, target: finding.fingerprint, origin: originOf(finding.fingerprint), finding,
        reason: `${finding.runs.size} independent worker reports named ${finding.tool.name}`,
      }));
    },
    pendingTargets: (plan) => plan.actions.map((action) => ({ class: action.class, target: action.target })),
    scorecard: (inventory) => ({
      mode: inventory.shadow ? "shadow" : "filing",
      recurring_tools: inventory.recurring.map((item) => ({
        tool: item.tool.name, tool_fingerprint: item.fingerprint, distinct_runs: item.runs.size,
      })),
    }),
    landingRefusal: machineShardLandingGuard(deps),
    prepare: async (workspace, plan, async) =>
      prepareGardenTaskIds(workspace, plan.actions.length, await ports.prepareMinter(), async),
    apply: (workspace, plan, _scorecard, heldIds) => {
      if (plan.actions.length === 0) return undefined;
      const files = plan.actions.map((action, index) => {
        const taskId = heldIds?.[index];
        if (!taskId) throw new Error("papercuts: task ID was not reserved");
        const path = join("plan", "tasks.d", `${taskId}-papercut-${filingKey(action.finding.fingerprint)}.yaml`);
        writeAtomic(join(workspace.root, path), renderFiling(action, taskId));
        return { path, origin: action.origin };
      });
      return {
        paths: files.map((file) => file.path),
        title: "chore(plan): file recurring worker tool problems",
        body: [
          "Independent worker reports establish one recurring problem per tool.",
          "", "## Acceptance", "",
          ...files.flatMap((file) => [
            `- claim: ${file.origin} has one task for the shared root cause`,
            `  proof: grep: ${file.origin} in ${file.path}`,
          ]),
        ].join("\n"),
      };
    },
  };
}

/** A manually started pass and the scheduled pass share the same filing state and lock. */
export async function runPapercutGarden(
  spec: PapercutGarden,
  deps: GardenerDeps<GardenCheckout, PrState | Promise<PrState>>,
): Promise<void> {
  let lock;
  try {
    lock = acquireDrainLock(join(deps.stateDir, "papercuts-garden.lock"));
  } catch (error) {
    if (error instanceof DrainLockError) return;
    throw error;
  }
  try {
    await runGardenAsync(spec, deps);
  } finally {
    lock.release();
  }
}
