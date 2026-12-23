/**
 * W1-T17898: does this image work on the repository its instance serves? The worker smoke
 * (`workerSmokeMain`) runs one query from /app and never opens that repository, so an image that cannot
 * read an instance's plan passed it and failed at the first tick. `deploy/recycle-container.sh` runs this
 * before the pause, on the pulled image, while the old container still serves.
 *
 * Five offline contracts, each run even when an earlier one failed: the layout, the plan load, the policy
 * parse, lint-plan, and the owner/repo reading that `rmd review` uses. No network call and no model call.
 * They ask whether the image can READ the repository, never whether its records are good: lint-plan passes
 * when it finishes and prints its summary, and its finding count goes in the row. Read 2026-12-22 at each
 * repository's main: core, ops and site all have open lint findings on a healthy image, so refusing on a
 * finding would refuse three of five recycles.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { childEntryArgv } from "./child-entry-argv.js";
import { loadConfig, type Config } from "./config.js";
import { appendLedger } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { resolveOwnerRepoAt } from "./owner-repo.js";
import { loadPlanForLayout } from "./plan.js";
import { loadPolicy } from "./policy.js";
import { resolveRepoLayout } from "./repo-layout.js";

const INSTANCE_REPO_SMOKE_PREFIX = "INSTANCE-REPO-SMOKE";
const INSTANCE_REPO_SMOKE_STEP = "instance_repo_smoke";
export const INSTANCE_REPO_CONTRACTS = ["layout", "plan", "policy", "lint-plan", "owner-repo"] as const;
type InstanceRepoContract = (typeof INSTANCE_REPO_CONTRACTS)[number];

/** The tree this module runs from: /app in the image under test, never the state volume's checkout. */
const IMAGE_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const LINT_TIMEOUT_MS = 240_000;
const REASON_CHARS = 300;

interface ContractResult {
  contract: InstanceRepoContract;
  ok: boolean;
  /** What the contract read, or why it failed. One line. */
  detail: string;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, REASON_CHARS);

/** `rmd lint-plan --offline` on `root`, by this image: a child, because the command lives in the CLI entry. */
function lintPlanWithThisImage(root: string): string {
  const { argv } = childEntryArgv(IMAGE_ROOT, "run-task", "src/run-task.ts", ["lint-plan", "--offline", "--repo-root", root]);
  const child = spawnSync(process.execPath, argv, {
    cwd: IMAGE_ROOT, encoding: "utf8", timeout: LINT_TIMEOUT_MS, maxBuffer: 1 << 28, env: { ...process.env, RMD_SELF_SYNC_DONE: "1" },
  });
  if (child.error) throw child.error;
  const said = `${child.stdout}\n${child.stderr}`;
  const checked = /rmd lint-plan: (\d+) task\(s\) checked/.exec(said)?.[1];
  if (child.status === 2 || checked === undefined) {
    throw new Error(/^### rmd lint-plan: (.*)$/m.exec(said)?.[1] ?? `lint-plan ended ${child.signal ?? child.status} with no summary: ${said.trim().slice(-200)}`);
  }
  return `${checked} task(s) checked, ${/(\d+) open failing/.exec(said)?.[1] ?? "unknown"} open failing`;
}

/** Run the five contracts on the checkout at `root`, which the instance's daemon serves as `repo`. */
function runContracts(root: string, repo: string, lint: (root: string) => string): ContractResult[] {
  const checks: Record<InstanceRepoContract, () => string> = {
    layout: () => resolveRepoLayout(root).planMonolith,
    plan: () => `${loadPlanForLayout(resolveRepoLayout(root)).tasks.length} task(s)`,
    policy: () => {
      const path = join(resolveRepoLayout(root).planDir, "policy.yaml");
      if (!existsSync(path)) return "no policy file, which a product repository may omit";
      loadPolicy(path);
      return "parsed";
    },
    "lint-plan": () => lint(root),
    "owner-repo": () => {
      const named = resolveOwnerRepoAt(root);
      if (named.repo.toLowerCase() !== repo.toLowerCase()) throw new Error(`origin names ${named.repo}, but this instance serves ${repo}`);
      return `${named.owner}/${named.repo}`;
    },
  };
  return INSTANCE_REPO_CONTRACTS.map((contract) => {
    try {
      return { contract, ok: true, detail: oneLine(checks[contract]()) };
    } catch (e) {
      return { contract, ok: false, detail: oneLine(String((e as Error)?.message ?? e)) };
    }
  });
}

/** Entry for `deploy/recycle-container.sh`: one line and one ledger row per contract, exit code 0 only when all pass.
 *  A ledger failure never changes the verdict. */
export function instanceRepoSmokeMain(
  dir: string,
  repo: string,
  opts: { config?: Config; lint?: (root: string) => string; print?: (line: string) => void; writeLedger?: typeof appendLedger } = {},
): number {
  const log = opts.print ?? console.log;
  let results: ContractResult[];
  let ledgerPath: string;
  try {
    const config = opts.config ?? loadConfig();
    ledgerPath = ledgerPathFor(config);
    results = runContracts(resolve(dir), repo, opts.lint ?? lintPlanWithThisImage);
  } catch (e) {
    log(`${INSTANCE_REPO_SMOKE_PREFIX} FAIL setup: ${oneLine(String((e as Error)?.message ?? e))}`);
    return 1;
  }
  const runId = `instance-repo-smoke-${randomUUID()}`;
  for (const { contract, ok, detail } of results) {
    log(`${INSTANCE_REPO_SMOKE_PREFIX} ${ok ? "PASS" : "FAIL"} ${contract}: ${detail}`);
    try {
      (opts.writeLedger ?? appendLedger)(ledgerPath, { run_id: runId, task_id: "DEPLOY", step: INSTANCE_REPO_SMOKE_STEP, repo, contract, ok, detail });
    } catch (e) {
      console.error(`instance-repo-smoke: ledger append failed — ${String((e as Error)?.message ?? e)}`);
    }
  }
  return results.every((r) => r.ok) ? 0 : 1;
}
