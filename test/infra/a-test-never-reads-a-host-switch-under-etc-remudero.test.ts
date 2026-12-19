/**
 * W1-T14646 — A TEST THAT RUNS A DEPLOY SCRIPT WITH ITS OWN ENV NEVER READS A HOST SWITCH UNDER /etc/remudero.
 *
 * Each `${RMD_<NAME>:-/etc/remudero/<file>}` default in deploy/*.sh is a host switch: unset, the script
 * reads the HOST's file. test/setup/no-live-remote.ts points every one at a dead path in the test
 * process env, but a test that builds a child env by hand (an object literal that does not spread
 * process.env) drops that, and its result then depends on which host runs it. This census reads the
 * defaults from the scripts and the hand-built envs from test/, as plain text in the style of
 * test/deploy-scripts-use-mktemp.test.ts, and names each offender by file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { DEAD_SCRATCH_SWITCH, HOST_SWITCH_SEAMS, deadHostSwitchEnv, installNoLiveRemote } from "#test/setup/no-live-remote.js";

const HOST_DEFAULT = /\$\{(RMD_[A-Z0-9_]+):-\/etc\/remudero\/[^}]*\}/g;

/**
 * Test files that hand-build such an env and lie outside this task's declared files, so this task
 * cannot fix them. Exact: each one must still offend (a fixed file is dropped from here), and a file
 * not named here that offends fails the census.
 */
const OUTSIDE_THIS_TASK: Readonly<Record<string, string>> = {
  "test/deploy/the-serve-launch-carries-the-hook-listener-port.test.ts":
    "pins RMD_SERVE_BLUE_GREEN and RMD_SCRATCH off but names no switch seam",
  "test/routing/the-console-claude-login-reaches-the-fleet-store.test.ts":
    "serve-container.sh reads /etc/remudero/serve-blue-green.on under this env",
  "test/selected-registry-shell-consumers.test.ts":
    "PATH-only envs for a missing-tool refusal and a gh probe, in a file that runs serve-container.sh",
  "test/serves-key-mount-is-a-snapshot-of-a-sibling-container.test.ts":
    "serve-container.sh reads /etc/remudero/serve-blue-green.on and scratch-mounts.on under this env",
  "test/the-hot-checkouts-live-on-scratch.test.ts":
    "an overlay env carrying PATH, later spread over process.env",
};

/** Every deploy script that declares a host default, with the seams it reads: its own, plus those of
 *  each such script it names on a non-comment line (serve-container.sh sources scratch-mounts.sh). */
function hostSwitchScripts(root: string): Map<string, Set<string>> {
  const deploy = join(root, "deploy");
  const texts = new Map(readdirSync(deploy).filter((f) => f.endsWith(".sh"))
    .map((f) => [f, readFileSync(join(deploy, f), "utf8")] as const));
  const own = new Map<string, Set<string>>();
  for (const [file, text] of texts) {
    const seams = new Set([...text.matchAll(HOST_DEFAULT)].map((m) => m[1]!));
    if (seams.size > 0) own.set(file, seams);
  }
  const reads = new Map<string, Set<string>>();
  for (const file of own.keys()) {
    const seen = new Set([file]);
    const queue = [file];
    while (queue.length > 0) {
      const code = texts.get(queue.shift()!)!.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
      for (const other of own.keys()) {
        if (!seen.has(other) && code.includes(`/${other}`)) {
          seen.add(other);
          queue.push(other);
        }
      }
    }
    reads.set(file, new Set([...seen].flatMap((s) => [...own.get(s)!])));
  }
  return reads;
}

/** Each `<script>: <seam>` default in deploy/*.sh that HOST_SWITCH_SEAMS does not list. */
function unlistedSeams(root: string, listed: readonly string[]): string[] {
  const out: string[] = [];
  const deploy = join(root, "deploy");
  for (const file of readdirSync(deploy).filter((f) => f.endsWith(".sh")).sort()) {
    for (const m of readFileSync(join(deploy, file), "utf8").matchAll(HOST_DEFAULT)) {
      const line = `deploy/${file}: ${m[1]} is missing from HOST_SWITCH_SEAMS`;
      if (!listed.includes(m[1]!) && !out.includes(line)) out.push(line);
    }
  }
  return out;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((l) => !/^\s*\/\//.test(l))
    .map((l) => l.replace(/\s\/\/\s.*$/, "")).join("\n");
}

/** The bodies of the object literals a file binds to an `env` (`env: {`, `env = {`, `env: T = {`). */
function envLiterals(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\benv\s*(?::\s*[\w.]+\s*)?[:=]\s*\{/g)) {
    let i = m.index + m[0].length;
    let depth = 1;
    const start = i;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") depth--;
    }
    out.push(text.slice(start, i - 1));
  }
  return out;
}

