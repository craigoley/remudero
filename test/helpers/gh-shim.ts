/**
 * test/helpers/gh-shim.ts — W1-T2903: the shared PATH-shim `gh`.
 *
 * WHY THIS EXISTS. Audit recon-2026-09-05 R-41 found 81 files hand-writing their own `gh` PATH
 * shim: a POSIX shell script named `gh`, written into a throwaway dir, prepended onto `PATH` so a
 * subject that shells out to the real `gh` binary answers from a scripted table instead of
 * touching the network. Every hand-rolled one is a `case "$*" in *"<substring>"*) …` dispatch —
 * this fixture is that shape, generalized: an ordered table of `{ when, stdout, stderr, exit }`
 * routes, first match wins, with a fallback that exits 0 quietly (the shape the real `gh`
 * subcommands this suite never asserts on — e.g. `pr edit` — are typically answered with).
 *
 * RECORDING. Every invocation's raw `"$*"` argv string is appended to a log file inside the
 * shim's own dir before the route table is even consulted, so `.calls()` sees a call regardless
 * of which route (or none) answered it — including the case where nothing in `test/*.test.ts`
 * itself parses `gh`'s own quoting rules, which is why this returns the raw joined string rather
 * than pretending to reconstruct argv precisely.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { RMD_TMP_PREFIX } from "../../src/lib/tmp.js";

export interface GhShimRoute {
  /** Matches when the invocation's joined argv CONTAINS this substring — the same
   *  `*"<substring>"*)` shape every hand-rolled shim in this suite already used. Routes are
   *  checked in order; the first match answers. */
  when: string;
  /** stdout to print. Omitted ⇒ no stdout. */
  stdout?: string;
  /** Print a response file at invocation time so tests can expose changing upstream state. */
  stdoutFile?: string;
  /** stderr to print — e.g. simulating a `gh` failure message. Omitted ⇒ no stderr. */
  stderr?: string;
  /** Print the value of this environment variable the shim process received (plus a newline) —
   *  the one deliberate, named way for a route to answer with live env instead of fixed text, e.g.
   *  proving which `GH_TOKEN` a child was spawned with. Printed after `stdout`, if both are set. */
  stdoutEnv?: string;
  /** Exit code. Default 0. */
  exit?: number;
  /** Hold the child open while a caller proves its event loop remains responsive. */
  delaySeconds?: number;
  /** Optional completion marker written after the delay, before the child exits. */
  doneFile?: string;
  /** W1-T6107: write `content` byte for byte to `path` (its directory created) before exiting, the
   *  file a real `gh run download` would leave, so a step can be driven down its success branch.
   *  W1-T5892: a list writes every file an artifact holds, and `content` may be binary. */
  writes?: GhShimWrite | GhShimWrite[];
}

/** One file a route leaves behind, written byte for byte. */
export interface GhShimWrite {
  path: string;
  content: string | Uint8Array;
}

export interface GhShim {
  /** The shim's own directory — prepend it onto `PATH` (`` `${shim.dir}:${originalPath}` ``, the
   *  same convention every migrated call site already used) so a child process resolves this
   *  `gh` before any real one. */
  readonly dir: string;
  /** Every invocation's raw joined argv, in call order — the recording half. */
  calls(): string[];
  /** Add a route ahead of the existing table (so it can override an earlier default) without
   *  rebuilding the whole shim. Rewrites the script on disk immediately. */
  addRoute(route: GhShimRoute): void;
  /** Every invocation's start and end rows, in order — lets a caller prove a child was in flight. */
  events(): GhShimEvent[];
}

/** One child-process lifecycle row: `start` when the shim is entered, `end` when it exits. `id` is
 *  the shim process's pid, so a start pairs with its end. */
export interface GhShimEvent {
  id: number;
  phase: "start" | "end";
  args: string[];
}

/** Single-quote text for /bin/sh: nothing inside can expand. */
function shQuote(text: string): string {
  return `'${text.replaceAll("'", "'\"'\"'")}'`;
}

/** Write `text` to `file` and return the shell step that prints it byte for byte, then the one
 *  trailing newline `echo` always printed. The text never passes through shell quoting. */
function verbatim(file: string, text: string, redirect: string): string {
  writeFileSync(file, text);
  return `cat ${shQuote(file)}${redirect}; printf '\\n'${redirect}`;
}

/** Stage `writes.content` beside the shim and return the shell step that copies it to `writes.path`. */
function writeStep(staged: string, writes: GhShimWrite): string {
  writeFileSync(staged, writes.content);
  return `mkdir -p ${shQuote(dirname(writes.path))} && cat ${shQuote(staged)} > ${shQuote(writes.path)}`;
}

