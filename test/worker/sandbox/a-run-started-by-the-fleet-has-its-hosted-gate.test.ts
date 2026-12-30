/**
 * W1-T18531: the hosted pre-open gate starts from `runTask`, the function the daemon and the CLI call. Each case drives one
 * implement run over a real origin, clone and worktree, and no spawn is injected: a guard that treats an injected spawn
 * differently hid this fault. A program named `claude`, first on PATH, plays the worker. The host's own gate child and GitHub are
 * stood in for too; the secret scan, the scratch push and the ledger row are the production ones.
 * The fleet's builds run in a run child, a process that drops the daemon's marker, and the pre-push checks used to be skipped
 * there. So criterion 1 starts that process and stands in for none of its pre-push checks.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { HOSTED_GATE_REF_PREFIX } from "#src/lib/preopen-gate-hosted.js";
import { writePlanSnapshot } from "#src/lib/run-child.js";
import { RUN_CHILD_SCHEMA, readStatus, runDir, writeSpec } from "#src/lib/run-child-contract.js";
import { withLiveSpawnAllowed } from "#src/lib/spawn-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { STOP_AT_PUSH, runUntilPush } from "#test/helpers/run-until-push.js";

/** Made up, and joined here so that this file holds no text a secret scan would match. */
const KEY = ["AKIA", "Q7ZX2M4N8P1R5T9V"].join("");

/** The stand-in for the Claude CLI: it answers the SDK's handshake, copies its run's `D.ts` into the build, and never opens the
 *  network. One file serves every run here, because the harness remembers where it found `claude`. */
const bin = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}hosted-gate-bin-`));
after(() => rmSync(bin, { recursive: true, force: true }));
writeFileSync(join(bin, "claude"), `#!${process.execPath}
const { copyFileSync, mkdirSync } = require("node:fs");
if (process.argv.includes("--version")) { console.log("2.1.0 (Claude Code)"); process.exit(0); }
const say = (message) => process.stdout.write(JSON.stringify({ session_id: "fixture", uuid: "fixture", ...message }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    say({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    const implement = JSON.stringify(message.message.content).includes("COMMIT_MESSAGE");
    if (implement) {
      mkdirSync("src", { recursive: true });
      copyFileSync("../../D.ts", "src/D.ts");
    }
    const text = implement ? "REPORT\\nCOMMIT_MESSAGE: feat(d): add the value\\n" : "RECON REPORT\\nOBSERVED: fixture\\n";
    say({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text }] } });
    say({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0, num_turns: 1, usage: {} });
  }
});
`, { mode: 0o755 });

/** Starts one run in a real run child, as the daemon does, and returns the message the run ended with. */
function runInChild(root: string, installRoot: string): string {
  const state = join(root, "state");
  const runId = "run-D-1";
  const dir = runDir(state, runId);
  mkdirSync(dir, { recursive: true });
  const snapshot = writePlanSnapshot(state, []);
  writeSpec(dir, {
    schema: RUN_CHILD_SCHEMA, taskId: "D", runId, instance: "fixture", engine: { sourceHash: "a".repeat(64), sha: "b".repeat(40) },
    planSnapshotPath: snapshot.path, reservationId: "reservation-1", options: { skipGitSync: true },
  });
  const driver = join(root, "driver.mjs");
  writeFileSync(driver, `
