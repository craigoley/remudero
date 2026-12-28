/**
 * W1-T14646 — A TEST THAT RUNS A DEPLOY SCRIPT WITH ITS OWN ENV NEVER READS A HOST SWITCH UNDER /etc/remudero.
 *
 * deploy/*.sh reads host files through `${RMD_<NAME>:-/etc/remudero/<file>}` seams. W1-T5631 pointed
 * one of them, RMD_SCRATCH_SWITCH, at a dead path in test/setup/no-live-remote.ts, but that only reaches a
 * child that spreads process.env. A fixture that builds its child's env by hand drops the pin and
 * NODE_TEST_CONTEXT with it, so the script read the host's real switch: on a host holding
 * /etc/remudero/serve-blue-green.on a serve launch planned the green container's /tmp, while hosted CI
 * (no such file) stayed green. The shared setup now exports every seam ({@link HOST_SWITCH_SEAMS}) and
 * {@link deadHostSwitchEnv}, and this census holds both halves:
 *  - every `${RMD_<NAME>:-/etc/remudero/...}` default in deploy/*.sh is in HOST_SWITCH_SEAMS;
 *  - a test file that names a script reading a seam, and hands it an env built by hand, spreads
 *    deadHostSwitchEnv() or sets every seam that script reads.
 *
 * WHAT "BUILT BY HAND" MEANS HERE: an object literal, at an `env` key or bound to an `...env` name, that
 * passes the caller's PATH through as `PATH: process.env.PATH` and does not spread process.env. Passing
 * PATH through is what an env that REPLACES the process env has to do; an override fragment merged into
 * process.env later has no reason to.
 * A literal that prepends a stub dir to PATH on one line or across lines is also read as hand-built
 * when it does not spread process.env.
 *
 * A script reads the seams it holds and those of every seam-holding script it names outside a comment
 * (serve-container.sh sources scratch-mounts.sh; edge-heal.sh runs serve-container.sh).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { DEAD_SCRATCH_SWITCH, HOST_SWITCH_SEAMS, deadHostSwitchEnv, installNoLiveRemote } from "#test/setup/no-live-remote.js";

/** One shell host-path default with its repo-relative script and override seam. */
export interface HostSwitchDefault {
  script: string;
  seam: string;
  hostPath: string;
}

type DeployScript = { path: string; text: string };

const HOST_DEFAULT = /\$\{(RMD_[A-Z0-9_]+):-(\/etc\/remudero\/[^}]*)\}/g;
const HOST_INVENTORY_DEFAULT = /\$\{(RMD_[A-Z0-9_]+):-(\/etc\/(?:fstab|docker\/daemon\.json|systemd\/system(?:\/[^/\s}]+\.d)?))\}/g;

function collectHostDefaults(scripts: readonly DeployScript[], pattern: RegExp): HostSwitchDefault[] {
  const out: HostSwitchDefault[] = [];
  for (const { path, text } of scripts) {
    const seen = new Set<string>();
    for (const m of text.matchAll(pattern)) {
      if (seen.has(m[1]!)) continue;
      seen.add(m[1]!);
      out.push({ script: path, seam: m[1]!, hostPath: m[2]! });
    }
  }
  return out;
}

/** Every /etc/remudero host switch default, once per script and seam. */
export function hostSwitchDefaults(scripts: readonly DeployScript[]): HostSwitchDefault[] {
  return collectHostDefaults(scripts, HOST_DEFAULT);
}

/** Host defaults tracked for inventory only. */
function hostDefaultInventory(scripts: readonly DeployScript[]): HostSwitchDefault[] {
  return collectHostDefaults(scripts, HOST_INVENTORY_DEFAULT);
}

/** "deploy/<script>: <seam> ..." for each default whose seam the shared setup does not pin. */
export function missingSeams(defaults: readonly HostSwitchDefault[], known: readonly string[]): string[] {
  return defaults.filter((d) => !known.includes(d.seam))
    .map((d) => `${d.script}: ${d.seam} (default ${d.hostPath}) is not in HOST_SWITCH_SEAMS (test/setup/no-live-remote.ts)`);
}