function renderScript(routes: GhShimRoute[], callsPath: string, eventsPath: string): string {
  const dir = dirname(callsPath);
  const cases = routes
    .map((r, i) => {
      if (r.delaySeconds !== undefined && (!Number.isFinite(r.delaySeconds) || r.delaySeconds < 0)) {
        throw new Error("gh shim route delay must be a non-negative finite number");
      }
      if (r.stdoutEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(r.stdoutEnv)) {
        throw new Error("gh shim route stdoutEnv must be an environment variable name");
      }
      const doneFile = r.doneFile?.replaceAll("'", "'\"'\"'");
      const body = [
        r.delaySeconds !== undefined ? `sleep ${r.delaySeconds}` : "",
        doneFile !== undefined ? `: > '${doneFile}'` : "",
        ...[r.writes ?? []].flat().map((w, n) => writeStep(join(dir, `route-${i}-${n}.write`), w)),
        r.stderr !== undefined ? verbatim(join(dir, `route-${i}.err`), r.stderr, " 1>&2") : "",
        r.stdout !== undefined ? verbatim(join(dir, `route-${i}.out`), r.stdout, "") : "",
        r.stdoutFile !== undefined ? `cat ${shQuote(r.stdoutFile)}` : "",
        r.stdoutEnv !== undefined ? `printf '%s\\n' "\${${r.stdoutEnv}}"` : "",
        `exit ${r.exit ?? 0}`,
      ]
        .filter((part) => part.length > 0)
        .join("; ");
      return `  *${JSON.stringify(r.when)}*) ${body} ;;`;
    })
    .join("\n");
  return [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${JSON.stringify(callsPath)}`,
    `printf 'start\\t%s\\t%s\\n' "$$" "$*" >> ${JSON.stringify(eventsPath)}`,
    `trap 'printf "end\\t%s\\t%s\\n" "$$" "$*" >> ${JSON.stringify(eventsPath)}' EXIT`,
    'case "$*" in',
    cases,
    // W1-T18911: a visibility read no route answers says private, as every fixture repository here is meant to be.
    "  *\" --jq .private\") echo true; exit 0 ;;",
    "  *) exit 0 ;;",
    "esac",
    "",
  ].join("\n");
}

/** Build a `gh` PATH shim answering from `routes` (checked in order; see {@link GhShimRoute}). */
export function ghShim(routes: GhShimRoute[] = [], opts: { kind?: string; command?: string; parent?: string } = {}): GhShim {
  // `parent`: a child that runs with its own TMPDIR sees this shim as a test stub only inside it.
  const dir = mkdtempSync(join(opts.parent ?? tmpdir(), `${RMD_TMP_PREFIX}${opts.kind ?? "gh-shim"}-`));
  const ghPath = join(dir, opts.command ?? "gh");
  const callsPath = join(dir, "calls.log");
  const eventsPath = join(dir, "events.log");
  writeFileSync(callsPath, "");
  writeFileSync(eventsPath, "");
  let table = [...routes];
  writeFileSync(ghPath, renderScript(table, callsPath, eventsPath), { mode: 0o755 });

  return {
    dir,
    calls(): string[] {
      const text = existsSync(callsPath) ? readFileSync(callsPath, "utf8") : "";
      return text.split("\n").filter((line) => line.length > 0);
    },
    addRoute(route: GhShimRoute): void {
      table = [route, ...table];
      writeFileSync(ghPath, renderScript(table, callsPath, eventsPath), { mode: 0o755 });
    },
    events(): GhShimEvent[] {
      const text = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8") : "";
      return text.split("\n").filter((line) => line.length > 0).map((line) => {
        const [phase, id, ...rest] = line.split("\t");
        return { id: Number(id), phase: phase as "start" | "end", args: rest.join("\t").split(" ") };
      });
    },
  };
}

/** Run a caller with the shared executable fixture, restoring its environment and retiring the fixture on every exit. */
export async function withGhShim<T>(
  routes: GhShimRoute[],
  body: (shim: GhShim) => T | Promise<T>,
  options: Parameters<typeof ghShim>[1] = {},
): Promise<T> {
  const shim = ghShim(routes, options);
  const previousPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${previousPath ?? ""}`;
  try {
    return await body(shim);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(shim.dir, { recursive: true, force: true });
  }
}

/** Run the shipped scripts with a disposable legacy default, without an explicit private selection. */
export function legacyHostScript(root: string, script: string, registry?: string): string {
  const host = join(root, "legacy-host");
  const deploy = join(host, "deploy");
  mkdirSync(deploy, { recursive: true });
  for (const entry of readdirSync(join(REPO_ROOT, "deploy"))) {
    if (!entry.endsWith(".sh")) continue;
    writeFileSync(join(deploy, entry), readFileSync(join(REPO_ROOT, "deploy", entry)));
  }
  // Preserve a caller's mutation of the actual launcher while retaining its shipped dependencies.
  const target = join(deploy, basename(script));
  writeFileSync(target, readFileSync(resolve(script)));
  mkdirSync(join(host, ".remudero"), { recursive: true });
  writeFileSync(join(host, ".remudero", "daemon-instances.yaml"), registry === undefined ? "instances:\n" : readFileSync(registry));
  return target;
}

export function withoutRegistrySelection(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("RMD_INSTANCE_REGISTRY")));
}
