import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FIXTURE_CONFIG_PATH_SEGMENTS } from "#src/lib/config.js";
import type { DaemonSummary } from "#src/lib/daemon.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

test("W1-T20770: a daemon start records which managed list it read", async (t) => {
  const gh = ghShim([
    { when: "--version", stdout: "gh version 2.100.0" },
    { when: "", exit: 1 },
  ], { parent: ownedFixtureDir(t, "daemon-managed-source-tools").dir });
  const coreList = '{"repos":["owner/core"]}';
  const cases = [
    { name: "overlay wins", core: coreList, overlay: '{"repos":["owner/app","owner/tool","owner/app"]}', source: "overlay", count: 2 },
    { name: "empty overlay wins", core: coreList, overlay: '{"repos":[]}', source: "overlay", count: 0 },
    { name: "missing overlay falls back", core: coreList, overlay: null, source: "core", count: 1 },
    { name: "core without a pointer", core: coreList, source: "core", count: 1 },
    { name: "no list", source: "none", count: 0 },
    { name: "unreadable overlay", core: coreList, overlay: "{", source: "unreadable", count: 0 },
    { name: "unreadable core", core: "{", source: "unreadable", count: 0 },
  ];
  for (const { name, core, overlay, source, count } of cases) {
    await t.test(name, async (sub) => {
      const { dir: root } = ownedFixtureDir(sub, "daemon-managed-source");
      setProcessEnv(sub, { HOME: root, PATH: `${gh.dir}:${process.env.PATH ?? ""}`, RMD_INSTANCE_REGISTRY: undefined });
      const config = { root, claudeBin: "/bin/true" };
      const configFile = join(root, ...FIXTURE_CONFIG_PATH_SEGMENTS);
      const repoRoot = join(root, "engine");
      const corePath = join(repoRoot, ".remudero", "managed-repos.json");
      const planPath = join(root, "tasks.yaml");
      mkdirSync(dirname(configFile), { recursive: true });
      mkdirSync(dirname(corePath), { recursive: true });
      writeFileSync(configFile, JSON.stringify(config));
      writeFileSync(planPath, "[]\n");
      if (core !== undefined) writeFileSync(corePath, core);
      if (overlay !== undefined) {
        writeFileSync(join(dirname(corePath), "overlay-home.json"), JSON.stringify({
          repo: "owner/ops", paths: [".remudero/managed-repos.json"],
        }));
        if (overlay !== null) {
          const overlayPath = join(root, "repos", "ops", ".remudero", "managed-repos.json");
          mkdirSync(dirname(overlayPath), { recursive: true });
          writeFileSync(overlayPath, overlay);
        }
      }

      let ledgerPath: string | undefined;
      const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
        config, repoRoot,
        githubFactory: () => ({}) as never,
        startGithubAppRefresh: () => ({ armed: false }),
        applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
        daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
        readRunChildMode: () => "off",
        startGitCredentialSocket: async () => undefined,
        bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
        buildSweepHook: () => async () => {},
        buildSweepLightHook: () => async () => {},
        runDaemon: async (_plan, wired): Promise<DaemonSummary> => {
          ledgerPath = wired.fleetLane?.ledgerPath;
          return { attempted: [], merged: [], stopReason: "max_reached", costUsd: 0, ticks: 0 };
        },
      });
      assert.equal(code, 0);
      assert.ok(ledgerPath, "startup reached the daemon loop");
      // ledger-read-intent: live — a single fresh start on a disposable ledger.
      const rows = readLedgerLines(ledgerPath);
      const start = rows.find((row) => row.step === "daemon.start");
      assert.ok(start);
      assert.deepEqual(rows.filter((row) => row.step === "managed_repos.source").map((row) => ({
        source: row.source, count: row.repo_count, runId: row.run_id,
      })), [{ source, count, runId: start.run_id }]);
    });
  }
});