/** Script basename -> every seam it reads: its own, plus those of each seam-holding script it names on a
 *  line that is not a comment, followed to a fixed point. */
export function seamsReadByScript(scripts: readonly DeployScript[]): Map<string, Set<string>> {
  const own = new Map<string, Set<string>>();
  for (const d of hostSwitchDefaults(scripts)) {
    const name = basename(d.script);
    own.set(name, (own.get(name) ?? new Set()).add(d.seam));
  }
  const code = new Map(scripts.map((s) => [basename(s.path), s.text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n")]));
  const reads = new Map([...own].map(([name, seams]) => [name, new Set(seams)]));
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, seams] of reads) {
      for (const [holder, held] of reads) {
        if (holder === name || !code.get(name)?.includes(holder)) continue;
        for (const seam of held) if (!seams.has(seam)) { seams.add(seam); changed = true; }
      }
    }
  }
  return reads;
}

const ENV_LITERAL = /\b\w*env\s*(?::\s*[\w.<>,| [\]]+?\s*)?[:=]\s*\{/gi;

/** The body of each object literal at an `env` key or bound to an `...env` name, matched by brace depth. */
export function envLiterals(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(ENV_LITERAL)) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") depth--;
    }
    out.push(text.slice(start, i - 1));
  }
  return out;
}

/** True when the literal replaces the process env: its PATH carries the parent's PATH (as is, or with a stub directory
 *  prepended: `${dir}:${process.env.PATH}`, `[dir, process.env.PATH].join(...)`) and it spreads no process.env. */
export function isHandBuiltEnv(literal: string): boolean {
  return /(?:^|[\s,{])PATH\s*:\s*(?:\[[^\]]*|[^,\n]*)\bprocess\.env\.PATH\b/.test(literal) && !/\.\.\.\s*(?:[\w$.]+\()?process\.env\b/.test(literal);
}

/** The seams of `seams` a hand-built literal leaves at the host default: none when it spreads deadHostSwitchEnv(). */
export function seamsLeftAtHostDefault(literal: string, seams: Iterable<string>): string[] {
  if (/\.\.\.\s*(?:[\w$]+\.)*deadHostSwitchEnv\(\)/.test(literal)) return [];
  return [...seams].filter((seam) => !new RegExp(`(?:^|[\\s,{])${seam}\\s*:`).test(literal));
}

/** "<test file>: ..." for each test file that hands a seam-reading script an env built by hand and leaves a seam
 *  at its host default. `scanned` counts what the scan saw, so a zero offender list can be told from a blind scan. */
export function hostSwitchOffenders(
  testFiles: ReadonlyArray<{ path: string; text: string }>,
  reads: ReadonlyMap<string, ReadonlySet<string>>,
): { offenders: string[]; scanned: { naming: number; handBuilt: number } } {
  const offenders: string[] = [];
  const scanned = { naming: 0, handBuilt: 0 };
  for (const { path, text } of testFiles) {
    const named = [...reads.keys()].filter((script) => text.includes(script));
    if (named.length === 0) continue;
    scanned.naming++;
    const seams = new Set(named.flatMap((script) => [...reads.get(script)!]));
    for (const literal of envLiterals(text).filter(isHandBuiltEnv)) {
      scanned.handBuilt++;
      const left = seamsLeftAtHostDefault(literal, seams);
      if (left.length > 0) {
        offenders.push(`${path}: an env built by hand runs ${named.join(", ")} and leaves ${left.join(", ")} at the host default — spread deadHostSwitchEnv() first`);
      }
    }
  }
  return { offenders, scanned };
}

function readTree(root: string, dir: string, keep: (name: string) => boolean): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && keep(entry.name)) out.push({ path: relative(root, full), text: readFileSync(full, "utf8") });
    }
  };
  walk(join(root, dir));
  return out;
}

function deployScripts(root: string) {
  const deploy = join(root, "deploy");
  return readdirSync(deploy, { withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".sh"))
    .map(({ name }) => ({ path: `deploy/${name}`, text: readFileSync(join(deploy, name), "utf8") }));
}

