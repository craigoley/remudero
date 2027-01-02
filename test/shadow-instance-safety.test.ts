import { captureSelectedRegistryIntent, qualifySelectedRegistryIntent, selectedRegistryObserverFromIntent, withSelectedRegistryContext, type SelectedRegistryIntent } from "#src/lib/selected-registry-consumers.js";
import { loadPlan } from "#src/lib/plan.js";
import { runChildMain } from "#src/run-child-main.js";
import { RUN_CHILD_SCHEMA, writeSpec } from "#src/lib/run-child-contract.js";
import { applyOperatorMergeHold } from "#src/lib/operator-merge-hold.js";
import { automergeHoldFromLedger } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { main } from "#src/run-task.js";
import { withTempDir } from "#src/lib/tmp.js";
import { PassThrough } from "node:stream";
import { query, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import * as runtimeRegistry from "#src/lib/instance-registry-selection.js";
import { observeSelectedMode } from "#src/lib/instance-mode.js";
import { daemonCommand } from "#src/cli/commands/daemon.js";
import { runTask as directRunTask } from "#src/cli/commands/run-task-verb.js";
import { spawnCodexWorker, spawnFoundryClaudeWorker, spawnOpenWeightWorker, type OpenWeightSpawnArgs } from "#src/lib/worker-provider.js";
import { deployLedgerPath, realDeployDeps, realDeploySensorsAsync } from "#src/lib/deployer.js";
import type { SweepDeps } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import * as modeRuntime from "#src/lib/instance-mode.js";
import * as workerRuntime from "#src/lib/worker.js";
import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, renderWorkerSettings, spawnWorker,
  startWorkerEgressProxy, type SpawnWorkerArgs } from "#src/lib/worker.js";

import { parseInstanceRegistry } from "../src/lib/instance-registry.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";
import { withLiveWritesAllowed } from "../src/lib/live-write-guard.js";
import type { OpenPrView } from "../src/lib/sweep.js";
import type { Config } from "../src/lib/config.js";
import type { Plan } from "../src/lib/plan.js";
import type { WorkerResult } from "../src/lib/worker.js";
import { withGhShim, withoutRegistrySelection } from "#test/helpers/gh-shim.js";
import { resolveOwnerRepoAt } from "#src/lib/owner-repo.js";
import { gitRepo } from "./helpers/git-repo.js";
import {
  buildSweepEffects,
  ghPrCreateFillCommand,
  instanceMode,
  readInstanceRegistryText,
  resolveShadowInstanceArmPermission,
  runTask,
  shadowLiveWouldHaveDone,
} from "../src/run-task.js";

test("selected runtime CLI entry refuses invalid input without changing unselected read-only dispatch", async (t) => withTempDir("selected-runtime-cli", async root => {
  const fixture = { selected: join(root, "selected.yaml") }, prior = process.env.RMD_INSTANCE_REGISTRY,
    priorSelected = process.env.RMD_SELECTED_INSTANCE_REGISTRY, argv = process.argv;
  writeFileSync(fixture.selected, "instances:\n  fixture:\n    github_repo: owner/repo\n    mode: shadow\n");
  const reachedExit = new Error("contained CLI exit");
  let code: number | string | undefined;
  t.mock.method(process, "exit", ((value?: number | string): never => { code = value; throw reachedExit; }) as typeof process.exit);
  t.mock.method(process.stderr, "write", (_chunk: unknown, encodingOrDone?: unknown, done?: unknown) => {
    const callback = typeof encodingOrDone === "function" ? encodingOrDone : done;
    if (typeof callback === "function") callback();
    return true;
  });
  process.argv = [process.execPath, "rmd", "daemon"];
  try {
    delete process.env.RMD_SELECTED_INSTANCE_REGISTRY;
    process.env.RMD_INSTANCE_REGISTRY = "";
    await assert.rejects(main(), /selected instance registry unavailable/);
    assert.equal(code, undefined, "invalid selection stops before the actual dispatch exit");
    process.argv = [process.execPath, "rmd", "gh", "missing-separator"];
    for (const selected of [undefined, fixture.selected, ""]) {
      if (selected === undefined) delete process.env.RMD_INSTANCE_REGISTRY; else process.env.RMD_INSTANCE_REGISTRY = selected;
      await assert.rejects(main(), error => error === reachedExit);
      assert.equal(code, 2, "read-only recovery dispatch must not become a global selected-configuration hold");
    }
  } finally {
    process.argv = argv;
    if (prior === undefined) delete process.env.RMD_INSTANCE_REGISTRY; else process.env.RMD_INSTANCE_REGISTRY = prior;
    if (priorSelected === undefined) delete process.env.RMD_SELECTED_INSTANCE_REGISTRY; else process.env.RMD_SELECTED_INSTANCE_REGISTRY = priorSelected;
  }
}));

const SELECTED_INSTALL_ROOT = REPO_ROOT;

const registry = (mode?: string) => [
  "instances:",
  "  worker:",
  "    github_repo: owner/repo",
  ...(mode ? [`    mode: ${mode}`] : []),
  "",
].join("\n");

