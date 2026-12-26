/**
 * A FULL TYPE-CHECK RUNS IN PARTS, ONE AFTER ANOTHER (W1-T17963). tsc holds every file of its program and every type it
 * worked out until it exits, so its peak grows with the repository. MEASURED 2026-12-22 on this repo (tsc 7.0.2, 7,506
 * root files, 120 MB, GOMEMLIMIT=3GiB): the whole program peaked at 5.6 GiB in 52 s; four parts at 2.7 to 2.9 GiB each,
 * 60 s together, for the same CPU time.
 *
 * THE SAME FILES. The root files come from the compiler's own `--showConfig`, and each goes to exactly one part. A part
 * also loads and checks whatever its files import. A file's part depends on its path alone, so an added test moves no
 * other file and each part's buildinfo stays warm.
 *
 * WHAT THE TESTS IMPORT IS CHECKED ONCE. Nearly every test loads all of `src`, so each part checked all of it again:
 * MEASURED 2026-12-26 (tsc 7.1.2, 127 MB), four parts of 2.0 GiB and 91 CPU s together, of which `src` alone is 14. So
 * the first part is every file that is no test, and a test part may start from its result
 * (typecheck-buildinfo.ts startFromShared). tsc then skips the files it holds, by their hashes.
 *
 * GLOBAL DECLARATIONS GO IN EVERY PART: a `.d.ts`, a `.cts`, or a file with `declare global` or `declare module`. Under
 * nodenext every other file is a module, whose names no other file sees without importing it, so any other `module`
 * setting is checked whole. What only the whole program can show (a global that a file has from another file's package, or
 * had until this check, when the last test that loaded the package let it go) is left to the `Typecheck` step of CI's `ci` job, which runs plain `tsc -p tsconfig.json` and which `ci-gate` requires.
 *
 * ANY DOUBT RUNS THE WHOLE PROGRAM: a config that cannot be read, a file that cannot be measured, a failed search.
 */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import type { TypecheckObservation, TypecheckPartNumber } from "./typecheck-buildinfo.js";

/** The root-file bytes one part of tests aims for. It sizes the parts and refuses nothing: more bytes make more parts.
 *  bound kind: calibrated: 16 MB of this repo's tests, started from the shared part, peak at the 1.2 to 1.3 GiB of the
 *  shared part itself, so smaller parts would lower no check's peak. */
export const TYPECHECK_PART_BYTES = 16 * 1000 ** 2;

export interface TypecheckPart extends TypecheckPartNumber {
  /** The part's own tsconfig, which extends the tree's. */
  config: string;
  /** The first part of a tree with tests: every root file that is no test. The parts after it may start from its result. */
  shared?: true;
}

type CommandResult = { status: number | null; stdout: string; detail: string };
type Command = { file: string; args: string[] };

const COMMAND_OUTPUT_BYTES = 256 * 1024 ** 2;
const GLOBAL_DECLARATION = "^[[:space:]]*(export[[:space:]]+)?declare[[:space:]]+(global|module)([^[:alnum:]_]|$)";
const SOURCE_GLOBS = ["*.ts", "*.tsx", "*.mts", "*.cts"].map((glob) => `--include=${glob}`);

const TEST_FOLDERS = new Set(["test", "tests", "__tests__"]);
const TEST_NAME = /\.(?:test|spec)\.[cm]?tsx?$/;
const isTestFile = (file: string): boolean => TEST_NAME.test(file) || file.split("/").slice(0, -1).some((folder) => TEST_FOLDERS.has(folder));

/** The parts of `files` (tree-relative): what the tests share first, then the tests by size; a tree without both kinds is
 *  split by size alone. */
export function planPartFiles(
  files: readonly string[], sizeOf: (file: string) => number, partBytes: number, everywhere: ReadonlySet<string>,
): { shared: boolean; parts: string[][] } {
  const total = (list: readonly string[]): number => list.reduce((sum, file) => sum + sizeOf(file), 0);
  const tests = files.filter((file) => isTestFile(file) && !everywhere.has(file));
  const rest = files.filter((file) => !isTestFile(file) || everywhere.has(file));
  if (tests.length === 0 || rest.every((file) => everywhere.has(file))) {
    return { shared: false, parts: partitionRootFiles(files, Math.ceil(total(files) / partBytes), everywhere) };
  }
  const common = files.filter((file) => everywhere.has(file));
  return { shared: true, parts: [rest, ...partitionRootFiles([...tests, ...common], Math.ceil(total(tests) / partBytes), everywhere)] };
}