function expectedSeamsFromDeploy(root: string): string[] {
  return [...new Set(hostSwitchDefaults(deployScripts(root)).map((d) => d.seam))].sort();
}

/** The whole census over a tree: its deploy/*.sh and every .ts file under its test/. */
export function hostSwitchCensus(root: string, known: readonly string[] = HOST_SWITCH_SEAMS) {
  const scripts = deployScripts(root);
  const defaults = hostSwitchDefaults(scripts);
  const inventory = hostDefaultInventory(scripts);
  const reads = seamsReadByScript(scripts);
  const tests = hostSwitchOffenders(readTree(root, "test", (n) => n.endsWith(".ts")), reads);
  return { defaults, inventory, reads, missing: missingSeams(defaults, known), ...tests };
}

function tmpRoot(t: { after: (fn: () => void) => void }, name: string): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("W1-T14646 criterion 1: the shared setup exports every host switch seam with a dead path and installs each one", (t) => {
  assert.deepEqual([...HOST_SWITCH_SEAMS].sort(), expectedSeamsFromDeploy(REPO_ROOT));

  const dead = deadHostSwitchEnv();
  assert.deepEqual(Object.keys(dead).sort(), [...HOST_SWITCH_SEAMS].sort());
  assert.equal(dead.RMD_SCRATCH_SWITCH, DEAD_SCRATCH_SWITCH, "W1-T5631's dead switch is kept");
  for (const [seam, path] of Object.entries(dead)) {
    assert.equal(existsSync(path), false, `${seam}: ${path} must not exist`);
    assert.match(path, /^\/nonexistent\/W1-T(5631|14646)-.*-blocked-by-the-test-suite$/, `${seam}: the name says why`);
  }
  dead.RMD_SERVE_BLUE_GREEN_SWITCH = "/mutated";
  assert.notEqual(deadHostSwitchEnv().RMD_SERVE_BLUE_GREEN_SWITCH, "/mutated", "each call is a fresh copy");

  // The suite's own process carries every seam, so a child spreading process.env gets them all.
  for (const seam of HOST_SWITCH_SEAMS) assert.equal(process.env[seam], deadHostSwitchEnv()[seam], `process.env.${seam}`);

  // Main thread: every seam is overwritten, as RMD_SCRATCH_SWITCH always was.
  const operator = Object.fromEntries(HOST_SWITCH_SEAMS.map((seam) => [seam, `/etc/remudero/operator-${seam}`]));
  const main: NodeJS.ProcessEnv = { NODE_TEST_CONTEXT: "child-v8", HOME: process.env.HOME, ...operator };
  const installed = installNoLiveRemote(main, true, []);
  t.after(() => {
    if (installed.ghConfigDir !== undefined) rmSync(installed.ghConfigDir, { recursive: true, force: true });
  });
  for (const seam of HOST_SWITCH_SEAMS) assert.equal(main[seam], deadHostSwitchEnv()[seam], `main thread sets ${seam}`);

  // Worker thread: a value the env already holds is the parent's and is kept; an absent one is filled in.
  const worker: NodeJS.ProcessEnv = { NODE_TEST_CONTEXT: "child-v8", HOME: process.env.HOME, RMD_SERVE_BLUE_GREEN_SWITCH: "/parent/value" };
  assert.deepEqual(installNoLiveRemote(worker, false, []), {});
  assert.equal(worker.RMD_SERVE_BLUE_GREEN_SWITCH, "/parent/value");
  for (const seam of HOST_SWITCH_SEAMS.filter((s) => s !== "RMD_SERVE_BLUE_GREEN_SWITCH")) {
    assert.equal(worker[seam], deadHostSwitchEnv()[seam], `a worker fills in ${seam}`);
  }
});

