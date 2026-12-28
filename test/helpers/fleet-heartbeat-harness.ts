// Shared harness for `scripts/fleet-heartbeat.sh`, extracted here by W1-T494 so a SECOND suite can
// drive the REAL committed script without forking a copy of it. Two costs this avoids, both measured:
// duplicating the runner is the shape W1-T2903 files (218 `git init` sites across 130 files), and
// importing one test file from another RE-RUNS its whole suite — 38 extra executions per pass.
// Nothing about the runner's behaviour changed in the move; only `REPO_ROOT` gains one `..`.
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installFixtureDuGuard, type FixtureDuCall } from "./fixture-du.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const REAL_SCRIPT = join(REPO_ROOT, "scripts", "fleet-heartbeat.sh");

export interface Call {
  bin: string;
  argv: string[];
}

export interface Beat {
  status: number;
  stdout: string;
  stderr: string;
  /** Every stubbed `git` invocation, in order. */
  calls: Call[];
  /** Native fixture sizes and explicit refusals of host-wide scans, never invented zero readings. */
  duCalls: FixtureDuCall[];
  /** The payload piped to `git hash-object` — the bytes actually PUBLISHED, not the dry-run print. */
  published: string;
  /** The tree entry piped to `git mktree`. */
  treeInput: string;
  /** With `recordGzip`: the file each `gzip` invocation was handed, in order — which rotations the
   *  beat actually OPENED, since every gzipped read goes through `gzip` on PATH. */
  gzipCalls: string[];
  /** Runtime arguments, including the Mounts-only reads. */
  dockerCalls: string[][];
}

/**
 * A `git` that records argv and answers the five subcommands this script reaches.
 *
 * It CAPTURES STDIN for `hash-object` and `mktree`, which is the point: asserting the dry-run
 * printout would prove nothing about what gets committed. `hash-object`'s stdin is the payload the
 * beat actually publishes.
 */
