// W1-T16732: the recycle's runtime contract checks every mount the launch selected. A fixed
// MAX_EXPECTATIONS=16 made every recycle since 2026-12-06 abort after_start with the usage verdict
// {"status":"invalid","container":"","checked":0,"drift":[]} once core PRs 21822 and 21888 grew the
// scratch plan past it. The expectation list below is built the way deploy/recycle-container.sh builds
// it: its unconditional and optional mounts, plus one per line of scratch_plan's own SCRATCH_BINDS.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CONTRACT = join(REPO_ROOT, "deploy", "container-runtime-contract.sh");
const SCRATCH_LIB = join(REPO_ROOT, "deploy", "scratch-mounts.sh");
const BASH_BIN = ["/opt/homebrew/opt/bash/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash"]
  .find((candidate) => existsSync(candidate)) ?? "bash";

type Mode = "rw" | "ro";
interface Expectation { source: string; destination: string; mode: Mode }
interface Verdict { status?: string; container?: string; checked?: number; drift?: { destination: string; reason: string }[]; reason?: string }

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16732-${label}-`));
}

/** scratch_plan's SCRATCH_BINDS for a daemon launch with the scratch plan and the hot checkouts on. */
function scratchBinds(stateDir: string): Expectation[] {
  const scratch = tempDir("scratch");
  const mounts = join(scratch, "mounts");
  writeFileSync(mounts, `scratchdev ${scratch} ext4 rw 0 0\n`);
  const run = spawnSync(BASH_BIN, ["-eu", "-c", '. "$1"\nscratch_plan "$2" remudero-daemon\nprintf "%s\\n" "$SCRATCH_BINDS"',
    "w1-t16732", SCRATCH_LIB, stateDir], {
    encoding: "utf8",
    env: {
      ...process.env,
      RMD_SCRATCH: "on",
      RMD_SCRATCH_ROOT: scratch,
      RMD_SCRATCH_MOUNTS_FILE: mounts,
      RMD_SCRATCH_CHECKOUTS: "on",
    },
  });
  assert.equal(run.status, 0, `scratch_plan failed: ${run.stderr}`);
  const binds = run.stdout.split("\n").filter((line) => line.includes("\t")).map((line) => {
    const [source, destination] = line.split("\t");
    return { source, destination, mode: "rw" as const };
  });
  // Positive control: the plan is on, so its binds are the production list, not an empty one.
  assert.ok(binds.length >= 10, `expected the scratch plan's binds, got ${binds.length}: ${run.stdout}`);
  return binds;
}

/** The list recycle-container.sh passes with every optional mount selected (its section 7.5 expectations). */
function launchExpectations(): Expectation[] {
  const stateDir = join(tempDir("state"), "rmd-state2");
  mkdirSync(stateDir, { recursive: true });
  const home = tempDir("home");
  return [
    { source: stateDir, destination: "/home/node/Remudero", mode: "rw" },
    { source: join(home, ".claude"), destination: "/home/node/.claude", mode: "rw" },
    { source: join(home, ".codex"), destination: "/home/node/.codex", mode: "rw" },
    { source: join(home, ".config", "remudero"), destination: "/home/node/.config/remudero", mode: "rw" },
    { source: join(home, "claude-account.json"), destination: "/home/node/.rmd-claude-account.json", mode: "ro" },
    { source: join(home, "selected-registry.yaml"), destination: "/home/node/.config/remudero/selected-registry.yaml", mode: "ro" },
    { source: join(home, "app-key.pem"), destination: "/home/node/.config/remudero/app-key.pem", mode: "ro" },
    { source: join(stateDir, "codex-sessions"), destination: "/home/node/.codex/sessions", mode: "rw" },
    ...scratchBinds(stateDir),
  ];
}

/** Runs the contract against a stub docker that reports `mounts` (the container's real inspect shape). */
function runContract(args: string[], mounts: Expectation[]): { status: number | null; verdict: Verdict } {
  const bin = tempDir("bin");
  const mountsFile = join(bin, "mounts");
  writeFileSync(mountsFile, mounts.map((m) => `${m.source}\t${m.destination}\t${m.mode === "rw"}\n`).join(""));
  writeFileSync(join(bin, "docker"), [
    "#!/usr/bin/env bash",
    'if [ "$1" = "inspect" ] && [ "$2" = "--format" ]; then cat "$STUB_MOUNTS_FILE"; exit 0; fi',
    "exit 1",
    "",
  ].join("\n"));
  chmodSync(join(bin, "docker"), 0o755);
  const run = spawnSync(BASH_BIN, [CONTRACT, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, STUB_MOUNTS_FILE: mountsFile },
  });
  return { status: run.status, verdict: JSON.parse(run.stdout.trim()) as Verdict };
}

function expectArgs(expectations: Expectation[]): string[] {
  return ["--container", "remudero-daemon", ...expectations.flatMap((e) => ["--expect", e.source, e.destination, e.mode])];
}

test("W1-T16732 criterion 1: the expectation list the recycle builds with every mount selected is checked in full", () => {
  const expectations = launchExpectations();
  assert.ok(expectations.length > 16, `the production list must exceed the old cap; it has ${expectations.length}`);
  const { status, verdict } = runContract(expectArgs(expectations), expectations);
  assert.deepEqual(verdict, { status: "healthy", container: "remudero-daemon", checked: expectations.length, drift: [] });
  assert.equal(status, 0);
});

test("W1-T16732 criterion 2: past sixteen expectations a missing mount and a mode mismatch are each drift", () => {
  const expectations = launchExpectations();
  assert.ok(expectations.length > 16);
  const missing = expectations[expectations.length - 1];
  const flipped = expectations[expectations.length - 2];
  const reported = expectations
    .filter((e) => e !== missing)
    .map((e) => (e === flipped ? { ...e, mode: (e.mode === "rw" ? "ro" : "rw") as Mode } : e));
  const { status, verdict } = runContract(expectArgs(expectations), reported);
  assert.equal(status, 1);
  assert.equal(verdict.status, "drift");
  assert.equal(verdict.checked, expectations.length);
  assert.deepEqual(verdict.drift, [
    { destination: flipped.destination, reason: flipped.mode === "rw" ? "read_only" : "read_write" },
    { destination: missing.destination, reason: "missing" },
  ]);
});

test("W1-T16732 criterion 3: an invalid invocation exits 64 and its verdict names the rule it broke", () => {
  const one = ["--expect", "/srv/state", "/home/node/Remudero", "rw"];
  const cases: [string, string[]][] = [
    ["missing-container", one],
    ["unknown-argument", ["--container", "remudero-daemon", "--bogus", ...one]],
    ["bad-mode", ["--container", "remudero-daemon", "--expect", "/srv/state", "/home/node/Remudero", "rx"]],
    ["unsafe-argument", ["--container", "remudero-daemon", "--expect", "/srv/state\u0007", "/home/node/Remudero", "rw"]],
    ["no-expectation", ["--container", "remudero-daemon"]],
  ];
  for (const [rule, args] of cases) {
    const { status, verdict } = runContract(args, []);
    assert.equal(status, 64, rule);
    assert.deepEqual(verdict, { status: "invalid", container: "", checked: 0, drift: [], reason: rule }, rule);
  }
});
