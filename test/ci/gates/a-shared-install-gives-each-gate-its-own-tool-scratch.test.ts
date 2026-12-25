/**
 * W1-T19005 — A PRODUCT'S CHECKS RUN IN THE PRE-OPEN SANDBOX.
 *
 * On 2026-12-25 every Vite and Vitest step of a product build failed there: `node_modules` is a link to an install other
 * worktrees share, mounted read-only, and Vite writes its bundled config to `node_modules/.vite-temp`. The same gate has
 * no network, so an `npm audit` step was handed to the worker as a failure it could not repair.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createPreflightStepLog, preflightStepLogPlan } from "#src/lib/ci-parity.js";
import {
  defaultGateContainment, findOnPath, preopenGateEnv, preopenGateLedgerFields, preopenGateSandboxArgv, readGateSummary, readPreflightStepLog, runPreopenGate,
  type GateContainInput,
} from "#src/lib/preopen-gate.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** An install shared by link, and one gate input per worktree that links to it. */
function shared(tool: string | undefined, worktrees = 1): { install: string; inputs: GateContainInput[] } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19005-`)));
  dirs.push(root);
  const install = join(root, "deps", "product", "hash", "node_modules");
  mkdirSync(join(install, tool ?? "left-pad"), { recursive: true });
  const harnessRoot = join(root, "harness");
  mkdirSync(harnessRoot);
  const inputs = Array.from({ length: worktrees }, (_, i) => {
    const cwd = join(root, "worktrees", `run-${i}`);
    const home = join(root, `home-${i}`);
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home);
    symlinkSync(install, join(cwd, "node_modules"));
    return { cwd, home, harnessRoot, env: preopenGateEnv(home, { PATH: process.env.PATH }) };
  });
  return { install, inputs };
}

const writable = (argv: string[]): [string, string][] =>
  argv.flatMap((flag, i) => (flag === "--bind" ? [[argv[i + 1]!, argv[i + 2]!] as [string, string]] : []));

/** The kind of the mount that decides `path`: bwrap mounts in order, so the last one that holds it wins. */
function mountOf(argv: string[], path: string): string | undefined {
  return argv.filter((flag, i) => (flag === "--bind" || flag === "--ro-bind") && path.startsWith(`${argv[i + 2]!}/`)).at(-1);
}

for (const tool of ["vite", "vitest"]) {
  test(`W1-T19005: a shared install with ${tool} gives each gate its own scratch folders and stays read-only`, () => {
    const { install, inputs } = shared(tool, 2);
    const seen = inputs.map((input) => {
      const argv = preopenGateSandboxArgv(input, {});
      const own = writable(argv).filter(([, to]) => to.startsWith(install));
      assert.deepEqual(own.map(([, to]) => to), [join(install, ".vite-temp"), join(install, ".vite")], "only the two scratch folders are writable");
      for (const [from] of own) assert.ok(from.startsWith(`${input.home}/`), `${from} is in this gate's own HOME`);
      const readOnly = argv.findIndex((flag, i) => flag === "--ro-bind" && argv[i + 2] === install);
      assert.ok(readOnly >= 0 && readOnly < argv.indexOf(own[0]![0]), "the read-only install is mounted first, the folders on top of it");
      return own.map(([from]) => from);
    });
    assert.equal(new Set(seen.flat()).size, 4, "two gates share no folder");
  });
}

test("W1-T19005: an install without Vite, or one the worktree owns, gets no extra mount", () => {
  const { install, inputs } = shared(undefined);
  assert.deepEqual(writable(preopenGateSandboxArgv(inputs[0]!, {})).filter(([, to]) => to.startsWith(install)), []);
  assert.deepEqual(readdirSync(install), ["left-pad"], "nothing was made in the shared install");
  const owned = shared("vite").inputs[0]!;
  rmSync(join(owned.cwd, "node_modules"));
  mkdirSync(join(owned.cwd, "node_modules", "vite"), { recursive: true });
  assert.ok(!writable(preopenGateSandboxArgv(owned, {})).some(([, to]) => to.includes(".vite")));
});

test("W1-T19005: a scratch name the install holds as a file is left alone", () => {
  const { install, inputs } = shared("vite");
  writeFileSync(join(install, ".vite-temp"), "not a folder");
  assert.deepEqual(writable(preopenGateSandboxArgv(inputs[0]!, {})).filter(([, to]) => to.startsWith(install)).map(([, to]) => to), [join(install, ".vite")]);
});