import { runChildMain } from "file://${REPO_ROOT}/src/run-child-main.ts";
import { runUntilPush } from "file://${REPO_ROOT}/test/helpers/run-until-push.ts";
const paths = ${JSON.stringify({ root, installRoot, claudeBin: join(bin, "claude") })};
process.exit(await runChildMain(process.argv.slice(2), {
  loadRunPath: async () => ({}), env: {}, runTask: (id, options) => runUntilPush(id, options, paths),
}));
`);
  // The daemon's own marker is set, as in the environment it hands down. A test's or a worker's marker would outrank the child's.
  const env: NodeJS.ProcessEnv = { ...process.env, REMUDERO_DAEMON_PROCESS: "1" };
  for (const name of ["NODE_TEST_CONTEXT", "REMUDERO_WORKER_SCOPE"]) delete env[name];
  env.NODE_V8_COVERAGE = undefined; // delete is a no-op under a coverage session
  const child = spawnSync(process.execPath, ["--import", "tsx", driver, "--run-dir", dir], { cwd: REPO_ROOT, env, encoding: "utf8" });
  const status = readStatus(dir);
  assert.ok(status.ok && (status.value.failure || status.value.result), `the child wrote no failure or result: ${child.stderr}`);
  return status.value.failure?.message ?? `verdict: ${status.value.result?.verdict}`;
}

/** One run of task D whose worker writes `text`: in a run child, or here with the pre-push checks stood in for. `scanFrom` is the
 *  commit the scan starts at, main when absent. */
async function build(t: TestContext, { text, scanFrom, core = "remudero", child = false, ends = STOP_AT_PUSH }: {
  text: string; scanFrom?: string; core?: string; child?: boolean; ends?: typeof STOP_AT_PUSH | "verdict: failed";
}) {
  // A worker's home may not sit inside a git work tree, so the run's root is a plain folder.
  const root = { dir: mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}hosted-gate-`)) };
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  // Worktrees share the test checkout's node_modules; give the synthetic repo the same lockfile identity so
  // its dependency link is a faithful setup rather than a best-effort mismatch warning.
  const dependencyRoot = dirname(realpathSync(join(REPO_ROOT, "node_modules")));
  for (const file of ["package.json", "package-lock.json"]) cpSync(join(dependencyRoot, file), join(seed.dir, file));
  seed.git("add", "package.json", "package-lock.json");
  seed.git("commit", "--quiet", "-m", "match dependency manifest");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const install = gitRepo({ scope: t });
  install.addRemote("origin", `https://github.com/acme/${core}.git`);
  cpSync(join(REPO_ROOT, "settings"), join(install.dir, "settings"), { recursive: true });
  const repo = gitRepo({ cloneFrom: origin.dir, scope: t });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root.dir, "repos"));
  renameSync(repo.dir, join(root.dir, "repos", "remudero"));
  // Origin keeps the name of every ref it was ever sent, so a scratch ref that is deleted again still shows.
  const received = join(root.dir, "received.log");
  writeFileSync(received, "");
  writeFileSync(join(origin.dir, "hooks", "post-receive"), `#!/bin/sh\ncat >> '${received}'\n`, { mode: 0o755 });
  const planPath = join(root.dir, "tasks.yaml");
  writeFileSync(planPath, "- id: D\n  title: hosted gate fixture\n  repo: remudero\n  type: implement\n  verify: auto\n" +
    "  risk: medium\n  origin: test\n  status: queued\n  files: [src/D.ts]\n");

  const gh = ghShim([{ when: "/dispatches", stdout: "" }, { when: "/runs?", stdout: '{"workflow_runs":[]}' }]);
  writeFileSync(join(root.dir, "D.ts"), text);
  const home = join(root.dir, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }));
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: join(bin, "claude"), root: root.dir }));
  mkdirSync(join(install.dir, "hooks"));
  writeFileSync(join(install.dir, "hooks", "pre-push"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const env = { HOME: home, PATH: `${bin}:${gh.dir}:${process.env.PATH}`, RMD_HARNESS_HOOKS_DIR: join(install.dir, "hooks") };
  const saved = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const dir of [gh.dir, root.dir]) rmSync(dir, { recursive: true, force: true });
  });

  if (child) assert.match(runInChild(root.dir, install.dir), new RegExp(ends));
  else {
    const run = withLiveWritesAllowed(() => withLiveSpawnAllowed(() => runUntilPush("D", {}, {
      root: root.dir, installRoot: install.dir, claudeBin: join(bin, "claude"),
      runPushGate: async (cwd, onScanned) => {
        const at = (rev: string) => seed.git("-C", cwd, "rev-parse", rev);
        const key = { tree: at("HEAD^{tree}"), head: at("HEAD"), base: scanFrom ?? at("origin/main"), recipe: "fixture" };
        onScanned?.(key);
        return { kind: "pass", reused: false, key };
      },
    })));
    if (ends === STOP_AT_PUSH) await assert.rejects(run, new RegExp(STOP_AT_PUSH));
    else assert.equal((await run).verdict, "failed");
  }
  const head = readFileSync(join(root.dir, "gated-head"), "utf8");

  const rows = readFileSync(join(root.dir, "state", "ledger.ndjson"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === "implement.preopen_gate");
  const refs = readFileSync(received, "utf8").trim().split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string, string]);
  return { rows, row: rows[0]!, head, refs, events: gh.calls().filter((call) => call.includes("/dispatches")) };
}