/** Each root file to exactly one part by its path, and each file of `everywhere` to all of them. */
export function partitionRootFiles(files: readonly string[], count: number, everywhere: ReadonlySet<string>): string[][] {
  const parts = Array.from({ length: count }, (): string[] => []);
  for (const file of files) {
    if (everywhere.has(file)) for (const part of parts) part.push(file);
    else parts[createHash("sha256").update(file).digest().readUInt32BE(0) % count]!.push(file);
  }
  return parts;
}

interface ShownConfig { files: string[]; ownTypeRoots: boolean }

function shownConfig(result: CommandResult): ShownConfig {
  if (result.status !== 0) throw new Error(`--showConfig: ${result.detail}`);
  const shown = JSON.parse(result.stdout) as { files?: unknown; references?: unknown; compilerOptions?: { module?: unknown; typeRoots?: unknown } };
  if (!Array.isArray(shown.files) || !shown.files.every((file) => typeof file === "string")) throw new Error("--showConfig names no files");
  if (!/^node(?:16|18|20|next)$/i.test(String(shown.compilerOptions?.module))) {
    throw new Error(`module ${String(shown.compilerOptions?.module)} lets a file without imports declare globals`);
  }
  return { files: shown.files as string[], ownTypeRoots: shown.compilerOptions?.typeRoots !== undefined };
}

/** The plan as the two commands it needs: yields each, takes its result, and returns the parts, or undefined for one
 *  whole program. One generator serves the blocking callers and the one on a shared event loop. */
function* planning(root: string, tsc: Command, config: string, dir: string, partBytes: number, globals: readonly string[]): Generator<Command, TypecheckPart[] | undefined, CommandResult> {
  const configPath = resolve(root, config), base = dirname(configPath);
  const shown = shownConfig(yield { file: tsc.file, args: [...tsc.args, "-p", configPath, "--showConfig"] });
  // Tree-relative with `/`, so a file lands in the same part in every checkout.
  const files = shown.files.map((file) => relative(base, resolve(base, file)).split(sep).join("/"));
  const sizes = new Map(files.map((file) => [file, statSync(join(base, file)).size] as const));
  if ([...sizes.values()].reduce((sum, size) => sum + size, 0) <= partBytes) return undefined;
  const tops = [...new Set(files.map((file) => file.split("/")[0]!))].map((top) => join(base, top));
  const found = yield { file: "grep", args: ["-rlE", ...SOURCE_GLOBS, "--", GLOBAL_DECLARATION, ...tops] };
  if (found.status !== 0 && found.status !== 1) throw new Error(`the search for global declarations: ${found.detail}`);
  const everywhere = new Set(found.stdout.split("\n").filter(Boolean).map((file) => relative(base, file).split(sep).join("/")));
  for (const file of files) if (/\.d\.[cm]?ts$|\.cts$/.test(file)) everywhere.add(file);
  const { shared, parts } = planPartFiles(files, (file) => sizes.get(file)!, partBytes, everywhere), count = parts.length;
  return parts.map((part, i) => {
    const partConfig = join(dir, `rmd-typecheck.${i + 1}of${count}.json`);
    // Whole or absent: a second check of the same tree may be reading it.
    const written = `${partConfig}.${process.pid}.tmp`;
    writeFileSync(written, JSON.stringify({
      extends: configPath,
      // The default search for `types` starts at the config's own folder, which is not in the tree.
      ...(shown.ownTypeRoots ? {} : { compilerOptions: { typeRoots: [join(base, "node_modules", "@types")] } }),
      include: [], files: [...part.map((file) => join(base, file)), ...(shared && i === 0 ? globals : [])],
    }));
    renameSync(written, partConfig);
    return { index: i + 1, count, config: partConfig, ...(shared && i === 0 ? { shared: true as const } : {}) };
  });
}

