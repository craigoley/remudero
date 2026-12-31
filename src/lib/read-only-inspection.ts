/** Explicit, allowlisted diagnostics: no config load, CLI housekeeping, credential refresh or self-sync. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { systemClock } from "./clock.js";
import { isSafeTaskId } from "./fleet-control.js";
import { githubRepoOfGhArgv, resolveGithubCredential } from "./github-credential.js";
import { readLedgerUnionRecordsSync } from "./ledger-union.js";
import { defaultOpsCatalogApi, opsCatalogBlobCacheDir, opsCatalogHeapByteBound, opsCatalogLastGoodFile, type OpsCatalogApi, type OpsCatalogLastGood, type OpsCatalogTarget } from "./ops-catalog-source.js";
import { gitBlobSha } from "./plan-shard-repair.js";
import { mergePlanBlobs, type Plan } from "./plan.js";
import { ledgerGrepCommand } from "./report-commands.js";
import { buildSkillEffectivenessReport, renderSkillEffectivenessReport, SKILL_EFFECTIVENESS_LEDGER_STEPS } from "./skill-workshop.js";
import { execFileRouted } from "./spawn-helper.js";
import { findTaskInCatalogs } from "./task-lookup.js";

export const READ_ONLY_INSPECTION_USAGE =
  "usage: rmd inspect --state-dir <absolute-dir> ledger-grep <pattern> | skill effectiveness <name>";

export function readOnlyInspectionCommand(rest: string[],
  readLedger: typeof readLedgerUnionRecordsSync = readLedgerUnionRecordsSync,
): number {
  let stateDir: string | undefined;
  let args: string[];
  try {
    const parsed = parseArgs({ args: rest, strict: true, allowPositionals: true,
      options: { "state-dir": { type: "string" }, help: { type: "boolean", short: "h" } } });
    if (parsed.values.help) { console.log(READ_ONLY_INSPECTION_USAGE); return 0; }
    stateDir = parsed.values["state-dir"];
    args = parsed.positionals;
  } catch {
    console.error(READ_ONLY_INSPECTION_USAGE);
    return 2;
  }
  // Require an explicit existing target; never loadConfig(), which can provision a default HOME config.
  if (!stateDir || !isAbsolute(stateDir)) { console.error(READ_ONLY_INSPECTION_USAGE); return 2; }
  try {
    if (!statSync(stateDir).isDirectory()) throw new Error("not a directory");
  } catch {
    console.error("rmd inspect: state directory is unavailable; nothing created");
    return 2;
  }
  if (args[0] === "ledger-grep" && args.length === 2) {
    return ledgerGrepCommand([args[1]!], { stateDir });
  }
  if (args[0] === "skill" && args[1] === "effectiveness" && args.length === 3) {
    try {
      const union = readLedger(stateDir, {
        step: SKILL_EFFECTIVENESS_LEDGER_STEPS, requireArchives: true, refuseIncomplete: true,
      });
      if (!union.ok) { console.error("rmd inspect: incomplete ledger union; no effectiveness claim"); return 1; }
      console.log(renderSkillEffectivenessReport(buildSkillEffectivenessReport(union.rows, args[2]!)));
      return 0;
    } catch {
      console.error("rmd inspect: unreadable ledger union; no effectiveness claim");
      return 1;
    }
  }
  console.error("rmd inspect: command is not an allowlisted read-only diagnostic\n" + READ_ONLY_INSPECTION_USAGE);
  return 2;
}

const TASK_RECORD_OPTIONS = {
  "state-dir": { type: "string" },
  "repo-root": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;
const TASK_RECORD_USAGE = "rmd inspect --state-dir <absolute-dir> --repo-root <absolute-dir> task-record <task-id>";

function existingAbsoluteDirectory(path: string | undefined): boolean {
  try {
    return path !== undefined && isAbsolute(path) && statSync(path).isDirectory();
  } catch (error) {
    // An inaccessible directory also fails the explicit-directory requirement.
    void error;
    return false;
  }
}

export function isTaskRecordInspection(rest: string[]): boolean {
  const { positionals } = parseArgs({ args: rest, options: TASK_RECORD_OPTIONS, strict: false, allowPositionals: true });
  return positionals[0] === "task-record";
}

interface InspectionTaskPlan {
  monolith: string;
  readPublic(path: string): Plan;
}

export function dispatchReadOnlyInspection(rest: string[], taskPlan: InspectionTaskPlan): number | Promise<number> {
  return isTaskRecordInspection(rest) ? taskRecordInspection(rest, taskPlan) : readOnlyInspectionCommand(rest);
}

function readSnapshotFile(path: string, budget: { remaining: number }): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > budget.remaining) throw new Error("snapshot file unavailable");
    const bytes = readFileSync(fd);
    if (bytes.length > budget.remaining) throw new Error("snapshot exceeds read budget");
    budget.remaining -= bytes.length;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

const GIT_BLOB_SHA = /^[a-f0-9]{40}$/;

function inspectionOpsApi(stateDir: string): OpsCatalogApi {
  const upstream = defaultOpsCatalogApi({
    exec: (file, args, options) => {
      const credentials = resolveGithubCredential({
        stateDir, repo: githubRepoOfGhArgv(args), write: false, mayRunWithout: () => true,
      });
      return execFileRouted(file, args, { ...options, env: credentials.childEnv(options.env) });
    },
  });
  let repositoryId: number | undefined;
  return async (path) => {
    const sha = path.split("/").at(-1) ?? "";
    if (repositoryId !== undefined && path.includes("/git/blobs/") && GIT_BLOB_SHA.test(sha)) {
      try {
        const text = readSnapshotFile(join(opsCatalogBlobCacheDir(stateDir, repositoryId), sha),
          { remaining: opsCatalogHeapByteBound() });
        if (gitBlobSha(text) === sha) {
          const bytes = Buffer.from(text, "utf8");
          return { sha, encoding: "base64", content: bytes.toString("base64"), size: bytes.length };
        }
      } catch (error) {
        // A cache miss or unreadable blob goes to the upstream reader without changing the file.
        void error;
      }
    }
    const response = await upstream(path);
    if (path.split("/").length === 3 && response !== null && typeof response === "object" &&
        "id" in response && typeof response.id === "number" && Number.isSafeInteger(response.id) && response.id > 0) {
      repositoryId = response.id;
    }
    return response;
  };
}

// The ordinary last-good reader evicts invalid blobs. Inspection verifies the same persisted
// binding and blob format with read-only file descriptors, including when a blob is damaged.
function inspectLastGood(target: OpsCatalogTarget, stateDir: string, monolith: string): OpsCatalogLastGood {
  const budget = { remaining: opsCatalogHeapByteBound() };
  const isSha = (value: unknown): value is string => typeof value === "string" && GIT_BLOB_SHA.test(value);
  try {
    const record = readSnapshotFile(opsCatalogLastGoodFile(stateDir, target.repository), budget);
    const { version, repository, acceptedAt, binding } = JSON.parse(record);
    const afterRecord = budget.remaining;
    if (version !== 1 || repository !== target.repository.toLowerCase() || !Number.isSafeInteger(acceptedAt) || acceptedAt < 0 ||
        !binding || !Number.isSafeInteger(binding.repositoryId) || binding.repositoryId < 1 ||
        typeof binding.ref !== "string" || !binding.ref.startsWith("refs/heads/") ||
        !isSha(binding.commit) || !isSha(binding.tasksYamlBlob) ||
        (binding.shardTreeSha !== "" && !isSha(binding.shardTreeSha)) ||
        !binding.shardBlobs || typeof binding.shardBlobs !== "object" || Array.isArray(binding.shardBlobs)) {
      return { outcome: "none", reason: "record_malformed" };
    }
    const shards = Object.entries(binding.shardBlobs).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    if (shards.some(([name]) => name.includes("/") || !/\.ya?ml$/.test(name))) {
      return { outcome: "none", reason: "record_malformed" };
    }
    const dir = opsCatalogBlobCacheDir(stateDir, binding.repositoryId);
    const blobs = [[monolith, binding.tasksYamlBlob], ...shards.map(([name, sha]) => ["tasks.d/" + name, sha])]
      .map(([label, sha]) => {
        if (!isSha(sha)) throw new Error("invalid snapshot blob identity");
        const text = readSnapshotFile(join(dir, sha), budget);
        if (gitBlobSha(text) !== sha) throw new Error("snapshot blob identity mismatch");
        return { label, text };
      });
    const plan = mergePlanBlobs(blobs, { logLevel: "error" }, { dependencyMode: "preserve-external" });
    return {
      outcome: "ok", plan, binding, acceptedAt, ageMs: Math.max(0, systemClock.now() - acceptedAt),
      identityDigest: createHash("sha256").update(JSON.stringify([
        binding.repositoryId, binding.ref, binding.commit, binding.tasksYamlBlob, binding.shardTreeSha, shards,
      ])).digest("hex"),
      counts: { shards: shards.length, bytes: afterRecord - budget.remaining },
    };
  } catch (error) {
    // Cache failures leave the upstream refusal as the lookup's answer.
    void error;
    return { outcome: "none", reason: "blob_missing" };
  }
}

async function taskRecordInspection(rest: string[], taskPlan: InspectionTaskPlan): Promise<number> {
  const usageError = () => {
    console.error("usage: " + TASK_RECORD_USAGE);
    return 2;
  };
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: TASK_RECORD_OPTIONS, allowPositionals: true });
  } catch (error) {
    // Parser errors can quote arguments supplied by the caller.
    void error;
    return usageError();
  }
  if (parsed.values.help) {
    console.log(TASK_RECORD_USAGE);
    return 0;
  }
  const stateDir = parsed.values["state-dir"];
  const repoRoot = parsed.values["repo-root"];
  const taskId = parsed.positionals[1];
  if (stateDir === undefined || repoRoot === undefined ||
      !existingAbsoluteDirectory(stateDir) || !existingAbsoluteDirectory(repoRoot) ||
      parsed.positionals.length !== 2 || !isSafeTaskId(taskId)) return usageError();

  let publicPlan;
  const emitWarning = process.emitWarning;
  try {
    // YAML warnings can quote the input line. Scope the filter to the synchronous parse.
    process.emitWarning = (warning: string | Error, ...options: unknown[]) => {
      if (!(warning instanceof Error && warning.name === "YAMLWarning")) {
        Reflect.apply(emitWarning, process, [warning, ...options]);
      }
    };
    publicPlan = taskPlan.readPublic(join(repoRoot, "plan", taskPlan.monolith));
  } catch (error) {
    console.log("outcome: unreadable");
    console.log(error instanceof Error ? "reason: public-plan-error" : "reason: public-plan-thrown");
    return 1;
  } finally {
    process.emitWarning = emitWarning;
  }
  let consultedOps = false;
  const api = inspectionOpsApi(stateDir);
  const result = await findTaskInCatalogs(taskId, {
    byId: publicPlan.byId, stateDir,
    // The dedicated API avoids the shared reader's implicit instance and writable disk cache.
    api: (path) => {
      consultedOps = true;
      return api(path);
    },
    opsRead: { blobsOnly: true },
    readLastGood: async (target) => inspectLastGood(target, stateDir, taskPlan.monolith),
  });
  console.log("outcome: " + result.outcome);
  if (result.outcome === "unreadable") console.log("reason: " + result.reason);
  // Only an off destination can answer absent without opening an ops read.
  if (result.outcome === "absent" && !consultedOps) {
    console.log("scope: no secondary catalog configured; not evidence of catalog absence");
  }
  if (result.outcome !== "found") return 1;
  console.log("catalog: " + result.catalog);
  if (result.commit !== undefined) console.log("commit: " + result.commit);
  const source = result.task.sourcePath ?? "unknown";
  const label = isAbsolute(source) ? relative(repoRoot, source) : source;
  console.log("record: " + label.replaceAll("\r", "\\r").replaceAll("\n", "\\n"));
  if (result.lastGood !== undefined) {
    console.log(`lastGood: refusal ${result.lastGood.refusal}, snapshot age ${result.lastGood.snapshotAgeMs}ms`);
  }
  return 0;
}