test("W1-T18531 criterion 1: a run started through runTask sends its committed head to the hosted gate, and its row says so", async (t) => {
  const { rows, row, head, refs, events } = await build(t, { text: "export const value = 1;\n", child: true });
  assert.deepEqual(rows.map((one) => one.result), ["pass"], "the host's own answer decides the build");
  assert.deepEqual([row.actor, row.push_gate], ["run_child", "pass"], "the run child asks its own pre-push checks");
  assert.equal(row.hosted_head, head);
  assert.equal(row.hosted_outcome, "never_started", "this GitHub took the event and lists no run for it");
  assert.equal(row.hosted_ref, "deleted");
  const ref = `${HOSTED_GATE_REF_PREFIX}${String(row.hosted_gate_id)}`;
  const none = "0".repeat(40);
  assert.deepEqual(refs, [[none, head, ref], [head, none, ref]], "the head goes to one scratch ref, which is deleted again");
  assert.equal(events.length, 1);
  assert.ok(events[0]!.includes("repos/acme/remudero/dispatches") && events[0]!.includes(head), events[0]);
});

test("W1-T18531 criterion 2: a run started through runTask sends nothing when a new commit holds a secret or the scan fails", async (t) => {
  await t.test("a new commit holds a secret", async (t) => {
    const { row, head, refs, events } = await build(t, { text: `export const key = "${KEY}";\n`, ends: "verdict: failed" });
    assert.equal(row.hosted_outcome, "not_pushed");
    assert.equal(row.hosted_reason, `a secret pattern matches the diff of ${head}`);
    assert.deepEqual([refs, events], [[], []]);
    assert.ok(!JSON.stringify(row).includes(KEY), "the row never holds the value");
  });
  await t.test("the run child's own pre-push checks see it first, in the build and in its repair round", async (t) => {
    const { rows, refs, events } = await build(t, { text: `export const key = "${KEY}";\n`, child: true, ends: "verdict: failed" });
    assert.deepEqual(rows.map((one) => [one.result, one.push_gate, one.hosted_outcome, one.hosted_reason]),
      Array(2).fill(["fail", "refused", "not_pushed", "the pre-push checks did not pass: refused"]));
    assert.deepEqual([refs, events], [[], []]);
    assert.ok(!JSON.stringify(rows).includes(KEY), "no row holds the value");
  });
  await t.test("the scan fails", async (t) => {
    const { row, refs, events } = await build(t, { text: "export const value = 1;\n", scanFrom: "d".repeat(40) });
    assert.equal(row.hosted_outcome, "not_pushed");
    assert.match(String(row.hosted_reason), /^the new commits could not be scanned for secrets: /);
    assert.deepEqual([refs, events], [[], []]);
  });
});

test("W1-T18531 criterion 3: a run of another repository than core still has no hosted gate", async (t) => {
  const { row, refs, events } = await build(t, { text: "export const value = 1;\n", core: "another" });
  assert.deepEqual(Object.keys(row).filter((field) => field.startsWith("hosted_")), []);
  assert.deepEqual([refs, events], [[], []]);
});