test("W1-T19005: inside the real sandbox a config can be written, and the shared install cannot", async (t) => {
  const { install, inputs } = shared("vite");
  const input = inputs[0]!;
  const argv = preopenGateSandboxArgv(input, {});
  assert.equal(mountOf(argv, join(install, ".vite-temp", "config.mjs")), "--bind", "a config lands on a writable mount");
  assert.equal(mountOf(argv, join(install, "planted.js")), "--ro-bind", "the install itself does not");
  // A proof runs inside a sandbox that cannot start another one, so there the mount table above is the whole answer.
  if (findOnPath("bwrap") === null) return void t.diagnostic("bwrap is not installed on this host");
  const contain = await defaultGateContainment(input, { parentEnv: {} });
  if (contain.mode !== "sandboxed") return void t.diagnostic(`bwrap cannot create a namespace here: ${contain.reason}`);
  const script = `const fs = require("fs");
    fs.mkdirSync("node_modules/.vite-temp", { recursive: true });
    fs.writeFileSync("node_modules/.vite-temp/config.mjs", "export default 1");
    try { fs.writeFileSync("node_modules/planted.js", ""); console.log("INSTALL WRITABLE"); } catch (error) { console.log(error.code); }`;
  const ran = spawnSync("bwrap", [...contain.argv, process.execPath, "-e", script], { env: input.env, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "EROFS");
  assert.deepEqual(readdirSync(join(install, ".vite-temp")), [], "the shared folder stays empty");
  assert.ok(existsSync(join(input.home, ".rmd-tool-scratch", ".vite-temp", "config.mjs")), "the file went to this gate's own HOME");
});

const UNREACHED = "FAIL — project:security\n> product@0.1.0 security\n> npm audit --audit-level=low\n\n" +
  "npm warn audit request to https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org\n" +
  "npm error audit endpoint returned an error";

type Step = { name: string; ok: boolean; detail: string };

/** The gate as a product's build gets it: the light launch, with the step log the product's own preflight writes. */
async function gateOf(steps: Step[], loggedSteps: Step[] = steps) {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19005-home-`));
  dirs.push(home);
  const file = join(home, "preflight-summary.json");
  writeFileSync(file, JSON.stringify({ finishedAt: new Date(Date.now() + 1000).toISOString(), steps }));
  const log = createPreflightStepLog(join(home, "steps.ndjson"));
  const planned = preflightStepLogPlan(["--fast", "--light"], false);
  log.plan(planned.phases, planned.fastJobs, planned.lightSkipped);
  if (loggedSteps.length > 0) log.phase("default", { ok: loggedSteps.every((step) => step.ok), steps: loggedSteps }, 1_000);
  return runPreopenGate("/nowhere", {
    runGate: async () => ({ exitCode: steps.every((step) => step.ok) ? 0 : 1, containment: "sandboxed", gateMode: "light",
      summary: readGateSummary(file, 0), stepLog: readPreflightStepLog(log.path) }),
    runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }), scanProcfsWrites: () => [],
  });
}

test("W1-T19005: a product's green checks are a pass, and a gate with no record of them is not", async () => {
  const green = [{ name: "project:test", ok: true, detail: "PASS" }];
  assert.equal((await gateOf(green)).kind, "pass");
  const unrecorded = await gateOf(green, []);
  assert.equal(unrecorded.kind === "unmeasured" ? unrecorded.reason : unrecorded.kind, "light gate: no record of phase:default");
});

test("W1-T19005: an audit that never reached the registry is named on the row and not handed to the worker", async () => {
  const audit = { name: "project:security", ok: false, detail: UNREACHED };
  const alone = await gateOf([{ name: "project:test", ok: true, detail: "PASS" }, audit]);
  assert.equal(alone.kind, "pass", "every step that can run here passed");
  assert.deepEqual(preopenGateLedgerFields(alone).unmeasured_steps, ["project:security: the sandbox has no network"]);
  const cut = await gateOf([{ name: "project:test", ok: true, detail: "PASS" }, audit], []);
  assert.equal(cut.kind, "unmeasured", "a gate that lost its record is no pass");
  assert.deepEqual(preopenGateLedgerFields(cut).unmeasured_steps, ["project:security: the sandbox has no network"], "and it still names the audit");

  const beside = await gateOf([audit, { name: "project:test", ok: false, detail: "AssertionError: 1 !== 2" }]);
  assert.equal(beside.kind, "fail");
  assert.deepEqual(beside.kind === "fail" ? beside.failedSteps : [], ["project:test"]);
  assert.deepEqual(preopenGateLedgerFields(beside).unmeasured_steps, ["project:security: the sandbox has no network"]);

  const broken = await gateOf([audit, { name: "project:build", ok: false, detail: "EROFS: read-only file system, mkdir '/srv/node_modules/.x'" }]);
  assert.equal(broken.kind === "unmeasured" ? broken.reason : broken.kind, "environment: project:build", "a sandbox failure still leaves the gate unmeasured");
});

test("W1-T19005: an audit that found a vulnerability is still the build's failure", async () => {
  const gate = await gateOf([{ name: "project:security", ok: false, detail: "# npm audit report\n\nleft-pad  <1.0.0\nSeverity: high\n\n1 high severity vulnerability" }]);
  assert.deepEqual(gate.kind === "fail" ? gate.failedSteps : gate.kind, ["project:security"]);
  const refused = await gateOf([{ name: "project:security", ok: false, detail: UNREACHED.replace("getaddrinfo EAI_AGAIN registry.npmjs.org", "500 Internal Server Error") }]);
  assert.deepEqual(refused.kind === "fail" ? refused.failedSteps : refused.kind, ["project:security"], "any other failure of the audit still fails the gate");
  const ownCode = await gateOf([{ name: "project:test", ok: false, detail: "Error: getaddrinfo EAI_AGAIN api.example.test" }]);
  assert.deepEqual(ownCode.kind === "fail" ? ownCode.failedSteps : ownCode.kind, ["project:test"], "a network error outside npm audit is not excused");
});