type RuntimeRegistryRunner = <T>(operation: () => T | Promise<T>, input?: { envPath?: string; instanceName?: string }) => Promise<T>;
function runtimeRegistryRunner(): RuntimeRegistryRunner {
  const run = Reflect.get(runtimeRegistry, "withInstanceRegistryRuntime");
  assert.equal(typeof run, "function", "production invocation binding must exist, not a supplied current-subject fixture");
  return run as RuntimeRegistryRunner;
}
function runtimeRegistryFixture(mode = "shadow") {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}runtime-registry-`));
  const selected = join(root, "private.yaml");
  const legacy = registry("live");
  mkdirSync(join(root, ".remudero"));
  writeFileSync(join(root, ".remudero", "daemon-instances.yaml"), legacy);
  writeFileSync(selected, registry(mode));
  return { root, selected, legacy, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("private registry selection reaches real host and daemon readers: actual entry points", async () => {
  const fixture = runtimeRegistryFixture(), prior = process.env.RMD_INSTANCE_REGISTRY,
    priorSelected = process.env.RMD_SELECTED_INSTANCE_REGISTRY;
  const reachedHost = new Error("contained host boundary reached");
  let reads = 0, observed: string | undefined;
  const host = new Proxy({}, { get: () => {
    reads++;
    observed = instanceMode("owner/repo", readInstanceRegistryText(fixture.root));
    throw reachedHost;
  } });
  const entries = [
    () => daemonCommand([], {}, host as Parameters<typeof daemonCommand>[2]),
    () => directRunTask("fixture", {}, host as Parameters<typeof directRunTask>[2]),
  ];
  try {
    for (const enter of entries) {
      delete process.env.RMD_SELECTED_INSTANCE_REGISTRY;
      process.env.RMD_INSTANCE_REGISTRY = "";
      const before = reads;
      await assert.rejects(enter(), /selected instance registry unavailable/);
      assert.equal(reads, before, "explicit invalid legacy selection must not touch the command host");
      process.env.RMD_INSTANCE_REGISTRY = fixture.selected;
      await assert.rejects(enter(), error => error === reachedHost);
      assert.equal(observed, "shadow", "legacy selected-path alias keeps working during transition");
      delete process.env.RMD_INSTANCE_REGISTRY;
      await assert.rejects(enter(), error => error === reachedHost);
      assert.equal(observed, "live", "genuine absence retains the existing legacy reader");

      process.env.RMD_INSTANCE_REGISTRY = join(fixture.root, ".remudero", "daemon-instances.yaml");
      process.env.RMD_SELECTED_INSTANCE_REGISTRY = fixture.selected;
      await assert.rejects(enter(), error => error === reachedHost);
      assert.equal(observed, "shadow", "explicit selection wins while the old variable remains the legacy catalog");
      process.env.RMD_SELECTED_INSTANCE_REGISTRY = join(fixture.root, "missing-selected.yaml");
      const beforeInvalid = reads;
      await assert.rejects(enter(), /selected instance registry unavailable/);
      assert.equal(reads, beforeInvalid, "an invalid explicit selection never falls back to the valid legacy catalog");
      process.env.RMD_SELECTED_INSTANCE_REGISTRY = "";
      await assert.rejects(enter(), /selected instance registry unavailable/);
      assert.equal(reads, beforeInvalid, "an explicitly empty selected path remains present and refuses without reading the legacy catalog");
      delete process.env.RMD_SELECTED_INSTANCE_REGISTRY;
      await assert.rejects(enter(), error => error === reachedHost);
      assert.equal(observed, "live", "absence of the new variable retains the old catalog-path fallback");
    }
  } finally {
    if (prior === undefined) delete process.env.RMD_INSTANCE_REGISTRY; else process.env.RMD_INSTANCE_REGISTRY = prior;
    if (priorSelected === undefined) delete process.env.RMD_SELECTED_INSTANCE_REGISTRY; else process.env.RMD_SELECTED_INSTANCE_REGISTRY = priorSelected;
    fixture.cleanup();
  }
});

test("selected runtime binding reaches the existing default mode reader", async () => {
  const fixture = runtimeRegistryFixture();
  try {
    const run = runtimeRegistryRunner();
    assert.equal(readInstanceRegistryText(fixture.root), fixture.legacy, "healthy unselected legacy positive control");
    await run(async () => {
      assert.equal(readInstanceRegistryText(fixture.root), registry("shadow"));
      assert.equal(instanceMode("owner/repo", readInstanceRegistryText(fixture.root)), "shadow");
      assert.throws(() => instanceMode("other/repo", readInstanceRegistryText(fixture.root)), /selected instance registry unavailable/);
      let effects = 0;
      assert.equal(await observeSelectedMode(undefined, "arm", () => { effects++; return "independent-owner-hold"; }), "independent-owner-hold");
      assert.equal(effects, 1, "runtime configuration binding is not an observation toggle or publication permission");
    }, { envPath: fixture.selected, instanceName: "worker" });
    assert.equal(readInstanceRegistryText(fixture.root), fixture.legacy, "completion does not change the ambient legacy reader");
  } finally { fixture.cleanup(); }
});

test("selected runtime private file binds canonical identity and refuses aliasable hardlinks", async () => {
  const fixture = runtimeRegistryFixture();
  try {
    const run = runtimeRegistryRunner(), link = join(fixture.root, "hardlink.yaml");
    linkSync(fixture.selected, link);
    await assert.rejects(run(() => undefined, { envPath: fixture.selected }), /selected instance registry unavailable/,
      "an existing hardlink bypasses a pathname-only OS denial");
    unlinkSync(link);
    const privateFile = Reflect.get(runtimeRegistry, "runtimeInstanceRegistryPrivateFile");
    assert.equal(typeof privateFile, "function", "only the trusted invocation may obtain the actual canonical file");
    const parent = join(fixture.root, "parent");
    symlinkSync(fixture.root, parent);
    await run(async () => {
      assert.equal(privateFile(), fixture.selected, "deny the physical file, not merely a symlink spelling");
      const replacement = join(fixture.root, "replacement.yaml");
      writeFileSync(replacement, readFileSync(fixture.selected));
      renameSync(replacement, fixture.selected);
      await assert.rejects(runtimeRegistry.assertInstanceRegistryRuntimeCurrent(), /selected instance registry unavailable/,
        "same bytes at a replacement inode are still revised evidence");
    }, { envPath: join(parent, "private.yaml") });
    assert.equal(privateFile(), undefined, "a later worker cannot inherit the completed invocation's private target");
  } finally { fixture.cleanup(); }
});

test("selected runtime canonical identity lookup shares the bounded read deadline", async () => {
  const fixture = runtimeRegistryFixture();
  let effects = 0;
  try {
    const io = { ...runtimeRegistry.registryFileIO, canonicalPath: async (path: string) => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return runtimeRegistry.registryFileIO.canonicalPath!(path);
    } };
    await assert.rejects(runtimeRegistry.withInstanceRegistryRuntime(() => { effects++; },
      { envPath: fixture.selected, timeoutMs: 10 }, io), /selected instance registry unavailable \(timeout\)/);
    assert.equal(effects, 0, "late physical identity is not permission to start a selected effect");
    await new Promise(resolve => setTimeout(resolve, 70));
  } finally { fixture.cleanup(); }
});

test("selected invocation refuses unreadable input transport and invalid target identities before effects", async () => {
  const fixture = runtimeRegistryFixture();
  let effects = 0;
  try {
    const input = { envPath: fixture.selected, get requiredCapabilities(): readonly string[] { throw new Error(fixture.selected); } };
    const brokenIO = new Proxy(runtimeRegistry.registryFileIO, { get(target, property) {
      if (property === "lstat") throw new Error(fixture.selected);
      return Reflect.get(target, property);
    } });
    for (const operation of [
      () => runtimeRegistry.withInstanceRegistryRuntime(() => { effects++; }, input),
      () => runtimeRegistry.withInstanceRegistryRuntime(() => { effects++; }, { envPath: fixture.selected }, brokenIO),
    ]) await assert.rejects(operation(), /selected instance registry unavailable \(input_unreadable\)/);
    for (const instanceName of ["", "wrong/instance"]) {
      await assert.rejects(runtimeRegistryRunner()(() => { effects++; }, { envPath: fixture.selected, instanceName }), /selected instance registry unavailable \(invalid_instance\)/);
    }
    await runtimeRegistryRunner()(() => {
      for (const repo of ["", "owner//repo", "https://github.com/owner/repo"]) {
        assert.throws(() => instanceMode(repo, fixture.legacy), /selected instance registry unavailable \(target_missing_or_mismatched\)/);
      }
      assert.equal(instanceMode("owner/repo", fixture.legacy), "shadow", "healthy numeric-free repository syntax is still supported");
    }, { envPath: fixture.selected });
    assert.equal(effects, 0);
  } finally { fixture.cleanup(); }
});

test("selected runtime trusted launcher packet uses the real bounded child and immutable digest", async () => {
  const fixture = runtimeRegistryFixture();
  const script = 'const {pathToFileURL}=await import("node:url"); const m=await import(pathToFileURL(process.argv[1]).href); try { await m.withInstanceRegistryRuntime(()=>process.stdout.write(m.trustedInstanceRegistryLaunchPacket()), {envPath:process.env.RMD_INSTANCE_REGISTRY,instanceName:process.argv[2],expectedDigest:process.env.RMD_INSTANCE_REGISTRY_DIGEST}); } catch { process.exitCode=2; }';
  const invoke = (digest?: string, instance = "worker") => spawnSync(process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script, join(REPO_ROOT, "src/lib/instance-registry-selection.ts"), instance],
    { cwd: REPO_ROOT, env: { ...process.env, RMD_INSTANCE_REGISTRY: fixture.selected,
      ...(digest === undefined ? {} : { RMD_INSTANCE_REGISTRY_DIGEST: digest }) }, encoding: "utf8", timeout: 10000 });
  try {
    const first = invoke();
    assert.equal(first.status, 0, first.stderr);
    const packet = first.stdout.split("\n");
    assert.equal(packet.length, 6);
    assert.equal(packet[0], "rmd-private-registry-v1");
    assert.equal(packet[1], fixture.selected);
    for (const index of [2, 3, 4]) assert.match(packet[index]!, /^[a-f0-9]{64}$/);
    assert.equal(Buffer.from(packet[5]!, "base64").toString("utf8"), registry("shadow"));
    assert.equal(invoke(packet[2]).stdout, first.stdout, "same physical file and instance remain bound");
    assert.equal(invoke("0".repeat(64)).status, 2, "expected bytes are checked inside the actual default reader");
    assert.equal(invoke(undefined, "other").status, 2, "a same-repository or different-instance default is not a fallback");
    const replacement = join(fixture.root, "same-bytes.yaml");
    writeFileSync(replacement, readFileSync(fixture.selected)); renameSync(replacement, fixture.selected);
    const changed = invoke(packet[2]);
    assert.equal(changed.status, 0);
    assert.notEqual(changed.stdout.split("\n")[3], packet[3], "equal bytes never conceal a replacement physical identity");
  } finally { fixture.cleanup(); }
});

test("selected recycler default child checks the original parent digest and physical binding", async () => {
  const fixture = runtimeRegistryFixture();
  try {
    const packet = await runtimeRegistryRunner()(() => runtimeRegistry.trustedInstanceRegistryLaunchPacket(),
      { envPath: fixture.selected, instanceName: "worker" });
    const fields = packet.split("\n");
    const invoke = (digest = fields[2]!, binding = fields[3]!) => spawnSync("bash", ["-c",
      'source "$1"; selected_registry_init "$2" "$3" fixture', "selected-child-fixture",
      join(REPO_ROOT, "deploy/recycle-container.sh"), REPO_ROOT, "worker"],
      { cwd: REPO_ROOT, env: { ...process.env, RMD_INSTANCE_REGISTRY: fixture.selected,
        RMD_INSTANCE_REGISTRY_DIGEST: digest, RMD_INSTANCE_REGISTRY_LAUNCH_BINDING: binding }, encoding: "utf8", timeout: 10000 });
    const healthy = invoke(); assert.equal(healthy.status, 0, healthy.stderr);
    for (const [digest, binding] of [["", fields[3]!], ["0".repeat(64), fields[3]!], [fields[2]!, "0".repeat(64)]]) {
      const refused = invoke(digest, binding);
      assert.equal(refused.status, 2); assert.match(refused.stderr, /selected registry unavailable/);
      assert.equal(refused.stdout, ""); assert.equal(refused.stderr.includes(fixture.root), false);
    }
    const replacement = join(fixture.root, "replacement");
    writeFileSync(replacement, readFileSync(fixture.selected)); renameSync(replacement, fixture.selected);
    const replaced = invoke(); assert.equal(replaced.status, 2); assert.match(replaced.stderr, /revision_changed/);
  } finally { fixture.cleanup(); }
});

test("private registry selection reaches real host and daemon readers: default child adoption retains physical binding", async () => {
  const fixture = runtimeRegistryFixture();
  try {
    const packet = await runtimeRegistryRunner()(() => runtimeRegistry.trustedInstanceRegistryLaunchPacket(),
      { envPath: fixture.selected, instanceName: "worker" });
    const fields = packet.split("\n"), sameBytes = join(fixture.root, "another-file.yaml");
    writeFileSync(sameBytes, readFileSync(fixture.selected));
    const program = 'const m=await import("#src/lib/instance-registry-selection.js"); try { await m.withInstanceRegistryRuntime(()=>process.stdout.write("adopted")); } catch(error) { process.stderr.write(error.message); process.exitCode=2; }';
    const invoke = (path: string, binding = fields[4]!, name = "worker") => spawnSync(process.execPath,
      ["--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", "--input-type=module", "-e", program],
      { cwd: REPO_ROOT, env: { ...process.env, RMD_INSTANCE_REGISTRY: path, RMD_INSTANCE_NAME: name,
        RMD_INSTANCE_REGISTRY_DIGEST: fields[2], RMD_INSTANCE_REGISTRY_FILE_BINDING: binding }, encoding: "utf8", timeout: 10000 });
    const healthy = invoke(fixture.selected);
    assert.equal(healthy.status, 0, healthy.stderr); assert.equal(healthy.stdout, "adopted");
    for (const result of [invoke(sameBytes), invoke(fixture.selected, ""), invoke(fixture.selected, "0".repeat(64)),
      invoke(fixture.selected, fields[4], "another-instance")]) {
      assert.equal(result.status, 2, "a new invocation must verify the original host identity and instance");
      assert.equal(result.stdout, ""); assert.match(result.stderr, /selected instance registry unavailable/);
      assert.equal(result.stderr.includes(fixture.root), false);
    }
  } finally { fixture.cleanup(); }
});

test("selected supervisor hands immutable private identity only to its trusted recycler and redacts failures", async () => {
  const fixture = runtimeRegistryFixture(), calls: string[][] = [];
  const callerKinds: Array<string | undefined> = [], envs: NodeJS.ProcessEnv[] = [];
  const stateRoot = join(fixture.root, "selected-state");
  writeFileSync(fixture.selected, registry("shadow") + `    state_dir: ${stateRoot}\n    container_name: selected-container\n`);
  try {
    await runtimeRegistryRunner()(() => {
      const options: Parameters<typeof realDeployDeps>[0] = { installPath: fixture.root, stateRoot, daemonLabel: "fixture", serveLabel: "fixture-serve",
        servePort: 1, uid: 1, ledgerPath: join(stateRoot, "unused"), log: () => {},
        execFile: (cmd, args, execOptions) => { calls.push([cmd, ...args]); envs.push(execOptions?.env ?? {}); callerKinds.push(execOptions?.env.RMD_RECYCLE_CALLER); return ""; } };
      const deps = realDeployDeps(options), recycler = deps.restartBackends!().find(b => b.name === "recycle-container")!;
      options.instance = "retargeted";
      recycler.restart();
      const command = calls.at(-1)!;
      assert.equal(callerKinds.at(-1), "deploy-tick", "selected binding preserves the real recycler caller attribution");
      assert.ok(command.includes("worker"), "selected bytes, not the healthy public row, name the target");
      assert.equal(envs.at(-1)!.RMD_INSTANCE_REGISTRY, fixture.selected, "only this trusted host launcher receives the private selection");
      assert.equal(command.some(arg => arg.includes(fixture.selected)), false, "the private selection is not in argv");
      assert.match(envs.at(-1)!.RMD_INSTANCE_REGISTRY_DIGEST ?? "", /^[a-f0-9]{64}$/, "the original digest survives the handoff");
      assert.ok(envs.at(-1)!.RMD_INSTANCE_REGISTRY_LAUNCH_BINDING, "the original physical binding survives the handoff");
      calls.length = 0;
      assert.throws(() => deps.kickstart(), /selected instance registry unavailable/);
      assert.deepEqual(calls, [], "an unsupported launchctl route must refuse before a restart");
      const refused = realDeployDeps({ ...options, instance: "worker", execFile: () => { throw new Error(fixture.selected); } });
      assert.throws(() => refused.restartBackends!().find(b => b.name === "recycle-container")!.restart(), error => {
        assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
        assert.equal(error.message.includes(fixture.root), false, "exec failures must not quote private argv");
        return true;
      });
    }, { envPath: fixture.selected, instanceName: "worker" });
  } finally { fixture.cleanup(); }
});

test("private registry selection reaches real host and daemon readers: async deploy sensors retain the selected target", async () => {
  const fixture = runtimeRegistryFixture(), stateRoot = join(fixture.root, "selected-state"), calls: string[][] = [];
  writeFileSync(fixture.selected, registry("shadow") + `    state_dir: ${stateRoot}\n    container_name: selected-container\n`);
  try {
    await runtimeRegistryRunner()(async () => {
      const options: Parameters<typeof realDeployDeps>[0] = { installPath: fixture.root, stateRoot,
        daemonLabel: "fixture", serveLabel: "fixture-serve", servePort: 1, uid: 1,
        ledgerPath: join(stateRoot, "unused"), log: () => {},
        execFile: (command, args) => { calls.push([command, ...args]); return ""; } };
      const forbiddenGh = async (): Promise<string> => { throw new Error("unexpected external transport"); };
      const sensors = realDeploySensorsAsync(options, forbiddenGh);
      options.installPath = join(fixture.root, "retargeted-install");
      const pending = sensors.newestBakedSha();
      assert.equal(typeof pending.then, "function", "the actual async sensor adapter remains asynchronous");
      await pending;
      assert.ok(calls.some(args => args[0] === "git" && args.includes(fixture.root)),
        "the healthy control reaches the sensor transport with the original selected installation");
      assert.equal(calls.some(args => args.includes(options.installPath)), false,
        "the async factory retains its original selected installation snapshot");
      calls.length = 0;
      assert.throws(() => realDeploySensorsAsync({ ...options, instance: "different" }, forbiddenGh),
        /selected instance registry unavailable \(target_missing_or_mismatched\)/);
      assert.deepEqual(calls, [], "an invalid selected target refuses before any transport");
      writeFileSync(fixture.selected, registry("live") + `    state_dir: ${stateRoot}\n    container_name: selected-container\n`);
      assert.equal(runtimeRegistry.runtimeInstanceRegistryMode("owner/repo"), "shadow",
        "the synchronous invocation snapshot never adopts revised live bytes");
      await assert.rejects(runtimeRegistry.assertInstanceRegistryRuntimeCurrent(),
        /selected instance registry unavailable \(digest_mismatch\)/);
      assert.deepEqual(calls, [], "the asynchronous adoption check refuses before any transport");
    }, { envPath: fixture.selected, instanceName: "worker" });
  } finally { fixture.cleanup(); }
});

test("private registry selection reaches real host and daemon readers: actual sweep qualifies distinct state namespaces", async () => withGhShim([
  { when: "", stderr: "forbidden fixture transport", exit: 97 },
], async github => {
  const fixture = runtimeRegistryFixture(), containerRoot = join(fixture.root, "container-state");
  const hostRoot = "/srv/synthetic/selected-state", container = "synthetic-selected-worker";
  const image = "synthetic.invalid/selected-worker:current", sha = "a".repeat(40);
  const bin = github.dir, callsPath = join(fixture.root, "calls"), inspectPath = join(fixture.root, "inspect.json");
  mkdirSync(join(containerRoot, "state"), { recursive: true });
  mkdirSync(join(fixture.root, ".github", "workflows"), { recursive: true });
  const ledgerPath = join(containerRoot, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  writeFileSync(fixture.selected, registry("shadow") + `    state_dir: ${hostRoot}\n    container_name: ${container}\n    image: ${image}\n`);
  // Production readers resolve the REAL checkout's origin (its own sweep identity, the escalation route) and remember
  // the answer process-wide. The stub hands those reads to the real git, so a later test in this process never reads
  // this fixture's owner/repo back for the checkout it runs in.
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const stub = `#!${process.execPath}
const fs=require("node:fs"), path=require("node:path"), args=process.argv.slice(2), bin=path.basename(process.argv[1]);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify([bin,...args])+"\\n");
if(bin==="docker" && args[0]==="inspect") { process.stdout.write(fs.readFileSync(${JSON.stringify(inspectPath)})); }
else if(bin==="docker" && args[0]==="manifest") { process.stdout.write("{}"); }
else if(bin==="docker" && args[0]==="exec") { process.stdout.write(${JSON.stringify(sha)}); }
else if(bin==="git" && args[2]==="log") { process.stdout.write(${JSON.stringify(sha)}); }
else if(bin==="git" && args[2]==="show") { process.stdout.write(args[3].endsWith(":package-lock.json") ? '{"lockfileVersion":3,"packages":{"":{}}}' : '{}'); }
else if(bin==="git" && args[2]==="rev-list") { process.stdout.write(args.includes("--parents") ? ${JSON.stringify(sha)} : "0"); }
else if(bin==="git" && args[2]==="config" && args.at(-1)==="remote.origin.url" && !isLiveRoot(args[1])) { process.stdout.write("https://github.com/owner/repo.git"); }
else if(bin==="git" && args[2]==="config" && args.at(-1)==="remote.origin.url") { process.exitCode=require("node:child_process").spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" }).status ?? 1; }
else { process.stderr.write("forbidden fixture transport"); process.exitCode=97; }
function isLiveRoot(root) { try { return fs.realpathSync(root) === ${JSON.stringify(realpathSync(REPO_ROOT))}; } catch { return false; } }
`;
  for (const name of ["docker", "git", "az", "systemctl", "install-host-units.sh"]) writeFileSync(join(bin, name), stub, { mode: 0o755 });
  const calls = () => readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as string[]);
  try {
    await runtimeRegistryRunner()(async () => {
      const packet = runtimeRegistry.trustedInstanceRegistryLaunchPacket().split("\n");
      const inspect = { Name: `/${container}`, Config: { Env: ["RMD_INSTANCE_NAME=worker",
        "RMD_INSTANCE_REGISTRY=/home/node/Remudero/.remudero/daemon-instances.yaml",
        `RMD_SELECTED_INSTANCE_REGISTRY=${fixture.selected}`, `RMD_INSTANCE_REGISTRY_DIGEST=${packet[2]}`,
        `RMD_INSTANCE_REGISTRY_FILE_BINDING=${packet[4]}`] }, Mounts: [
        { Type: "bind", Source: hostRoot, Destination: containerRoot, RW: true },
        { Type: "bind", Source: "/srv/synthetic/private.yaml", Destination: fixture.selected, RW: false },
      ] };
      const logs: Array<Record<string, unknown>> = [];
      // The fixture names its sweep's own repository rather than reading it from the stubbed origin of the real checkout.
      const effects = buildSweepEffects({ owner: "owner", repo: "repo", localRepoName: "repo", repoRoot: fixture.root,
        config: { root: containerRoot, installRoot: fixture.root, claudeBin: "/bin/false" }, ledgerPath,
        runId: "selected-namespace-sweep", plan: { tasks: [], byId: new Map() } as Plan,
        readJsonImpl: async () => [], ghRunImpl: () => assert.fail("unexpected GitHub write"),
        log: (step, data) => { logs.push({ step, ...data }); } });
      const readFleetState = Reflect.get(effects, "readFleetState") as NonNullable<SweepDeps["readFleetState"]>;
      assert.equal(typeof readFleetState, "function", "the actual sweep factory composes the default fleet reader");
      const read = async (value: unknown) => {
        writeFileSync(inspectPath, typeof value === "string" ? value : JSON.stringify(value));
        writeFileSync(callsPath, ""); logs.length = 0;
        const state = await readFleetState([]);
        assert.deepEqual(github.calls(), [], "selected fleet reads must not invoke GitHub");
        return state;
      };
      const healthy = await read(inspect);
      assert.ok(healthy.rows.some(row => row.pipeline === "image"), "the real sweep default must collect image facts in the container namespace");
      assert.ok(healthy.rows.some(row => row.pipeline === "deploy"));
      assert.ok(calls().some(args => args[0] === "docker" && args[1] === "exec" && args[2] === container));
      assert.ok(calls().some(args => args[0] === "docker" && args[1] === "manifest" && args.includes(`synthetic.invalid/selected-worker:${sha}`)));
      assert.equal(calls().some(args => args.includes("remudero-daemon")), false, "the public core is never an image fallback");
      const oldNameOnly = { ...inspect, Config: { Env: inspect.Config.Env.filter(line => !line.startsWith("RMD_SELECTED_INSTANCE_REGISTRY="))
        .map(line => line.startsWith("RMD_INSTANCE_REGISTRY=") ? `RMD_INSTANCE_REGISTRY=${fixture.selected}` : line) } };
      const compatible = await read(oldNameOnly);
      assert.ok(compatible.rows.some(row => row.pipeline === "image"), "an old-name-only container with the selected file remains readable");
      assert.ok(calls().some(args => args[0] === "docker" && args[1] === "manifest" && args.includes(`synthetic.invalid/selected-worker:${sha}`)),
        "the compatible container reaches the real image manifest reader");
      assert.throws(() => realDeployDeps({ installPath: fixture.root, stateRoot: containerRoot, ledgerPath,
        daemonLabel: "fixture", serveLabel: "fixture", servePort: 1, uid: 1 }), /selected instance registry unavailable/,
        "a synchronous supervisor cannot claim fresh asynchronous container binding");
      for (const invalid of ["invalid json", { ...inspect, Name: "/another-instance" },
        { ...inspect, Config: { Env: inspect.Config.Env.map(line => line.startsWith("RMD_SELECTED_INSTANCE_REGISTRY=")
          ? "RMD_SELECTED_INSTANCE_REGISTRY=" : line) } },
        { ...inspect, Config: { Env: inspect.Config.Env.map(line => line === "RMD_INSTANCE_NAME=worker" ? "RMD_INSTANCE_NAME=other" : line) } },
        { ...inspect, Mounts: inspect.Mounts.map((mount, i) => i === 0 ? { ...mount, Source: "/srv/synthetic/other-state" } : mount) },
        { ...inspect, Mounts: inspect.Mounts.map((mount, i) => i === 1 ? { ...mount, RW: true } : mount) },
        { ...inspect, Config: { Env: inspect.Config.Env.filter(line => !line.startsWith("RMD_INSTANCE_REGISTRY_FILE_BINDING=")) } }]) {
        const unknown = await read(invalid);
        assert.equal(unknown.rows.some(row => row.pipeline === "image" || row.pipeline === "deploy"), false);
        assert.ok(calls().length > 0, "an unknown result must actually inspect its corpus");
        assert.ok(calls().every(args => args[0] === "docker" && args[1] === "inspect"), "unqualified binding must not collect facts or launch anything");
      }
      assert.ok((await read(inspect)).rows.some(row => row.pipeline === "image"), "a valid new observation is a positive control after refusals");
      assert.equal(JSON.stringify(logs).includes(fixture.root), false, JSON.stringify(logs));
      writeFileSync(fixture.selected, readFileSync(fixture.selected, "utf8") + "\n# revised\n");
      const revised = await read(inspect);
      assert.equal(revised.rows.some(row => row.pipeline === "image" || row.pipeline === "deploy"), false);
      assert.deepEqual(calls(), [], "revised file evidence refuses before the Docker binding read");
    }, { envPath: fixture.selected, instanceName: "worker" });
  } finally {
    fixture.cleanup();
  }
}));

test("W1-T15636 criterion 1: after the actual-sweep fixture, the real checkout's owner still comes from its real origin", () => {
  // The sweep fixture above runs with a `git` stub first on the command search path that answers every origin read with owner/repo. A later test in
  // this process that resolves the real checkout (the selected-child CLI case) must not read that stub's answer back.
  const url = execFileSync("git", ["-C", REPO_ROOT, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
  const real = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/.exec(url);
  assert.ok(real, `positive control: the checkout has a parseable origin (${url})`);
  assert.deepEqual(resolveOwnerRepoAt(REPO_ROOT), { owner: real[1], repo: real[2] });
});

test("selected supervisor defaults cover target refusals derived waits and nested binding changes without live effects", async () => {
  const fixture = runtimeRegistryFixture(), stateRoot = join(fixture.root, "selected-state"), calls: string[][] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const selectedText = (mode: string) => registry(mode) + `    state_dir: ${stateRoot}\n    container_name: selected-container\n`;
  writeFileSync(fixture.selected, selectedText("shadow"));
  mkdirSync(join(stateRoot, "state", "inflight"), { recursive: true });
  writeFileSync(deployLedgerPath(stateRoot), JSON.stringify({ step: "implement.done", worker_duration_ms: 3000 }) + "\n");
  try {
    await runtimeRegistryRunner()(async () => {
      const options: Parameters<typeof realDeployDeps>[0] = { installPath: fixture.root, stateRoot, daemonLabel: "fixture", serveLabel: "fixture-serve",
        servePort: 1, uid: 1, ledgerPath: join(stateRoot, "unused"), log: () => {},
        execFile: (cmd, args, execOptions) => { calls.push([cmd, ...args]); envs.push(execOptions?.env ?? {}); return ""; } };
      for (const over of [{ stateRoot: join(fixture.root, "unselected-state") }, { instance: "different" }]) {
        assert.throws(() => realDeployDeps({ ...options, ...over }), /selected instance registry unavailable \(target_missing_or_mismatched\)/);
      }
      const deps = realDeployDeps(options), backends = deps.restartBackends!(), launchctl = backends.find(b => b.name === "launchctl")!, recycler = backends.find(b => b.name === "recycle-container")!;
      assert.equal(launchctl.probe(), false, "selected launchctl cannot borrow compatibility from a healthy host");
      assert.throws(() => deps.kickstartConsole!(), /selected instance registry unavailable \(launcher_unsupported\)/);
      assert.deepEqual(calls.map(args => args.slice()), [], "every unsupported restart and mismatched target refuses before transport");
      recycler.restart();
      assert.equal(calls.length, 1); assert.equal(calls[0]![0], "bash");
      assert.match(envs[0]!.RMD_RECYCLE_WAIT_S ?? "", /^[1-9]\d*$/, "actual on-disk duration selects the derived wait");
      assert.equal(calls[0]!.includes("-c"), false, "the wait is not in a shell command");
      calls.length = 0;
      writeFileSync(fixture.selected, selectedText("live"));
      await runtimeRegistryRunner()(() => {
        assert.throws(() => recycler.restart(), /selected instance registry unavailable \(revision_changed\)/);
      }, { envPath: fixture.selected, instanceName: "worker" });
      assert.deepEqual(calls, [], "an old launcher cannot adopt a different nested invocation binding");
    }, { envPath: fixture.selected, instanceName: "worker" });
  } finally { fixture.cleanup(); }
});

test("selected trusted launcher target cannot contradict its original invocation", async () => {
  const fixture = runtimeRegistryFixture();
  try {
    await runtimeRegistryRunner()(() => {
      const packet = runtimeRegistry.trustedInstanceRegistryLaunchPacket as (target?: string) => string;
      assert.throws(() => packet("different"), /selected instance registry unavailable/);
      assert.equal(packet("worker").split("\n")[0], "rmd-private-registry-v1");
    }, { envPath: fixture.selected, instanceName: "worker" });
    await runtimeRegistryRunner()(() => {
      const packet = runtimeRegistry.trustedInstanceRegistryLaunchPacket as (target?: string) => string;
      assert.equal(packet("worker").split("\n")[0], "rmd-private-registry-v1", "an explicit trusted target can bind an unnamed host invocation");
    }, { envPath: fixture.selected });
  } finally { fixture.cleanup(); }
});

test("selected runtime Codex spawn denies private bytes without adding them to child arguments", async () => {
  const fixture = runtimeRegistryFixture(), codexHome = join(fixture.root, "codex-home");
  const cwd = join(fixture.root, "checkout"), publicSource = join(fixture.root, "public-source");
  mkdirSync(codexHome); mkdirSync(cwd); mkdirSync(publicSource);
  let profileFile = "", spawns = 0;
  try {
    for (const intent of ["reader", "writer", "review"] as const) {
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
      let prompt = "";
      stdin.on("data", chunk => { prompt += String(chunk); });
      stdin.on("finish", () => {
        stdout.end(JSON.stringify({ type: "turn.completed", usage: {} }) + "\n");
        queueMicrotask(() => child.emit("exit", 0));
      });
      await runtimeRegistryRunner()(() => spawnCodexWorker({
        cwd, workerHome: fixture.root, prompt: "contained boundary probe",
        settingsFile: join(REPO_ROOT, "settings", "worker.json"),
        tools: intent === "writer" ? ["Read", "Edit", "Bash"] : ["Read", "Bash"],
        ...(intent === "review" ? { sandboxIntent: "disposable-review" as const, sandboxReadRoots: [publicSource] } : {}),
        containment: { spawn: options => {
          spawns++;
          const index = options.args.indexOf("--profile");
          assert.ok(index >= 0, "actual worker spawn must use the protected per-invocation profile");
          profileFile = join(codexHome, options.args[index + 1]! + ".config.toml");
          const text = readFileSync(profileFile, "utf8");
          assert.equal(text.includes(fixture.selected), false, "permissions must not disclose the private source");
          assert.equal(text.includes(profileFile), false, "permissions must not disclose their own artifact");
          assert.ok(text.includes('\":root\"="deny"'));
          const inline = options.args.filter((_, i) => options.args[i - 1] === "-c").join("\n");
          assert.ok(inline.includes('filesystem={\":root\"="deny"'), "real exec must receive the enforceable inline policy too");
          assert.ok(inline.includes(`default_permissions=${JSON.stringify(options.args[index + 1])}`));
          assert.ok(text.includes(`extends="${intent === "reader" ? ":read-only" : ":workspace"}"`));
          if (intent === "review") {
            assert.ok(text.includes(`${JSON.stringify(publicSource)}="read"`), "existing public reviewer read roots stay available");
            assert.ok(text.includes('\":slash_tmp\"="deny"'));
            assert.ok(options.args.includes("network_proxy"));
          }
          assert.ok(options.args.includes("--strict-config"), "unsupported old config must refuse, never silently ignore denial");
          assert.equal(options.args.includes("--sandbox"), false, "a legacy sandbox flag must not replace the named denial");
          assert.equal(JSON.stringify(options.args).includes(fixture.selected), false);
          assert.equal(JSON.stringify(options.env).includes(fixture.selected), false);
          return { process: child as never, pid: 9876 };
        }, teardown: () => {} },
      }, { root: fixture.root, claudeBin: "/unused", workerProviders: {
        enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
      } }), { envPath: fixture.selected });
      assert.equal(prompt.includes(fixture.selected), false);
      assert.equal(existsSync(profileFile), false, "only the invocation's own profile is retired after the child ends");
      assert.deepEqual(readdirSync(codexHome), [], "shared authentication/configuration files are never copied or changed");
    }
    assert.equal(spawns, 3);
  } finally { fixture.cleanup(); }
});

test("W1-T17012: the private Codex profile never grants a checkout's dependency folder a managed rule denies", async () => {
  const fixture = runtimeRegistryFixture(), codexHome = join(fixture.root, "codex-home");
  const cwd = join(fixture.root, "checkout"), slot = join(fixture.root, "slot-state", "node_modules");
  mkdirSync(codexHome); mkdirSync(cwd); mkdirSync(slot, { recursive: true });
  symlinkSync(slot, join(cwd, "node_modules"), "dir");
  const granted = `${JSON.stringify(realpathSync(slot))}="read"`;
  try {
    for (const denies of [[dirname(slot)], []]) {
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
      let inline = "";
      stdin.resume();
      stdin.on("finish", () => {
        stdout.end(JSON.stringify({ type: "turn.completed", usage: {} }) + "\n");
        queueMicrotask(() => child.emit("exit", 0));
      });
      await runtimeRegistryRunner()(() => spawnCodexWorker({
        cwd, workerHome: fixture.root, prompt: "review", settingsFile: join(REPO_ROOT, "settings", "worker.json"),
        tools: ["Read", "Bash"], sandboxIntent: "disposable-review", sandboxReadRoots: [slot],
        containment: { spawn: options => {
          inline = options.args.filter((_, i) => options.args[i - 1] === "-c").join("\n");
          return { process: child as never, pid: 9877 };
        }, teardown: () => {} },
      }, { root: fixture.root, claudeBin: "/unused", workerProviders: {
        enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
      } }, undefined, denies), { envPath: fixture.selected });
      assert.equal(inline.includes(granted), denies.length === 0, `denies ${JSON.stringify(denies)}`);
    }
  } finally { fixture.cleanup(); }
});

for (const privateInput of ["selected-file", "invocation-profile"] as const) {
  test(`selected Codex native-cache grants refuse overlapping ${privateInput} before spawn`, {
    skip: process.platform === "win32" ? "native-cache grants are POSIX-only" : false,
  }, async () => {
    const fixture = runtimeRegistryFixture(), repo = gitRepo({ seedCommit: false });
    const home = join(fixture.root, "operator-home"), codexHome = join(fixture.root, "codex-home");
    mkdirSync(home, { mode: 0o700 }); mkdirSync(codexHome, { mode: 0o700 });
    const cache = join(home, ".cache", "remudero", "swc-native"), priorHome = process.env.HOME;
    let spawns = 0;
    const config: Config = { root: fixture.root, claudeBin: "/unused", workerProviders: {
      enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
    } };
    const enter = () => runtimeRegistryRunner()(() => spawnCodexWorker({
      cwd: repo.dir, workerHome: fixture.root, prompt: "native cache privacy fixture",
      settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read", "Edit", "Bash"],
      containment: { spawn: options => {
        spawns++;
        assert.ok(options.args.some((value, index) => value === "--add-dir" && options.args[index + 1] === cache),
          "the real verified-writer branch must grant its native cache");
        assert.equal(options.env.SWC_NATIVE_BINDING_CACHE, cache);
        assert.equal(options.env.SWC_NATIVE_BINDING_CACHE_SKIP_SECURITY_CHECK, undefined);
        const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
        const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
        stdin.on("finish", () => { stdout.end(JSON.stringify({ type: "turn.completed", usage: {} }) + "\n");
          queueMicrotask(() => child.emit("exit", 0)); });
        return { process: child as never, pid: 9876 };
      }, teardown: () => {} },
    }, config), { envPath: fixture.selected });
    try {
      process.env.HOME = home;
      await enter(); assert.equal(spawns, 1, "a disjoint private selection and actual cache grant remain compatible");
      if (privateInput === "selected-file") {
        const nested = join(cache, "private-selection.yaml"); renameSync(fixture.selected, nested); fixture.selected = nested;
      } else config.workerProviders!.codexHome = cache;
      await assert.rejects(enter(), /worker_scope_contains_private_file/);
      assert.equal(spawns, 1, "an overlapping grant never reaches even the intercepted contained spawn");
    } finally {
      if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
      repo.cleanup(); fixture.cleanup();
    }
  });
}

test("selected Codex writer retains public linked metadata and host-slot writes without private overlap", async () => {
  const fixture = runtimeRegistryFixture(), repo = gitRepo();
  const cwd = join(fixture.root, "checkout"), codexHome = join(fixture.root, "codex-home"), slots = join(fixture.root, "public-slots");
  const linked = repo.addWorktree(cwd, "selected-policy-fixture");
  const gitDir = realpathSync(linked.git("rev-parse", "--absolute-git-dir"));
  const commonFile = join(gitDir, "commondir"), originalCommon = readFileSync(commonFile, "utf8");
  writeFileSync(cwd + ".base", `gitdir: ${gitDir}\n`);
  mkdirSync(codexHome); mkdirSync(slots); mkdirSync(join(cwd, "node_modules"));
  const keys = ["NODE_TEST_CONTEXT", "RMD_TEST_SLOT_DIR", "RMD_TEST_SLOTS"] as const;
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  let spawns = 0;
  const config: Config = { root: fixture.root, claudeBin: "/unused", workerProviders: {
    enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
  } };
  const enter = () => runtimeRegistryRunner()(() => spawnCodexWorker({
    cwd, workerHome: fixture.root, prompt: "public writer fixture", settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read", "Edit", "Bash"],
    containment: { spawn: options => {
      spawns++;
      assert.equal(options.args[options.args.indexOf("--add-dir") + 1], slots, "the genuine writer slot argument remains present");
      const i = options.args.indexOf("--profile"), profile = readFileSync(join(codexHome, options.args[i + 1]! + ".config.toml"), "utf8");
      for (const path of [gitDir, realpathSync(join(repo.dir, ".git")), realpathSync(join(cwd, "node_modules"))]) {
        assert.ok(profile.includes(`${JSON.stringify(path)}="read"`), "existing public metadata/dependencies remain readable");
      }
      assert.ok(profile.includes('\":workspace_roots\"="write"'));
      assert.equal(profile.includes(`${JSON.stringify(realpathSync(slots))}="read"`), false, "do not downgrade the writer's admitted slot directory");
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
      stdin.on("finish", () => { stdout.end(JSON.stringify({ type: "turn.completed", usage: {} }) + "\n"); queueMicrotask(() => child.emit("exit", 0)); });
      return { process: child as never, pid: 9876 };
    }, teardown: () => {} },
  }, config), { envPath: fixture.selected });
  try {
    delete process.env.NODE_TEST_CONTEXT; process.env.RMD_TEST_SLOT_DIR = slots; process.env.RMD_TEST_SLOTS = "2";
    await enter(); assert.equal(spawns, 1);
    process.env.RMD_TEST_SLOT_DIR = fixture.root;
    await assert.rejects(enter(), /worker_scope_contains_private_file/); assert.equal(spawns, 1, "no contained child on overlapping slot scope");
    process.env.RMD_TEST_SLOT_DIR = slots;
    for (const invalid of ["", "x".repeat(4097), "absent-common-directory"]) {
      writeFileSync(commonFile, invalid);
      try { await assert.rejects(enter(), /worker_scope_unqualified|worker_profile_unavailable/); assert.equal(spawns, 1); }
      finally { writeFileSync(commonFile, originalCommon); }
    }
  } finally {
    writeFileSync(commonFile, originalCommon);
    for (const key of keys) { const value = previous.get(key); if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    repo.cleanup(); fixture.cleanup();
  }
});

test("selected Codex dispatch snapshots caller-owned arguments before its first asynchronous boundary", async () => {
  const fixture = runtimeRegistryFixture(), codexHome = join(fixture.root, "codex-home");
  const cwd = join(fixture.root, "checkout"); mkdirSync(codexHome); mkdirSync(cwd);
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  let prompt = "", spawns = 0;
  stdin.on("data", chunk => { prompt += String(chunk); });
  stdin.on("finish", () => {
    stdout.end(JSON.stringify({ type: "turn.completed", usage: {} }) + "\n");
    queueMicrotask(() => child.emit("exit", 0));
  });
  const args: Parameters<typeof spawnCodexWorker>[0] = {
    cwd, workerHome: fixture.root, prompt: "original public prompt",
    settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read", "Bash"],
    sandboxIntent: "disposable-review", sandboxReadRoots: [cwd], env: { PUBLIC_CANARY: "original" },
    containment: { spawn: options => {
      spawns++;
      assert.equal(options.cwd, cwd, "queued mutation cannot move the contained worker");
      assert.equal(options.env.HOME, fixture.root);
      assert.equal(options.env.PUBLIC_CANARY, "original");
      assert.equal(options.command, "/bin/sh", "provider binary/config are part of the invocation snapshot");
      const i = options.args.indexOf("--profile"); assert.ok(i >= 0);
      const profile = readFileSync(join(codexHome, options.args[i + 1]! + ".config.toml"), "utf8");
      assert.ok(profile.includes('\":workspace_roots\"="write"'));
      assert.equal(profile.includes("queued-mutant"), false);
      assert.equal(options.args[options.args.indexOf("--model") + 1], "gpt-6-luna");
      return { process: child as never, pid: 9876 };
    }, teardown: () => {} },
  };
  const config: Config = { root: fixture.root, claudeBin: "/unused", workerProviders: {
    enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
  } };
  try {
    await runtimeRegistryRunner()(async () => {
      const pending = spawnCodexWorker(args, config);
      args.cwd = join(fixture.root, "queued-mutant"); args.workerHome = args.cwd;
      args.prompt = fixture.selected; args.tools!.push("Edit");
      args.sandboxReadRoots!.push(join(fixture.root, "queued-mutant"));
      args.env!.PUBLIC_CANARY = "mutated";
      config.workerProviders!.codexBin = "/queued-mutant";
      config.workerProviders!.codexModel = "queued-mutant";
      config.workerProviders!.codexHome = join(fixture.root, "queued-mutant");
      await pending;
    }, { envPath: fixture.selected });
    assert.equal(spawns, 1);
    assert.ok(prompt.includes("original public prompt"));
    assert.equal(prompt.includes(fixture.selected), false, "late mutation cannot inject private bytes into stdin");
    assert.deepEqual(readdirSync(codexHome), []);
  } finally { fixture.cleanup(); }
});

test("selected runtime worker unknown and cleanup outcomes stay explicit", async () => {
  for (const mode of ["resume", "home-missing", "scope-overlap", "scope-relative", "scope-file", "scope-absent", "config-uncopyable", "spawn-error", "profile-replaced", "profile-unlinked"] as const) {
    const fixture = runtimeRegistryFixture(), codexHome = join(fixture.root, "codex-home");
    const cwd = join(fixture.root, "checkout"); mkdirSync(cwd);
    const original = new Error("contained spawn failure");
    let spawns = 0, profileFile = "";
    if (mode !== "home-missing") mkdirSync(codexHome);
    try {
      const configured: Config = { root: fixture.root, claudeBin: "/unused", workerProviders: {
        enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
      } };
      const result = runtimeRegistryRunner()(() => spawnCodexWorker({
        cwd, workerHome: fixture.root, prompt: "no model call",
        settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read", "Bash"],
        ...(mode === "resume" ? { resumeSessionId: "old-permissions" } : {}),
        ...(mode.startsWith("scope-") ? { sandboxIntent: "disposable-review" as const,
          sandboxReadRoots: [mode === "scope-overlap" ? fixture.root : mode === "scope-relative" ? "relative"
            : mode === "scope-file" ? fixture.selected : join(fixture.root, "absent")] } : {}),
        containment: { spawn: options => {
          spawns++;
          const index = options.args.indexOf("--profile"); assert.ok(index >= 0);
          profileFile = join(codexHome, options.args[index + 1]! + ".config.toml");
          if (mode === "profile-replaced") { unlinkSync(profileFile); writeFileSync(profileFile, "replacement"); }
          if (mode === "profile-unlinked") unlinkSync(profileFile);
          throw original;
        }, teardown: () => {} },
      }, mode === "config-uncopyable" ? new Proxy(configured, {}) : configured), { envPath: fixture.selected });
      await assert.rejects(result, error => {
        if (mode === "spawn-error") return error === original;
        assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
        assert.equal(error.message.includes(fixture.root), false, "OS/private paths must not leak through a cleanup error");
        if (mode === "profile-replaced" || mode === "profile-unlinked") {
          assert.match(error.message, /worker_profile_cleanup_unknown/);
          assert.equal(error.cause, original, "cleanup uncertainty preserves the actual original failure");
        } else assert.match(error.message, mode === "resume" ? /worker_resume_not_qualified/
          : mode === "config-uncopyable" ? /worker_arguments_unqualified/
          : mode === "scope-overlap" ? /worker_scope_contains_private_file/
          : mode === "scope-relative" || mode === "scope-file" ? /worker_scope_unqualified/ : /worker_profile_unavailable/);
        return true;
      });
      if (["resume", "home-missing", "config-uncopyable", "scope-overlap", "scope-relative", "scope-file", "scope-absent"].includes(mode)) assert.equal(spawns, 0);
      if (mode === "spawn-error") assert.equal(existsSync(profileFile), false);
      if (mode === "profile-replaced") assert.equal(readFileSync(profileFile, "utf8"), "replacement", "never delete a replacement as if it were our artifact");
      if (mode === "profile-unlinked") assert.equal(existsSync(profileFile), false, "absence is not falsely certified retained evidence");
    } finally { fixture.cleanup(); }
  }
});

test("selected Codex profile identity belongs to the exclusive creation handle", async (t) => {
  const fixture = runtimeRegistryFixture(), codexHome = join(fixture.root, "codex-home");
  const cwd = join(fixture.root, "checkout"), original = new Error("contained creation race");
  mkdirSync(codexHome); mkdirSync(cwd);
  const realWrite = fs.writeFileSync;
  let artifact = "", substitutions = 0;
  const writeMock = t.mock.method(fs, "writeFileSync", ((...args: Parameters<typeof fs.writeFileSync>) => {
    realWrite(...args);
    if (substitutions !== 0 || typeof args[1] !== "string" || !args[1].startsWith("default_permissions=")) return;
    artifact = join(codexHome, readdirSync(codexHome)[0]!);
    renameSync(artifact, artifact + ".original");
    realWrite(artifact, args[1]);
    substitutions++;
  }) as typeof fs.writeFileSync);
  syncBuiltinESMExports();
  try {
    await assert.rejects(runtimeRegistryRunner()(() => spawnCodexWorker({
      cwd, workerHome: fixture.root, prompt: "contained creation probe",
      settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read", "Bash"],
      containment: { spawn: () => { throw original; }, teardown: () => {} },
    }, { root: fixture.root, claudeBin: "/unused", workerProviders: {
      enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
    } }), { envPath: fixture.selected }), error => {
      assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
      assert.match(error.message, /worker_profile_cleanup_unknown/);
      assert.equal(error.cause, original);
      assert.equal(error.message.includes(fixture.root), false);
      return true;
    });
    assert.equal(substitutions, 1);
    assert.equal(readFileSync(artifact, "utf8"), readFileSync(artifact + ".original", "utf8"),
      "equal replacement bytes remain unknown identity and are retained");
  } finally { writeMock.mock.restore(); syncBuiltinESMExports(); fixture.cleanup(); }
});

test("selected Codex cleanup retains its creation descriptor without reopening the profile", async (t) => {
  const fixture = runtimeRegistryFixture(), codexHome = join(fixture.root, "codex-home");
  const cwd = join(fixture.root, "checkout"), original = new Error("contained descriptor probe");
  mkdirSync(codexHome); mkdirSync(cwd);
  const realOpen = fs.openSync, realFstat = fs.fstatSync;
  let artifact = "", created: number | undefined, reopens = 0;
  const openMock = t.mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
    if (artifact !== "" && args[0] === artifact) reopens++;
    const result = realOpen(...args);
    if (typeof args[0] === "string" && args[0].startsWith(codexHome + "/")) {
      artifact = args[0]; created = result;
    }
    return result;
  }) as typeof fs.openSync);
  syncBuiltinESMExports();
  try {
    await assert.rejects(runtimeRegistryRunner()(() => spawnCodexWorker({
      cwd, workerHome: fixture.root, prompt: "contained descriptor probe",
      settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read", "Bash"],
      containment: { spawn: () => {
        assert.notEqual(created, undefined);
        assert.ok(realFstat(created!).isFile(), "the creation handle stays open during the worker call");
        throw original;
      }, teardown: () => {} },
    }, { root: fixture.root, claudeBin: "/unused", workerProviders: {
      enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
    } }), { envPath: fixture.selected }), error => error === original);
    assert.equal(reopens, 0, "cleanup cannot resolve a checked pathname again");
    assert.equal(existsSync(artifact), false);
    assert.throws(() => realFstat(created!), { code: "EBADF" }, "cleanup closes its descriptor");
  } finally { openMock.mock.restore(); syncBuiltinESMExports(); fixture.cleanup(); }
});

test("selected Codex profile setup failure closes its creation descriptor and redacts the cause", async (t) => {
  const fixture = runtimeRegistryFixture(), codexHome = join(fixture.root, "codex-home");
  const cwd = join(fixture.root, "checkout"); mkdirSync(codexHome); mkdirSync(cwd);
  const realOpen = fs.openSync, realWrite = fs.writeFileSync, realFstat = fs.fstatSync;
  let created: number | undefined, spawns = 0;
  const openMock = t.mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
    const result = realOpen(...args);
    if (typeof args[0] === "string" && args[0].startsWith(codexHome + "/")) created = result;
    return result;
  }) as typeof fs.openSync);
  const writeMock = t.mock.method(fs, "writeFileSync", ((...args: Parameters<typeof fs.writeFileSync>) => {
    if (created !== undefined && args[0] === created) throw new Error(`write refused at ${fixture.selected}`);
    return realWrite(...args);
  }) as typeof fs.writeFileSync);
  syncBuiltinESMExports();
  try {
    await assert.rejects(runtimeRegistryRunner()(() => spawnCodexWorker({
      cwd, workerHome: fixture.root, prompt: "contained setup failure",
      settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read", "Bash"],
      containment: { spawn: () => { spawns++; throw new Error("must not spawn"); }, teardown: () => {} },
    }, { root: fixture.root, claudeBin: "/unused", workerProviders: {
      enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
    } }), { envPath: fixture.selected }), error => {
      assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
      assert.match(error.message, /worker_profile_unavailable/);
      assert.equal(error.message.includes(fixture.root), false);
      return true;
    });
    assert.equal(spawns, 0);
    assert.notEqual(created, undefined);
    assert.throws(() => realFstat(created!), { code: "EBADF" });
  } finally {
    openMock.mock.restore(); writeMock.mock.restore(); syncBuiltinESMExports(); fixture.cleanup();
  }
});

test("selected private denials follow scratch-backed Claude invocations without polluting the rendered template", async () => {
  const fixture = runtimeRegistryFixture(), operator = join(fixture.root, "operator");
  const selected = join(operator, ".config", "remudero", "selected-registry.yaml");
  mkdirSync(join(operator, ".config", "remudero"), { recursive: true, mode: 0o700 });
  writeFileSync(selected, registry("shadow"), { mode: 0o600 });
  const config: Config = { root: join(operator, "Remudero"), claudeBin: "/unused", installRoot: REPO_ROOT };
  const rendered = join(fixture.root, "worker-settings.json");
  const prior = process.env.RMD_WORKER_HOME_DIR;
  try {
    await runtimeRegistryRunner()(async () => {
      renderWorkerSettings({ templatePath: join(REPO_ROOT, "settings", "worker.json"), hooksDir: join(REPO_ROOT, "hooks"), outPath: rendered });
      assert.equal(readFileSync(rendered, "utf8").includes(selected), false, "the shared rendered template never stores the selected source");
      const sink = { calls: 0 } as { calls: number; options?: Record<string, unknown> };
      const args = privateClaudeArgs(fixture, sink); args.settingsFile = rendered; args.config = config;
      for (const scratch of [false, true]) {
        if (scratch) process.env.RMD_WORKER_HOME_DIR = `${config.root}:${join(fixture.root, "scratch", "worker-homes")}`;
        else delete process.env.RMD_WORKER_HOME_DIR;
        await spawnWorker(args);
        const policy = sink.options!.settings as { sandbox: { filesystem: { denyRead: string[]; allowRead: string[] } } };
        assert.ok(policy.sandbox.filesystem.denyRead.some(path => selected.startsWith(path + "/")));
        assert.ok(policy.sandbox.filesystem.allowRead.every(path => selected !== path && !selected.startsWith(path + "/")), "actual SDK positive scopes exclude the physical input under either home");
        assert.equal(JSON.stringify(policy).includes(selected), false);
        assert.equal(readFileSync(rendered, "utf8").includes(selected), false);
      }
      assert.equal(sink.calls, 2);
    }, { envPath: selected });
  } finally { if (prior === undefined) delete process.env.RMD_WORKER_HOME_DIR; else process.env.RMD_WORKER_HOME_DIR = prior; fixture.cleanup(); }
});

function privateClaudeArgs(fixture: ReturnType<typeof runtimeRegistryFixture>, sink: { options?: Record<string, unknown>; prompt?: unknown; calls: number }): SpawnWorkerArgs {
  const cwd = join(fixture.root, "checkout"), settingsFile = join(fixture.root, "settings.json");
  mkdirSync(cwd);
  const publicTmp = join(fixture.root, "public-worker-tmp"); mkdirSync(publicTmp);
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true,
    allowUnsandboxedCommands: false, network: { allowedDomains: ["api.github.com"] } } }));
  return { cwd, settingsFile, prompt: "selected privacy fixture", permissionMode: "bypassPermissions", env: { TMPDIR: publicTmp },
    config: { root: fixture.root, claudeBin: "/unused" }, mountProvider: "claude", egress: { mode: "off" },
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: {
      env: { [CLAUDE_BIN_ENV_OVERRIDE]: "/fake/claude" }, home: fixture.root, exists: () => true, canExecute: () => true, locations: [] } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "fixture", expiresAt: 4102444800000 } }) },
    queryFn: ((params: { options: Record<string, unknown>; prompt: unknown }) => {
      sink.calls++; sink.options = { ...params.options,
        settings: typeof params.options.settings === "string" ? JSON.parse(readFileSync(params.options.settings, "utf8")) : params.options.settings };
      sink.prompt = params.prompt;
      return (async function* () { yield { type: "result", subtype: "success", is_error: false,
        result: "done", session_id: "selected-fixture", total_cost_usd: 0, num_turns: 1 }; })();
    }) as SpawnWorkerArgs["queryFn"] };
}

for (const provider of ["codex", "claude"] as const) {
  test(`selected ${provider} artifact cleanup refuses a symlink substituted at access`, async (t) => {
    const fixture = runtimeRegistryFixture(), original = new Error("contained artifact race");
    const realLstat = fs.lstatSync, realOpen = fs.openSync;
    let artifact = "", armed = false, substitutions = 0;
    const substitute = (target: unknown): void => {
      if (!armed || target !== artifact) return;
      armed = false; substitutions++;
      renameSync(artifact, artifact + ".original");
      symlinkSync(artifact + ".original", artifact);
    };
    // Codex checks the final link against its retained descriptor; Claude opens without following links.
    const statMock = t.mock.method(fs, "lstatSync", ((...args: Parameters<typeof fs.lstatSync>) => {
      if (provider === "codex") substitute(args[0]);
      const result = realLstat(...args); substitute(args[0]); return result;
    }) as typeof fs.lstatSync);
    const openMock = t.mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
      substitute(args[0]); return realOpen(...args);
    }) as typeof fs.openSync);
    syncBuiltinESMExports();
    try {
      let invoke: () => Promise<unknown>;
      if (provider === "claude") {
        const args = privateClaudeArgs(fixture, { calls: 0 });
        args.queryFn = params => {
          artifact = params.options!.settings as string; armed = true; throw original;
        };
        invoke = () => spawnWorker(args);
      } else {
        const codexHome = join(fixture.root, "codex-home"), cwd = join(fixture.root, "checkout");
        mkdirSync(codexHome); mkdirSync(cwd);
        invoke = () => spawnCodexWorker({ cwd, workerHome: fixture.root, prompt: "contained cleanup probe",
          settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read", "Bash"],
          containment: { spawn: options => {
            const index = options.args.indexOf("--profile"); assert.ok(index >= 0);
            artifact = join(codexHome, options.args[index + 1]! + ".config.toml");
            armed = true; throw original;
          }, teardown: () => {} },
        }, { root: fixture.root, claudeBin: "/unused", workerProviders: {
          enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome,
        } });
      }
      await assert.rejects(runtimeRegistryRunner()(invoke, { envPath: fixture.selected }), error => {
        assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
        assert.match(error.message, provider === "codex" ? /worker_profile_cleanup_unknown/ : /worker_policy_cleanup_unknown/);
        assert.equal(error.cause, original);
        assert.equal(error.message.includes(fixture.root), false);
        return true;
      });
      assert.equal(substitutions, 1, "the real cleanup must encounter the substituted symlink");
      if (provider === "codex") {
        assert.ok(realLstat(artifact).isSymbolicLink(), "unknown cleanup preserves the substituted entry");
        assert.ok(readFileSync(artifact + ".original", "utf8").includes("default_permissions="));
      }
    } finally {
      statMock.mock.restore(); openMock.mock.restore(); syncBuiltinESMExports(); fixture.cleanup();
    }
  });
}

for (const permissionMode of ["bypassPermissions", "plan", "dontAsk"] as const) {
  test(`unselected Claude preserves caller SDK permission and settings for ${permissionMode}`, async () => {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 } as { calls: number; options?: Record<string, unknown> };
    const priorHome = process.env.HOME;
    try {
      process.env.HOME = fixture.root;
      assert.equal(runtimeRegistry.runtimeInstanceRegistryPrivateFile(), undefined);
      const args = privateClaudeArgs(fixture, sink), settingsFile = args.settingsFile;
      args.permissionMode = permissionMode;
      const query = args.queryFn!;
      let settingsInput: unknown;
      args.queryFn = params => { settingsInput = params.options?.settings; return query(params); };
      await spawnWorker(args);
      assert.equal(sink.calls, 1, "the real worker boundary reaches its intercepted SDK query");
      assert.equal(sink.options!.permissionMode, permissionMode);
      assert.deepEqual(settingsInput, JSON.parse(readFileSync(settingsFile, "utf8")), "legacy selection preserves the caller's settings");
      assert.deepEqual(sink.options!.settings, JSON.parse(readFileSync(settingsFile, "utf8")));
    } finally {
      if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
      fixture.cleanup();
    }
  });
}

test("selected Claude public policy never names private inputs while preserving workspace edits", async () => {
  const fixture = runtimeRegistryFixture(), sink = { calls: 0 } as { calls: number; options?: Record<string, unknown> };
  try {
    const args = privateClaudeArgs(fixture, sink), originalPolicy = args.settingsFile;
    args.onMemoryAdmissionEnd = () => { args.env!.TMPDIR = fixture.root; };
    await runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected });
    assert.equal(sink.calls, 1);
    const policy = sink.options!.settings as { sandbox: { filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[] } }; permissions: { allow: string[] } };
    assert.equal(JSON.stringify(policy).includes(fixture.selected), false, "sandbox instructions are model input, not a private host-only envelope");
    assert.equal(JSON.stringify(policy).includes(originalPolicy), false);
    assert.equal(sink.options!.permissionMode, "dontAsk");
    assert.ok(policy.sandbox.filesystem.denyRead.some(path => fixture.selected.startsWith(path + "/")));
    assert.ok(policy.sandbox.filesystem.allowRead.includes(realpathSync(args.cwd)));
    assert.ok(policy.sandbox.filesystem.allowWrite.includes(realpathSync(args.cwd)));
    assert.ok(policy.permissions.allow.includes(`Edit(/${realpathSync(args.cwd)}/**)`), "Edit(path) governs Write and NotebookEdit; Write(path) never matches");
    assert.equal((sink.options!.env as Record<string, string>).TMPDIR, join(fixture.root, "public-worker-tmp"), "queued env mutation cannot broaden the public scope");
  } finally { fixture.cleanup(); }
});

for (const intent of ["writer", "review"] as const) {
  test(`selected Claude public ancestor boundary preserves shell IO for ${intent}`, async () => {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 } as { calls: number; options?: Record<string, unknown> };
    try {
      const args = privateClaudeArgs(fixture, sink), extra = join(fixture.root, "public-review-source");
      mkdirSync(extra);
      if (intent === "review") { args.sandboxIntent = "disposable-review"; args.sandboxReadRoots = [extra]; }
      await runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected });
      assert.equal(sink.calls, 1);
      const policy = sink.options!.settings as { sandbox: { filesystem: { denyRead: string[]; denyWrite: string[]; allowRead: string[]; allowWrite: string[] } }; permissions: { allow: string[]; deny: string[] } };
      const filesystem = policy.sandbox.filesystem, cwd = realpathSync(args.cwd);
      assert.equal(filesystem.denyRead.includes("/"), false, "a blanket read deny breaks native shell cwd/stdout bookkeeping");
      assert.equal(filesystem.denyWrite.includes("/"), false, "a blanket write deny also blocks pipes and legitimate workspace IO");
      assert.ok(filesystem.denyRead.some(path => fixture.selected.startsWith(path + "/")));
      assert.ok(filesystem.denyRead.every(path => filesystem.allowRead.some(root => root.startsWith(path + "/"))), "the fixture denial uses an ancestor already public through a granted root");
      assert.ok(filesystem.allowWrite.includes(join(fixture.root, "public-worker-tmp")), "review still needs its public scratch IO");
      assert.equal(filesystem.denyWrite.includes(cwd), intent === "review");
      assert.equal(policy.permissions.allow.includes(`Edit(/${cwd}/**)`), intent === "writer");
      if (intent === "review") {
        assert.ok(filesystem.denyWrite.includes(extra));
        assert.ok(policy.permissions.deny.includes(`Edit(/${cwd}/**)`));
      }
      assert.equal(JSON.stringify(policy).includes(fixture.selected), false);
      assert.equal(JSON.stringify(policy).includes(args.settingsFile), false);
    } finally { fixture.cleanup(); }
  });
}

type ClaudePolicy = { sandbox: { filesystem: Record<"denyRead" | "denyWrite" | "allowRead" | "allowWrite", string[]> }; permissions: Record<"allow" | "deny", string[]> };

test("the containment probe's folder adds one readable path and no writable one to a private-registry Claude worker", async () => {
  const policies: ClaudePolicy[] = [];
  let cwd = "", outside = "";
  for (const granted of [false, true]) {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 } as { calls: number; options?: Record<string, unknown> };
    try {
      const args = privateClaudeArgs(fixture, sink);
      cwd = realpathSync(args.cwd); outside = join(dirname(cwd), "outside");
      mkdirSync(outside);
      if (granted) args.probeReadOnlyDir = outside;
      await runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected });
      const normalize = (text: string): string => text.replaceAll(realpathSync(fixture.root), "<root>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>");
      policies.push(JSON.parse(normalize(JSON.stringify(sink.options!.settings))) as ClaudePolicy);
    } finally { fixture.cleanup(); }
  }
  const [without, withFolder] = policies as [ClaudePolicy, ClaudePolicy];
  const added = "<root>/outside";
  assert.deepEqual(withFolder.sandbox.filesystem.allowRead.filter(path => path !== added), without.sandbox.filesystem.allowRead);
  assert.ok(withFolder.sandbox.filesystem.allowRead.includes(added), "the folder is readable, so the write meets a real read-only mount");
  assert.deepEqual(withFolder.sandbox.filesystem.allowWrite, without.sandbox.filesystem.allowWrite, "nothing new is writable");
  assert.deepEqual(withFolder.sandbox.filesystem.denyRead, without.sandbox.filesystem.denyRead, "the private file stays hidden the same way");
  assert.deepEqual(withFolder.sandbox.filesystem.denyWrite, without.sandbox.filesystem.denyWrite);
  assert.deepEqual(withFolder.permissions.allow.filter(rule => rule !== `Read(/${added}/**)`), without.permissions.allow);
  assert.deepEqual(withFolder.permissions.deny, without.permissions.deny);
});

test("a containment probe folder that is not an empty sibling of the worker's own folder is refused before the query", async () => {
  for (const shape of ["cwd", "inside", "elsewhere", "holds a file", "missing"] as const) {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 } as { calls: number; options?: Record<string, unknown> };
    try {
      const args = privateClaudeArgs(fixture, sink), beside = join(fixture.root, "outside");
      if (shape === "holds a file") { mkdirSync(beside); writeFileSync(join(beside, "secret"), "x"); }
      const inside = join(args.cwd, "outside"), elsewhere = join(fixture.root, ".remudero", "outside");
      mkdirSync(inside); mkdirSync(elsewhere);
      args.probeReadOnlyDir = { cwd: args.cwd, inside, elsewhere, "holds a file": beside, missing: beside }[shape];
      await assert.rejects(runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected }), /worker_scope_unqualified/, shape);
      assert.equal(sink.calls, 0, shape);
    } finally { fixture.cleanup(); }
  }
});

test("selected private deny regions are public ancestors or fixed standard roots, never authority", () => {
  const privateRegistryDenyRegions = Reflect.get(workerRuntime, "privateRegistryDenyRegions") as
    (inputs: readonly string[], roots: readonly string[]) => string[];
  assert.equal(typeof privateRegistryDenyRegions, "function", "the real policy derivation must exist; base comparison must load before failing behaviorally");
  const publicRoots = ["/private/public-fixture/checkout", "/private/public-fixture/tmp"];
  const before = publicRoots.slice();
  assert.deepEqual(privateRegistryDenyRegions(["/private/public-fixture/private.yaml", "/private/public-fixture/policy.json"], publicRoots), ["/private/public-fixture"]);
  assert.deepEqual(publicRoots, before, "policy derivation does not mutate a caller's public roots");
  assert.deepEqual(privateRegistryDenyRegions(["/home/node/.config/remudero/selected-registry.yaml", "/app/settings/worker.json"], ["/mnt/task", "/usr/bin"]), ["/home", "/app"]);
  assert.deepEqual(privateRegistryDenyRegions(["/home/private.yaml", "/public/settings.json"], ["/public"]), ["/home"], "already-public policy bytes do not create a blanket public-source denial");
  for (const [inputs, roots] of [
    [["relative"], ["/public"]], [["/home/line\nprivate.yaml"], ["/public"]],
    [["/home/private.yaml"], ["/"]], [["/home/private.yaml"], ["relative"]],
    [["/unknown-private-root/private.yaml"], ["/public"]],
  ]) assert.throws(() => privateRegistryDenyRegions(inputs, roots), error => {
    assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
    assert.match(error.message, /worker_scope_(?:region_)?unqualified/);
    assert.equal(error.message.includes("private.yaml"), false);
    return true;
  });
});

for (const adapter of ["foundry-direct", "cash-foundry", "cash-chat"] as const) {
  test(`selected ${adapter} refuses private scope and revised binding before model transport`, async () => {
    for (const mode of ["healthy", "healthy-check", "cwd-overlap", "home-overlap", "child-env", "revised", "scope-relative", "scope-file", "home-absent", "config-uncopyable"] as const) {
      const fixture = runtimeRegistryFixture(), cwd = join(fixture.root, "cash-checkout"), home = join(fixture.root, "cash-home");
      mkdirSync(cwd); mkdirSync(home);
      const model = adapter === "cash-chat" ? "gpt-oss-120b" : "claude-haiku-5-5";
      let sent = 0;
      const args: OpenWeightSpawnArgs = { cwd: mode === "cwd-overlap" ? fixture.root : mode === "scope-relative" ? "relative" : mode === "scope-file" ? fixture.selected : cwd,
        workerHome: mode === "home-overlap" ? fixture.root : mode === "home-absent" ? join(fixture.root, "absent") : home, prompt: "public synthetic provider control", tools: mode === "healthy-check" ? ["Read", "RunCheck"] : ["Read"],
        env: { RMD_OPENWEIGHT_API_KEY: "synthetic", RMD_FOUNDRY_CLAUDE_API_KEY: "synthetic",
          RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.invalid/anthropic" },
        ...(mode === "child-env" ? { workerEnv: { PRIVATE_CANARY: fixture.selected } } : {}),
        fetchImpl: async () => { sent++; return new Response(JSON.stringify(adapter === "cash-chat"
          ? { id: "fixture", model, choices: [{ index: 0, message: { role: "assistant", content: "synthetic complete" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
          : { id: "fixture", model, stop_reason: "end_turn", content: [{ type: "text", text: "synthetic complete" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }); } };
      const configured: Config = { root: fixture.root, claudeBin: "/unused", dailyCapUsd: 25,
        workerProviders: { cashEndpoint: "https://cash.example.invalid" } };
      const config = mode === "config-uncopyable" ? new Proxy(configured, {}) : configured;
      let result: Awaited<ReturnType<typeof spawnOpenWeightWorker>> | undefined, failure: unknown;
      try {
        try { result = await runtimeRegistryRunner()(() => {
          if (mode === "revised") writeFileSync(fixture.selected, registry("live"));
          return adapter === "foundry-direct" ? spawnFoundryClaudeWorker(args, config, { model, effort: "low" })
            : spawnOpenWeightWorker(args, config, { model, effort: "low" });
        }, { envPath: fixture.selected }); } catch (error) { failure = error; }
        if (mode === "healthy" || mode === "healthy-check") {
          assert.equal(failure, undefined); assert.equal(result?.isError, false, result?.stderr); assert.equal(sent, 1, "real adapter transport is the positive control");
        } else {
          assert.equal(sent, 0, `${mode} must refuse before model transport, not only annotate a later tool result`);
          assert.ok(failure instanceof runtimeRegistry.InstanceRegistryRuntimeError);
          assert.equal(failure.message.includes(fixture.root), false);
        }
      } finally { fixture.cleanup(); }
    }
  });
}

for (const adapter of ["foundry-direct", "cash-foundry", "cash-chat"] as const) {
  test(`selected ${adapter} rechecks before real tool effects and snapshots queued arguments`, async () => {
    for (const revised of [false, true]) {
      const fixture = runtimeRegistryFixture(), cwd = join(fixture.root, "cash-checkout"), home = join(fixture.root, "cash-home"), marker = join(cwd, "public-marker.txt");
      mkdirSync(cwd); mkdirSync(home);
      const model = adapter === "cash-chat" ? "gpt-oss-120b" : "claude-haiku-5-5";
      let sent = 0;
      const args: OpenWeightSpawnArgs = { cwd, workerHome: home, prompt: "public immutable prompt", tools: ["Write"], maxTurns: 2,
        env: { RMD_OPENWEIGHT_API_KEY: "synthetic", RMD_FOUNDRY_CLAUDE_API_KEY: "synthetic", RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.invalid/anthropic" },
        fetchImpl: async (_url, init) => {
          assert.ok(String(_url).startsWith(adapter === "cash-chat" ? "https://cash.example.invalid/" : "https://foundry.example.invalid/"), "queued config mutation cannot redirect provider transport");
          sent++; assert.equal(String(init?.body).includes(fixture.selected), false);
          if (sent === 1 && revised) writeFileSync(fixture.selected, registry("live"));
          const write = { path: "public-marker.txt", content: "synthetic public write" };
          return new Response(JSON.stringify(adapter === "cash-chat"
            ? { id: "fixture", model, choices: [{ index: 0, message: { role: "assistant", content: sent === 1 ? null : "complete",
              ...(sent === 1 ? { tool_calls: [{ id: "fixture-write", type: "function", function: { name: "write_file", arguments: JSON.stringify(write) } }] } : {}) }, finish_reason: sent === 1 ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
            : { id: "fixture", model, stop_reason: sent === 1 ? "tool_use" : "end_turn", content: sent === 1 ? [{ type: "tool_use", id: "fixture-write", name: "write_file", input: write }] : [{ type: "text", text: "complete" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }); } };
      const config: Config = { root: fixture.root, claudeBin: "/unused", dailyCapUsd: 25, workerProviders: { cashEndpoint: "https://cash.example.invalid" } };
      try {
        const result = await runtimeRegistryRunner()(() => {
          const pending = adapter === "foundry-direct" ? spawnFoundryClaudeWorker(args, config, { model, effort: "low" })
            : spawnOpenWeightWorker(args, config, { model, effort: "low" });
          args.cwd = fixture.root; args.prompt = fixture.selected; args.tools!.push("Read");
          config.workerProviders!.cashEndpoint = "https://must-not-use.example.invalid";
          return pending;
        }, { envPath: fixture.selected });
        assert.equal(result.isError, revised, result.stderr);
        assert.equal(sent, revised ? 1 : 2, "a revised binding never authorizes the next tool or request");
        assert.equal(existsSync(marker), !revised);
        if (!revised) assert.equal(readFileSync(marker, "utf8"), "synthetic public write");
        else { assert.match(result.stderr, /selected instance registry unavailable/); assert.equal(result.stderr.includes(fixture.root), false); }
      } finally { fixture.cleanup(); }
    }
  });
}

test("selected provider retry rechecks immutable binding before another request", async () => {
  for (const adapter of ["foundry-direct", "cash-foundry", "cash-chat"] as const) for (const revised of [false, true]) {
    const fixture = runtimeRegistryFixture(), cwd = join(fixture.root, "cash-checkout"), home = join(fixture.root, "cash-home");
    mkdirSync(cwd); mkdirSync(home);
    const model = adapter === "cash-chat" ? "gpt-oss-120b" : "claude-haiku-5-5";
    let sent = 0;
    const args: OpenWeightSpawnArgs = { cwd, workerHome: home, prompt: "public synthetic retry control", maxTurns: 2,
      env: { RMD_OPENWEIGHT_API_KEY: "synthetic", RMD_FOUNDRY_CLAUDE_API_KEY: "synthetic", RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.invalid/anthropic" },
      fetchImpl: async () => {
        if (++sent === 1) {
          if (revised) writeFileSync(fixture.selected, registry("live"));
          return new Response(JSON.stringify({ error: { message: "synthetic bounded retry" } }), { status: 429, headers: { "retry-after-ms": "1" } });
        }
        return new Response(JSON.stringify(adapter === "cash-chat"
          ? { id: "fixture", model, choices: [{ index: 0, message: { role: "assistant", content: "complete" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
          : { id: "fixture", model, stop_reason: "end_turn", content: [{ type: "text", text: "complete" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }); } };
    const config: Config = { root: fixture.root, claudeBin: "/unused", dailyCapUsd: 25, workerProviders: { cashEndpoint: "https://cash.example.invalid" } };
    try {
      const result = await runtimeRegistryRunner()(() => adapter === "foundry-direct"
        ? spawnFoundryClaudeWorker(args, config, { model, effort: "low" }) : spawnOpenWeightWorker(args, config, { model, effort: "low" }), { envPath: fixture.selected });
      assert.equal(result.isError, revised, result.stderr);
      assert.equal(sent, revised ? 1 : 2, "a timeout/retry delay cannot turn changed bytes into transport permission");
      if (revised) { assert.match(result.stderr, /selected instance registry unavailable/); assert.equal(result.stderr.includes(fixture.root), false); }
    } finally { fixture.cleanup(); }
  }
});

test("private registry selection preserves legacy and refuses unknown selected inputs: brokered search", async () => {
  for (const mode of ["legacy", "healthy", "revised-response", "replaced-response", "missing-response", "revised-observer"] as const) {
    const fixture = runtimeRegistryFixture(), cwd = join(fixture.root, "public-checkout"), home = join(fixture.root, "public-home");
    mkdirSync(cwd); mkdirSync(home);
    const model = "gpt-oss-120b", requests: string[] = [];
    const healthy = mode === "legacy" || mode === "healthy";
    const config: Config = { root: fixture.root, claudeBin: "/unused", dailyCapUsd: 25,
      workerProviders: { cashEndpoint: "https://cash.example.invalid", cashWebSearch: true } };
    const revise = () => writeFileSync(fixture.selected, registry("live"));
    const args: OpenWeightSpawnArgs = { cwd, workerHome: home, prompt: "synthetic public search", tools: ["WebSearch"], maxTurns: 2,
      env: { RMD_OPENWEIGHT_API_KEY: "synthetic", RMD_CASH_WEB_SEARCH_API_KEY: "synthetic-search" },
      streamObserver: event => { if (event.kind === "tool-executing" && mode === "revised-observer") revise(); },
      fetchImpl: async (url, init) => {
        assert.ok(String(url).startsWith("https://cash.example.invalid/"), "every request is contained by this recording transport");
        const body = JSON.parse(String(init?.body));
        assert.equal(String(init?.body).includes(fixture.selected), false);
        const search = Array.isArray(body.tools) && body.tools.some((tool: { type: string }) => tool.type === "web_search");
        requests.push(search ? "search" : "model");
        if (search) {
          assert.ok(healthy, "forbidden broker effect after selected evidence changed");
          return new Response(JSON.stringify({ output: [{ type: "web_search_call" }, { type: "message", content: [{ type: "output_text",
            text: "synthetic public result", annotations: [{ type: "url_citation", url: "https://example.invalid/source", title: "fixture" }] }] }],
            usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
        }
        const first = requests.length === 1;
        if (first && mode === "revised-response") revise();
        if (first && mode === "missing-response") unlinkSync(fixture.selected);
        if (first && mode === "replaced-response") {
          const replacement = join(fixture.root, "same-bytes.yaml");
          writeFileSync(replacement, readFileSync(fixture.selected)); renameSync(replacement, fixture.selected);
        }
        return new Response(JSON.stringify({ id: "fixture", model, choices: [{ index: 0,
          message: { role: "assistant", content: first ? null : "complete", ...(first ? { tool_calls: [{ id: "fixture-search", type: "function",
            function: { name: "web_search", arguments: JSON.stringify({ query: "synthetic public query" }) } }] } : {}) },
          finish_reason: first ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
      } };
    try {
      const result = await runtimeRegistryRunner()(() => spawnOpenWeightWorker(args, config, { model, effort: "low" }),
        mode === "legacy" ? {} : { envPath: fixture.selected });
      assert.deepEqual(requests, healthy ? ["model", "search", "model"] : ["model"], "a refused binding permits zero brokered requests");
      assert.equal(result.isError, !healthy, result.stderr);
      if (healthy) assert.equal(result.webSearchAccepted, 1);
      else { assert.match(result.stderr, /selected instance registry unavailable/); assert.equal(result.stderr.includes(fixture.root), false); }
    } finally { fixture.cleanup(); }
  }
});

test("selected read-only Claude scopes refuse contradictory scratch grants before query", async () => {
  for (const mode of ["temp-in-cwd", "home-in-cwd", "temp-is-review-source"] as const) {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 };
    try {
      const args = privateClaudeArgs(fixture, sink); args.sandboxIntent = "disposable-review";
      if (mode === "temp-in-cwd") args.env!.TMPDIR = args.cwd;
      if (mode === "home-in-cwd") args.config = { root: args.cwd, claudeBin: "/unused" };
      if (mode === "temp-is-review-source") args.sandboxReadRoots = [args.env!.TMPDIR!];
      await assert.rejects(runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected }), /worker_scope_readonly_scratch_overlap/);
      assert.equal(sink.calls, 0, "unknown read/write overlap is not a private-input grant");
    } finally { fixture.cleanup(); }
  }
});

test("selected Claude actual SDK transport keeps private registry paths out of child arguments", async () => {
  const fixture = runtimeRegistryFixture();
  let argv: string[] | undefined, input = "", policyPath: string | undefined, policy: Record<string, unknown> | undefined;
  try {
    const args = privateClaudeArgs(fixture, { calls: 0 });
    args.queryFn = params => query({ ...params, options: { ...params.options,
      pathToClaudeCodeExecutable: "/nonexistent/claude",
      spawnClaudeCodeProcess: spawned => {
        argv = spawned.args;
        const settings = argv[argv.indexOf("--settings") + 1];
        if (settings && existsSync(settings)) { policyPath = settings; policy = JSON.parse(readFileSync(settings, "utf8")); }
        const child = new EventEmitter() as EventEmitter & {
          stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; killed: boolean; exitCode: number | null; kill(): boolean;
        };
        child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
        child.stdin.on("data", chunk => { input += String(chunk); }); child.killed = false; child.exitCode = null;
        child.kill = () => {
          if (child.killed) return true;
          child.killed = true; child.exitCode = 0; child.stdout.end();
          setImmediate(() => child.emit("exit", 0, null)); return true;
        };
        setTimeout(() => child.kill(), 20);
        return child as unknown as SpawnedProcess;
      } } });
    await runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected });
    assert.ok(argv?.length, "the real SDK must reach its bounded synthetic transport, not a supplied argv fixture");
    assert.ok(input.includes("initialize"), "actual SDK protocol is the positive control; no native child or model runs");
    assert.equal(JSON.stringify(argv).includes(fixture.selected), false, "inline policy JSON is a private-path disclosure");
    assert.equal(JSON.stringify(argv).includes(args.settingsFile), false);
    assert.ok(policyPath && policy, "the child receives one opaque invocation policy path, not private policy bytes");
    const filesystem = (policy.sandbox as { filesystem: { denyRead: string[]; denyWrite: string[]; allowRead: string[] } }).filesystem;
    assert.ok(filesystem.denyRead.some(path => fixture.selected.startsWith(path + "/"))); assert.ok(filesystem.denyWrite.includes(policyPath), "public invocation policy cannot be rewritten to grant itself private access");
    for (const target of [fixture.selected, args.settingsFile]) assert.equal(JSON.stringify(policy).includes(target), false);
    assert.ok(filesystem.allowRead.every(path => fixture.selected !== path && !fixture.selected.startsWith(path + "/")));
    assert.equal(existsSync(policyPath), false, "the owned invocation policy is gone after its SDK stream closes");
  } finally { fixture.cleanup(); }
});

for (const spelling of ["original-policy", "quoted-selected", "backslash-selected"] as const) {
  test(`selected Claude policy refuses serialized private input ${spelling}`, async () => {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 };
    try {
      if (spelling !== "original-policy") {
        const renamed = join(fixture.root, spelling === "quoted-selected" ? 'private-"quoted".yaml' : "private-\\named.yaml");
        renameSync(fixture.selected, renamed); fixture.selected = renamed;
      }
      const args = privateClaudeArgs(fixture, sink);
      const policy = JSON.parse(readFileSync(args.settingsFile, "utf8"));
      policy.sandbox.filesystem = { denyRead: [spelling === "original-policy" ? args.settingsFile : fixture.selected] };
      writeFileSync(args.settingsFile, JSON.stringify(policy));
      await assert.rejects(runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected }), error => {
        assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
        assert.match(error.message, /worker_policy_contains_private_source/);
        assert.equal(error.message.includes(fixture.root), false);
        return true;
      });
      assert.equal(sink.calls, 0, "serialized settings are actual model input, not a private host-only envelope");
    } finally { fixture.cleanup(); }
  });
}

test("selected Claude SDK boundary snapshots private denials across queued arguments and egress replacement", async () => {
  for (const proxy of [false, true]) {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 } as { calls: number; options?: Record<string, unknown>; prompt?: unknown };
    try {
      const args = privateClaudeArgs(fixture, sink), originalPolicy = args.settingsFile;
      args.onMemoryAdmissionEnd = () => { args.settingsFile = join(fixture.root, "other-settings.json"); args.prompt = "retargeted"; };
      if (proxy) args.egress = { mode: "enforce", checkVersion: () => "fixture-verified-version", startProxy: settings => startWorkerEgressProxy(settings,
        () => { throw new Error("forbidden external egress in private-policy fixture"); }) };
      await runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected });
      assert.equal(sink.calls, 1);
      const settings = sink.options!.settings as { sandbox: { filesystem: { denyRead: string[]; denyWrite: string[]; allowRead: string[] }; network?: Record<string, unknown> }; permissions: { deny: string[] } };
      for (const target of [fixture.selected, originalPolicy]) {
        assert.equal(JSON.stringify(settings).includes(target), false, "neither policy nor permissions disclose the captured private inputs");
        assert.ok(settings.sandbox.filesystem.allowRead.every(path => target !== path && !target.startsWith(path + "/")));
      }
      assert.ok(settings.sandbox.filesystem.denyRead.some(path => fixture.selected.startsWith(path + "/")));
      assert.equal(sink.options!.permissionMode, "dontAsk");
      assert.equal(settings.sandbox.filesystem.denyRead.includes(args.settingsFile), false, "queued caller mutation never retargets the invocation policy file");
      assert.equal(String(sink.prompt).includes("retargeted"), false, "queued caller mutation cannot replace the captured dispatch");
      assert.equal(JSON.stringify(sink.options!.env).includes(fixture.selected), false, "private file is not an untrusted child environment grant");
      assert.equal(String(sink.prompt).includes(fixture.selected), false);
      if (proxy) assert.equal(typeof settings.sandbox.network!.httpProxyPort, "number", "the real egress replacement retained filesystem denials");
    } finally { fixture.cleanup(); }
  }
});

test("selected Claude scopes and worker environment refuse unknown private access before query", async () => {
  for (const mode of ["tmp-overlap", "tmp-relative", "home-override", "unsafe-allow", "unsafe-read", "private-policy", "private-env", "selection-env", "selected-registry-env"] as const) {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 };
    try {
      const args = privateClaudeArgs(fixture, sink), policy = JSON.parse(readFileSync(args.settingsFile, "utf8"));
      if (mode === "tmp-overlap") args.env!.TMPDIR = fixture.root;
      if (mode === "tmp-relative") args.env!.TMPDIR = "relative";
      if (mode === "home-override") args.env!.HOME = fixture.root;
      if (mode === "unsafe-allow") policy.permissions = { allow: ["Read"] };
      if (mode === "unsafe-read") policy.sandbox.filesystem = { allowRead: ["/"] };
      if (mode === "private-policy") policy.sandbox.filesystem = { denyRead: [fixture.selected] };
      if (mode === "private-env") args.env!.ARBITRARY_FIXTURE_VALUE = fixture.selected;
      if (mode === "selection-env") args.env!.RMD_INSTANCE_REGISTRY_DIGEST = "fixture-not-a-worker-grant";
      if (mode === "selected-registry-env") args.env!.RMD_SELECTED_INSTANCE_REGISTRY = fixture.selected;
      writeFileSync(args.settingsFile, JSON.stringify(policy));
      await assert.rejects(runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected }), error => {
        assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
        assert.equal(error.message.includes(fixture.root), false);
        assert.match(error.message, /worker_(scope|policy|environment)_/); return true;
      });
      assert.equal(sink.calls, 0);
    } finally { fixture.cleanup(); }
  }
  assert.doesNotThrow(() => runtimeRegistry.assertInstanceRegistryWorkerEnvironment({ RMD_INSTANCE_REGISTRY: "unchanged-legacy-caller" }));
});

test("selected Claude SDK final recheck refuses changed missing and replaced policy or registry before query", async () => {
  for (const mode of ["edited", "replaced", "missing", "registry"] as const) {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 };
    try {
      const args = privateClaudeArgs(fixture, sink);
      args.onMemoryAdmissionEnd = () => {
        if (mode === "registry") writeFileSync(fixture.selected, registry("live"));
        else if (mode === "missing") unlinkSync(args.settingsFile);
        else if (mode === "edited") writeFileSync(args.settingsFile, readFileSync(args.settingsFile, "utf8") + " ");
        else { const replacement = join(fixture.root, "replacement-policy.json"); writeFileSync(replacement, readFileSync(args.settingsFile)); renameSync(replacement, args.settingsFile); }
      };
      await assert.rejects(runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected }), /selected instance registry unavailable/);
      assert.equal(sink.calls, 0, "no stale selected permission reaches even the injected SDK boundary");
    } finally { fixture.cleanup(); }
  }
});

test("selected policy real default reader keeps unreadable evidence unknown and diagnostics private", async () => {
  for (const mode of ["invalid-json", "invalid-schema", "invalid-rules", "invalid-entry", "invalid-encoding", "missing", "directory", "empty-input", "glob-path", "symlink", "hardlink", "oversized", "resume"] as const) {
    const fixture = runtimeRegistryFixture(), sink = { calls: 0 };
    try {
      const args = privateClaudeArgs(fixture, sink);
      if (mode === "invalid-json") writeFileSync(args.settingsFile, `{"private":"${fixture.selected}", BAD`);
      if (mode === "invalid-schema") writeFileSync(args.settingsFile, JSON.stringify({ sandbox: { enabled: false }, private: fixture.selected }));
      if (mode === "invalid-rules") { const policy = JSON.parse(readFileSync(args.settingsFile, "utf8")); policy.permissions = { deny: {} }; writeFileSync(args.settingsFile, JSON.stringify(policy)); }
      if (mode === "invalid-entry") { const policy = JSON.parse(readFileSync(args.settingsFile, "utf8")); policy.sandbox.filesystem = { denyRead: [42] }; writeFileSync(args.settingsFile, JSON.stringify(policy)); }
      if (mode === "invalid-encoding") writeFileSync(args.settingsFile, Buffer.from([0xff]));
      if (mode === "missing") unlinkSync(args.settingsFile);
      if (mode === "directory") args.settingsFile = fixture.root;
      if (mode === "empty-input") args.settingsFile = "";
      if (mode === "glob-path") { const path = join(fixture.root, "policy[opaque].json"); renameSync(args.settingsFile, path); args.settingsFile = path; }
      if (mode === "symlink") { unlinkSync(args.settingsFile); symlinkSync(fixture.selected, args.settingsFile); }
      if (mode === "hardlink") linkSync(args.settingsFile, join(fixture.root, "policy-alias.json"));
      if (mode === "oversized") writeFileSync(args.settingsFile, Buffer.alloc(65537));
      if (mode === "resume") args.resumeSessionId = "saved-before-selection";
      await assert.rejects(runtimeRegistryRunner()(() => spawnWorker(args), { envPath: fixture.selected }), error => {
        assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
        assert.equal(error.message.includes(fixture.root), false, "stable diagnostics never quote the selected source or policy bytes");
        return true;
      });
      assert.equal(sink.calls, 0);
    } finally { fixture.cleanup(); }
  }
});

test("selected policy late default reads cannot outlive their original invocation", async t => {
  for (const phase of ["capture", "recheck"] as const) {
    const fixture = runtimeRegistryFixture(), args = privateClaudeArgs(fixture, { calls: 0 });
    const actualOpen = runtimeRegistry.registryFileIO.open.bind(runtimeRegistry.registryFileIO);
    let release!: () => void, entered!: () => void, intercept = false;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const mocked = t.mock.method(runtimeRegistry.registryFileIO, "open", async (path: string) => {
      if (path === args.settingsFile && intercept) { entered(); await blocked; }
      return actualOpen(path);
    });
    let pending: Promise<unknown> | undefined;
    try {
      await runtimeRegistryRunner()(async () => {
        if (phase === "capture") { intercept = true; pending = runtimeRegistry.captureInstanceRegistryRuntimeFile(args.settingsFile); }
        else { const snapshot = await runtimeRegistry.captureInstanceRegistryRuntimeFile(args.settingsFile); intercept = true; pending = snapshot.recheck(); }
        await started;
      }, { envPath: fixture.selected });
      assert.ok(pending);
      const refused = assert.rejects(pending, /selected instance registry unavailable \(invocation_closed\)/);
      release(); await refused;
    } finally { release(); mocked.mock.restore(); fixture.cleanup(); }
  }
});

test("unconfigured worker policy rendering remains byte identical", () => {
  const fixture = runtimeRegistryFixture();
  try {
    const template = join(REPO_ROOT, "settings", "worker.json"), hooksDir = join(REPO_ROOT, "hooks"), outPath = join(fixture.root, "legacy-settings.json");
    renderWorkerSettings({ templatePath: template, hooksDir, outPath });
    assert.equal(readFileSync(outPath, "utf8"), readFileSync(template, "utf8").split("${HOOKS_DIR}").join(hooksDir));
  } finally { fixture.cleanup(); }
});

test("private registry selection preserves legacy and refuses unknown selected inputs", async () => {
  const fixture = runtimeRegistryFixture();
  try {
    const run = runtimeRegistryRunner();
    let effects = 0;
    for (const envPath of ["", "relative.yaml", join(fixture.root, "missing.yaml")]) {
      await assert.rejects(run(() => { effects++; return readInstanceRegistryText(fixture.root); }, { envPath }), /selected instance registry unavailable/);
    }
    writeFileSync(fixture.selected, "not a valid registry\n");
    await assert.rejects(run(() => { effects++; }, { envPath: fixture.selected }), /selected instance registry unavailable/);
    assert.equal(effects, 0, "healthy public bytes never rescue an explicitly invalid selection");
    assert.equal(await run(() => readInstanceRegistryText(fixture.root), {}), fixture.legacy);
  } finally { fixture.cleanup(); }
});

test("private registry selection defaults and falsifiers forbid live effects", async () => {
  const fixture = runtimeRegistryFixture();
  const verify = async (reader: typeof modeRuntime) => {
    assert.equal(reader.readInstanceRegistryText(fixture.root), fixture.legacy, "healthy legacy default is the positive control");
    assert.equal(reader.instanceMode("owner/repo", fixture.legacy), "live");
    await runtimeRegistryRunner()(() => {
      assert.equal(reader.readInstanceRegistryText(fixture.root), registry("shadow"), "the actual default reads selected bytes");
      // The shared path resolver also names the selected file, so only a revision separates bound bytes from a re-read.
      writeFileSync(fixture.selected, registry("live"));
      assert.equal(reader.readInstanceRegistryText(fixture.root), registry("shadow"),
        "the actual default reads selected bytes as bound, never a later revision of the file");
      assert.equal(reader.instanceMode("owner/repo", fixture.legacy), "shadow", "selected mode overrides contradictory public bytes");
    }, { envPath: fixture.selected });
  };
  try {
    await verify(modeRuntime);
  } finally { fixture.cleanup(); }
});

test("private registry selection defaults and falsifiers forbid live effects: bounded reader catches", async () => {
  const fixture = runtimeRegistryFixture();
  try {
    for (const phase of ["lstat", "open", "stat", "read", "close", "canonicalPath"] as const) {
      let effects = 0, closes = 0;
      const actual = runtimeRegistry.registryFileIO;
      const fail = () => { throw new Error(fixture.selected); };
      const io: runtimeRegistry.RegistryFileIO = { ...actual,
        ...(phase === "lstat" ? { lstat: async () => fail() } : {}),
        ...(phase === "canonicalPath" ? { canonicalPath: async () => fail() } : {}),
        open: async path => {
          if (phase === "open") fail();
          const handle = await actual.open(path);
          return { ...handle, ...(phase === "stat" ? { stat: async () => fail() } : {}),
            ...(phase === "read" ? { read: async () => fail() } : {}),
            close: async () => { closes++; await handle.close(); if (phase === "close") fail(); } };
        } };
      const reason = phase === "canonicalPath" ? "file_identity_unqualified" : `${phase}_failed`;
      await assert.rejects(runtimeRegistry.withInstanceRegistryRuntime(() => { effects++; }, { envPath: fixture.selected }, io), error => {
        assert.ok(error instanceof runtimeRegistry.InstanceRegistryRuntimeError);
        assert.equal(error.details?.reason, reason); assert.equal(error.message.includes(fixture.root), false); return true;
      });
      assert.equal(effects, 0, `${phase} failure grants no selected effect`);
      assert.equal(closes, phase === "open" || phase === "lstat" ? 0 : 1, "real opened descriptors close even on failure");
    }
    unlinkSync(join(fixture.root, ".remudero", "daemon-instances.yaml"));
    assert.equal(readInstanceRegistryText(fixture.root), undefined, "legacy missing read retains its original catch result");
    assert.equal(instanceMode("owner/repo", "invalid yaml"), "live", "legacy malformed read retains its original catch result");
  } finally { fixture.cleanup(); }
});

test("selected runtime changed binding is rechecked at the real final arm observer seam", async () => {
  const fixture = runtimeRegistryFixture();
  try {
    const run = runtimeRegistryRunner();
    let effects = 0;
    await run(async () => {
      assert.equal(instanceMode("owner/repo", readInstanceRegistryText(fixture.root)), "shadow");
      writeFileSync(fixture.selected, registry("live"));
      await assert.rejects(observeSelectedMode(undefined, "arm", () => { effects++; return "armed"; }), /selected instance registry unavailable/);
    }, { envPath: fixture.selected, instanceName: "worker" });
    assert.equal(effects, 0, "revised bytes cannot silently retarget deferred work");
    assert.equal(await observeSelectedMode(undefined, "arm", () => { effects++; return "legacy-result"; }), "legacy-result");
    assert.equal(effects, 1, "absence preserves the legacy effect without a global hold");
  } finally { fixture.cleanup(); }
});

test("selected runtime concurrent and escaped invocations cannot borrow another binding", { timeout: 10000 }, async () => {
  const a = runtimeRegistryFixture("shadow"), b = runtimeRegistryFixture("live");
  try {
    const run = runtimeRegistryRunner();
    let entered = 0, release!: () => void;
    const both = new Promise<void>(resolve => { release = resolve; });
    const modes = await Promise.all([a, b].map(fixture => run(async () => {
      if (++entered === 2) release();
      await both;
      const expected = fixture === a ? "shadow" : "live";
      assert.equal(instanceMode("owner/repo", readInstanceRegistryText(fixture.root)), expected);
      await run(() => assert.equal(readInstanceRegistryText(fixture.root), fixture.legacy), {});
      assert.equal(instanceMode("owner/repo", readInstanceRegistryText(fixture.root)), expected);
      return expected;
    }, { envPath: fixture.selected, instanceName: "worker" })));
    assert.deepEqual(modes, ["shadow", "live"]);
    let wake!: () => void, escaped!: Promise<string | undefined>;
    const later = new Promise<void>(resolve => { wake = resolve; });
    await run(() => { escaped = later.then(() => readInstanceRegistryText(a.root)); }, { envPath: a.selected });
    wake();
    await assert.rejects(escaped, /selected instance registry unavailable/, "escaped async work cannot use a completed invocation's trusted bytes");
  } finally { a.cleanup(); b.cleanup(); }
});

test("a shadow instance opens pull requests ready for review under the no-draft rule, whatever this checkout changed", () => {
  // The command builds its text from the branch's own diff, so the branch is a fixture's and never the pull request under test.
  const repo = gitRepo();
  assert.equal(parseInstanceRegistry(registry("shadow")).instances[0]?.mode, "shadow");
  assert.equal(instanceMode("owner/repo", registry("shadow")), "shadow");
  const command = withLiveWritesAllowed(() =>
    ghPrCreateFillCommand(repo.dir, "owner", "repo", "shadow-fixture", "test: shadow PR"),
  );
  repo.cleanup();
  assert.ok(command.args.includes("base=main"));
  assert.ok(!command.args.some((arg) => arg.startsWith("draft=")), "the create API opens ready by default");
});

test("a shadow instance never arms or merges a pull request", () => {
  let mergeCalls = 0;
  const permission = resolveShadowInstanceArmPermission(true);
  if (permission.armed) mergeCalls += 1;
  assert.equal(mergeCalls, 0);
  assert.match(permission.reason ?? "", /shadow instance/);
  assert.equal(resolveShadowInstanceArmPermission(false).armed, true);
});

test("a shadow run records what a live instance would have done", () => {
  const verdict = shadowLiveWouldHaveDone(true);
  assert.equal(verdict.would, "would_merge");
  assert.deepEqual(shadowLiveWouldHaveDone(false, "review held"), {
    would: "would_block",
    reason: "review held",
  });
});

test("an instance with no mode stays live", () => {
  assert.equal(instanceMode("owner/repo", undefined), "live");
  assert.equal(instanceMode("owner/repo", registry()), "live");
});

test("an invalid or unreadable registry does not invent shadow mode", () => {
  assert.throws(() => parseInstanceRegistry(registry("bogus")), /not "shadow" or "live"/);
  assert.equal(instanceMode("owner/repo", registry("bogus")), "live");
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}shadow-registry-absent-`));
  try {
    assert.equal(readInstanceRegistryText(root), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the independent sweep path cannot arm a shadow instance", async () => {
  let sweepArmCalls = 0;
  const effects = buildSweepEffects({
    owner: "owner",
    repo: "repo",
    instanceRegistryTextImpl: () => registry("shadow"),
    config: { root: "/tmp/shadow-sweep-fixture" } as Config,
    ledgerPath: "/tmp/shadow-sweep-fixture/ledger.ndjson",
    runId: "SWEEP-shadow",
    plan: { tasks: [], byId: new Map() } as Plan,
    log: () => {},
    armImpl: () => { sweepArmCalls += 1; return "armed"; },
  });
  const outcome = await effects.arm({
    prUrl: "https://github.com/owner/repo/pull/1",
    taskId: "W1-T4265",
    headSha: "abc123",
  } as OpenPrView);
  assert.equal(outcome, "shadow-refused");
  assert.equal(sweepArmCalls, 0);
});

test("W1-T14731 a bound selected-mode binding survives the run's synchronous work", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selected-mode-bound-`));
  try {
    const selected = join(root, "selected.yaml");
    writeFileSync(selected, registry("shadow").replace("  worker:", "  fixture:").replace("owner/repo", "owner/remudero"));
    const rows: Array<Record<string, unknown>> = [];
    const qualification = modeRuntime.createSelectedModeQualification({ mode: "shadow", instanceName: "fixture", registryPath: selected },
      "owner/remudero", {}, (_step, fields) => { rows.push(fields); })!;
    await qualification.bound();
    // The run's synchronous work: it blocks the event loop past the read's 1500 ms budget. A read still pending
    // here would time out; a bound one is already held.
    execFileSync("sleep", ["1.7"]);
    assert.equal(await qualification.observe("run-arm", async () => "armed", "https://github.com/owner/remudero/pull/1"), "armed");
    assert.equal(rows.at(-1)?.selected_outcome, "would-shadow", JSON.stringify(rows));
    assert.equal(rows.at(-1)?.reason, undefined, JSON.stringify(rows));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("private registry selection preserves owner holds and private-safe boundaries: real run and sweep", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selected-mode-run-`));
  const origin = gitRepo({ bare: true }), seed = gitRepo({ cloneFrom: origin.dir });
  const repoDir = join(root, "repos", "remudero");
  const selected = join(root, "selected.yaml"), planPath = join(root, "tasks.yaml");
  const now = Date.now(), branch = `run-T-SELECTED-${now}`, head = "deadbeef";
  const selectedText = (mode: string) => registry(mode).replace("  worker:", "  fixture:").replace("owner/repo", "owner/remudero");
  writeFileSync(selected, selectedText("shadow"));
  writeFileSync(planPath, "- id: T-SELECTED\n  title: selected deferred arm fixture\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  files: [src/lib/daemon.ts]\n  origin: architect\n  status: queued\n");
  const git = (args: string[]) => execFileSync("git", args, { stdio: "pipe" });
  writeFileSync(join(seed.dir, "README.md"), "fixture\n"); seed.git("add", "README.md");
  seed.git("commit", "-qm", "test: seed"); seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos")); git(["clone", "-q", origin.dir, repoDir]);
  for (const args of [["user.name", "selected-mode-fixture"], ["user.email", "selected@example.invalid"]]) git(["-C", repoDir, "config", ...args]);
  return withGhShim([
    { when: "--json headRefName", stdout: JSON.stringify({ headRefName: branch }) },
    { when: "--json body", stdout: JSON.stringify({ body: "Remudero-Task: T-SELECTED" }) },
    { when: "--json files", stdout: JSON.stringify({ files: [{ path: "src/lib/daemon.ts" }] }) },
    { when: "/check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] }) },
    { when: "/status", stdout: JSON.stringify({ statuses: [] }) },
    { when: "api repos/owner/remudero/pulls/1/files", stdout: "[]" },
    { when: "api repos/owner/remudero/pulls/1", stdout: JSON.stringify({ number: 1, state: "closed", merged: true, merged_at: new Date(now).toISOString(), head: { sha: head } }) },
  ], async () => {
    const previous = { registry: process.env.RMD_INSTANCE_REGISTRY, name: process.env.RMD_INSTANCE_NAME };
    delete process.env.RMD_INSTANCE_REGISTRY; delete process.env.RMD_INSTANCE_NAME;
    const clock = t.mock.method(Date, "now", () => now);
    let spawned = 0, attemptedPushes = 0;
    try {
      const selectedConfig: Config = { root, claudeBin: "/bin/true", installRoot: SELECTED_INSTALL_ROOT,
        selectedRegistryMode: { mode: "shadow", instanceName: "fixture", registryPath: selected } };
      const sweepRows: Array<Record<string, unknown>> = [];
      const effects = buildSweepEffects({ owner: "owner", repo: "remudero", config: selectedConfig,
        ledgerPath: join(root, "state", "ledger.ndjson"), runId: "selected-sweep", plan: { tasks: [], byId: new Map() } as Plan,
        instanceRegistryTextImpl: () => undefined, armImpl: async () => "armed" as const,
        log: (step, fields = {}) => { if (step === "instance_mode.shadow_observed") sweepRows.push(fields); } });
      assert.equal(await effects.arm({ prUrl: "https://github.com/owner/remudero/pull/1", prNumber: 1,
        taskId: "T-SELECTED", headSha: head } as OpenPrView), "armed");
      assert.equal(sweepRows.at(-1)?.selected_outcome, "would-shadow", "real sweep construction and selected filesystem control");
      const res = await withLiveWritesAllowed(() => runTask("T-SELECTED", {
        owner: "owner", skipGitSync: true, planPath,
        config: selectedConfig,
        implementPush: async () => { attemptedPushes++; },
        github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
        spawn: async () => {
          spawned++;
          return { sessionId: `selected-${spawned}`, costUsd: 0, numTurns: 0,
            text: spawned === 1 ? "RECON REPORT\nOBSERVED: fixture\nINFERRED: none\nCOULDN'T-VERIFY: none\n"
              : spawned === 2 ? "REPORT\nPR_URL: https://github.com/owner/remudero/pull/1\n"
              : "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.95\nRISK_REASON: fixture\n",
            blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
            model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false } satisfies WorkerResult;
        },
        // W1-T14731: a run's synchronous work (git, here a sleep) blocks the event loop past the registry read's
        // 1500 ms budget. A binding still being read then times out, and the arm reports `timeout`, not the revision.
        containmentExec: async token => { execFileSync("sleep", ["1.7"]);
          return { transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }; },
        isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
        runReview: async () => {
          writeFileSync(selected, selectedText("live"));
          return { state: "success", criteria: [], testTheater: false, summary: "fixture pass", floorDegraded: false,
            capped: false, keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "success" };
        },
      }));
      assert.equal(res.verdict, "merged", "the contained independent legacy run still finishes normally");
      assert.ok(attemptedPushes > 0, "the run reaches its push through the injected seam, never a real pre-push gate");
      const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      const observed = rows.filter(row => row.step === "instance_mode.shadow_observed");
      assert.ok(observed.length > 0, "the REAL runTaskBody deferred arm must carry the original selected binding");
      assert.ok(observed.some(row => row.reason === "revision_changed" && row.selected_outcome === "would-refuse"));
      assert.ok(observed.every(row => row.publication_permission === "not-granted"));
    } finally {
      clock.mock.restore();
      if (previous.registry === undefined) delete process.env.RMD_INSTANCE_REGISTRY; else process.env.RMD_INSTANCE_REGISTRY = previous.registry;
      if (previous.name === undefined) delete process.env.RMD_INSTANCE_NAME; else process.env.RMD_INSTANCE_NAME = previous.name;
      rmSync(root, { recursive: true, force: true });
      seed.cleanup(); origin.cleanup();
    }
  });
});


/** W1-T14252: what one supervised child returned, and how long it ran. */
interface SupervisedChild { status: number | null; stdout: string; stderr: string; ms: number }

/** W1-T14252 — INVARIANT no-peer-ratio-kill: a child is waited out, never killed for being slower than an
 *  earlier child. Each child is a cold start whose wall time is the host's load, so a peer's time is no hang
 *  signal. Only `signal` aborting, at the test's own timeout or cancellation, kills it: every live child is
 *  SIGKILLed then, and its run fails naming the verb and how long it ran, so a hung child never outlives its
 *  test. A child that some other signal ended fails by name too. */
function childSupervisor(signal: AbortSignal): (verb: string, proc: ChildProcess) => Promise<SupervisedChild> {
  return async (verb, proc) => {
    const started = process.hrtime.bigint();
    let stdout = "", stderr = "", abortedAtMs: number | undefined;
    proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    proc.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const elapsedMs = () => Number(process.hrtime.bigint() - started) / 1e6;
    const kill = () => { abortedAtMs = elapsedMs(); proc.kill("SIGKILL"); };
    if (signal.aborted) kill(); else signal.addEventListener("abort", kill, { once: true });
    const [status, killedBy] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      proc.once("error", reject);
      proc.once("close", (code, sig) => resolve([code, sig]));
    }).finally(() => signal.removeEventListener("abort", kill));
    const ms = elapsedMs();
    if (abortedAtMs !== undefined) throw new Error(`rmd ${verb} was still running when its test ended, after ${Math.round(abortedAtMs)}ms; killed\n${stderr}`);
    assert.equal(killedBy, null, `rmd ${verb} was killed: ${killedBy} after ${Math.round(ms)}ms\n${stderr}`);
    return { status, stdout, stderr, ms };
  };
}

