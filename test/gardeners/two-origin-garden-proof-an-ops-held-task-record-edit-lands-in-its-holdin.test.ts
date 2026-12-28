import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { landedPrUrl } from "#src/lib/gardener.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { gardenCheckoutAsync, gardenTaskDestination, type GardenCheckoutOpts } from "#test/helpers/run-task-test.js";

const PUBLIC = "acme/remudero";
const OPS = "acme/remudero-ops";
const PUBLIC_ID = "W1-T90001";
const OPS_ID = "W1-T90002";
const NEW_ID = "W1-T95001";
const pathOf = (id: string) => `plan/tasks.d/${id}-fixture.yaml`;
const shard = (id: string, title: string) =>
  `- id: ${id}\n  title: ${title}\n  repo: remudero\n  type: implement\n  status: queued\n  origin: fixture:${id}\n`;
const GREEN = { ok: true, failures: [], unreadable: [] };
const heads = (origin: GitRepo) => origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

// Serve the catalog reader from the ops origin's real commit, trees and blob bytes.
function catalogApi(origin: GitRepo) {
  const repo = `repos/${OPS}`;
  return async (endpoint: string): Promise<unknown> => {
    if (endpoint === repo) return { id: 90002, full_name: OPS, default_branch: "main" };
    if (endpoint === `${repo}/git/ref/heads/main`) return { object: { type: "commit", sha: origin.git("rev-parse", "main") } };
    assert.ok(endpoint.startsWith(`${repo}/git/`), endpoint);
    const [, kind, sha] = /^\/git\/(commits|trees|blobs)\/([a-f0-9]{40})$/.exec(endpoint.slice(repo.length)) ?? [];
    assert.ok(sha, endpoint);
    if (kind === "commits") return { sha, tree: { sha: origin.git("rev-parse", `${sha}^{tree}`) } };
    if (kind === "trees") {
      const tree = origin.git("ls-tree", sha).split("\n").map(entry => {
        const [mode, type, oid, path] = entry.split(/\s+/);
        return { mode, type, sha: oid, path };
      });
      return { sha, tree, truncated: false };
    }
    const bytes = execFileSync("git", ["-C", origin.dir, "cat-file", "blob", sha]);
    return { sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") };
  };
}

function world(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "two-origin-garden");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const pub = originWithClone(join(root, "public"), {
    scope: t, seed: { "plan/tasks.yaml": "[]\n", [pathOf(PUBLIC_ID)]: shard(PUBLIC_ID, "Original task") },
  });
  const ops = originWithClone(join(root, "repos", "remudero-ops"), {
    scope: t, seed: { "plan/tasks.yaml": "[]\n", [pathOf(OPS_ID)]: shard(OPS_ID, "Original task") },
  });
  for (const { clone } of [pub, ops]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: ["decision"] }));
  const destination = gardenTaskDestination(root, pub.clone.dir, "acme", "remudero");
  const creates: Array<{ repository: string; head: string }> = [];
  const create = (repository: string, head: string) => {
    creates.push({ repository, head });
    return { html_url: `https://github.com/${repository}/pull/${creates.length}`, number: creates.length };
  };
  const rows: Array<{ step: string; outcome?: unknown; error?: unknown }> = [];
  let tick = Date.now();
  const opts: GardenCheckoutOpts = {
    name: "plan", repoDir: pub.clone.dir, worktreesRoot: join(root, "worktrees"), owner: "acme", repo: "remudero",
    clock: clockFromMillisFn(() => ++tick),
    log: (step, extra) => { rows.push({ ...extra, step }); },
    preflight: () => GREEN,
    fetcher: async (args) => {
      assert.deepEqual(args.slice(0, 3), ["api", "--method", "POST"]);
      const repository = /^repos\/(.+)\/pulls$/.exec(args[3]!)?.[1];
      const head = args.find(arg => arg.startsWith("head="))?.slice("head=".length);
      assert.ok(repository && head);
      return create(repository, head);
    },
    taskFilesLanding: {
      stateRoot: root,
      planPrPreflight: async () => GREEN,
      gh: (args) => {
        if (args[0] === "pr" && args[1] === "list") return "[]";
        assert.deepEqual(args.slice(0, 2), ["pr", "create"]);
        assert.ok(args.includes("--repo") && args.includes("--head"));
        const repository = args[args.indexOf("--repo") + 1]!;
        const head = args[args.indexOf("--head") + 1]!;
        return create(repository, head).html_url;
      },
    },
    ...destination,
    taskCatalogs: { ...destination.taskCatalogs, api: catalogApi(ops.origin) },
  };
  return { pub: pub.origin, ops: ops.origin, opts, creates, rows };
}

