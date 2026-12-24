/**
 * W1-T18531: the hosted pre-open gate starts from `runTask`, the function the daemon and the CLI call. Each case drives one
 * implement run over a real origin, clone and worktree, and no spawn is injected: a guard that treats an injected spawn
 * differently hid this fault. A program named `claude`, first on PATH, plays the worker. The host's own gate child, the pre-push
 * checks and GitHub are stood in for too; the secret scan, the scratch push and the ledger row are the production ones.
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { HOSTED_GATE_REF_PREFIX } from "#src/lib/preopen-gate-hosted.js";
import { runPreopenGate } from "#src/lib/preopen-gate.js";
import { withLiveSpawnAllowed } from "#src/lib/spawn-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

const STOP_AT_PUSH = "the fixture stops the run before its branch is pushed";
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

/** One run of task D whose worker writes `text`. `scanFrom` is the commit the scan starts at, main when absent. */
async function build(t: TestContext, { text, scanFrom, core = "remudero" }: { text: string; scanFrom?: string; core?: string }) {
  // A worker's home may not sit inside a git work tree, so the run's root is a plain folder.
  const root = { dir: mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}hosted-gate-`)) };
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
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
  mkdirSync(join(root.dir, "hooks"));
  const env = { HOME: home, PATH: `${bin}:${gh.dir}:${process.env.PATH}`, RMD_HARNESS_HOOKS_DIR: join(root.dir, "hooks") };
  const saved = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const dir of [gh.dir, root.dir]) rmSync(dir, { recursive: true, force: true });
  });

  let head = "";
  await assert.rejects(withLiveWritesAllowed(() => withLiveSpawnAllowed(() => runTask("D", {
    owner: "acme",
    config: { claudeBin: join(bin, "claude"), root: root.dir, installRoot: install.dir, workerProviders: { harnessCommitsImplement: true } },
    skipGitSync: true, planPath, handOffAtPrOpen: true,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "hosted-gate-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async (token) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    readHeadShaForProvenance: () => "c".repeat(40),
    coveragePrecheckPorts: { changedFiles: () => [] },
    implementPush: async () => { throw new Error(STOP_AT_PUSH); },
    preopenGateRunner: (path, deps) => runPreopenGate(path, {
      ...deps,
      runGate: async () => ({ exitCode: 0 }),
      runPushGate: async (cwd) => {
        const at = (rev: string) => seed.git("-C", cwd, "rev-parse", rev);
        head = at("HEAD");
        return { kind: "pass", reused: false, key: { tree: at("HEAD^{tree}"), head, base: scanFrom ?? at("origin/main"), recipe: "fixture" } };
      },
    }),
  }))), new RegExp(STOP_AT_PUSH));

  const rows = readFileSync(join(root.dir, "state", "ledger.ndjson"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === "implement.preopen_gate");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.result, "pass", "the host's own answer decides the build");
  const refs = readFileSync(received, "utf8").trim().split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string, string]);
  return { row: rows[0]!, head, refs, events: gh.calls().filter((call) => call.includes("/dispatches")) };
}

test("W1-T18531 criterion 1: a run started through runTask sends its committed head to the hosted gate, and its row says so", async (t) => {
  const { row, head, refs, events } = await build(t, { text: "export const value = 1;\n" });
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
    const { row, head, refs, events } = await build(t, { text: `export const key = "${KEY}";\n` });
    assert.equal(row.hosted_outcome, "not_pushed");
    assert.equal(row.hosted_reason, `a secret pattern matches the diff of ${head}`);
    assert.deepEqual([refs, events], [[], []]);
    assert.ok(!JSON.stringify(row).includes(KEY), "the row never holds the value");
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