function gitStub(): string {
  return [
    "#!/usr/bin/env bash",
    'rec() { printf "%s" "git" >> "$STUB_REC/calls"; for a in "$@"; do printf "\\t%s" "$a" >> "$STUB_REC/calls"; done; printf "\\n" >> "$STUB_REC/calls"; }',
    'rec "$@"',
    "args=(\"$@\"); i=0",
    'while [ "${args[$i]}" = "-C" ]; do i=$((i+2)); done',
    'sub="${args[$i]}"',
    'case "$sub" in',
    '  rev-parse)    printf "abc1234\\n" ;;',
    // Only the `--stdin` form is the publish (W1-T10756): the beat also hashes its OWN FILE read-only.
    '  hash-object)  case " $* " in *" --stdin "*) cat > "$STUB_REC/payload" ;; esac; printf "1111111111111111111111111111111111111111\\n" ;;',
    '  mktree)       cat > "$STUB_REC/treeinput"; printf "2222222222222222222222222222222222222222\\n" ;;',
    '  commit-tree)  printf "3333333333333333333333333333333333333333\\n" ;;',
    '  push)         : ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
}

export interface BeatOpts {
  /** Lines written to the LIVE ledger, verbatim. */
  ledger?: string[];
  /** Lines written to a PLAIN rotation (`state/ledger.<stamp>.ndjson`). rotateLedger moves most
   *  `daemon.*` steps here within minutes, so a beat that reads only the live file cannot see
   *  them — which is the whole subject of the union test (W1-T3227). */
  rotatedLedger?: string[];
  /** Lines written to a GZIPPED rotation (`state/ledger.<stamp>.ndjson.gz`) — the third form, and
   *  the one an unadorned `grep` silently skips. */
  gzippedLedger?: string[];
  /** Install a working `node_modules/.bin/tsx`. Default true. */
  tsx?: boolean;
  /** Seed a previous-beat state file so `since_prev_beat_s` is computable. Default true. */
  prevBeat?: boolean;
  /** The previous beat's timestamp, when `prevBeat` is seeded. Default 2020-01-01T00:00:00Z. */
  prevBeatTs?: string;
  /** A caller-owned root for successive beats that share the heartbeat's state files. */
  stateRoot?: string;
  /** Files written under `<root>/state/`, keyed by their path relative to it. */
  stateFiles?: Record<string, string>;
  env?: Record<string, string>;
  /** A `date` to put on PATH ahead of the real one, for the BSD-branch tests. */
  dateStub?: string;
  /** Explicit platform for namespace controls; other callers retain the native default. */
  unameStub?: string;
  /**
   * A container-runtime stub reached through `RMD_HEARTBEAT_DOCKER` (W1-T483). Written to the stub
   * bin dir and named EXPLICITLY rather than shadowing `docker` on PATH, because this host really
   * has `/usr/bin/docker` and a stub placed earlier on PATH would still be found by
   * `command -v docker` — so the no-runtime branch could never be reached by shadowing. Omit it and
   * the script is pointed at a path that does not exist, which is the no-runtime case.
   */
  dockerStub?: string;
  /** Real mounted checkouts under the fixture, keyed by instance. */
  mountedTrees?: Record<string, { tsx?: boolean; entries?: string[] }>;
  /** A `hostname` to put on PATH, so `beat_host` can be asserted against a known answer. */
  hostnameStub?: string;
  /**
   * W1-T2767: a `df` to put on PATH, so the per-device headroom rows can be driven to a KNOWN
   * two-device answer. Omit it and the REAL `df` runs — which is deliberate for the real-leaf
   * test below: a suite where every reading is faked never executes the default path at all,
   * and the whole point of this task is that the real reading was measuring the wrong device.
   */
  dfStub?: string;
  /** Applied to the copied script as [find, replace], with `find` asserted UNIQUE. */
  mutate?: [string, string];
  /** Extra rotations under `state/`, by file name; a name ending `.gz` is written gzipped. */
  rotations?: Record<string, string[]>;
  /** Put a recording `gzip` on PATH ahead of the real one; see {@link Beat.gzipCalls}. */
  recordGzip?: boolean;
}

export function runBeat(opts: BeatOpts = {}): Beat {
  const dir = mkdtempSync(join(tmpdir(), "fleet-heartbeat-"));
  const rec = mkdtempSync(join(tmpdir(), "fleet-heartbeat-rec-"));
  const binDir = join(dir, "stubbin");
  const scriptsDir = join(dir, "scripts");
  const root = opts.stateRoot ?? join(dir, "root");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  const du = opts.stateRoot
    ? installFixtureDuGuard(binDir, [dir, rec, root])
    : installFixtureDuGuard(binDir, [dir, rec]);

  // THE SUBJECT IS THE COMMITTED FILE. Copied only so INSTALL_DIR is controllable and mutants have
  // something to edit; equality is asserted below so a drifted copy cannot quietly pass.
  const real = readFileSync(REAL_SCRIPT, "utf8");
  let source = real;
  if (opts.mutate) {
    const [find, replace] = opts.mutate;
    const n = source.split(find).length - 1;
    assert.equal(n, 1, `mutation target must be UNIQUE in the script, found ${n}: ${find}`);
    source = source.replace(find, replace);
    assert.notEqual(source, real, "the mutation must actually change the script");
  } else {
    assert.equal(source, real, "the unmutated subject must be byte-identical to the committed script");
  }
  const scriptPath = join(scriptsDir, "fleet-heartbeat.sh");
  writeFileSync(scriptPath, source, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  mkdirSync(join(dir, "deploy"));
  copyFileSync(join(REPO_ROOT, "deploy", "scratch-mounts.sh"), join(dir, "deploy", "scratch-mounts.sh"));

  if (opts.tsx !== false) {
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "tsx"), "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(join(dir, "node_modules", ".bin", "tsx"), 0o755);
  }
  for (const [name, tree] of Object.entries(opts.mountedTrees ?? {})) {
    const modules = join(dir, "mounted trees", name, "node_modules");
    mkdirSync(modules, { recursive: true });
    for (const entry of tree.entries ?? []) mkdirSync(join(modules, entry), { recursive: true });
    if (tree.tsx) {
      mkdirSync(join(modules, ".bin"), { recursive: true });
      writeFileSync(join(modules, ".bin", "tsx"), "#!/bin/sh\n", { mode: 0o755 });
    }
  }
  if (opts.ledger) writeFileSync(join(root, "state", "ledger.ndjson"), opts.ledger.join("\n") + "\n");
  if (opts.rotatedLedger) {
    writeFileSync(join(root, "state", "ledger.2026-09-09T00-00-00-000Z.ndjson"), opts.rotatedLedger.join("\n") + "\n");
  }
  if (opts.gzippedLedger) {
    writeFileSync(
      join(root, "state", "ledger.2026-09-08T00-00-00-000Z.ndjson.gz"),
      gzipSync(Buffer.from(opts.gzippedLedger.join("\n") + "\n", "utf8")),
    );
  }
  for (const [name, lines] of Object.entries(opts.rotations ?? {})) {
    const body = Buffer.from(lines.join("\n") + (lines.length > 0 ? "\n" : ""), "utf8");
    writeFileSync(join(root, "state", name), name.endsWith(".gz") ? gzipSync(body) : body);
  }
  if (opts.prevBeat !== false) {
    writeFileSync(join(root, "state", "heartbeat-last.txt"), `${opts.prevBeatTs ?? "2020-01-01T00:00:00Z"}\n`);
  }
  for (const [rel, body] of Object.entries(opts.stateFiles ?? {})) {
    mkdirSync(dirname(join(root, "state", rel)), { recursive: true });
    writeFileSync(join(root, "state", rel), body);
  }

  writeFileSync(join(binDir, "git"), gitStub(), { mode: 0o755 });
  chmodSync(join(binDir, "git"), 0o755);
  if (opts.dateStub) {
    writeFileSync(join(binDir, "date"), opts.dateStub, { mode: 0o755 });
    chmodSync(join(binDir, "date"), 0o755);
  }
  if (opts.unameStub) {
    writeFileSync(join(binDir, "uname"), opts.unameStub, { mode: 0o755 });
    chmodSync(join(binDir, "uname"), 0o755);
  }
  if (opts.hostnameStub) {
    writeFileSync(join(binDir, "hostname"), opts.hostnameStub, { mode: 0o755 });
    chmodSync(join(binDir, "hostname"), 0o755);
  }
  if (opts.recordGzip) {
    const realGzip = String(spawnSync("bash", ["-c", "command -v gzip"], { encoding: "utf8" }).stdout).trim();
    assert.ok(realGzip.startsWith("/"), `a real gzip must exist to record through, got ${realGzip}`);
    const shim = [
      "#!/usr/bin/env bash",
      'for a in "$@"; do last="$a"; done',
      'printf "%s\\n" "${last:-}" >> "$STUB_REC/gzip-calls"',
      `exec ${JSON.stringify(realGzip)} "$@"`,
      "",
    ].join("\n");
    writeFileSync(join(binDir, "gzip"), shim, { mode: 0o755 });
    chmodSync(join(binDir, "gzip"), 0o755);
  }
  if (opts.dfStub) {
    writeFileSync(join(binDir, "df"), opts.dfStub, { mode: 0o755 });
    chmodSync(join(binDir, "df"), 0o755);
  }
  // DEFAULT TO A RUNTIME THAT DOES NOT EXIST. Every pre-W1-T483 test predates the restart-budget
  // probe and must keep asserting exactly what it asserted; pointing the probe at a missing binary
  // gives them the absent-fields shape rather than whatever this machine's real docker happens to
  // answer, so no existing expectation depends on the host.
  const dockerPath = join(binDir, "rt-stub");
  if (opts.dockerStub) {
    const record = 'printf "%s\\t" "$@" >> "$STUB_REC/docker-calls"; printf "\\n" >> "$STUB_REC/docker-calls"';
    writeFileSync(dockerPath, `#!/usr/bin/env bash\n${record}\n${opts.dockerStub}`, { mode: 0o755 });
    chmodSync(dockerPath, 0o755);
  }

  const r = spawnSync("bash", [scriptPath], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      HOME: join(dir, "home"),
      RMD_ROOT: root,
      STUB_REC: rec,
      STUB_INSTALL: dir,
      RMD_HEARTBEAT_DOCKER: opts.dockerStub ? dockerPath : join(binDir, "no-such-runtime"),
      ...(opts.env ?? {}),
    },
  });

  const read = (f: string): string => {
    try {
      return readFileSync(join(rec, f), "utf8");
    } catch {
      return "";
    }
  };
  const calls = read("calls")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [bin, ...argv] = l.split("\t");
      return { bin, argv };
    });
  const beat: Beat = {
    status: r.status ?? -1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    calls,
    duCalls: du.calls(),
    published: read("payload"),
    treeInput: read("treeinput"),
    gzipCalls: read("gzip-calls").split("\n").filter(Boolean),
    dockerCalls: read("docker-calls").split("\n").filter(Boolean).map((line) => line.replace(/\t$/, "").split("\t")),
  };
  rmSync(dir, { recursive: true, force: true });
  rmSync(rec, { recursive: true, force: true });
  return beat;
}

