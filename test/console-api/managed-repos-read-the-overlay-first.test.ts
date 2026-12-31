import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadManagedRepos, managedReposPath, ManagedReposError } from "#src/lib/managed-repos.js";
import { knownPlanRepos } from "#src/lib/inbox.js";
import { repoSummarySync } from "#src/lib/repo-dashboard-route.js";
import { buildIntakeRungsDaemonHooks } from "#test/helpers/run-task-test.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-managed-overlay-"));
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
  });
  const core = join(root, "core");
  const overlay = join(root, "repos", "home");
  for (const dir of [join(core, ".remudero"), join(overlay, ".remudero"), join(root, ".config", "remudero")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(root, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  writeFileSync(join(core, ".remudero", "daemon-instances.yaml"), "instances:\n");
  const pointer = (paths = [".remudero/managed-repos.json"]) => writeFileSync(
    join(core, ".remudero", "overlay-home.json"), JSON.stringify({ repo: "owner/home", paths }));
  return { root, core, overlay, pointer };
}

async function pollManaged(core: string, root: string) {
  let polled: unknown;
  const hooks = buildIntakeRungsDaemonHooks({
    config: { root, claudeBin: "/bin/true" },
    loadManagedRepos: () => loadManagedRepos(core),
    pollIssues: async (repos) => {
      polled = repos;
      return { summary: { polledAt: new Date().toISOString(), repos: repos.map(r => `${r.owner}/${r.repo}`), reviewedCount: 0, createdCount: 0 }, newIssues: [], created: [], skippedExisting: 0 };
    },
  });
  await hooks.runIntakeRung({ rung: "issues", fire: true, reason: "test" });
  return polled;
}

async function consumers(core: string, root: string) {
  const summary = repoSummarySync({ root: core }, Date.now());
  assert.equal(summary.ok, true);
  assert.ok(summary.ok);
  const names = knownPlanRepos(core);
  assert.ok(names);
  return { managed: summary.fileReads.managed, names: [...names].sort(), polled: await pollManaged(core, root) };
}

test("W1-T13764 criterion 1: overlay and core supply the same repository set to all three consumers", async t => {
  const { root, core, overlay, pointer } = fixture(t);
  const list = JSON.stringify({ repos: ["owner/app", "other/tool", "owner/app"] });
  writeFileSync(managedReposPath(core), list);
  const legacy = await consumers(core, root);
  assert.deepEqual(legacy.managed, [{ owner: "owner", repo: "app" }, { owner: "other", repo: "tool" }]);
  assert.deepEqual(legacy.names, ["app", "none", "tool"]);
  assert.deepEqual(legacy.polled, legacy.managed);
  writeFileSync(managedReposPath(overlay), list);
  writeFileSync(managedReposPath(core), JSON.stringify({ repos: ["stale/core"] }));
  pointer();
  assert.deepEqual(await consumers(core, root), legacy);
});

test("W1-T13764 criterion 2: a configured unreadable overlay refuses instead of returning an empty list", async t => {
  const { root, core, overlay, pointer } = fixture(t);
  writeFileSync(managedReposPath(core), '{"repos":["stale/core"]}');
  pointer();
  mkdirSync(managedReposPath(overlay));
  assert.throws(() => loadManagedRepos(core), error => error instanceof ManagedReposError && error.message.includes("overlay_managed_repos_unreadable"));
  await assert.rejects(() => pollManaged(core, root), ManagedReposError);
  assert.throws(() => repoSummarySync({ root: core }, Date.now()), ManagedReposError);
  assert.equal(knownPlanRepos(core), undefined);
});

test("a missing overlay checkout or managed list falls back to the core copy", t => {
  const { root, core, pointer } = fixture(t);
  const coreList = JSON.stringify({ repos: ["owner/core"] });
  writeFileSync(managedReposPath(core), coreList);
  pointer();
  assert.deepEqual(loadManagedRepos(core), [{ owner: "owner", repo: "core" }]);

  // The configured repository's checkout does not exist.
  rmSync(join(root, "repos", "home"), { recursive: true, force: true });
  assert.deepEqual(loadManagedRepos(core), [{ owner: "owner", repo: "core" }]);

  // The checkout exists, but this repository has no managed-repos file yet.
  mkdirSync(join(root, "repos", "home", ".remudero"), { recursive: true });
  assert.deepEqual(loadManagedRepos(core), [{ owner: "owner", repo: "core" }]);
});

test("no pointer or a pointer for other files preserves the core fallback", t => {
  const { core, pointer } = fixture(t);
  assert.deepEqual(loadManagedRepos(core), []);
  writeFileSync(managedReposPath(core), '{"repos":["owner/core"]}');
  const expected = [{ owner: "owner", repo: "core" }];
  assert.deepEqual(loadManagedRepos(core), expected);
  pointer([".remudero/daemon-instances.yaml"]);
  assert.deepEqual(loadManagedRepos(core), expected);
});

test("a readable empty overlay overrides core and malformed overlay data refuses", t => {
  const { core, overlay, pointer } = fixture(t);
  writeFileSync(managedReposPath(core), '{"repos":["stale/core"]}');
  pointer();
  writeFileSync(managedReposPath(overlay), '{"repos":[]}');
  assert.deepEqual(loadManagedRepos(core), []);
  for (const invalid of ["{", "null", '{"repos":["bad"]}']) {
    writeFileSync(managedReposPath(overlay), invalid);
    assert.throws(() => loadManagedRepos(core), ManagedReposError);
  }
});

test("unreadable and invalid overlay pointers refuse even with a readable core list", t => {
  const { core } = fixture(t);
  writeFileSync(managedReposPath(core), '{"repos":["owner/core"]}');
  const path = join(core, ".remudero", "overlay-home.json");
  for (const invalid of ["{", "null", '{"repo":"owner/..","paths":[".remudero/managed-repos.json"]}']) {
    writeFileSync(path, invalid);
    assert.throws(() => loadManagedRepos(core), ManagedReposError);
  }
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => loadManagedRepos(core), ManagedReposError);
});

test("a non-directory core state path still has no managed repositories", t => {
  const { core } = fixture(t);
  const state = join(core, ".remudero");
  rmSync(state, { recursive: true });
  writeFileSync(state, "");
  assert.deepEqual(loadManagedRepos(core), []);
});