test("W1-T14252 criterion 1: a child slower than the slowest earlier child times the owner test's spawns after the first is waited out, not killed", async (t) => {
  const run = childSupervisor(t.signal);
  const first = await run("stop", spawn(process.execPath, ["-e", ""], { stdio: ["ignore", "pipe", "pipe"] }));
  // The bound this test replaces killed any later child at the slowest earlier time times the owner test's
  // spawns after the first (3 stop paths, 2 refused paths spawned twice, 2 more). This child sleeps past it.
  const oldBoundMs = first.ms * (3 + 2 * 2 + 2);
  const sleepMs = Math.ceil(oldBoundMs) + 250;
  const slow = await run("pause", spawn(process.execPath, ["-e", `setTimeout(() => { console.log("done"); process.exit(0); }, ${sleepMs})`], { stdio: ["ignore", "pipe", "pipe"] }));
  assert.ok(slow.ms > oldBoundMs, `the child ran ${Math.round(slow.ms)}ms, past the old ${Math.round(oldBoundMs)}ms bound`);
  assert.equal(slow.status, 0, slow.stderr);
  assert.equal(slow.stdout.trim(), "done", "its result is read and asserted, not discarded by a kill");
});

test("W1-T14252 criterion 2: when the test's signal aborts, every child it spawned is killed and the failure names the verb", async () => {
  const ended = new AbortController();
  const run = childSupervisor(ended.signal);
  const procs: ChildProcess[] = [];
  const hang = () => {
    const proc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "pipe"] });
    procs.push(proc);
    return proc;
  };
  const failureOf = (p: Promise<SupervisedChild>) => p.then(() => "exited", (error: Error) => error.message);
  try {
    const runs = [failureOf(run("stop", hang())), failureOf(run("resume", hang()))];
    await Promise.all(procs.map((proc) => new Promise((resolve) => proc.once("spawn", resolve))));
    ended.abort();
    for (const proc of procs) assert.equal(proc.killed, true, "the abort kills every live child at once");
    const [stop, resume] = await Promise.all(runs);
    assert.match(stop!, /^rmd stop was still running when its test ended, after \d+ms; killed/);
    assert.match(resume!, /^rmd resume was still running when its test ended, after \d+ms; killed/);
    for (const proc of procs) {
      assert.equal(proc.signalCode, "SIGKILL", "the child was killed, not left behind");
      assert.throws(() => process.kill(proc.pid!, 0), /ESRCH/, "no hung child outlives its test");
    }
    // A child started after the test ended is killed at once, by the same rule.
    assert.match(await failureOf(run("pause", hang())), /^rmd pause was still running when its test ended/);
  } finally {
    for (const proc of procs) if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  }
});