/** Docker answers only the container list and Mounts projections, never full inspect. */
export function mountTableStub(mounts: Record<string, ReadonlyArray<readonly [source: string, destination: string]>>): string {
  const quote = (arg: string) => "'" + arg.replaceAll("'", "'\"'\"'") + "'";
  const ps = Object.keys(mounts).map((name, i) => quote(`id-${i} ${name}`)).join(" ");
  const tables = Object.entries(mounts).map(([name, rows]) =>
    `${quote(name)}) printf '%s\\n' ${rows.map((row) => quote(row.join("\t"))).join(" ")} ;;`);
  return `
case "$1" in
  ps) printf '%s\\n' ${ps} ;;
  inspect)
    [ "$#" = 4 ] && [ "$3" = --format ] &&
      [ "$4" = '{{range .Mounts}}{{printf "%s\\t%s\\n" .Source .Destination}}{{end}}' ] || exit 1
    case "$2" in
      ${tables.join("\n      ")}
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`;
}

export function mountedGcFixture(scope: FixtureScope) {
  const tree = gitRepo({ scope, kind: "heartbeat-gc-tree" });
  const { dir: root } = ownedFixtureDir(scope, "heartbeat-gc-root");
  const repos = join(root, "managed repos");
  mkdirSync(repos);
  const registry = join(root, "registry.yaml");
  writeFileSync(registry, `instances:
  core:
    container_name: remudero-daemon
    state_dir: ${root}
`);
  const mounts = {
    "remudero-daemon": [
      [tree.dir, "/home/node/Remudero/remudero"],
      [repos, "/home/node/Remudero/repos"],
    ],
  } satisfies Parameters<typeof mountTableStub>[0];
  const opts: BeatOpts = {
    dockerStub: mountTableStub(mounts),
    stateRoot: root,
    prevBeat: false,
    env: { RMD_INSTANCE_REGISTRY: registry },
  };
  return { tree, repos, root, opts, mounts };
}