function setupWithNewDeployDefault(t: { after: (fn: () => void) => void }) {
  const root = tmpRoot(t, "host-switch-derived");
  mkdirSync(join(root, "deploy"));
  mkdirSync(join(root, "test", "setup"), { recursive: true });
  const script = join(root, "deploy", "new-switch.sh");
  writeFileSync(script, 'test -e "${RMD_NEW_SWITCH:-/etc/remudero/new.on}"\n');

  // Load the actual preload beside the fixture deploy directory, keeping the shared checkout read-only.
  const setup = "test/setup/no-live-remote.ts";
  copyFileSync(join(REPO_ROOT, setup), join(root, setup));
  copyFileSync(join(REPO_ROOT, "package.json"), join(root, "package.json"));
  symlinkSync(join(REPO_ROOT, "src"), join(root, "src"), "dir");
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { HOST_SWITCH_SEAMS, deadHostSwitchEnv } from ${JSON.stringify(pathToFileURL(join(root, setup)).href)};
    console.log(JSON.stringify({ seams: HOST_SWITCH_SEAMS, dead: deadHostSwitchEnv(), installed: process.env.RMD_NEW_SWITCH }));
  `], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, NODE_TEST_CONTEXT: "child-v8", NODE_V8_COVERAGE: "" },
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout) as { seams: string[]; dead: Record<string, string>; installed: string };
  return { root, script, ...result };
}

test("W1-T17865 criterion 1: the derived seam list and dead-path environment cover every deploy/*.sh host default", (t) => {
  const fixture = setupWithNewDeployDefault(t);
  const expected = expectedSeamsFromDeploy(fixture.root);
  assert.deepEqual(expected, ["RMD_NEW_SWITCH"]);
  assert.deepEqual(fixture.seams, expected);
  assert.deepEqual(Object.keys(fixture.dead), expected);
  const dead = fixture.dead.RMD_NEW_SWITCH!;
  assert.match(dead, /^\/nonexistent\//);
  assert.equal(existsSync(dead), false);
  assert.equal(fixture.installed, dead);
});

// The fixture texts below are assembled, so this file's own source never holds the shape it refuses.
const PASS_PATH = ["PATH", "process.env.PATH"].join(": ");
const fixtureTest = (envBody: string, script = "serve-container.sh"): string => [
  `import { spawnSync } from "node:child_process";`,
  `const SCRIPT = "deploy/${script}";`,
  `spawnSync("bash", [SCRIPT, "--dry-run"], { env: { ${envBody} } });`,
  "",
].join("\n");

test("W1-T18135 criterion 1: the census inventories fstab, Docker daemon JSON and systemd unit directory defaults in deploy scripts", () => {
  const { inventory } = hostSwitchCensus(REPO_ROOT);
  const runtime = "deploy/install-container-runtime-mount-order.sh";
  assert.deepEqual(inventory.sort((a, b) => a.seam.localeCompare(b.seam)), [
    { script: runtime, seam: "RMD_CONTAINERD_DROPIN_DIR", hostPath: "/etc/systemd/system/containerd.service.d" },
    { script: runtime, seam: "RMD_DOCKER_DAEMON_JSON", hostPath: "/etc/docker/daemon.json" },
    { script: runtime, seam: "RMD_DOCKER_DROPIN_DIR", hostPath: "/etc/systemd/system/docker.service.d" },
    { script: runtime, seam: "RMD_FSTAB_FILE", hostPath: "/etc/fstab" },
    { script: runtime, seam: "RMD_SYSTEMD_UNIT_DIR", hostPath: "/etc/systemd/system" },
    { script: "deploy/install-host-units.sh", seam: "RMD_UNIT_DIR", hostPath: "/etc/systemd/system" },
  ]);
});

test("W1-T18135 criterion 3: the existing /etc/remudero census keeps its pinned seams, deploy-default check and hand-built env check", (t) => {
  assert.deepEqual([...HOST_SWITCH_SEAMS].sort(), [
    "RMD_CLOUDFLARED_TOKEN_FILE", "RMD_SCRATCH_CHECKOUTS_SWITCH", "RMD_SCRATCH_SWITCH", "RMD_SERVE_BLUE_GREEN_SWITCH",
  ]);

  const root = tmpRoot(t, "host-default-inventory");
  mkdirSync(join(root, "deploy"));
  mkdirSync(join(root, "test"));
  const script = "deploy/mixed-defaults.sh";
  writeFileSync(join(root, script), [
    'test -e "${RMD_NEW_SWITCH:-/etc/remudero/new.on}"',
    'test -r "${RMD_FSTAB_FILE:-/etc/fstab}"',
    'test -w "${RMD_FSTAB_FILE:-/etc/fstab}"',
    "",
  ].join("\n"));
  const launch = join(root, "test", "launch.test.ts");
  writeFileSync(launch, fixtureTest(PASS_PATH, basename(script)));

  const unpinned = hostSwitchCensus(root);
  assert.deepEqual(unpinned.inventory, [{ script, seam: "RMD_FSTAB_FILE", hostPath: "/etc/fstab" }]);
  assert.deepEqual(unpinned.defaults, [{ script, seam: "RMD_NEW_SWITCH", hostPath: "/etc/remudero/new.on" }]);
  assert.deepEqual(unpinned.reads, new Map([[basename(script), new Set(["RMD_NEW_SWITCH"])]]));
  assert.deepEqual(unpinned.missing, [
    "deploy/mixed-defaults.sh: RMD_NEW_SWITCH (default /etc/remudero/new.on) is not in HOST_SWITCH_SEAMS (test/setup/no-live-remote.ts)",
  ]);
  assert.deepEqual(unpinned.offenders, [
    "test/launch.test.ts: an env built by hand runs mixed-defaults.sh and leaves RMD_NEW_SWITCH at the host default — spread deadHostSwitchEnv() first",
  ]);

  writeFileSync(launch, fixtureTest(`${PASS_PATH}, RMD_NEW_SWITCH: \"/fixture/new.on\"`, basename(script)));
  const pinned = hostSwitchCensus(root, [...HOST_SWITCH_SEAMS, "RMD_NEW_SWITCH"]);
  assert.deepEqual(pinned.missing, []);
  assert.deepEqual(pinned.offenders, []);
});