/** A replacement env: it names PATH, does not spread process.env, and is not built on another env. */
function handBuilt(body: string): boolean {
  return /(?:^|[\s,{])PATH\s*:/.test(body) && !/\.\.\.[\w.]*\(?\s*process\.env\b(?!\.)/.test(body) && !/^\s*\.\.\./.test(body);
}

/** One line per test file that runs or copies a host-switch script with a hand-built env that neither
 *  spreads deadHostSwitchEnv() nor sets every seam the script reads. */
function handBuiltEnvOffenders(root: string, scripts: Map<string, Set<string>> = hostSwitchScripts(root)): string[] {
  const out: string[] = [];
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === "node_modules" || e.name === "fixtures" ? [] : walk(join(dir, e.name)))
      : /\.[cm]?[jt]s$/.test(e.name) ? [join(dir, e.name)] : []);
  const self = join(root, "test", "infra", "a-test-never-reads-a-host-switch-under-etc-remudero.test.ts");
  for (const path of walk(join(root, "test")).sort()) {
    // This census builds offending envs on purpose, to show what it refuses.
    if (path === self) continue;
    const raw = readFileSync(path, "utf8");
    if (![...scripts.keys()].some((s) => raw.includes(s))) continue;
    const text = stripComments(raw);
    const named = [...scripts.keys()].filter((s) => new RegExp(`["'\`](?:[^"'\`\\n]*/)?${s.replace(/\./g, "\\.")}["'\`]`).test(text));
    if (named.length === 0) continue;
    const seams = [...new Set(named.flatMap((s) => [...scripts.get(s)!]))].sort();
    const missing = new Set<string>();
    for (const body of envLiterals(text).filter(handBuilt)) {
      if (body.includes("...deadHostSwitchEnv()")) continue;
      for (const seam of seams) if (!new RegExp(`(?:^|[\\s,{])${seam}\\s*:`).test(body)) missing.add(seam);
    }
    if (missing.size > 0) {
      out.push(`${relative(root, path)}: runs ${named.join(", ")} with an env it builds by hand that leaves ` +
        `${[...missing].join(", ")} at its /etc/remudero default — spread deadHostSwitchEnv() first`);
    }
  }
  return out;
}

const fileOf = (line: string) => line.slice(0, line.indexOf(": "));

test("W1-T14646 criterion 1: HOST_SWITCH_SEAMS lists every /etc/remudero default and the setup points each at a dead path", (t) => {
  const derived = [...new Set([...hostSwitchScripts(REPO_ROOT).values()].flatMap((s) => [...s]))].sort();
  assert.deepEqual([...HOST_SWITCH_SEAMS].sort(), derived);
  assert.deepEqual(derived, ["RMD_CLOUDFLARED_TOKEN_FILE", "RMD_SCRATCH_CHECKOUTS_SWITCH", "RMD_SCRATCH_SWITCH", "RMD_SERVE_BLUE_GREEN_SWITCH"]);

  const dead = deadHostSwitchEnv();
  assert.deepEqual(Object.keys(dead).sort(), derived);
  assert.equal(dead.RMD_SCRATCH_SWITCH, DEAD_SCRATCH_SWITCH, "the W1-T5631 dead scratch switch is kept");
  for (const seam of HOST_SWITCH_SEAMS) {
    assert.match(dead[seam], /^\/nonexistent\/W1-T(?:14646|5631)-.*blocked-by-the-test-suite$/, seam);
    assert.equal(existsSync(dead[seam]), false, seam);
    assert.equal(process.env[seam], dead[seam], `the shared setup must install ${seam}`);
  }

  // The main thread overwrites a host value; a worker fills only what its env lacks.
  const main: NodeJS.ProcessEnv = { NODE_TEST_CONTEXT: "child-v8", PATH: "/usr/bin", HOME: tmpdir(),
    RMD_SERVE_BLUE_GREEN_SWITCH: "/etc/remudero/serve-blue-green.on" };
  const installed = installNoLiveRemote(main, true, []);
  t.after(() => {
    if (installed.ghConfigDir !== undefined) rmSync(installed.ghConfigDir, { recursive: true, force: true });
  });
  for (const seam of HOST_SWITCH_SEAMS) assert.equal(main[seam], dead[seam], seam);
  const worker: NodeJS.ProcessEnv = { NODE_TEST_CONTEXT: "child-v8", PATH: "/usr/bin", RMD_CLOUDFLARED_TOKEN_FILE: "/parent/token" };
  assert.deepEqual(installNoLiveRemote(worker, false, []), {});
  assert.equal(worker.RMD_CLOUDFLARED_TOKEN_FILE, "/parent/token");
  for (const seam of HOST_SWITCH_SEAMS.filter((s) => s !== "RMD_CLOUDFLARED_TOKEN_FILE")) assert.equal(worker[seam], dead[seam], seam);
});

