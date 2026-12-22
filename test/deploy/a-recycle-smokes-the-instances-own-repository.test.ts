import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { INSTANCE_REPO_CONTRACTS, instanceRepoSmokeMain } from "#src/lib/instance-repo-smoke.js";
import { loadPlan, resetCodeCatalogRootForTests } from "#src/lib/plan.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "deploy/recycle-container.sh");
const DAEMON = "remudero-daemon";
const IMAGE = "sha256:aaaa";
const ENTRY = "instance-repo-smoke.ts";

function tmp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-instance-repo-smoke-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An instance's checkout: a one-task plan, and an origin that names it. `task` replaces the plan's one record. */
function checkout(t: TestContext, root: string, over: { plan?: string; origin?: string | null; policy?: string } = {}): string {
  const dir = join(root, "repos", "product");
  mkdirSync(join(root, "repos"), { recursive: true });
  if (over.origin !== null) {
    const repo = gitRepo({ scope: t });
    repo.addRemote("origin", over.origin ?? "https://github.com/acme/product.git");
    repo.addWorktree(dir, "served");
  }
  mkdirSync(join(dir, "plan"), { recursive: true });
  writeFileSync(join(dir, "plan", "tasks.yaml"), over.plan ?? "- id: PROD-T1\n  title: \"A small task\"\n  repo: product\n  type: implement\n  verify: auto\n  status: queued\n  attempts: 0\n  depends_on: []\n");
  if (over.policy !== undefined) writeFileSync(join(dir, "plan", "policy.yaml"), over.policy);
  return dir;
}

const LINT_STUB = () => "1 task(s) checked, 0 open failing";

/** The real entry on a real checkout, with its real ledger. The lint child takes seconds, so a case about another contract stubs it. */
function smoke(root: string, dir: string, over: { lint?: (root: string) => string; writeLedger?: () => void } = {}) {
  mkdirSync(join(root, "state"), { recursive: true });
  const lines: string[] = [];
  const code = instanceRepoSmokeMain(dir, "product", { ...over, config: { root } as Config, print: (line) => { lines.push(line); } });
  const ledger = join(root, "state", "ledger.ndjson");
  const rows = existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) : [];
  return { code, lines, rows, failed: rows.filter((r) => r.ok === false).map((r) => r.contract) };
}

/** The real recycle script against a docker shim. The two smokes are told apart by the module each loads. */
function recycle(t: TestContext, over: { repo?: string; checkoutAt?: string; boundFrom?: string; workerFails?: boolean; repoOutput?: string; repoExit?: number } = {}) {
  const root = tmp(t);
  for (const dir of ["state", "tmp", "home", "claude", ...(over.checkoutAt ? [join(over.checkoutAt, ".git")] : []), ...(over.boundFrom ? [over.boundFrom] : [])]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "key"), "fixture-key\n", { mode: 0o600 });
  const docker = ghShim([
    { when: ENTRY, stdout: over.repoOutput ?? "INSTANCE-REPO-SMOKE PASS plan: 1 task(s)", exit: over.repoExit ?? 0 },
    { when: "container run", stdout: over.workerFails ? "WORKER-SMOKE FAIL fixture" : "WORKER-SMOKE PASS fixture", exit: over.workerFails ? 1 : 0 },
    { when: "ps -a --filter", stdout: "" },
    { when: "Config.Env", stdout: "GH_TOKEN=fixture-token" },
    { when: "Mounts", stdout: `${root}\t/home/node/Remudero\ttrue\n${join(root, "claude")}\t/home/node/.claude\ttrue`
      // The scratch disk's own bind over the state mount, as the live build daemons have it.
      + (over.boundFrom ? `\n${join(root, over.boundFrom)}\t/home/node/Remudero/${over.repo === "remudero" ? "remudero" : "repos"}\ttrue` : "") },
    { when: "Config.Image", stdout: "fixture/remudero:old" },
    { when: "{{.Id}}", stdout: IMAGE },
    { when: "State.Running", stdout: "true" },
    { when: "inspect", stdout: IMAGE },
  ], { kind: "docker-shim", command: "docker" });
  t.after(() => rmSync(docker.dir, { recursive: true, force: true }));
  const az = ghShim([], { kind: "az-shim", command: "az" });
  t.after(() => rmSync(az.dir, { recursive: true, force: true }));
  const result = spawnSync("bash", [SCRIPT], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000,
    env: {
      ...process.env, HOME: join(root, "home"), PATH: `${docker.dir}:${az.dir}:${process.env.PATH ?? ""}`, TMPDIR: join(root, "tmp"),
      RMD_STATE_DIR: root, RMD_CLAUDE_DIR: join(root, "claude"), RMD_CODEX_DIR: join(root, "absent-codex"), RMD_CONTAINER_CONFIG_DIR: join(root, "absent-config"),
      RMD_DAEMON_REPO: over.repo, RMD_RECYCLE_FIRST_BOOT: "1", RMD_RECYCLE_WAIT_S: "1", RMD_RECYCLE_POLL_S: "1", RMD_RECYCLE_SKIP_RECLAIM: "1",
      RMD_RECYCLE_DOCKERENV_PATH: join(root, "no-marker"), RMD_OPENWEIGHT_API_KEY_PATH: join(root, "key"), RMD_RECYCLE_HOST_LOCK: "",
      RMD_INSTANCE_REGISTRY: undefined, RMD_SCRATCH: "off", GH_TOKEN: "fixture-token", GH_APP_ID: "", GH_APP_INSTALLATION_ID: "", GH_APP_PRIVATE_KEY_PATH: "",
    },
  });
  assert.ifError(result.error);
  const calls = docker.calls();
  const rows = readFileSync(join(root, "state/ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    root, status: result.status, output: result.stdout + result.stderr, calls, ended: rows.find((r) => r.step === "recycle.ended"),
    repoSmokes: calls.filter((c) => c.includes(ENTRY)), workerSmokes: calls.filter((c) => c.includes("workerSmokeMain")),
    replaced: calls.some((c) => c === `stop ${DAEMON}` || c.startsWith("run -d ")), paused: existsSync(join(root, "state/PAUSE")),
  };
}

