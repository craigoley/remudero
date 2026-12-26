/**
 * W1-T17681 — `rmd next-task-id` claims an id by pushing an orphan commit over the EMPTY TREE to
 * refs/rmd-id/W1-T<n>, one push per probed id. hooks/pre-push skipped its content gates only for
 * deletions (W1-T8000) and dispatch claims, so every reservation probe ran all of them over a tree
 * that holds nothing to judge. A reservation-only push is now a NAMED skip; any other line, or a
 * reservation commit that carries content, keeps every gate.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HOOK = join(REPO_ROOT, "hooks", "pre-push");
const ZERO = "0".repeat(40);

/** Every content gate the hook runs, by script name. */
const GATES = [
  "rule15-precheck.mjs",
  "rule25-precheck.mjs",
  "ci-control-plane-precheck.mjs",
  "test-tier-manifest.mjs",
  "head-identity-gate.mjs",
  "worker-branch-shape.mjs",
  "proof-resolve-precheck.mjs",
];

const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

/** A checkout running the hook as its own, whose every gate records its name and REFUSES. */
function fixture(): { dir: string; log: string; env: NodeJS.ProcessEnv; git: (...args: string[]) => string } {
  const dir = gitRepo({ kind: "reservation-push", seedCommit: false }).dir;
  const git = (...args: string[]) => execFileSync("git", [...IDENTITY, ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("commit", "-q", "--allow-empty", "-m", "seed");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "tsconfig.json"), "{}\n");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  for (const gate of GATES) {
    writeFileSync(
      join(dir, "scripts", gate),
      `import { appendFileSync } from "node:fs";
appendFileSync(process.env.GATE_LOG, process.argv[1].split("/").pop() + "\\n");
process.exit(1);
`,
    );
  }
  mkdirSync(join(dir, "hooks"), { recursive: true });
  copyFileSync(HOOK, join(dir, "hooks", "pre-push"));
  const log = join(dir, "gate.log");
  return { dir, log, git, env: { PATH: process.env.PATH ?? "", HOME: dir, RMD_PREPUSH_GATES: "1", GATE_LOG: log } };
}

/** The reserver's anchor: an orphan commit over the empty tree, as commitReservationAnchorSteps writes it. */
function emptyTreeAnchor(git: (...args: string[]) => string, note: string): string {
  return git("commit-tree", git("hash-object", "-t", "tree", "/dev/null"), "-m", `rmd-id anchor ${note}`);
}

/** An orphan commit over a tree holding one source file. */
function contentCommit(dir: string, git: (...args: string[]) => string): string {
  writeFileSync(join(dir, "payload.ts"), "export const x = 1;\n");
  git("add", "payload.ts");
  const tree = git("write-tree");
  git("rm", "-q", "--cached", "payload.ts");
  return git("commit-tree", tree, "-m", "not an anchor");
}

function hook(f: ReturnType<typeof fixture>, stdin: string): { status: number; stderr: string; ran: string[] } {
  const res = spawnSync("sh", [join(f.dir, "hooks", "pre-push")], { cwd: f.dir, encoding: "utf8", input: stdin, env: f.env });
  assert.equal(res.error, undefined, `the hook failed to launch: ${String(res.error)}`);
  return { status: res.status ?? -1, stderr: res.stderr ?? "", ran: ranGates(f.log) };
}

function ranGates(log: string): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
}

