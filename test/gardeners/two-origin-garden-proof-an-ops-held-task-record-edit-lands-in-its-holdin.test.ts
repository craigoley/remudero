import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landedPrUrl, type GardenLandResult } from "#src/lib/gardener.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { gardenCheckoutAsync, gardenTaskDestination, type GardenCheckoutOpts } from "#test/helpers/run-task-test.js";

const OWNER = "acme";
const PUBLIC_REPO = "remudero";
const OPS_REPO = "remudero-ops";
const PUBLIC = `${OWNER}/${PUBLIC_REPO}`;
const OPS = `${OWNER}/${OPS_REPO}`;
const PUBLIC_ID = "W1-T90001";
const OPS_ID = "OPS-T90002";
const NEW_ID = "W1-T90003";
const pathOf = (id: string) => `plan/tasks.d/${id}-fixture.yaml`;
const shard = (id: string, title = "Seed task") =>
  `- id: ${id}\n  title: ${title}\n  repo: remudero\n  type: implement\n  status: queued\n  origin: fixture:${id}\n`;
const GREEN = { ok: true, failures: [], unreadable: [] };

type Pull = { repository: string; head: string; url: string; channel: "shared" | "standalone" };

/** The GitHub catalog endpoints serve the objects of the same bare origin that receives the push. */
function opsCatalogApi(origin: GitRepo) {
  return async (endpoint: string): Promise<unknown> => {
    const repo = `repos/${OPS}`;
    if (endpoint === repo) return { id: 90002, full_name: OPS, default_branch: "main" };
    if (endpoint === `${repo}/git/ref/heads/main`) {
      return { object: { type: "commit", sha: origin.git("rev-parse", "main") } };
    }
    const object = /^\/git\/(commits|trees|blobs)\/([a-f0-9]{40})$/.exec(endpoint.slice(repo.length));
    assert.ok(endpoint.startsWith(repo) && object, endpoint);
    const kind = object[1];
    const sha = object[2]!;
    if (kind === "commits") return { sha, tree: { sha: origin.git("rev-parse", `${sha}^{tree}`) } };
    if (kind === "trees") {
      const tree = origin.git("ls-tree", sha).split("\n").map(entry => {
        const [mode, type, oid, path] = entry.split(/\s+/);
        return { mode, type, sha: oid, path };
      });
      return { sha, tree, truncated: false };
    }
    // Every fixture blob ends in one newline, which GitRepo.git trims.
    const bytes = Buffer.from(`${origin.git("cat-file", "blob", sha)}\n`);
    return { sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") };
  };
}

function world(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "two-origin-garden");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: [] }));
  // Give each world's preflight its own tree, since a green tree is cached by hash.
  const seed = { "plan/tasks.yaml": "[]\n", "fixture.txt": `${root}\n` };
  const pub = originWithClone(join(root, "public"), { scope: t, seed: { ...seed, [pathOf(PUBLIC_ID)]: shard(PUBLIC_ID) } });
  const ops = originWithClone(join(root, "repos", OPS_REPO), { scope: t, seed: { ...seed, [pathOf(OPS_ID)]: shard(OPS_ID) } });
  for (const { clone } of [pub, ops]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }

  const pulls: Pull[] = [];
  const refusals: unknown[] = [];
  const create = (repository: string, head: string, channel: Pull["channel"]) => {
    const number = 1 + pulls.length;
    const url = `https://github.com/${repository}/pull/${number}`;
    pulls.push({ repository, head, url, channel });
    return { number, url };
  };
  // Use the same on-disk host switch and public plan loader as daemonGardenWorkspace.
  const destination = gardenTaskDestination(root, pub.clone.dir, OWNER, PUBLIC_REPO);
  assert.equal(destination.taskDestination, undefined, "new task routing is off");
  const opts: GardenCheckoutOpts = {
    name: "plan", repoDir: pub.clone.dir, worktreesRoot: join(root, "worktrees"), owner: OWNER, repo: PUBLIC_REPO,
    ...destination,
    taskCatalogs: { ...destination.taskCatalogs, api: opsCatalogApi(ops.origin) },
    log: (step, extra) => {
      if (step === "plan.garden_plan_destination" && extra?.outcome === "refused") refusals.push(extra.error);
    },
    preflight: () => GREEN,
    fetcher: async (args) => {
      assert.deepEqual(args.slice(0, 3), ["api", "--method", "POST"]);
      const repository = /^repos\/([^/]+\/[^/]+)\/pulls$/.exec(args[3]!)?.[1];
      const head = args.find(arg => arg.startsWith("head="))?.slice("head=".length);
      assert.ok(repository && head);
      const { number, url } = create(repository, head, "standalone");
      return { number, html_url: url };
    },
    taskFilesLanding: {
      stateRoot: root,
      planPrPreflight: async () => GREEN,
      gh: (args) => {
        if (args[0] === "pr" && args[1] === "list") return "[]";
        assert.deepEqual(args.slice(0, 2), ["pr", "create"]);
        assert.ok(args.includes("--repo") && args.includes("--head"));
        return create(args[args.indexOf("--repo") + 1]!, args[args.indexOf("--head") + 1]!, "shared").url;
      },
    },
  };
  return { pub, ops, pulls, refusals, opts };
}

