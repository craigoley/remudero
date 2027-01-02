/**
 * test/an-unscoped-recycle-refuses-once-instances-are-declared.test.ts — W1-T3596.
 *
 * THE DEFECT. `deploy/recycle-container.sh --instance <name>` shipped without the registry it
 * reads, so every `--instance` invocation REFUSED ("instance registry is not readable") and the
 * only working path was the legacy unscoped one. That path resolves container `remudero-daemon`,
 * `STATE_DIR` `${HOME}/rmd-state` and `DAEMON_REPO` `remudero`. Three daemons are live (core,
 * site, console), so an operator meaning site or console would have recycled CORE — and against
 * `rmd-state`, which is not even core's own state directory (it runs on `rmd-state2`).
 *
 * The absent-registry control deliberately proceeds beyond that refusal, so every invocation
 * uses a Docker stub and an isolated HOME. A changed guard must never reach the live daemon.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { legacyHostScript } from "#test/helpers/gh-shim.js";
import { INSTANCE_REGISTRY_FIXTURE, writeRegistryFixtures } from "#test/helpers/registry-fixtures.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const RECYCLE_SCRIPT = "deploy/recycle-container.sh";

// W1-T2776 (test/host-parity-azure-pole.test.ts's census): this script uses bash-4-only
// `declare -A`, so spawning it through the PATH `bash` resolves to 3.2 on darwin and fails there.
// Resolve a real bash 4 binary first, the same remedy test/container-config-mount.test.ts's own
// `BASH_BIN` already uses, so this suite needs no host-parity registry entry at all.
const BASH_BIN =
  ["/opt/homebrew/opt/bash/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash"].find(existsSync) ?? "bash";

/** The seven fields `read_instance_registry` requires of every declared instance. */
const REQUIRED_FIELDS = [
  "repo",
  "state_dir",
  "container_name",
  "image",
  "claude_dir",
  "codex_dir",
  "container_config_dir",
] as const;