const edit = (id: string) => ({ id, title: "Tended task" });

async function land(opts: GardenCheckoutOpts, entries: readonly { id: string; title: string }[]) {
  const ws = await gardenCheckoutAsync(opts);
  try {
    for (const { id, title } of entries) writeFileSync(join(ws.root, pathOf(id)), shard(id, title));
    const criteria = entries.map(({ id, title }) => `- claim: the task ${id} has the expected title\n  proof: grep: ${title} in ${pathOf(id)}`);
    return await withLiveWritesAllowed(() => ws.land({
      paths: entries.map(({ id }) => pathOf(id)),
      title: "chore(plan): tend the plan",
      body: `## Acceptance\n${criteria.join("\n")}`,
    }));
  } finally {
    await ws.dispose();
  }
}

function assertLanding(origin: GitRepo, head: string, id: string, title: string) {
  assert.deepEqual(heads(origin), ["main", head].sort());
  assert.equal(origin.git("diff", "--name-only", "main", head), pathOf(id));
  assert.equal(origin.git("show", `${head}:${pathOf(id)}`), shard(id, title).trimEnd());
}

test("W1-T18187 criterion 1: a production garden with the task kind unlisted lands an ops-held record edit in the ops origin and opens no public pull request", async (t) => {
  const w = world(t);
  assert.equal(w.pub.git("ls-tree", "main", "--", pathOf(OPS_ID)), "");
  assert.equal(w.ops.git("show", `main:${pathOf(OPS_ID)}`), shard(OPS_ID, "Original task").trimEnd());

  assert.equal(landedPrUrl(await land(w.opts, [edit(OPS_ID)]), "plan garden"), `https://github.com/${OPS}/pull/1`);

  assert.deepEqual(w.creates.map(pr => pr.repository), [OPS]);
  assertLanding(w.ops, w.creates[0]!.head, OPS_ID, "Tended task");
  assert.deepEqual(heads(w.pub), ["main"]);
});

test("W1-T18187 criterion 2: an ops-held edit and a public edit in one batch land as two passes, each in its own origin", async (t) => {
  const w = world(t);
  const batch = [edit(OPS_ID), edit(PUBLIC_ID)] as const;

  assert.equal(await land(w.opts, batch), undefined);
  const refusal = w.rows.find(row => row.step === "plan.garden_plan_destination" && row.outcome === "refused");
  assert.equal(refusal?.error, `a land with these paths goes to two repositories: ${OPS} and ${PUBLIC}`);
  assert.equal(w.creates.length, 0);
  assert.deepEqual(heads(w.ops), ["main"]);
  assert.deepEqual(heads(w.pub), ["main"]);

  assert.equal(landedPrUrl(await land(w.opts, [batch[0]]), "plan garden"), `https://github.com/${OPS}/pull/1`);
  assert.deepEqual(w.creates.map(pr => pr.repository), [OPS]);
  assertLanding(w.ops, w.creates[0]!.head, OPS_ID, batch[0].title);
  assert.deepEqual(heads(w.pub), ["main"]);

  assert.equal(landedPrUrl(await land(w.opts, [batch[1]]), "plan garden"), `https://github.com/${PUBLIC}/pull/2`);
  assert.deepEqual(w.creates.map(pr => pr.repository), [OPS, PUBLIC]);
  assertLanding(w.pub, w.creates[1]!.head, PUBLIC_ID, batch[1].title);
  assertLanding(w.ops, w.creates[0]!.head, OPS_ID, batch[0].title);
});

test("W1-T18187 criterion 3: a new task file with the task kind unlisted still lands in the public origin", async (t) => {
  const w = world(t);
  for (const origin of [w.pub, w.ops]) assert.equal(origin.git("ls-tree", "main", "--", pathOf(NEW_ID)), "");

  const entry = { id: NEW_ID, title: "New task" };
  const result = await land({ ...w.opts, name: "ci-friction", taskFilesOnly: true }, [entry]);
  assert.equal(landedPrUrl(result, "ci-friction garden"), `https://github.com/${PUBLIC}/pull/1`);

  assert.deepEqual(w.creates.map(pr => pr.repository), [PUBLIC]);
  assertLanding(w.pub, w.creates[0]!.head, NEW_ID, entry.title);
  assert.deepEqual(heads(w.ops), ["main"]);
});