test("W1-T14646 criterion 2: the census names an unlisted default, and refuses a hand-built env until it spreads deadHostSwitchEnv()", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}host-switch-census-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "deploy"));
  mkdirSync(join(root, "test", "deploy"), { recursive: true });
  writeFileSync(join(root, "deploy", "scratch-mounts.sh"), [
    '[ -e "${RMD_SCRATCH_SWITCH:-/etc/remudero/scratch-mounts.on}" ]',
    '[ -e "${RMD_NEW_HOST_SWITCH:-/etc/remudero/new.on}" ]',
  ].join("\n"));
  writeFileSync(join(root, "deploy", "plain.sh"), 'X="${RMD_NOT_A_HOST_PATH:-/var/lib/x}"\n');
  assert.deepEqual(unlistedSeams(root, HOST_SWITCH_SEAMS), ["deploy/scratch-mounts.sh: RMD_NEW_HOST_SWITCH is missing from HOST_SWITCH_SEAMS"]);
  assert.deepEqual(unlistedSeams(root, [...HOST_SWITCH_SEAMS, "RMD_NEW_HOST_SWITCH"]), []);

  const fixture = join(root, "test", "deploy", "a-fixture.test.ts");
  const write = (envBody: string) => writeFileSync(fixture, [
    'const LIB = join(REPO_ROOT, "deploy", "scratch-mounts.sh");',
    `spawnSync("bash", [LIB], { env: { ${envBody} } });`,
  ].join("\n"));
  write('PATH: process.env.PATH, RMD_SCRATCH: "on"');
  assert.deepEqual(handBuiltEnvOffenders(root), [
    "test/deploy/a-fixture.test.ts: runs scratch-mounts.sh with an env it builds by hand that leaves " +
      "RMD_NEW_HOST_SWITCH, RMD_SCRATCH_SWITCH at its /etc/remudero default — spread deadHostSwitchEnv() first",
  ]);
  for (const passing of [
    '...deadHostSwitchEnv(), PATH: process.env.PATH, RMD_SCRATCH: "on"',
    '...process.env, RMD_SCRATCH: "on"',
    'PATH: process.env.PATH, RMD_SCRATCH_SWITCH: "/f", RMD_NEW_HOST_SWITCH: "/f"',
  ]) {
    write(passing);
    assert.deepEqual(handBuiltEnvOffenders(root), [], passing);
  }
  // A file that only mentions the script in a comment is not one that runs it.
  writeFileSync(fixture, '// see deploy/scratch-mounts.sh\nspawnSync("bash", ["x"], { env: { PATH: "/bin" } });\n');
  assert.deepEqual(handBuiltEnvOffenders(root), []);

  // The real tree: every default is listed, and no test file outside OUTSIDE_THIS_TASK offends.
  assert.deepEqual(unlistedSeams(REPO_ROOT, HOST_SWITCH_SEAMS), []);
  const offenders = handBuiltEnvOffenders(REPO_ROOT);
  assert.deepEqual(offenders.filter((l) => !Object.hasOwn(OUTSIDE_THIS_TASK, fileOf(l))), []);
  assert.deepEqual(offenders.map(fileOf), Object.keys(OUTSIDE_THIS_TASK).sort(),
    "a file named in OUTSIDE_THIS_TASK no longer offends: drop it from the list");
});

/** A host like the serve mount-plan test's fixture, with the REAL serve-container.sh, a fake docker
 *  whose remudero-serve is running, and a fixture blue-green switch file. */