test("W1-T14646 criterion 2: the census names a deploy seam missing from HOST_SWITCH_SEAMS and a test that hands a seam script a hand-built env", (t) => {
  // The real tree is clean, and the scan saw its corpus: the defaults, and the hand-built envs this task fixed.
  const live = hostSwitchCensus(REPO_ROOT);
  assert.deepEqual(live.missing, []);
  assert.deepEqual(live.offenders, []);
  assert.ok(live.defaults.length >= 4, JSON.stringify(live.defaults));
  assert.ok(live.scanned.naming > 10 && live.scanned.handBuilt >= 6, `the scan saw too little: ${JSON.stringify(live.scanned)}`);
  assert.deepEqual([...live.reads.get("serve-container.sh")!].sort(), ["RMD_SCRATCH_CHECKOUTS_SWITCH", "RMD_SCRATCH_SWITCH", "RMD_SERVE_BLUE_GREEN_SWITCH"],
    "serve-container.sh sources scratch-mounts.sh, so it reads both scratch switches too");

  // A fixture tree: the real deploy scripts plus one more holding a seam the setup does not pin.
  const root = tmpRoot(t, "host-switch-census");
  mkdirSync(join(root, "deploy"));
  mkdirSync(join(root, "test", "deploy"), { recursive: true });
  for (const name of readdirSync(join(REPO_ROOT, "deploy")).filter((n) => n.endsWith(".sh"))) {
    copyFileSync(join(REPO_ROOT, "deploy", name), join(root, "deploy", name));
  }
  writeFileSync(join(root, "deploy", "new-switch.sh"), `#!/usr/bin/env bash\n[ -e "\${RMD_NEW_SWITCH:-/etc/remudero/new.on}" ] || exit 0\n`);
  const grown = hostSwitchCensus(root);
  assert.equal(grown.missing.length, 1, grown.missing.join("\n"));
  assert.match(grown.missing[0]!, /^deploy\/new-switch\.sh: RMD_NEW_SWITCH \(default \/etc\/remudero\/new\.on\) is not in HOST_SWITCH_SEAMS/);
  assert.deepEqual(hostSwitchCensus(root, [...HOST_SWITCH_SEAMS, "RMD_NEW_SWITCH"]).missing, []);
  rmSync(join(root, "deploy", "new-switch.sh"));

  // A fixture test file that runs serve-container.sh with an env it builds by hand is refused, by name.
  const file = join(root, "test", "deploy", "a-fixture-serve-launch.test.ts");
  writeFileSync(file, fixtureTest(`${PASS_PATH}, HOME: "/h", RMD_SCRATCH: "on"`));
  const refused = hostSwitchCensus(root);
  assert.equal(refused.offenders.length, 1, refused.offenders.join("\n"));
  assert.match(refused.offenders[0]!, /^test\/deploy\/a-fixture-serve-launch\.test\.ts: an env built by hand runs serve-container\.sh/);
  for (const seam of ["RMD_SCRATCH_SWITCH", "RMD_SCRATCH_CHECKOUTS_SWITCH", "RMD_SERVE_BLUE_GREEN_SWITCH"]) assert.match(refused.offenders[0]!, new RegExp(seam));

  // A PATH that prepends a stub directory to the parent's is the same hand-built env (the serve key-mount launcher's form).
  for (const prepended of ["`${stubDir}:${process.env.PATH}`", "[stubDir, process.env.PATH].join(\":\")"]) {
    writeFileSync(file, fixtureTest(`${["PATH", prepended].join(": ")}, HOME: "/h"`));
    assert.equal(hostSwitchCensus(root).offenders.length, 1, prepended);
  }

  // Setting one seam by hand still leaves the others at the host default.
  writeFileSync(file, fixtureTest(`${PASS_PATH}, RMD_SERVE_BLUE_GREEN_SWITCH: "/x"`));
  assert.match(hostSwitchCensus(root).offenders.join("\n"), /leaves RMD_SCRATCH_SWITCH, RMD_SCRATCH_CHECKOUTS_SWITCH at the host default/);

  // The same file passes when it spreads deadHostSwitchEnv(), sets every seam itself, or spreads process.env.
  for (const body of [
    `...deadHostSwitchEnv(), ${PASS_PATH}, HOME: "/h", RMD_SCRATCH: "on"`,
    `${PASS_PATH}, RMD_SCRATCH_SWITCH: "/a", RMD_SCRATCH_CHECKOUTS_SWITCH: "/b", RMD_SERVE_BLUE_GREEN_SWITCH: "/c"`,
    `...process.env, ${PASS_PATH}, RMD_SCRATCH: "on"`,
  ]) {
    writeFileSync(file, fixtureTest(body));
    assert.deepEqual(hostSwitchCensus(root).offenders, [], body);
  }
});