/** What a check that cannot be planned in parts says, once, before its caller runs the whole program as it did before. */
const wholeProgramNote = (error: unknown): string =>
  `typecheck: checking the whole program, not its parts: ${String(error).slice(0, 300)}\n`;

/** The parts of the check of `config` in the tree at `root`, with their configs written in `dir`; undefined when the
 *  tree fits one part or cannot be split. `globals`: packages' declaration files with global names that an earlier
 *  check's test parts loaded (typecheck-buildinfo.ts globalPackageFiles), for the shared part to load as well: tsc keeps
 *  no result across a new global. Blocks: for a process of its own, never a shared event loop. */
export function planTypecheckParts(
  root: string, tsc: Command, config: string, dir: string, env: NodeJS.ProcessEnv, partBytes = TYPECHECK_PART_BYTES,
  globals: readonly string[] = [],
): TypecheckPart[] | undefined {
  try {
    const plan = planning(root, tsc, config, dir, partBytes, globals);
    let step = plan.next();
    while (!step.done) {
      const res = spawnSync(step.value.file, step.value.args, { cwd: root, env, encoding: "utf8", maxBuffer: COMMAND_OUTPUT_BYTES });
      step = plan.next({ status: res.status, stdout: res.stdout ?? "", detail: `${res.error?.message ?? `exit ${res.status}`} ${res.stderr ?? ""}`.trim() });
    }
    return step.value;
  } catch (error) {
    process.stderr.write(wholeProgramNote(error));
    return undefined;
  }
}

/** {@link planTypecheckParts} without blocking the event loop on either command. */
export async function planTypecheckPartsAsync(
  root: string, tsc: Command, config: string, dir: string, env: NodeJS.ProcessEnv, partBytes = TYPECHECK_PART_BYTES,
  globals: readonly string[] = [],
): Promise<TypecheckPart[] | undefined> {
  try {
    const plan = planning(root, tsc, config, dir, partBytes, globals);
    let step = plan.next();
    while (!step.done) {
      const { file, args } = step.value;
      step = plan.next(await new Promise<CommandResult>((done) => {
        execFile(file, args, { cwd: root, env, encoding: "utf8", maxBuffer: COMMAND_OUTPUT_BYTES }, (error, stdout, stderr) => {
          const status = error === null ? 0 : typeof error.code === "number" ? error.code : null;
          done({ status, stdout, detail: `${error?.message ?? ""} ${stderr}`.trim() });
        });
      }));
    }
    return step.value;
  } catch (error) {
    process.stderr.write(wholeProgramNote(error));
    return undefined;
  }
}

/** One check's observation from its parts': they ran one after another, so the highest peak is the check's. A part with
 *  no sample leaves the check with none, never a peak that is too low. */
export function combinedObservation(parts: ReadonlyArray<TypecheckObservation | undefined>): TypecheckObservation {
  const peaks = parts.map((part) => part?.peak), rechecked = parts.map((part) => part?.rechecked);
  const reuse = parts.map((part) => part?.reuse).filter((part) => part !== undefined);
  const known = (values: Array<number | undefined>): values is number[] => values.every((value) => value !== undefined);
  return {
    ...(known(peaks) ? { peak: Math.max(...peaks) } : {}), ...(known(rechecked) ? { rechecked: rechecked.reduce((sum, n) => sum + n, 0) } : {}),
    // A changed source file is in every part that loads it, so the largest count and not the sum.
    ...(reuse.length > 0 ? { reuse: {
      changed: Math.max(...reuse.map((part) => part.changed)), ...(reuse.some((part) => part.lost) ? { lost: reuse.find((part) => part.lost)!.lost } : {}),
    } } : {}),
  };
}

/** Drops each diagnostic an earlier part already reported: an error in a shared file shows up in every part that loads
 *  it. A diagnostic is a line that starts at the margin plus its indented lines. */
export function newDiagnostics(seen: Set<string>, output: string): string {
  return output.split(/\n(?=\S)/).filter((block) => {
    const key = block.trimEnd();
    if (key === "") return false;
    return seen.has(key) ? false : (seen.add(key), true);
  }).map((block) => block.trimEnd() + "\n").join("");
}
