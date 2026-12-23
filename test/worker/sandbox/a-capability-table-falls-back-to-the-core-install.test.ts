import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { registerCodexBalancedTrial, type CodexBalancedTrialInput } from "#src/lib/codex-balanced-trial.js";
import { FIXTURE_CONFIG_PATH_SEGMENTS } from "#src/lib/config.js";
import { loadMounts, loadMountsForConfigRoot, MountsError, MountsMissingError, mountsPath } from "#src/lib/mounts.js";
import { clearCodexCapacityCache, readCodexCapacity } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** A `config.root` as the fleet has it: the daemon's state, and no `.remudero/`. */
function stateRoot(t: TestContext): string {
  const { dir } = ownedFixtureDir(t, "state-root");
  mkdirSync(join(dir, "state"), { recursive: true });
  return dir;
}

function writeTable(root: string, text: string): void {
  mkdirSync(dirname(mountsPath(root)), { recursive: true });
  writeFileSync(mountsPath(root), text);
}

/** Every `capability_table_unloadable` row that `run` writes. */
async function unloadableRows(t: TestContext, run: () => Promise<unknown>): Promise<string[]> {
  const rows: string[] = [];
  const spy = t.mock.method(console, "error", (...args: unknown[]) => {
    if (String(args[0]).includes("capability_table_unloadable")) rows.push(String(args[0]));
  });
  try {
    await run();
  } finally {
    spy.mock.restore();
  }
  return rows;
}

/** One capacity read on `root`. The app-server refuses to start, because only the table lookup before it is under test. */
async function capacityRead(t: TestContext, root: string): Promise<void> {
  clearCodexCapacityCache();
  t.after(clearCodexCapacityCache);
  await readCodexCapacity({ claudeBin: "/unused", root,
    workerProviders: { enabled: ["claude", "codex"], reservePercent: 5, codexBin: process.execPath, codexHome: join(root, "codex") },
  } as never, { forceRefresh: true, spawn: () => { throw new Error("no app-server in this test"); } });
}

test("W1-T17864: a state folder with no table is answered by the whole table of the core install", (t) => {
  assert.deepEqual(loadMountsForConfigRoot(stateRoot(t)), loadMounts(mountsPath(REPO_ROOT)));
});

test("a state folder with no table reads the core install's capability table", async (t) => {
  assert.deepEqual(await unloadableRows(t, () => capacityRead(t, stateRoot(t))), []);
});

test("the balanced trial's control comes from the core install's table when the state folder has none", async (t) => {
  const root = stateRoot(t);
  const home = ownedFixtureDir(t, "home").dir;
  const configFile = join(home, ...FIXTURE_CONFIG_PATH_SEGMENTS);
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify({ claudeBin: process.execPath, root }));
  const before = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (before === undefined) delete process.env.HOME; else process.env.HOME = before; });
  const revision = "a".repeat(40);
  const result = await registerCodexBalancedTrial({ stateDir: join(root, "state"), request: { phase: "aa", selections: [],
    manifest: { version: "benchmark-aa-trial-v1", trialId: "state-root-aa", cohort: { kind: "public-fixture" },
      stack: { provider: "codex", model: "not-the-control", effort: "low", harnessRevision: revision, promptRevision: revision,
        toolRevision: revision, scorerRevision: revision, environmentRevision: revision },
      labels: ["A1", "A2"], strataRevision: "v1",
      tasks: Array.from({ length: 12 }, (_, i) => ({ taskId: `TRIAL-${i}`, taskClass: "implement", risk: "low" })) } },
  } as unknown as CodexBalancedTrialInput);
  // The control model was read from the table and compared. Without a table the reason is "balanced-sol-unreadable:...".
  assert.deepEqual(result, { ok: false, reason: "aa-needs-codex-sol-balanced-low-or-medium" });
});

test("a malformed table in the state folder is still reported and never replaced by the install's", async (t) => {
  const root = stateRoot(t);
  writeTable(root, "capabilities: [\n");
  assert.throws(() => loadMountsForConfigRoot(root), (error) => error instanceof MountsError && !(error instanceof MountsMissingError));
  const rows = await unloadableRows(t, () => capacityRead(t, root));
  assert.equal(rows.length, 1);
  assert.equal((JSON.parse(rows[0]!) as { path: string }).path, mountsPath(root));
});

test("W1-T17864: with no table in either place the error names both", (t) => {
  const root = stateRoot(t), tree = ownedFixtureDir(t, "tree").dir;
  assert.throws(() => loadMountsForConfigRoot(root, tree), (error) => error instanceof MountsMissingError
    && error.message.includes(mountsPath(root)) && error.message.includes(mountsPath(tree)));
});