const MULTILINE_PATH = [
  "PATH: [",
  "  stubDir,",
  "  process.env.PATH,",
  '].join(":"),',
].join("\n");

test("W1-T18137 criterion 1: a stub dir prepended to PATH across lines is a hand-built env", () => {
  assert.equal(isHandBuiltEnv(MULTILINE_PATH), true);
});

test("W1-T18137 criterion 2: a spread-first env stays clean and a multi-line prepend without it is one offender", () => {
  const reads = new Map([["serve-container.sh", new Set(["RMD_SCRATCH_CHECKOUTS_SWITCH"])]]);
  const path = "test/deploy/fixture.test.ts";
  const pinned = fixtureTest(["...deadHostSwitchEnv(),", MULTILINE_PATH].join("\n"));
  assert.deepEqual(hostSwitchOffenders([{ path, text: pinned }], reads).offenders, []);

  const unpinned = fixtureTest(MULTILINE_PATH);
  const { offenders } = hostSwitchOffenders([{ path, text: unpinned }], reads);
  assert.equal(offenders.length, 1);
  assert.match(offenders[0]!, /leaves RMD_SCRATCH_CHECKOUTS_SWITCH at the host default/);
});

test("W1-T18137 criterion 3: the census header states the stub-dir prepend is judged", () => {
  // @source-text-subject: this criterion checks the census header's description.
  const [header] = readFileSync(new URL(import.meta.url), "utf8").split("*/", 1);
  assert.match(header!, /prepends a stub dir to PATH on one line or across lines is also read as hand-built/);
  assert.doesNotMatch(header!, /census does not judge/);
});