test("private registry selection preserves owner holds and private-safe boundaries: real owner CLI", async (t) => {
  await withTempDir("selected-owner-cli", async root => {
    const home = join(root, "home"), state = join(root, "instance");
    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    mkdirSync(state);
    writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root: state, claudeBin: "/bin/true" }));
    const selected = join(root, "private.yaml");
    writeFileSync(selected, `instances:\n  fixture:\n    github_repo: owner/repo\n    state_dir: ${state}\n    mode: shadow\n`);
    // Each child is a cold tsx start of the whole CLI graph, so its wall time is the host's load, not the verb's.
    // W1-T14252: no child is killed for being slower than another; only this test's own end kills one.
    const stopPaths = ["", join(root, "missing-private.yaml"), selected], refusedPaths = ["", join(root, "missing-private.yaml")];
    const run = childSupervisor(t.signal);
    const child = (verb: string, path: string | undefined, activeSelection?: string) =>
      run(verb, spawn(process.execPath,
        ["--import", "tsx", "--input-type=module", "-e",
          `import { main } from "#src/run-task.js"; process.argv = [process.execPath, "rmd", ...${JSON.stringify(verb === "pause" ? [verb, "--reason", "fixture hold"] : [verb])}];
           await main({ checkFreshness: () => ({ status: "guarded" }) }).catch(error => { console.error(error.message); process.exitCode = 2; });`],
        { cwd: REPO_ROOT, env: { ...withoutRegistrySelection(process.env), HOME: home, GH_TOKEN: "fixture-not-a-credential",
          ...(path === undefined ? {} : { RMD_INSTANCE_REGISTRY: path }),
          ...(activeSelection === undefined ? {} : { RMD_SELECTED_INSTANCE_REGISTRY: activeSelection }),
          GH_CONFIG_DIR: join(home, "gh"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, stdio: ["ignore", "pipe", "pipe"] }));
    for (const path of stopPaths) {
      const stopped = await child("stop", path);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.ok(stopped.stderr.includes("nothing to stop"), "the actual owner handler is reached");
      assert.equal(existsSync(join(state, "state", "STOP")), false, "no active fixture drain means no persistent STOP");
      assert.equal((stopped.stdout + stopped.stderr).includes(root), false);
    }
    for (const path of refusedPaths) {
      const paused = await child("pause", path);
      assert.equal(paused.status, 2, paused.stderr);
      assert.match(paused.stderr, /REFUSED/);
      assert.equal((paused.stdout + paused.stderr).includes(root), false);
      assert.equal(existsSync(join(state, "state", "PAUSE")), false, "an unknown target never becomes a hold on another instance");
      assert.equal((await child("resume", path)).status, 2, "resume must still require selected evidence");
    }
    const emptySelection = await child("pause", selected, "");
    assert.equal(emptySelection.status, 2, "an explicitly empty new selection cannot borrow the valid legacy path");
    assert.match(emptySelection.stderr, /REFUSED/);
    assert.equal(existsSync(join(state, "state", "PAUSE")), false);
    const activeOnly = await child("pause", undefined, selected);
    assert.equal(activeOnly.status, 0, activeOnly.stderr);
    assert.equal(existsSync(join(state, "state", "PAUSE")), true, "owner PAUSE honors only the valid new selection");
    assert.equal((activeOnly.stdout + activeOnly.stderr).includes(root), false,
      "owner diagnostics do not reveal the selected state root");
    rmSync(join(state, "state", "PAUSE"));
    const paused = await child("pause", selected);
    assert.equal(paused.status, 0, paused.stderr);
    assert.equal((paused.stdout + paused.stderr).includes(root), false, "selected success diagnostics hide private state paths");
    assert.equal(existsSync(join(state, "state", "PAUSE")), true, "the real handler writes only the disposable declared instance");
  });
});


