import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planDestinationPath, resolvePlanDestination } from "#src/lib/plan-destination.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { gardenCheckoutAsync, type GardenCheckoutOpts } from "#test/helpers/run-task-test.js";

const PUBLIC = "acme/remudero";
const DESTINATION = "acme/remudero-ops";
const PATH = "plan/tasks.d/W1-T95001-fixture.yaml";
const SHARD = "- id: W1-T95001\n  repo: remudero\n  status: queued\n  attempts: 0\n  origin: fixture:landing-matrix\n";
const BODY = `File one task.\n\n## Acceptance\n- claim: the task W1-T95001 is filed\n  proof: grep: id: W1-T95001 in ${PATH}`;
const GREEN = { ok: true, failures: [], unreadable: [] };
type HostFile = { kinds: string[] } | "absent" | "garbage";

function world(t: TestContext, host: HostFile) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18610-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const seed = { "plan/tasks.yaml": "[]\n", "plan/tasks.d/.gitkeep": "", "world.txt": `${root}\n` };
  const pub = originWithClone(join(root, "public"), { scope: t, seed });
  const destination = originWithClone(join(root, "repos", "remudero-ops"), { scope: t, seed });
  for (const clone of [pub.clone, destination.clone]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }
  if (host === "garbage") writeFileSync(planDestinationPath(stateDir), "{ not json");
  else if (host !== "absent") writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: DESTINATION, kinds: host.kinds }));

  const rows: Array<{ step: string; outcome?: unknown; error?: unknown }> = [];
  const pullRequests: Array<{ repository: string; url: string }> = [];
  const preflights: string[] = [];
  // The daemon supplies only these two resolver outcomes to the production checkout.
  const at = resolvePlanDestination("task", stateDir, { owner: "acme", repo: "remudero", checkoutDir: pub.clone.dir });
  const opts: GardenCheckoutOpts = {
    name: "queue-judge", repoDir: pub.clone.dir, worktreesRoot: join(root, "worktrees"), owner: "acme", repo: "remudero",
    clock: clockFromMillisFn(() => Date.now()),
    log: (step, extra) => { rows.push({ ...extra, step }); },
    preflight: (input) => { preflights.push(input.cwd); return GREEN; },
    fetcher: async (args) => {
      assert.deepEqual(args.slice(0, 3), ["api", "--method", "POST"]);
      const endpoint = /^repos\/([^/]+\/[^/]+)\/pulls$/.exec(args[3]!);
      assert.ok(endpoint, "the garden opens a repository pull request");
      const repository = endpoint[1]!;
      const url = `https://github.com/${repository}/pull/${701 + pullRequests.length}`;
      pullRequests.push({ repository, url });
      return { html_url: url, number: 700 + pullRequests.length };
    },
    taskFilesLanding: {
      stateRoot: root,
      gh: () => assert.fail("a new shard from queue-judge opens its own garden pull request"),
      planPrPreflight: async () => GREEN,
    },
    ...(at.outcome === "destination" || at.outcome === "unreadable" ? { taskDestination: at } : {}),
  };
  const heads = (origin: GitRepo): string[] => origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();
  return { pub, destination, opts, pullRequests, preflights, rows, heads };
}

async function checkLanding(t: TestContext, host: HostFile, repository: string | undefined) {
  const w = world(t, host);
  const ws = await gardenCheckoutAsync(w.opts);
  try {
    writeFileSync(join(ws.root, PATH), SHARD);
    const out = await withLiveWritesAllowed(() => ws.land({ paths: [PATH], title: "chore(plan): file one task", body: BODY }));
    if (repository === undefined) {
      assert.equal(out, undefined, "an unreadable host switch refuses the land");
      assert.deepEqual(w.pullRequests, [], "neither repository receives a pull request");
      assert.deepEqual(w.heads(w.pub.origin), ["main"]);
      assert.deepEqual(w.heads(w.destination.origin), ["main"]);
      assert.deepEqual(w.preflights, [], "refusal happens before the preflight");
      const refusal = w.rows.find((row) => row.step === "queue-judge.garden_plan_destination");
      assert.equal(refusal?.outcome, "refused");
      assert.match(String(refusal?.error), /plan destination is unreadable/);
      return;
    }
    const url = `https://github.com/${repository}/pull/701`;
    assert.equal(out, url, "the returned URL names the repository that received the shard");
    assert.deepEqual(w.pullRequests, [{ repository, url }], "exactly one pull request opens in the selected repository");
    const selected = repository === DESTINATION ? w.destination : w.pub;
    const other = repository === DESTINATION ? w.pub : w.destination;
    assert.deepEqual(w.heads(selected.origin), ["main", ws.branch].sort(), "the selected origin receives the garden branch");
    assert.equal(selected.origin.git("show", `${ws.branch}:${PATH}`), SHARD.trimEnd(), "the pushed branch contains the new shard");
    assert.deepEqual(w.heads(other.origin), ["main"], "the other origin receives no branch");
    assert.equal(w.preflights.length, 1);
  } finally {
    await ws.dispose();
  }
}

test("W1-T18610 criterion 2: kinds on lands a new shard as one destination pull request with no public branch", async (t) => {
  await checkLanding(t, { kinds: ["task"] }, DESTINATION);
});

test("W1-T18610 criterion 3: kinds off lands a new shard as one public pull request with no destination branch", async (t) => {
  await checkLanding(t, { kinds: [] }, PUBLIC);
});

test("W1-T18610 criterion 4: an absent switch file lands a new shard as one public pull request", async (t) => {
  await checkLanding(t, "absent", PUBLIC);
});

test("W1-T18610 criterion 5: an unreadable switch refuses a new shard and opens no pull request in either repository", async (t) => {
  await checkLanding(t, "garbage", undefined);
});