test("W1-T17865 criterion 3: a hand-built env leaving a newly derived seam at its host default is refused, and passes once pinned", (t) => {
  const fixture = setupWithNewDeployDefault(t);
  const file = join(fixture.root, "test", "launch.test.ts");
  writeFileSync(file, fixtureTest(PASS_PATH, basename(fixture.script)));
  const refused = hostSwitchCensus(fixture.root, fixture.seams);
  assert.deepEqual(refused.missing, []);
  assert.equal(refused.offenders.length, 1);
  assert.match(refused.offenders[0]!, /leaves RMD_NEW_SWITCH at the host default/);

  const pins = Object.entries(fixture.dead).map(([seam, path]) => `${seam}: ${JSON.stringify(path)}`);
  writeFileSync(file, fixtureTest([PASS_PATH, ...pins].join(", "), basename(fixture.script)));
  assert.deepEqual(hostSwitchCensus(fixture.root, fixture.seams).offenders, []);
});

test("W1-T17865 criterion 4: an explicit fixture seam value overrides the derived dead path", (t) => {
  const { root, script, dead } = setupWithNewDeployDefault(t);
  assert.match(dead.RMD_NEW_SWITCH!, /^\/nonexistent\//);
  const own = join(root, "fixture.on");
  writeFileSync(own, "");
  const enabled = (env: NodeJS.ProcessEnv) =>
    spawnSync("bash", [script], { env: { ...env, NODE_V8_COVERAGE: "" } }).status;
  assert.equal(enabled(dead), 1);
  assert.equal(enabled({ ...dead, RMD_NEW_SWITCH: own }), 0);
});

/** A primary install with the REAL serve-container.sh and scratch-mounts.sh, a mounted fixture scratch root,
 *  a live remudero-serve and a docker that answers only what a --replace --dry-run asks. */
function serveHost(t: { after: (fn: () => void) => void }) {
  const root = tmpRoot(t, "host-switch-serve");
  const bin = join(root, "bin");
  const scratch = join(root, "mnt", "scratch");
  const state = join(root, "rmd-state2");
  for (const dir of [bin, scratch, join(state, "state"), join(root, "code")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(bin, "docker"), [
    "#!/usr/bin/env bash",
    'case "$*" in',
    '  "network inspect"*) exit 0 ;;',
    '  *"{{.State.Running}}"*remudero-serve) echo true; exit 0 ;;',
    "esac",
    "exit 1",
    "",
  ].join("\n"));
  chmodSync(join(bin, "docker"), 0o755);
  writeFileSync(join(root, "mounts"), `/dev/nvme1n1 ${scratch} ext4 rw,noatime 0 0\n`);
  // The fixture host switch: a file this test creates under its own root.
  const fixtureSwitch = join(root, "serve-blue-green.on");
  writeFileSync(fixtureSwitch, "");
  // The serve mount-plan fixture's env (test/serve-is-replaced-when-its-scratch-mount-plan-drifts.test.ts):
  // it replaces the process env, so NODE_TEST_CONTEXT is absent and only an explicit seam keeps /etc/remudero out.
  // Its PATH is built apart so this file's own source never holds the shape the census refuses: this env is the
  // unpinned case criterion 3 measures on purpose.
  const fixturePath = `${bin}:${process.env.PATH ?? ""}`;
  const fixtureEnv = {
    PATH: fixturePath, NODE_V8_COVERAGE: "", RMD_SCRATCH: "on",
    RMD_SCRATCH_ROOT: scratch, RMD_SCRATCH_MOUNTS_FILE: join(root, "mounts"),
    HOME: root, GH_TOKEN: "fixture-token", RMD_STATE_DIR: state, RMD_SERVE_REPO_DIR: join(root, "code"),
    RMD_SERVE_DOCKER_NETWORK: "rmd-test-net", RMD_SERVE_DOCKERENV_PATH: join(root, "no-dockerenv"),
  };
  const launch = (env: NodeJS.ProcessEnv, trace = false) => {
    const r = spawnSync("bash", [...(trace ? ["-x"] : []), join(REPO_ROOT, "deploy", "serve-container.sh"), "--replace", "--dry-run"],
      { cwd: REPO_ROOT, encoding: "utf8", env, timeout: 60_000 });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`.slice(-4000));
    return { out: r.stdout, trace: r.stderr };
  };
  const tmpBind = (colour: string) => `${scratch}/rmd/rmd-state2/containers/remudero-serve${colour}/tmp:/tmp`;
  return { fixtureSwitch, fixtureEnv, launch, tmpBind };
}

test("W1-T14646 criterion 3: a fixture host switch plans serve's green /tmp bind, and the dead switch env never reads /etc/remudero", (t) => {
  const h = serveHost(t);
  // The serve mount-plan fixture's env as origin/main had it leaves the seam unset, so the script falls to its default.
  const defaults = hostSwitchCensus(REPO_ROOT).defaults;
  assert.ok(defaults.some((d) => d.script === "deploy/serve-container.sh" && d.seam === "RMD_SERVE_BLUE_GREEN_SWITCH"
    && d.hostPath === "/etc/remudero/serve-blue-green.on"));
  assert.equal("RMD_SERVE_BLUE_GREEN_SWITCH" in h.fixtureEnv || "NODE_TEST_CONTEXT" in h.fixtureEnv, false);

  // A switch file at the seam's path is what decides the colour: with one, the replacement is green and
  // gets the green container's /tmp; so with the seam unset, the host's /etc/remudero decides it.
  const on = h.launch({ ...deadHostSwitchEnv(), ...h.fixtureEnv, RMD_SERVE_BLUE_GREEN_SWITCH: h.fixtureSwitch });
  assert.match(on.out, /blue-green swap ON .* the replacement is green/);
  assert.ok(on.out.includes(`-v ${h.tmpBind("-green")} `), on.out);

  // With the dead switch env spread in, the plan is blue and no path under /etc/remudero is ever consulted,
  // so the outcome is the same whether or not /etc/remudero/serve-blue-green.on exists on this host.
  const off = h.launch({ ...deadHostSwitchEnv(), ...h.fixtureEnv }, true);
  assert.doesNotMatch(off.out, /blue-green swap ON/);
  assert.ok(off.out.includes(`-v ${h.tmpBind("")} `), off.out);
  assert.ok(!off.out.includes(h.tmpBind("-green")), off.out);
  assert.ok(off.trace.includes(`-e ${deadHostSwitchEnv().RMD_SERVE_BLUE_GREEN_SWITCH}`), "the switch test reads the dead path");
  assert.doesNotMatch(off.trace, /\/etc\/remudero\//, "no /etc/remudero path is read");
});

test("W1-T14646 criterion 4: the deploy defaults stay at /etc/remudero, and a test's own seam value wins over the dead switch env", (t) => {
  // The fix lives in the tests: each seam the setup pins is still a /etc/remudero default in a deploy script.
  const defaults = hostSwitchCensus(REPO_ROOT).defaults;
  for (const seam of HOST_SWITCH_SEAMS) {
    assert.ok(defaults.some((d) => d.seam === seam && d.hostPath.startsWith("/etc/remudero/")), `${seam} is still a deploy default`);
  }

  // A scratch-path test that sets RMD_SCRATCH_SWITCH to a file it created keeps that value: the spread goes first.
  const root = tmpRoot(t, "host-switch-own");
  const own = join(root, "scratch-mounts.on");
  writeFileSync(own, "");
  const enabled = (env: NodeJS.ProcessEnv): number | null =>
    spawnSync("bash", ["-c", '. "$1"; scratch_enabled', "probe", join(REPO_ROOT, "deploy", "scratch-mounts.sh")],
      { encoding: "utf8", env: { ...env, NODE_V8_COVERAGE: "" } }).status;
  const mine = { ...deadHostSwitchEnv(), PATH: process.env.PATH, RMD_SCRATCH_SWITCH: own };
  assert.equal(mine.RMD_SCRATCH_SWITCH, own);
  assert.equal(enabled(mine), 0, "the test's own switch file turns scratch on");
  assert.equal(enabled({ ...deadHostSwitchEnv(), PATH: process.env.PATH }), 1, "control: the dead switch alone keeps it off");
});