for (const contract of ["qualified", "unsupported", "absent", "cli"] as const) {
const selectedContract = contract === "qualified" || contract === "cli";
test(selectedContract
  ? `selected child admission and resume retain current original source identity - ${contract}`
  : `selected child mixed version contracts never invent authority - actual ${contract} deferred arm`, { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selected-mode-run-`));
  // The selected read's 1.5 s default deadline expires on a loaded runner, so the row reads `timeout`
  // instead of the digest outcome under test. Bound it at the contract maximum.
  const READ_MS = 10_000;
  const origin = gitRepo({ bare: true }), seed = gitRepo({ cloneFrom: origin.dir });
  const repoDir = join(root, "repos", "remudero");
  const selected = join(root, "selected.yaml"), planPath = join(root, "tasks.yaml");
  const now = Date.now(), branch = `run-T-SELECTED-${now}`, head = "deadbeef";
  const selectedText = (mode: string) => registry(mode).replace("  worker:", "  fixture:").replace("owner/repo", "owner/remudero");
  writeFileSync(selected, selectedText("shadow"));
  writeFileSync(planPath, "- id: T-SELECTED\n  title: selected deferred arm fixture\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  files: [src/lib/daemon.ts]\n  origin: architect\n  status: queued\n");
  const git = (args: string[]) => execFileSync("git", args, { stdio: "pipe" });
  writeFileSync(join(seed.dir, "README.md"), "fixture\n"); seed.git("add", "README.md");
  seed.git("commit", "-qm", "test: seed"); seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos")); git(["clone", "-q", origin.dir, repoDir]);
  for (const args of [["user.name", "selected-mode-fixture"], ["user.email", "selected@example.invalid"]]) git(["-C", repoDir, "config", ...args]);
  await withGhShim([
    { when: "--json headRefName", stdout: JSON.stringify({ headRefName: branch }) },
    { when: "--json body", stdout: JSON.stringify({ body: "Remudero-Task: T-SELECTED" }) },
    { when: "--json files", stdout: JSON.stringify({ files: [{ path: "src/lib/daemon.ts" }] }) },
    { when: "/check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] }) },
    { when: "/status", stdout: JSON.stringify({ statuses: [] }) },
    { when: "pulls/1/files", stdout: JSON.stringify([{ filename: "src/lib/daemon.ts" }]) },
    { when: "api repos/owner/remudero/compare/main...", stdout: JSON.stringify({ behind_by: 0 }) },
    { when: "api repos/owner/remudero/pulls/1", stdout: JSON.stringify({ number: 1, body: "Remudero-Task: T-SELECTED", state: "closed", merged: true, merged_at: new Date(now).toISOString(), mergeable: true, mergeable_state: "clean", base: { ref: "main" }, head: { sha: head } }) },
  ], async (shim) => {
  const previous = { registry: process.env.RMD_INSTANCE_REGISTRY, name: process.env.RMD_INSTANCE_NAME };
  delete process.env.RMD_INSTANCE_REGISTRY; delete process.env.RMD_INSTANCE_NAME;
  const clock = t.mock.method(Date, "now", () => now);
  let spawned = 0, attemptedPushes = 0;
  try {
    const selectedConfig: Config = { root, claudeBin: "/bin/true", installRoot: SELECTED_INSTALL_ROOT,
      selectedRegistryMode: { mode: "shadow", instanceName: "fixture", registryPath: selected, timeoutMs: READ_MS } };
    const sweepRows: Array<Record<string, unknown>> = [];
    const effects = buildSweepEffects({ owner: "owner", repo: "remudero", config: selectedConfig,
      ledgerPath: join(root, "state", "ledger.ndjson"), runId: "selected-sweep", plan: { tasks: [], byId: new Map() } as Plan,
      instanceRegistryTextImpl: () => undefined, armImpl: async () => "armed" as const,
      log: (step, fields = {}) => { if (step === "instance_mode.shadow_observed") sweepRows.push(fields); } });
    assert.equal(await effects.arm({ prUrl: "https://github.com/owner/remudero/pull/1", prNumber: 1,
      taskId: "T-SELECTED", headSha: head } as OpenPrView), "armed");
    assert.equal(sweepRows.at(-1)?.selected_outcome, "would-shadow", "real sweep construction and selected filesystem control");
    const inheritedRows: Array<Record<string, unknown>> = [];
    const intent = await qualifySelectedRegistryIntent(captureSelectedRegistryIntent({ settings: selectedConfig.selectedRegistryMode }));
    const inheritedObserver = selectedRegistryObserverFromIntent(intent, (step, fields) => {
      inheritedRows.push({ step, ...fields });
    });
    assert.ok(inheritedObserver);
    let runResult: Awaited<ReturnType<typeof runTask>> | undefined;
    const childDir = join(root, "run-selected"); mkdirSync(childDir);
    const snapshot = join(root, "snapshot.json"); writeFileSync(snapshot, JSON.stringify({ tasks: [] }));
    writeSpec(childDir, { schema: RUN_CHILD_SCHEMA, taskId: "T-SELECTED", runId: "run-selected", instance: "fixture",
      engine: { sha: "b".repeat(40), sourceHash: "c".repeat(64) }, reservationId: "fixture", planSnapshotPath: snapshot,
      options: { owner: "owner", skipGitSync: true, planPath,
        ...(contract === "absent" ? {} : { selectedRegistryIntent: contract === "qualified" ? intent
          : { version: 99, kind: "shadow", input: {} } as never }) } });
    const specBefore = readFileSync(join(childDir, "spec.json"), "utf8");
    let hold: ReturnType<typeof applyOperatorMergeHold>["current"];
    let optionsSeen = false;
    const executeRun = async (taskId: string, options: Record<string, unknown>) => {
      optionsSeen = true;
      if (contract !== "cli") {
        assert.ok(Object.hasOwn(options, "selectedRegistryIntent"));
        assert.deepEqual(options.selectedRegistryIntent, contract === "qualified" ? intent
          : contract === "unsupported" ? { version: 1, kind: "unknown" } : undefined);
      }
      const mutableIntent = options.selectedRegistryIntent === undefined ? undefined
        : structuredClone(options.selectedRegistryIntent) as SelectedRegistryIntent;
      const running = withLiveWritesAllowed(() => runTask(taskId, {
      ...options, ...(contract === "cli" ? {} : { selectedRegistryIntent: mutableIntent }),
      owner: "owner", skipGitSync: contract !== "cli", planPath,
      config: selectedConfig,
      ...(contract === "cli" ? { planSnapshot: async () => {
        await Promise.resolve();
        writeFileSync(selected, selectedText("live"));
        const replacement = join(root, "admission-replacement.yaml"); writeFileSync(replacement, selectedText("shadow"));
        selectedConfig.selectedRegistryMode = { mode: "shadow", registryPath: replacement, instanceName: "fixture", timeoutMs: READ_MS };
        return { plan: loadPlan(planPath), staleDispatch: false };
      } } : {}),
      implementPush: async () => { attemptedPushes++; },
      github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
      spawn: async () => {
        spawned++;
        return { sessionId: `selected-${spawned}`, costUsd: 0, numTurns: 0,
          text: spawned === 1 ? "RECON REPORT\nOBSERVED: fixture\nINFERRED: none\nCOULDN'T-VERIFY: none\n"
            : spawned === 2 ? "REPORT\nPR_URL: https://github.com/owner/remudero/pull/1\n"
            : "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.95\nRISK_REASON: fixture\n",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false } satisfies WorkerResult;
      },
      containmentExec: async token => ({ transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
      isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
      runReview: async () => {
        if (selectedContract) {
          writeFileSync(selected, selectedText("live"));
          const replacement = join(root, "replacement.yaml"); writeFileSync(replacement, selectedText("shadow"));
          selectedConfig.selectedRegistryMode = { mode: "shadow", registryPath: replacement, instanceName: "fixture", timeoutMs: READ_MS };
          hold = applyOperatorMergeHold(join(root, "state/ledger.ndjson"), { action: "engage", by: "fixture owner",
            authority: "console-confirmed", reason: "review the admitted revision", prNumber: 1 }).current;
        }
        return { state: "success", criteria: [], testTheater: false, summary: "fixture pass", floorDegraded: false,
          capped: false, keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "success" };
      },
      }));
      if (contract === "qualified") {
        const replacement = join(root, "transport-replacement.yaml"); writeFileSync(replacement, selectedText("live"));
        (mutableIntent as { input: { configuredPath: string } }).input.configuredPath = replacement;
      }
      runResult = await running;
      return runResult;
    };
    const exitCode = contract === "cli"
      ? await withSelectedRegistryContext(inheritedObserver, async () => { await executeRun("T-SELECTED", {}); return 0; })
      : await runChildMain(["--run-dir", childDir], {
        env: {}, selectedRegistryRecord: (step, fields) => { inheritedRows.push({ step, ...fields }); },
        loadRunPath: async () => ({ runTask: executeRun }),
      });
    inheritedObserver.close();
    assert.equal(exitCode, 0); assert.equal(optionsSeen, true); assert.ok(runResult);
    assert.equal(attemptedPushes, 1, "the real run body attempted its push through the recording transport");
    assert.equal(readFileSync(join(childDir, "spec.json"), "utf8"), specBefore);
    assert.equal(runResult.verdict, "merged", "the contained independent legacy run still finishes normally");
    if (contract === "qualified") assert.ok(inheritedRows.some(row => row.step === "instance_registry.consumer_shadow_observed"
      && row.action === "run-task-resume" && row.selected_state === "unknown"
      && row.reason === "revision_changed" && row.legacy_outcome === "returned"),
    "the real runTask consumes the inherited observer and rechecks the source after the effect");
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const observed = rows.filter(row => row.step === "instance_mode.shadow_observed");
    if (selectedContract) {
      assert.ok(observed.length > 0, "the REAL runTaskBody deferred arm must carry the original selected binding");
      assert.ok(observed.some(row => row.reason === (contract === "cli" ? "digest_mismatch" : "revision_changed")
        && row.selected_outcome === "would-refuse"));
      assert.ok(observed.every(row => row.publication_permission === "not-granted"));
      assert.ok(rows.some(row => row.step === "automerge.armed" && row.outcome === "hold-refused"));
      assert.deepEqual(automergeHoldFromLedger(readLedgerLines(join(root, "state/ledger.ndjson")), 1), hold);
      if (contract === "cli") {
        const consumerRows = rows.filter(row => row.step === "instance_registry.consumer_shadow_observed");
        assert.ok(consumerRows.some(row => row.action === "run-task-resume" && row.selected_state === "unknown"));
        assert.ok(consumerRows.every(row => row.selected_state !== "ready"), "admission cannot select the replacement global binding");
        assert.deepEqual(inheritedRows, [], "the general CLI observer cannot stand in for a qualified run observer");
      }
    } else {
      assert.deepEqual(observed, [], "unknown/absent child intent never qualifies using current global defaults");
      assert.ok(rows.some(row => row.step === "automerge.armed" && row.outcome === "direct-merged"),
        "legacy effect remains exact: the arm runs, and this fixture's pull request reads merged after it (W1-T17885)");
      if (contract === "unsupported") {
        assert.ok(inheritedRows.length > 0);
        assert.ok(inheritedRows.every(row => row.selected_state === "unknown"));
      } else assert.deepEqual(inheritedRows, []);
    }
  } finally {
    clock.mock.restore();
    if (previous.registry === undefined) delete process.env.RMD_INSTANCE_REGISTRY; else process.env.RMD_INSTANCE_REGISTRY = previous.registry;
    if (previous.name === undefined) delete process.env.RMD_INSTANCE_NAME; else process.env.RMD_INSTANCE_NAME = previous.name;
    rmSync(root, { recursive: true, force: true });
    seed.cleanup(); origin.cleanup();
  }
  });
});
}