const heads = (origin: GitRepo) => origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").sort();

function assertLanded(origin: GitRepo, pull: Pull, id: string) {
  assert.deepEqual(heads(origin), ["main", pull.head].sort());
  assert.equal(origin.git("diff", "--name-only", "main", pull.head), pathOf(id));
  assert.equal(origin.git("show", `${pull.head}:${pathOf(id)}`), shard(id, "Tended task").trimEnd());
}

async function withGarden(w: ReturnType<typeof world>, ids: string[], check: (land: (ids: string[]) => Promise<GardenLandResult>) => Promise<void>) {
  const ws = await gardenCheckoutAsync(w.opts);
  try {
    for (const id of ids) writeFileSync(join(ws.root, pathOf(id)), shard(id, "Tended task"));
    await check(paths => withLiveWritesAllowed(() => ws.land({
      paths: paths.map(pathOf),
      title: "fix(plan): tend the task",
      body: `## Acceptance\n${paths.map(id => `- claim: ${id} was tended\n  proof: grep: Tended task in ${pathOf(id)}`).join("\n")}`,
    })));
  } finally {
    await ws.dispose();
  }
}

test("W1-T18187 criterion 1: an ops-held task-record edit with the task kind unlisted lands in the ops origin and opens no public pull request", async t => {
  const w = world(t);
  assert.equal(w.pub.origin.git("ls-tree", "main", "--", pathOf(OPS_ID)), "");
  await withGarden(w, [OPS_ID], async land => {
    assert.equal(await land([OPS_ID]), `https://github.com/${OPS}/pull/1`);
  });
  assert.deepEqual(w.pulls.map(({ repository, channel }) => [repository, channel]), [[OPS, "shared"]]);
  assertLanded(w.ops.origin, w.pulls[0]!, OPS_ID);
  assert.deepEqual(heads(w.pub.origin), ["main"]);
});

test("W1-T18187 criterion 2: an ops-held edit and a public edit in one batch land as two passes, each in its own origin", async t => {
  const w = world(t);
  await withGarden(w, [OPS_ID, PUBLIC_ID], async land => {
    assert.equal(await land([OPS_ID, PUBLIC_ID]), undefined);
    assert.deepEqual(w.refusals, [`a land with these paths goes to two repositories: ${OPS} and ${PUBLIC}`]);
    assert.deepEqual(w.pulls, []);
    assert.deepEqual(heads(w.ops.origin), ["main"]);
    assert.deepEqual(heads(w.pub.origin), ["main"]);

    assert.equal(await land([OPS_ID]), `https://github.com/${OPS}/pull/1`);
    assert.deepEqual(heads(w.pub.origin), ["main"]);
    assert.equal(await land([PUBLIC_ID]), `https://github.com/${PUBLIC}/pull/2`);
  });
  assert.deepEqual(w.pulls.map(({ repository, channel }) => [repository, channel]), [[OPS, "shared"], [PUBLIC, "shared"]]);
  assertLanded(w.ops.origin, w.pulls[0]!, OPS_ID);
  assertLanded(w.pub.origin, w.pulls[1]!, PUBLIC_ID);
});

test("W1-T18187 criterion 3: a new task file with the task kind unlisted still lands in the public origin", async t => {
  const w = world(t);
  assert.equal(w.pub.origin.git("ls-tree", "main", "--", pathOf(NEW_ID)), "");
  assert.equal(w.ops.origin.git("ls-tree", "main", "--", pathOf(NEW_ID)), "");
  await withGarden(w, [NEW_ID], async land => {
    assert.equal(landedPrUrl(await land([NEW_ID]), "plan"), `https://github.com/${PUBLIC}/pull/1`);
  });
  assert.deepEqual(w.pulls.map(({ repository, channel }) => [repository, channel]), [[PUBLIC, "standalone"]]);
  assertLanded(w.pub.origin, w.pulls[0]!, NEW_ID);
  assert.deepEqual(heads(w.ops.origin), ["main"]);
});