function serveHost(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}host-switch-serve-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, "mnt", "scratch");
  for (const dir of ["bin", "state/state", "serve-repo", scratch]) mkdirSync(dir.startsWith("/") ? dir : join(root, dir), { recursive: true });
  writeFileSync(join(root, "bin", "docker"), [
    "#!/usr/bin/env bash",
    'case "$*" in inspect*State.Running*) echo true ;; inspect*rmd.serve.color*) echo "<no value>" ;; esac',
    "exit 0",
  ].join("\n"));
  writeFileSync(join(root, "bin", "az"), "#!/bin/sh\nexit 0\n");
  for (const bin of ["docker", "az"]) chmodSync(join(root, "bin", bin), 0o755);
  writeFileSync(join(root, "mounts"), `/dev/nvme1n1 ${scratch} ext4 rw,noatime 0 0\n`);
  const switchFile = join(root, "serve-blue-green.on");
  writeFileSync(switchFile, "");
  // origin/main's hand-built fixture env in test/serve-is-replaced-when-its-scratch-mount-plan-drifts.test.ts,
  // plus what the launcher needs to print its plan.
  const mainEnv: NodeJS.ProcessEnv = {
    PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
    NODE_V8_COVERAGE: "",
    RMD_SCRATCH: "on",
    RMD_SCRATCH_ROOT: scratch,
    RMD_SCRATCH_MOUNTS_FILE: join(root, "mounts"),
    HOME: root, GH_TOKEN: "fixture-token", RMD_STATE_DIR: join(root, "state"), RMD_SERVE_REPO_DIR: join(root, "serve-repo"),
    RMD_SERVE_DOCKERENV_PATH: join(root, "no-dockerenv"), RMD_CLAUDE_JSON_PATH: join(root, "absent.json"),
    RMD_GITHUB_WEBHOOK_SECRET_PATH: "", REGISTRY: "test-registry", IMAGE: "remudero", TAG: "sha-test",
  };
  const plan = (env: NodeJS.ProcessEnv): { tmp: string; trace: string } => {
    const r = spawnSync("bash", ["-x", join(REPO_ROOT, "deploy", "serve-container.sh"), "--replace", "--dry-run"],
      { cwd: REPO_ROOT, encoding: "utf8", env, timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr.split("\n").slice(-20).join("\n"));
    const tmp = /(\S+):\/tmp(?:\s|$)/m.exec(r.stdout)?.[1];
    assert.ok(tmp, `the dry run printed no /tmp bind:\n${r.stdout}`);
    return { tmp: relative(scratch, tmp), trace: r.stderr };
  };
  return { switchFile, mainEnv, plan };
}

test("W1-T14646 criterion 3: a fixture host switch turns the serve plan's /tmp green, and the dead switch env never reads the host's", (t) => {
  const host = serveHost(t);
  const blue = "rmd/state/containers/remudero-serve/tmp";
  const green = "rmd/state/containers/remudero-serve-green/tmp";

  // A fixture host switch: the launch plans the green container's /tmp, not the bind the
  // mount-plan test expects. The switch decides the plan.
  assert.equal(host.plan({ ...host.mainEnv, RMD_SERVE_BLUE_GREEN_SWITCH: host.switchFile }).tmp, green);

  // origin/main's env names no seam, so the launcher tests the HOST's default path: its plan is
  // whatever /etc/remudero/serve-blue-green.on says on the machine running the suite.
  const onMain = host.plan(host.mainEnv);
  assert.match(onMain.trace, /-e \/etc\/remudero\/serve-blue-green\.on\b/);

  // With deadHostSwitchEnv() spread first, the plan is the blue /tmp the mount-plan test expects,
  // and no path under /etc/remudero is consulted, so the host's file cannot change it.
  const contained = host.plan({ ...deadHostSwitchEnv(), ...host.mainEnv });
  assert.equal(contained.tmp, blue);
  assert.doesNotMatch(contained.trace, /\/etc\/remudero/);
  assert.match(contained.trace, /-e \/nonexistent\/W1-T14646-host-serve-blue-green-switch-blocked-by-the-test-suite/);
});

test("W1-T14646 criterion 4: no deploy script changes, and a test's own seam value wins over the dead switch env", () => {
  // The scripts still default to the host path: only how tests reach the seams changed.
  const scripts = hostSwitchScripts(REPO_ROOT);
  assert.deepEqual([...scripts.keys()].sort(), ["edge-heal.sh", "scratch-mounts.sh", "serve-container.sh"]);
  assert.match(readFileSync(join(REPO_ROOT, "deploy", "scratch-mounts.sh"), "utf8"), /\$\{RMD_SCRATCH_SWITCH:-\/etc\/remudero\/scratch-mounts\.on\}/);

  // Spread first, own key after: a scratch-path test's own switch file is the one the script reads.
  const own = "/fixture/scratch-mounts.on";
  const env = { ...deadHostSwitchEnv(), RMD_SCRATCH_SWITCH: own };
  assert.equal(env.RMD_SCRATCH_SWITCH, own);
  const r = spawnSync("bash", ["-c", '. "$1"; printf %s "${RMD_SCRATCH_SWITCH}"', "probe", join(REPO_ROOT, "deploy", "scratch-mounts.sh")],
    { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  assert.equal(r.stdout, own);
  // The listed fixtures that pass their own value keep it after the spread.
  for (const [file, key] of [
    ["test/a-test-process-never-plans-a-bind-under-the-real-scratch-root.test.ts", "RMD_SCRATCH_SWITCH: switchFile"],
    ["test/a-test-process-never-reads-the-hosts-scratch-switch.test.ts", "RMD_SCRATCH_SWITCH: host.switchFile"],
  ] as const) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    const spread = text.indexOf("...deadHostSwitchEnv(),");
    assert.ok(spread >= 0 && text.indexOf(key, spread) > spread, `${file} spreads the dead env before its own ${key}`);
  }
});
