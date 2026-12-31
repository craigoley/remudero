/**
 * A read of the ops catalog sends seven GETs that no cache may answer: the repository, the ref, the commit, three trees
 * and the ref again. One after another, at about 2 s each on the host, they were 14 s of a repair's start. The newest
 * accepted read says what to ask for, so while the branch still names its commit they go out side by side. The GETs, the
 * checks on their answers and the closing ref read stay as they were.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { test, type TestContext } from "node:test";

import {
  OpsCatalogAuthMissingError, opsCatalogLastGoodFile, readLastGoodOpsCatalogSnapshot, readOpsCatalogSnapshotAsync, type OpsCatalogApi,
} from "#src/lib/ops-catalog-source.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const REPO = "fixture-private/ops-side-by-side";
const sha1 = (bytes: string | Buffer): string => createHash("sha1").update(bytes).digest("hex");
const blobSha = (text: string): string => sha1(`blob ${Buffer.byteLength(text)}\0${text}`);
const record = (id: string): string =>
  `- id: ${id}\n  title: "${id}"\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  files: [src/a.ts]\n`;

/** One private plan. `read` is a new process's: it answers the GETs in the order sent and the most under way at once. */
function plan(t: TestContext) {
  const state = ownedFixtureDir(t, "ops-side-by-side").dir;
  const at = { id: "OPS-T1", branch: "main" };
  const trees = () => {
    const root = sha1(`root ${at.id}`), planTree = sha1(`plan ${at.id}`), shards = sha1(`shards ${at.id}`);
    return { root, plan: planTree, shards, commit: sha1(`commit ${at.id}`) };
  };
  const answer = (path: string): unknown => {
    const rest = path.slice(`repos/${REPO}`.length), sha = rest.split("/").at(-1)!, now = trees();
    const entry = (name: string, type: string, of: string) => ({ path: name, type, mode: type === "tree" ? "040000" : "100644", sha: of });
    const listed: Record<string, unknown[]> = {
      [now.root]: [entry("plan", "tree", now.plan)],
      [now.plan]: [entry("tasks.yaml", "blob", blobSha("[]\n")), entry("tasks.d", "tree", now.shards)],
      [now.shards]: [entry("a.yaml", "blob", blobSha(record(at.id)))],
    };
    if (rest === "") return { id: 78, full_name: REPO, default_branch: at.branch };
    if (rest === `/git/ref/heads/${at.branch}`) return { object: { type: "commit", sha: now.commit } };
    if (rest === `/git/commits/${now.commit}`) return { sha, tree: { sha: now.root } };
    if (rest.startsWith("/git/trees/") && listed[sha]) return { sha, truncated: false, tree: listed[sha] };
    const text = ["[]\n", record(at.id)].find((known) => rest === `/git/blobs/${blobSha(known)}`);
    if (text !== undefined) return { sha, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") };
    throw new Error("HTTP 404");
  };
  const read = async (fail?: (path: string) => Error | undefined) => {
    const sent: string[] = [];
    let under = 0, most = 0;
    const name = (path: string): string => {
      const now = trees();
      return path.slice(`repos/${REPO}`.length).replace(now.commit, "C").replace(now.root, "ROOT").replace(now.plan, "PLAN").replace(now.shards, "SHARDS") || "repo";
    };
    const api: OpsCatalogApi = async (path) => {
      if (!path.includes("/git/blobs/")) sent.push(name(path));
      most = Math.max(most, ++under);
      await new Promise((resolve) => setImmediate(resolve));
      under--;
      const failure = fail?.(path);
      if (failure) throw failure;
      return answer(path);
    };
    const snapshot = await readOpsCatalogSnapshotAsync({ repository: REPO }, api, { stateDir: state });
    return { sent, most, snapshot, ids: [...(snapshot.plan?.byId.keys() ?? [])] };
  };
  const file = opsCatalogLastGoodFile(state, REPO);
  /** Change the kept record as an older or a wrong writer would have left it. */
  const edit = (change: (record: { trees?: Record<string, string> }) => void): void => {
    const kept = JSON.parse(fs.readFileSync(file, "utf8"));
    change(kept);
    fs.writeFileSync(file, JSON.stringify(kept));
  };
  return { state, at, read, edit };
}
const IN_TURN = ["repo", "/git/ref/heads/main", "/git/commits/C", "/git/trees/ROOT", "/git/trees/PLAN", "/git/trees/SHARDS", "/git/ref/heads/main"];

test("a reread of an unmoved catalog sends the same GETs, the commit and its trees side by side, and the ref last", async (t) => {
  const ops = plan(t);
  const first = await ops.read();
  assert.deepEqual([first.sent, first.most], [IN_TURN, 1], "with no accepted read to go by, one GET follows another");
  const again = await ops.read();
  assert.deepEqual([...again.sent].sort(), [...IN_TURN].sort(), "no GET is saved and none is added");
  assert.equal(again.most, 4, "the commit and its three trees are under way together");
  assert.equal(again.sent.at(-1), "/git/ref/heads/main", "the closing ref read follows everything else");
  assert.deepEqual(again.ids, ["OPS-T1"]);
  assert.equal(again.snapshot.identityDigest, first.snapshot.identityDigest);
  assert.deepEqual(again.snapshot.counts.fetchedObjects, [4]);
});

test("a moved branch is read at its new commit, and no tree of the old one is asked for", async (t) => {
  const ops = plan(t);
  await ops.read();
  ops.at.id = "OPS-T2";
  const moved = await ops.read();
  assert.deepEqual([...moved.sent].sort(), [...IN_TURN].sort());
  assert.deepEqual(moved.ids, ["OPS-T2"]);
});

test("a record that names wrong trees or a renamed branch changes no answer", async (t) => {
  const ops = plan(t);
  await ops.read();
  ops.edit((kept) => { kept.trees = { root: "a".repeat(40), plan: "b".repeat(40) }; });
  const wrong = await ops.read();
  assert.deepEqual([wrong.snapshot.outcome, wrong.ids], ["ok", ["OPS-T1"]], "a GET that nothing takes fails unheard");
  assert.ok(wrong.sent.includes("/git/trees/ROOT") && wrong.sent.includes("/git/trees/PLAN"), "the trees the commit names are read");
  assert.ok(wrong.sent.some((path) => path.includes("a".repeat(40))), "the kept trees are asked for beside the commit");
  ops.at.branch = "trunk";
  const renamed = await ops.read();
  assert.deepEqual([renamed.snapshot.binding?.ref, renamed.ids], ["refs/heads/trunk", ["OPS-T1"]]);
});

test("a record written before the trees were kept still answers a refused read, and one with damaged trees is malformed", async (t) => {
  const ops = plan(t);
  const lastGood = () => readLastGoodOpsCatalogSnapshot({ repository: REPO }, async () => { throw new Error("no GitHub"); }, { stateDir: ops.state });
  await ops.read();
  ops.edit((kept) => { delete kept.trees; });
  assert.equal((await lastGood()).outcome, "ok");
  assert.deepEqual((await ops.read()).sent, IN_TURN);
  assert.equal((await ops.read()).most, 4, "an accepted read names them again");
  ops.edit((kept) => { kept.trees = { root: "not a sha", plan: "" }; });
  assert.deepEqual(await lastGood(), { outcome: "none", reason: "record_malformed" });
  assert.equal((await ops.read()).snapshot.outcome, "ok");
});

test("a failed GET sent early is refused as one sent in turn", async (t) => {
  const ops = plan(t);
  const failures = [() => new Error("HTTP 502"), () => new OpsCatalogAuthMissingError()];
  const refusals = async (): Promise<unknown[]> => {
    const all: unknown[] = [];
    for (const part of ["/git/ref/", "/git/commits/", "/git/trees/"]) {
      for (const failure of failures) {
        const { snapshot } = await ops.read((path) => path.includes(part) ? failure() : undefined);
        all.push([part, snapshot.outcome, snapshot.refusalStage, snapshot.httpStatusClass]);
      }
    }
    return all;
  };
  const inTurn = await refusals();
  assert.equal((await ops.read()).snapshot.outcome, "ok");
  assert.deepEqual(await refusals(), inTurn);
  assert.deepEqual(inTurn[1], ["/git/ref/", "auth_missing", "branch_ref", "auth"]);
});