function run(args: string[], env: Record<string, string> = {}, checkout?: string) {
  const root = mkdtempSync(join(tmpdir(), "rmd-unscoped-recycle-fixture-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), "#!/bin/sh\necho 'fixture Docker refuses live access' >&2\nexit 97\n");
    chmodSync(join(bin, "docker"), 0o755);
    const script = checkout === undefined
      ? legacyHostScript(root, join(REPO_ROOT, RECYCLE_SCRIPT), writeRegistryFixtures(root))
      : join(checkout, RECYCLE_SCRIPT);
    return spawnSync(BASH_BIN, [script, ...args], {
      encoding: "utf8",
      cwd: checkout ?? join(root, "legacy-host"),
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        HOME: root,
        RMD_STATE_DIR: "",
        // Never let a sandboxed runner trip the in-container guard for an unrelated reason.
        RMD_RECYCLE_DOCKERENV_PATH: join(tmpdir(), "w1t3596-no-such-dockerenv"),
        ...env,
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T3596: an unscoped recycle refuses once instances are declared", () => {
  const r = run([]);
  const err = `${r.stderr ?? ""}`;
  assert.equal(r.status, 2, `expected refusal, got ${r.status}: ${err.slice(0, 300)}`);
  assert.match(err, /REFUSING -- no --instance given/, "must refuse the unscoped invocation by name");
  // The refusal must NAME the alternatives, or an operator cannot act on it.
  for (const name of ["core", "site", "console"]) {
    assert.ok(err.includes(name), `refusal must name the declared instance '${name}'`);
  }
});

test("W1-T3596: the refusal states what the unscoped default would have targeted", () => {
  // A refusal that hides the hazard teaches nothing. This is the whole reason the message exists:
  // the operator must see that 'no flag' meant CORE, not the instance they had in mind.
  const err = `${run([]).stderr ?? ""}`;
  assert.match(err, /remudero-daemon/, "must name the container the unscoped default resolves");
  assert.match(err, /rmd-state\b/, "must name the state dir the unscoped default resolves");
});

test("W1-T3596: an absent registry leaves the legacy unscoped path intact", () => {
  // DELIBERATELY SCOPED. This change refuses a choice the operator did not make; it must not
  // remove a path. With no registry there are no instances to name, so the legacy default stands
  // and the run proceeds to whatever the PRE-EXISTING guards say.
  const absent = `${run([], { RMD_INSTANCE_REGISTRY: join(tmpdir(), "w1t3596-absent-registry.yaml") }).stderr ?? ""}`;
  assert.doesNotMatch(absent, /no --instance given/, "an absent registry must not trigger the new refusal");

  // ...AND ITS POSITIVE CONTROL, IN THIS SAME TEST. A lone `doesNotMatch` is satisfied by a script
  // that cannot refuse AT ALL — it reads green on the checkout before this task, which is the
  // definition of proving nothing (and is what `proof-discrimination` names executed_stale). The
  // declared-registry arm is what turns the absent-registry arm into evidence of a NARROWING
  // rather than of an absence: only the registry's readability differs between these two runs.
  const declared = `${run([]).stderr ?? ""}`;
  assert.match(declared, /REFUSING -- no --instance given/, "the same invocation must refuse once the registry declares instances");
});

test("W1-T3596: a declared instance resolves its own container and state dir", (t) => {
  // The capability that did not exist before this task: site and console are addressable at all.
  // W1-T16420: a recycle needs its claude_dir to exist, and the declared ones exist only on the fleet's host. The
  // checkout copied here declares the same instances with a claude_dir that is present.
  const checkout = mkdtempSync(join(tmpdir(), "rmd-declared-instances-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  cpSync(join(REPO_ROOT, "deploy"), join(checkout, "deploy"), { recursive: true });
  mkdirSync(join(checkout, ".remudero"));
  const present = INSTANCE_REGISTRY_FIXTURE.replace(/^( {4}claude_dir:).*$/gm, `$1 ${checkout}`);
  writeFileSync(join(checkout, ".remudero", "daemon-instances.yaml"), present);
  const output = (name: string): string => {
    const r = run(["--instance", name], {}, checkout);
    return `${r.stdout ?? ""}${r.stderr ?? ""}`;
  };
  const site = output("site");
  assert.match(site, /remudero-site-daemon/, "site must resolve its own container");
  assert.match(site, /rmd-site-state/, "site must resolve its own state dir, never core's");
  assert.doesNotMatch(site, /container remudero-daemon\b/, "site must never resolve the core container");

  const consoleOut = output("console");
  assert.match(consoleOut, /remudero-console-daemon/, "console must resolve its own container");
  assert.match(consoleOut, /remudero-console-state/, "console must resolve its own state dir");
});

test("W1-T3596: an undeclared instance is refused by name", () => {
  const r = run(["--instance", "not-a-real-instance"]);
  assert.equal(r.status, 2);
  assert.match(`${r.stderr}`, /is not declared in/, "an unknown instance must refuse, never fall back");
});

test("W1-T3596: every declared instance carries all seven required fields", () => {
  // A census, not a spot check: a registry that drops a field fails at recycle time on the host,
  // which is the worst place to discover it.
  const text = INSTANCE_REGISTRY_FIXTURE;
  const names = [...text.matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
  // ops runs live (W1-T13700), with the same seven fields as every other row; oleyarcade joins as a
  // shadow maintenance instance (W1-T14552), wreckterra as a shadow product instance (W1-T14594), askthebot as a
  // shadow instance (W1-T17648), wordisles as a shadow instance (W1-T17908), and wildtrails and neondrift as shadow
  // instances (W1-T18662).
  assert.deepEqual(names.sort(), ["askthebot", "console", "core", "neondrift", "oleyarcade", "ops", "roguedescent", "site", "wildtrails", "wordisles", "wreckterra"], "W1-T20063: the topology is exactly these eleven");

  for (const name of names) {
    // Fields are the 4-space-indented keys following this name, up to the next 2-space key.
    const start = text.indexOf(`\n  ${name}:`);
    assert.ok(start >= 0, `${name} block not found`);
    const rest = text.slice(start + 1);
    const nextName = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\s*\n/);
    const block = nextName === -1 ? rest : rest.slice(0, nextName + 1);
    for (const field of REQUIRED_FIELDS) {
      assert.match(block, new RegExp(`^ {4}${field}:\\s*\\S`, "m"), `${name} is missing '${field}'`);
    }
    // An absolute-path contract the script enforces at runtime; assert it at author time too.
    for (const field of ["state_dir", "claude_dir", "codex_dir", "container_config_dir"]) {
      const m = block.match(new RegExp(`^ {4}${field}:\\s*(\\S+)`, "m"));
      assert.ok(m?.[1]?.startsWith("/"), `${name}.${field} must be an absolute path`);
    }
  }
});

test("W1-T3596: no two instances share a container or a state dir", () => {
  // The failure this whole task exists to prevent is two names pointing at one container.
  const text = INSTANCE_REGISTRY_FIXTURE;
  for (const field of ["container_name", "state_dir"]) {
    const values = [...text.matchAll(new RegExp(`^ {4}${field}:\\s*(\\S+)`, "gm"))].map((m) => m[1]);
    assert.equal(new Set(values).size, values.length, `${field} must be unique across instances: ${values.join(", ")}`);
  }
});

test("W1-T3596: an explicit RMD_STATE_DIR is a named target and is not refused", () => {
  // The refusal is aimed at the UNNAMED default, not at the absence of a flag. A caller that sets
  // RMD_STATE_DIR has said which state directory to act on, so refusing it would break scoping by
  // environment — which existing suites rely on. Asserted because it is a deliberate boundary, not
  // an accident of the condition's shape.
  const named = `${run([], { RMD_STATE_DIR: join(tmpdir(), "w1t3596-explicit-state") }).stderr ?? ""}`;
  assert.doesNotMatch(named, /no --instance given/, "an explicitly named state dir must not be refused");

  // The control the boundary needs, for the same reason the absent-registry test carries one: the
  // SAME invocation with the state dir UNNAMED (empty reads as unset to the script's `-z` test).
  // One side refuses and the other does not, and nothing but RMD_STATE_DIR differs — that pair is
  // the boundary; either half alone is a statement about a script that might refuse nothing.
  const unnamed = `${run([], { RMD_STATE_DIR: "" }).stderr ?? ""}`;
  assert.match(unnamed, /REFUSING -- no --instance given/, "the unnamed default is the case the refusal is aimed at");
});