test("W1-T17898 criterion 1: a failing repository contract refuses the image and is named", (t) => {
  // Each contract fails on the defect it exists for, and only the contracts that read that file fail.
  for (const [over, expected, lint] of [
    [{ plan: "- id: PROD-T1\n  title: [unclosed\n" }, ["plan", "lint-plan"], undefined],
    [{ policy: "sweep: nonsense\n" }, ["policy"], LINT_STUB],
    [{ origin: "https://github.com/acme/other.git" }, ["owner-repo"], LINT_STUB],
  ] as const) {
    const root = tmp(t);
    const run = smoke(root, checkout(t, root, over), lint === undefined ? {} : { lint });
    assert.equal(run.code, 1);
    assert.deepEqual(run.failed, expected, run.lines.join("\n"));
    assert.equal(run.rows.length, INSTANCE_REPO_CONTRACTS.length, "one failure does not hide the rest");
  }
  const layoutRoot = tmp(t);
  const dir = checkout(t, layoutRoot);
  mkdirSync(join(dir, ".remudero"), { recursive: true });
  writeFileSync(join(dir, ".remudero", "layout.json"), "{\"planDir\": 7}\n");
  assert.ok(smoke(layoutRoot, dir, { lint: LINT_STUB }).failed.includes("layout"));

  const r = recycle(t, {
    repo: "product", checkoutAt: "repos/product", repoExit: 1,
    repoOutput: "INSTANCE-REPO-SMOKE PASS layout: x\nINSTANCE-REPO-SMOKE FAIL plan: bad yaml\nINSTANCE-REPO-SMOKE FAIL lint-plan: bad yaml",
  });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /REFUSING — sha256:aaaa FAILED the instance repository smoke \(exit 1\) on product: plan,lint-plan\./);
  assert.match(r.output, /The fleet was not paused\./);
  assert.equal(r.replaced, false, "the running container is untouched");
  assert.equal(r.paused, false);
  assert.equal(r.ended?.outcome, "refused");
});

test("W1-T17898 criterion 2: a run outside a git checkout is refused", (t) => {
  const root = tmp(t);
  const run = smoke(root, checkout(t, root, { origin: null }), { lint: LINT_STUB });
  assert.equal(run.code, 1);
  assert.deepEqual(run.failed, ["owner-repo"]);
  assert.match(run.lines.join("\n"), /FAIL owner-repo: no origin remote resolvable .*not (inside )?a git/);
});

