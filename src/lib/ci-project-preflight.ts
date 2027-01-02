import { accessSync, constants, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { resolveOwnerRepoAt } from "./owner-repo.js";
import { targetDeclaredEmpty, targetProfileFor, type TargetProfile } from "./target-profiles.js";
import { commitlintStep, defaultPreflightSpawn, emitterChecksStep, type PreflightDeps } from "./commit-message.js";
import { boundedSuiteLeaf, LOCAL_FULL_SUITE_TIMEOUT_MS, type CiParityStepResult } from "./ci-parity.js";
import { acquireTestSlot, lowPriorityCommand, readMemoryHeadroom, testSlotExecutionAllowed, type TestSlotLease, type TestSlotOptions } from "./test-slot.js";
import { TYPECHECK_COLD_PEAK_BYTES } from "./typecheck-buildinfo.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";

const HARNESS_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const OPS_RECORD_LINT = "scripts/core-lint-changed-records.mts";
interface QualityCommand { name: string; file: string; args: string[] }
export type ProjectPreflight =
  | { kind: "core"; root: string; repository: string }
  | { kind: "consumer"; root: string; repository: string; harnessRoot: string; commands: QualityCommand[]; recordLint?: string }
  | { kind: "unavailable"; root: string; repository?: string; reason: string };

export interface ProjectPreflightOptions {
  ciParity?: boolean;
  coverage?: boolean;
  proofs?: boolean;
  /** W1-T20693: the pre-open gate's run, once {@link readsMergeBase} holds. A profile's `lightArgs` then narrow a script. */
  light?: boolean;
}

/** Vitest's `--changed=origin/main` diffs from the merge base and fails the run without one, so ask for it first. */
export async function readsMergeBase(root: string): Promise<boolean> {
  try {
    return (await hostWorktreeGitAsync(root, ["merge-base", "origin/main", "HEAD"])).trim() !== "";
  } catch {
    return false; // No remote main, no shared commit or no git: every one of them runs the whole suite.
  }
}

function declaredCiCommands(ciYmlText: string): Set<string> {
  const workflow = parseYaml(ciYmlText) as {
    jobs?: Record<string, { steps?: { run?: unknown }[] }>;
  } | null;
  return new Set(Object.values(workflow?.jobs ?? {}).flatMap(job =>
    (job.steps ?? []).flatMap(step => typeof step.run === "string" ? step.run.trim().split("\n").map(line => line.trim()) : [])));
}

export function ciDeclarationGaps(ciYmlText: string | readonly string[], scriptNames: readonly string[],
  ciCommands: Readonly<Record<string, string>> = {}): string[] {
  const declared = new Set([ciYmlText].flat().flatMap(text => [...declaredCiCommands(text)]));
  return scriptNames.filter(name => !declared.has(ciCommands[name] ?? `npm run ${name}`));
}

/** Canonical identity is read from this checkout, never from flags, package metadata or cwd shape. */
export function resolveProjectPreflight(root: string, options: ProjectPreflightOptions = {},
  /** W1-T20741: rows that replace the reviewed contract's row lookup for this call. Production passes none. */
  rows?: readonly TargetProfile[]): ProjectPreflight {
  let repository: string | undefined;
  try {
    const target = resolveOwnerRepoAt(root);
    repository = `${target.owner}/${target.repo}`;
    if (target.owner === "craigoley" && target.repo === "remudero-ops") {
      if (options.proofs) throw new Error("catalog proof discrimination is unavailable in this preflight profile");
      if (options.coverage) throw new Error("target declares no coverage command");
      const recordLint = resolve(root, OPS_RECORD_LINT);
      accessSync(recordLint, constants.R_OK);
      return { kind: "consumer", root: resolve(root), repository, harnessRoot: resolve(HARNESS_ROOT), commands: [], recordLint };
    }
    if (targetDeclaredEmpty(target.owner, target.repo)) {
      // W1-T15863: zero quality commands, and no package, CI or tool file of the target is read.
      if (options.proofs) throw new Error("consumer proof discrimination is unavailable in this preflight profile");
      if (options.coverage) throw new Error("target declares no coverage command");
      accessSync(join(HARNESS_ROOT, "node_modules/.bin/commitlint"), constants.R_OK);
      accessSync(join(HARNESS_ROOT, "commitlint.config.mjs"), constants.R_OK);
      return { kind: "consumer", root, repository, harnessRoot: HARNESS_ROOT, commands: [] };
    }
    const row = rows ? rows.find(one => one.owner === target.owner && one.repo === target.repo) : targetProfileFor(target.owner, target.repo);
    const quality = row?.preflight;
    if (quality?.kind === "core") return { kind: "core", root, repository };
    if (!quality) throw new Error(`unregistered quality profile: ${repository}`);
    if (options.proofs) throw new Error("consumer proof discrimination is unavailable in this preflight profile");
    const { coverage, parity } = quality;
    if (options.coverage && !coverage) throw new Error("target declares no coverage command");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    const ciTexts = ["ci.yml", ...(quality.ciWorkflows ?? [])].map(file => readFileSync(join(root, ".github/workflows", file), "utf8"));
    const declared = declaredCiCommands(ciTexts[0]!);
    const requireDeclaration = (command: string) => {
      if (!declared.has(command)) throw new Error(`CI declaration missing: ${command}`);
    };
    const instrumented = options.coverage || options.ciParity;
    const lightArgs = options.light && !instrumented ? quality.lightArgs : undefined;
    const names = [...quality.run.map(name => instrumented && name === coverage?.replaces ? coverage.script : name),
      ...(options.ciParity ? parity?.run ?? [] : [])];
    // The uninstrumented replacement also relies on CI declaring the coverage script.
    const declaredScript = (name: string) => name === coverage?.replaces ? coverage.script : name;
    const gaps = ciDeclarationGaps(ciTexts, names.map(declaredScript), quality.ciCommands);
    const commands: QualityCommand[] = quality.checks.map(name => {
      const path = `scripts/${name}.mjs`;
      accessSync(join(root, path), constants.R_OK);
      requireDeclaration(`node ${path}`);
      return { name, file: process.execPath, args: [join(root, path)] };
    });
    for (const name of names) {
      if (pkg.scripts?.[name] !== quality.scripts[name]) throw new Error(`missing or changed target script: ${name}`);
      const script = declaredScript(name);
      if (gaps.includes(script)) throw new Error(`CI declaration missing: ${quality.ciCommands?.[script] ?? `npm run ${script}`}`);
      commands.push({ name, file: "npm", args: ["run", name, ...(quality.scriptArgs?.[name] ?? []), ...(lightArgs?.[name] ?? [])] });
    }
    if (parity?.audit && options.ciParity) {
      requireDeclaration(`npm ${parity.audit.join(" ")}`);
      commands.push({ name: "security", file: "npm", args: [...parity.audit] });
    }
    const tools = [...quality.tools, ...(options.ciParity ? parity?.tools ?? [] : [])];
    accessSync(join(root, "tsconfig.json"), constants.R_OK);
    for (const tool of tools) accessSync(join(root, "node_modules/.bin", tool), constants.X_OK);
    accessSync(join(HARNESS_ROOT, "node_modules/.bin/commitlint"), constants.R_OK);
    accessSync(join(HARNESS_ROOT, "commitlint.config.mjs"), constants.R_OK);
    return { kind: "consumer", root, repository, harnessRoot: HARNESS_ROOT, commands };
  } catch (error) {
    return { kind: "unavailable", root, repository, reason: `project preflight unavailable: ${String(error)}` };
  }
}

export interface ProjectPreflightResult {
  ok: boolean;
  steps: CiParityStepResult[];
}

/** A failed observation stays absent and does not change the existing preflight's verdict. */
function qualificationSource(root: string): { head: string; clean: boolean; error?: string } {
  try {
    const head = hostWorktreeGit(root, ["rev-parse", "HEAD"]).trim();
    const status = hostWorktreeGit(root, ["status", "--porcelain", "--untracked-files=normal"]).trim();
    if (!/^[a-f0-9]{40}$/.test(head)) return { head: "unknown", clean: false, error: "source head unreadable" };
    return { head, clean: status === "" };
  } catch (error) { return { head: "unknown", clean: false, error: String(error).slice(0, 500) }; }
}

function opsRecordLintStep(
  root: string,
  harnessRoot: string,
  script: string,
  spawn: NonNullable<PreflightDeps["spawn"]>,
  range: NonNullable<PreflightDeps["range"]> = { from: "origin/main", to: "HEAD" },
): CiParityStepResult | undefined {
  const name = "project:core-lint-changed-records";
  try {
    // The ops workflow and lint script use the default catalog layout.
    const shards = posix.join(resolveRepoLayout("", () => undefined).planDir, "tasks.d");
    const changed = hostWorktreeGit(root, ["diff", "--name-only", "--diff-filter=AM", "-z",
      "--end-of-options", `${range.from}..${range.to}`, "--", `${shards}/*.yaml`, `${shards}/*.yml`]);
    if (!changed) return undefined;
    const records = changed.split("\0").filter(Boolean).map(path => join(root, path));
    const args = ["--import", "tsx", script, ...records];
    const { ok, detail } = boundedSuiteLeaf(spawn, name, process.execPath, args, {
      cwd: harnessRoot, env: { CORE_ROOT: harnessRoot, OPS_ROOT: root },
    });
    return { name, ok, detail };
  } catch (error) {
    return { name, ok: false, detail: `${name}: unavailable — ${String(error)}` };
  }
}

/** Shared commit policy runs against the target range using the installed harness's pinned tools. */
export function runProjectPreflight(
  project: ProjectPreflight,
  deps: PreflightDeps & { testSlot?: TestSlotOptions } = {},
): ProjectPreflightResult {
  const unavailable = (reason: string): ProjectPreflightResult => ({ ok: false, steps: [{ name: "project:unavailable", ok: false, detail: reason }] });
  if (project.kind !== "consumer") return unavailable(project.kind === "unavailable" ? project.reason : "Core requires its existing preflight engine");
  const spawn = deps.spawn ?? defaultPreflightSpawn;
  const sourceBefore = project.recordLint === undefined && spawn === defaultPreflightSpawn ? qualificationSource(project.root) : undefined;
  const steps: ProjectPreflightResult["steps"] = [
    commitlintStep(project.root, deps.range, (file, args, opts) => spawn(file, args.map(arg =>
      arg === join(project.root, "node_modules/.bin/commitlint") ? join(project.harnessRoot, "node_modules/.bin/commitlint") :
      arg === join(project.root, "commitlint.config.mjs") ? join(project.harnessRoot, "commitlint.config.mjs") : arg), opts)),
    emitterChecksStep(project.root, deps.range, spawn),
  ];
  if (project.recordLint !== undefined) {
    const lint = opsRecordLintStep(project.root, project.harnessRoot, project.recordLint, spawn, deps.range);
    if (lint) steps.push(lint);
    return { ok: steps.every(step => step.ok), steps };
  }
  // With no target command there is nothing to admit: commit policy must not be refused for memory or a test slot.
  if (project.commands.length === 0) return { ok: steps.every(step => step.ok), steps };
  let slot: TestSlotLease | undefined;
  try {
    const memory = (deps.testSlot?.memoryHeadroom ?? readMemoryHeadroom)();
    const peak = deps.testSlot?.memoryBytes ?? TYPECHECK_COLD_PEAK_BYTES;
    if (memory === undefined || !Number.isFinite(memory)) throw new Error("memory headroom unavailable");
    if (memory < peak) throw new Error(`insufficient memory headroom: ${memory} < ${peak}`);
    slot = acquireTestSlot("project-preflight", { memoryBytes: peak, ...deps.testSlot });
    if (slot.outcome !== "acquired" || !testSlotExecutionAllowed(slot)) throw new Error(`resource admission refused: ${slot.note}`);
    for (const command of project.commands) {
      const name = `project:${command.name}`;
      try {
        const launch = lowPriorityCommand(command.file, command.args);
        const result = boundedSuiteLeaf(spawn, name, launch.file, launch.args,
          { cwd: project.root, env: slot.childEnvironment }, LOCAL_FULL_SUITE_TIMEOUT_MS);
        if (result.qualification) result.qualification = { ...result.qualification, command: { file: command.file, args: [...command.args] },
          profile: project.repository, sourceBefore, sourceAfter: qualificationSource(project.root) };
        steps.push({ name, ...result });
      } catch (error) {
        steps.push({ name, ok: false, detail: `${name}: unavailable — ${String(error)}` });
      }
    }
  } catch (error) {
    steps.push({ name: "project:admission", ok: false, detail: `project preflight unavailable: ${String(error)}` });
  } finally { slot?.release(); }
  return { ok: steps.every(step => step.ok), steps };
}
