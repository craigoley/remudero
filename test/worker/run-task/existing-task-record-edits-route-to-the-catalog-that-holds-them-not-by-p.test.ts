import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { daemonGardenWorkspace, gardenCheckoutAsync, gardenTaskDestination, type GardenCheckoutOpts } from "#test/helpers/run-task-test.js";

const PUBLIC = "acme/core";
const OPS = "acme/ops";
const PUBLIC_ID = "W1-T91001";
const OPS_ID = "OPS-T91002";
const NEW_ID = "W1-T91003";
const pathOf = (id: string) => `plan/tasks.d/${id}-fixture.yaml`;
const shard = (id: string, title = "Fixture task") =>
  `- id: ${id}\n  title: ${title}\n  repo: core\n  type: implement\n  status: queued\n  origin: fixture:${id}\n`;

function world(t: TestContext, kinds: string[]) {
  const { dir: root } = ownedFixtureDir(t, "garden-catalog-routing");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const pub = originWithClone(join(root, "core"), {
    scope: t, seed: { "plan/tasks.yaml": "[]\n", [pathOf(PUBLIC_ID)]: shard(PUBLIC_ID) },
  });
  const ops = originWithClone(join(root, "repos", "ops"), {
    scope: t, seed: { "plan/tasks.yaml": "[]\n", [pathOf(OPS_ID)]: shard(OPS_ID) },
  });
  for (const { clone } of [pub, ops]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }
  const configPath = join(stateDir, "plan-destination.json");
  writeFileSync(configPath, JSON.stringify({ repository: OPS, kinds }));
  const destination = gardenTaskDestination(root, pub.clone.dir, "acme", "core");
  const creates: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const log: GardenCheckoutOpts["log"] = (step, extra) => { rows.push({ ...extra, step }); };
  const catalogApi = async (endpoint: string): Promise<unknown> => {
    const git = ops.origin.git;
    const base = `repos/${OPS}`;
    if (endpoint === base) return { id: 91002, full_name: OPS, default_branch: "main" };
    if (endpoint === `${base}/git/ref/heads/main`) return { object: { type: "commit", sha: git("rev-parse", "main") } };
    const [, kind, sha] = /\/git\/(commits|trees|blobs)\/([a-f0-9]{40})$/.exec(endpoint) ?? [];
    assert.ok(sha && endpoint.startsWith(base), endpoint);
    if (kind === "commits") return { sha, tree: { sha: git("rev-parse", `${sha}^{tree}`) } };
    if (kind === "trees") {
      const tree = git("ls-tree", sha).split("\n").filter(Boolean).map(entry => {
        const [mode, type, oid, path] = entry.split(/\s+/);
        return { mode, type, sha: oid, path };
      });
      return { sha, tree, truncated: false };
    }
    const bytes = Buffer.from(git("cat-file", "blob", sha) + "\n");
    return { sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") };
  };
  const opts: GardenCheckoutOpts = {
    name: "queue-judge", repoDir: pub.clone.dir, worktreesRoot: join(root, "worktrees"), owner: "acme", repo: "core", log,
    preflight: () => ({ ok: true, failures: [], unreadable: [] }),
    fetcher: async (args) => {
      assert.deepEqual(args.slice(0, 3), ["api", "--method", "POST"]);
      const repository = /^repos\/(.+)\/pulls$/.exec(args[3]!)?.[1];
      assert.ok(repository);
      creates.push(repository);
      return { html_url: `https://github.com/${repository}/pull/1`, number: 1 };
    },
    ...destination,
    taskCatalogs: { ...destination.taskCatalogs, api: catalogApi },
  };
  return { pub, ops, opts, root, rows, log, configPath, creates };
}

const heads = (origin: GitRepo) => origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").sort();

async function land(w: ReturnType<typeof world>, ids: string[]) {
  const ws = await gardenCheckoutAsync(w.opts);
  try {
    for (const id of ids) writeFileSync(join(ws.root, pathOf(id)), shard(id, "Tended task"));
    const result = await withLiveWritesAllowed(() => ws.land({
      paths: ids.map(pathOf), title: "fix(plan): tend the task", body: "Tend the task.", sealedLanding: false,
    }));
    return { result, branch: ws.branch };
  } finally {
    await ws.dispose();
  }
}

test("W1-T18186 criterion 1: an ops-held shard edit with the task kind unlisted lands in the named repository, not the public one", async t => {
  const w = world(t, ["decision"]);
  assert.equal(w.pub.origin.git("ls-tree", "main", pathOf(OPS_ID)), "");
  const { result, branch } = await land(w, [OPS_ID]);
  assert.equal(result, `https://github.com/${OPS}/pull/1`);
  assert.deepEqual(w.creates, [OPS]);
  assert.deepEqual(heads(w.pub.origin), ["main"]);
  assert.equal(w.ops.origin.git("show", `${branch}:${pathOf(OPS_ID)}`), shard(OPS_ID, "Tended task").trimEnd());
});

test("W1-T18186 criterion 2: a public-held shard edit stays in the public repository with the task kind listed and an ops repository named", async t => {
  const w = world(t, ["task"]);
  const { result, branch } = await land(w, [PUBLIC_ID]);
  assert.equal(result, `https://github.com/${PUBLIC}/pull/1`);
  assert.deepEqual(w.creates, [PUBLIC]);
  assert.deepEqual(heads(w.ops.origin), ["main"]);
  assert.equal(w.pub.origin.git("show", `${branch}:${pathOf(PUBLIC_ID)}`), shard(PUBLIC_ID, "Tended task").trimEnd());
});

test("W1-T18186 criterion 3: a new task file under a listed kind goes to the named repository and under an unlisted kind to the public one", async t => {
  for (const listed of [true, false]) {
    const w = world(t, listed ? ["task"] : ["decision"]);
    const expected = listed ? OPS : PUBLIC;
    const { result, branch } = await land(w, [NEW_ID]);
    assert.equal(result, `https://github.com/${expected}/pull/1`);
    assert.deepEqual(w.creates, [expected]);
    const [target, other] = listed ? [w.ops, w.pub] : [w.pub, w.ops];
    assert.equal(target.origin.git("show", `${branch}:${pathOf(NEW_ID)}`), shard(NEW_ID, "Tended task").trimEnd());
    assert.deepEqual(heads(other.origin), ["main"]);
  }
});

test("W1-T18186 criterion 4: an ops-held edit and a public edit in one land are refused with a reason naming both repositories, and no push happens", async t => {
  const w = world(t, ["decision"]);
  assert.equal((await land(w, [OPS_ID, PUBLIC_ID])).result, undefined);
  const refusal = w.rows.find(row => row.outcome === "refused");
  assert.match(String(refusal?.error), /acme\/ops/);
  assert.match(String(refusal?.error), /acme\/core/);
  assert.deepEqual(w.creates, []);
  assert.deepEqual(heads(w.pub.origin), ["main"]);
  assert.deepEqual(heads(w.ops.origin), ["main"]);
});

test("W1-T18186 criterion 5: an ops-held edit with an unreadable plan destination is refused naming the holding catalog and lands nothing in the public repository", async t => {
  const w = world(t, ["decision"]);
  const ws = await daemonGardenWorkspace({
    config: { root: w.root } as Parameters<typeof daemonGardenWorkspace>[0]["config"],
    repoRoot: w.pub.clone.dir, owner: "acme", repo: "core", log: w.log,
  }, "queue-judge")();
  try {
    writeFileSync(w.configPath, "{ invalid JSON");
    writeFileSync(join(ws.root, pathOf(OPS_ID)), shard(OPS_ID, "Tended task"));
    assert.equal(await ws.land({ paths: [pathOf(OPS_ID)], title: "fix(plan): tend the task", body: "Tend the task." }), undefined);
    const refusal = w.rows.find(row => row.outcome === "refused");
    assert.match(String(refusal?.error), /ops catalog.*plan destination is unreadable/);
    assert.deepEqual(heads(w.pub.origin), ["main"]);
    assert.deepEqual(heads(w.ops.origin), ["main"]);
  } finally {
    await ws.dispose();
  }
});

test("the shared ops landing uses the bound shard as its base", async t => {
  for (const moved of [false, true]) {
    const w = world(t, moved ? [] : ["task"]);
    const path = pathOf(OPS_ID);
    if (moved) {
      const { clone } = w.ops;
      clone.git("switch", "-c", "concurrent-edit");
      writeFileSync(join(clone.dir, path), shard(OPS_ID, "Concurrent edit"));
      clone.git("add", path);
      clone.git("commit", "-m", "fix(plan): tend in parallel");
      clone.git("switch", "main");
      const sources = w.opts.taskCatalogs!;
      const api = sources.api!;
      let reads = 0;
      sources.api = async endpoint => {
        const result = await api(endpoint);
        if (endpoint.endsWith("/git/ref/heads/main") && ++reads === 2) clone.git("push", "origin", "concurrent-edit:main");
        return result;
      };
    }
    const checkout = await gardenCheckoutAsync({
      ...w.opts,
      taskFilesLanding: {
        stateRoot: w.root,
        planPrPreflight: async () => ({ ok: true, failures: [], unreadable: [] }),
        gh: args => {
          if (args[0] === "pr" && args[1] === "create") {
            const repo = args[args.indexOf("--repo") + 1];
            assert.equal(repo, OPS);
            w.creates.push(repo);
            return `https://github.com/${repo}/pull/1`;
          }
          return "[]";
        },
      },
    });
    try {
      writeFileSync(join(checkout.root, path), shard(OPS_ID, "Tended task"));
      const result = await withLiveWritesAllowed(() => checkout.land({
        paths: [path], title: "fix(plan): tend the task",
        body: `## Acceptance\n- claim: the title was tended\n  proof: grep: Tended task in ${path}`,
      }));
      assert.deepEqual(heads(w.pub.origin), ["main"]);
      if (moved) {
        assert.ok(typeof result === "object" && "refused" in result);
        assert.match(result.refused?.[0]?.reason ?? "", /origin\/main changed/);
        assert.deepEqual(w.creates, []);
        assert.deepEqual(heads(w.ops.origin), ["main"]);
      } else {
        assert.equal(result, `https://github.com/${OPS}/pull/1`);
        assert.deepEqual(w.creates, [OPS]);
        const branch = heads(w.ops.origin).find(head => head !== "main");
        assert.ok(branch);
        assert.equal(w.ops.origin.git("show", `${branch}:${path}`), shard(OPS_ID, "Tended task").trimEnd());
      }
    } finally {
      await checkout.dispose();
    }
  }
});