test("W1-T17898 criterion 3: a healthy instance repository passes with one row per contract", (t) => {
  const root = tmp(t);
  const run = smoke(root, checkout(t, root));
  assert.equal(run.code, 0, run.lines.join("\n"));
  assert.deepEqual(run.rows.map((r) => [r.step, r.repo, r.contract, r.ok]), INSTANCE_REPO_CONTRACTS.map((c) => ["instance_repo_smoke", "product", c, true]));
  // The task above breaks lint rules on purpose: a finding is the repository's debt, not a fault of the image.
  assert.match(String(run.rows.find((r) => r.contract === "lint-plan")?.detail), /^1 task\(s\) checked, [1-9]\d* open failing$/);

  // A ledger that cannot be written never refuses an image; a config that cannot be read does, and says so.
  const unwritable = tmp(t);
  assert.equal(smoke(unwritable, checkout(t, unwritable), { lint: LINT_STUB, writeLedger: () => { throw new Error("disk full"); } }).code, 0);
  const said: string[] = [];
  assert.equal(instanceRepoSmokeMain(root, "product", { config: { get root(): string { throw new Error("no config"); } } as Config, lint: LINT_STUB, print: (line) => { said.push(line); } }), 1);
  assert.match(said.join("\n"), /^INSTANCE-REPO-SMOKE FAIL setup: /);

  // The recycle checks the checkout the daemon serves: repos/<name>, or the boot tree for core. Where the running
  // container binds that directory from another disk, the state dir holds no usable copy and the bind is what counts.
  for (const [repo, at, boundFrom] of [
    ["product", "repos/product", undefined], ["remudero", "remudero", undefined],
    ["product", "scratch/repos/product", "scratch/repos"], ["remudero", "scratch/remudero", "scratch/remudero"],
  ] as const) {
    const r = recycle(t, { repo, checkoutAt: at, boundFrom });
    assert.equal(r.status, 0, r.output);
    assert.equal(r.repoSmokes.length, 1, r.output);
    assert.ok(r.repoSmokes[0]!.includes(` -v ${r.root}/${at}:/rmd-instance-repo:ro `), r.repoSmokes[0]);
    assert.ok(r.repoSmokes[0]!.endsWith(` /rmd-instance-repo ${repo}`), r.repoSmokes[0]);
    assert.ok(r.repoSmokes[0]!.includes(` ${IMAGE} node `), "on the pulled image");
    assert.ok(r.calls.indexOf(r.repoSmokes[0]!) > r.calls.indexOf(r.workerSmokes[0]!), "after the worker smoke");
    assert.ok(r.output.indexOf("instance repository smoke PASSED") < r.output.indexOf("PAUSE engaged"), "before the pause");
  }
  // A first boot has no checkout, and a deallocate leaves an empty bound one that the entrypoint clones into again.
  for (const over of [{ repo: "product" }, { repo: "remudero", boundFrom: "scratch/remudero" }]) {
    const r = recycle(t, over);
    assert.equal(r.status, 0, r.output);
    assert.equal(r.repoSmokes.length, 0);
    assert.match(r.output, /instance repository smoke SKIPPED/);
  }
});

test("W1-T17898 invariant: the worker smoke still refuses as before", (t) => {
  const r = recycle(t, { repo: "product", checkoutAt: "repos/product", workerFails: true });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /recycle-container: REFUSING — the real worker smoke FAILED \(exit 1\) on sha256:aaaa\./);
  assert.match(r.output, /The fleet was not paused\./);
  assert.equal(r.repoSmokes.length, 0, "a refused image is not checked further");
  assert.equal(r.replaced, false);
});

test("W1-T17898 criterion 5: an image copy with no .git still resolves a core dependency that a product's plan names, and nothing else", (t) => {
  const root = tmp(t);
  const app = join(root, "app");
  mkdirSync(join(app, "plan"), { recursive: true });
  const task = (id: string, repo: string, deps: string) => `- id: ${id}\n  title: "A small task"\n  repo: ${repo}\n  type: implement\n  verify: auto\n  status: queued\n  attempts: 0\n  depends_on: [${deps}]\n`;
  writeFileSync(join(app, "plan", "tasks.yaml"), task("W1-T1", "remudero", ""));
  const dir = checkout(t, root, { plan: task("W1-T2", "remudero", "W1-T1") });
  const read = () => loadPlan(join(dir, "plan", "tasks.yaml")).byId.get("W1-T2")?.depends_on;
  resetCodeCatalogRootForTests(app);
  t.after(() => resetCodeCatalogRootForTests());
  assert.throws(read, /depends_on unknown task 'W1-T1'/, "a copy that names no package is no known repository");
  writeFileSync(join(app, "package.json"), "{}");
  assert.throws(read, /depends_on unknown task 'W1-T1'/);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "remudero" }));
  assert.deepEqual(read(), ["W1-T1"]);
  assert.equal(smoke(root, dir, { lint: LINT_STUB }).code, 0);
  writeFileSync(join(dir, "plan", "tasks.yaml"), task("W1-T2", "remudero", "W1-T999"));
  assert.throws(read, /depends_on unknown task 'W1-T999'/, "an id that neither plan holds is still refused");
  writeFileSync(join(dir, "plan", "tasks.yaml"), task("W1-T2", "product", "W1-T1"));
  assert.throws(read, /depends_on unknown task 'W1-T1'/, "the product's own task resolves in its own plan only");
});