test("W1-T17681 a reservation-only push runs no content gate and names the skip", () => {
  const f = fixture();
  const remote = gitRepo({ kind: "reservation-remote", bare: true }).dir;
  f.git("config", "core.hooksPath", "hooks");
  const anchor = emptyTreeAnchor(f.git, "one");

  // The real path: git itself hands the hook its stdin, exactly as `rmd next-task-id` pushes.
  const res = spawnSync("git", ["push", remote, `${anchor}:refs/rmd-id/W1-T17681`], { cwd: f.dir, encoding: "utf8", env: f.env });
  assert.equal(res.error, undefined);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(ranGates(f.log), [], "no content gate may run for an empty-tree reservation");
  assert.match(res.stderr, /pre-push: reservation-only push of refs\/rmd-id\/W1-T17681 .*every content check skipped \(a named skip, NOT a pass\)/);
  assert.equal(
    execFileSync("git", ["--git-dir", remote, "rev-parse", "refs/rmd-id/W1-T17681"], { encoding: "utf8" }).trim(),
    anchor,
    "positive control: git really published the anchor",
  );

  // Two reservations in one push, beside a deletion, are still metadata only.
  const second = emptyTreeAnchor(f.git, "two");
  const several = hook(
    f,
    `${anchor} ${anchor} refs/rmd-id/W1-T17682 ${ZERO}\n${second} ${second} refs/rmd-id/W1-T17683 ${ZERO}\n(delete) ${ZERO} refs/heads/old ${"1".repeat(40)}\n`,
  );
  assert.equal(several.status, 0, several.stderr);
  assert.deepEqual(several.ran, []);
  assert.match(several.stderr, /reservation-only push of refs\/rmd-id\/W1-T17682 refs\/rmd-id\/W1-T17683/);
  assert.doesNotMatch(several.stderr, /deletion-only|dispatch-claim-only/);
});

test("W1-T17681 a reservation line with source content or beside a branch still runs every gate", () => {
  const f = fixture();
  const anchor = emptyTreeAnchor(f.git, "guard");
  const content = contentCommit(f.dir, f.git);
  const cases: Record<string, string> = {
    "a reservation ref carrying a non-empty tree": `${content} ${content} refs/rmd-id/W1-T17681 ${ZERO}\n`,
    "a reservation beside a branch": `${anchor} ${anchor} refs/rmd-id/W1-T17681 ${ZERO}\nrefs/heads/work ${content} refs/heads/run-W1-T17681-1 ${ZERO}\n`,
    "a reservation beside a dispatch claim": `${anchor} ${anchor} refs/rmd-id/W1-T17681 ${ZERO}\nHEAD ${anchor} refs/rmd-dispatch/W1-T17681 ${ZERO}\n`,
    "an object this clone does not hold": `${"2".repeat(40)} ${"2".repeat(40)} refs/rmd-id/W1-T17681 ${ZERO}\n`,
    "a non-numeric id": `${anchor} ${anchor} refs/rmd-id/W1-T17681B ${ZERO}\n`,
    "another prefix": `${anchor} ${anchor} refs/rmd-id/CONSOLE-T5 ${ZERO}\n`,
    "a similar branch name": `${anchor} ${anchor} refs/heads/rmd-id/W1-T17681 ${ZERO}\n`,
    "a malformed remote sha": `${anchor} ${anchor} refs/rmd-id/W1-T17681 bad\n`,
    "an unparseable extra line": `${anchor} ${anchor} refs/rmd-id/W1-T17681 ${ZERO}\nnot-a-ref-update\n`,
    "an empty stdin": "",
  };
  for (const [name, stdin] of Object.entries(cases)) {
    rmLog(f.log);
    const r = hook(f, stdin);
    for (const gate of GATES) assert.ok(r.ran.includes(gate), `${name}: ${gate} must still run (ran: ${r.ran.join(", ")})`);
    assert.equal(r.status, 1, `${name}: the refusing gates still refuse`);
    assert.doesNotMatch(r.stderr, /reservation-only/, name);
  }
  // A real push of a content commit to a reservation ref is refused by the gates, never skipped.
  rmLog(f.log);
  const remote = gitRepo({ kind: "reservation-remote-guard", bare: true }).dir;
  f.git("config", "core.hooksPath", "hooks");
  const res = spawnSync("git", ["push", remote, `${content}:refs/rmd-id/W1-T17681`], { cwd: f.dir, encoding: "utf8", env: f.env });
  assert.notEqual(res.status, 0, "a reservation ref carrying source is gated");
  for (const gate of GATES) assert.ok(ranGates(f.log).includes(gate), `real push: ${gate} must run`);
});

function rmLog(log: string): void {
  if (existsSync(log)) writeFileSync(log, "");
}
