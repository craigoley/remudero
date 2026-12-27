import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";

import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { actOnParkedPr, type ParkedPrDecision, type ParkedPrSubject } from "#src/lib/parked-pr-remedy.js";
import { buildSweepEffects } from "#src/lib/sweep.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildFixturePlanPrBody } from "#test/helpers/plan-pr-body-fixture.js";

const ID = "W1-T900215", HELD = "W1-T900216", OPS = "fixture-private/ops";
const SHARD = `plan/tasks.d/${ID}-fixture.yaml`;
const HELD_SHARD = `plan/tasks.d/${HELD}-ops-fixture.yaml`;
const MOVED_CLAIM = "the second criterion needs a design answer";
const BASE = `- id: ${ID}
  title: ops fixture
  repo: remudero
  depends_on: []
  type: implement
  risk: high
  verify: auto
  status: queued
  attempts: 0
  acceptance:
    - claim: the first criterion holds
      proof: "grep: first in src/x.ts"
    - claim: ${MOVED_CLAIM}
      proof: "grep: second in src/x.ts"
`;
const pr: ParkedPrSubject = { prNumber: 15, prUrl: "https://github.com/fixture/remudero/pull/15", headSha: "head", taskId: ID,
  unmetCriteria: [{ claim: MOVED_CLAIM }] };
const inputCriteria = [{ claim: MOVED_CLAIM, needsInput: true, ladderSpent: true }];
const decision: ParkedPrDecision = { remedy: "split-follow-up", inputCriteria, reason: "one criterion needs input" };

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "parked-ops-before-reserve");
  const state = join(root, "state"), opsDir = join(root, "repos", "ops"), publicDir = join(root, "repos", "remudero");
  mkdirSync(state);
  mkdirSync(join(root, "repos"));
  mkdirSync(publicDir);
  const { clone } = originWithClone(opsDir, { scope: t, seed: { "plan/tasks.yaml": "[]\n", [SHARD]: BASE } });
  writeFileSync(join(state, "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: [] }));
  const original = clone.git("rev-parse", "HEAD");
  let served = original;
  const events: string[] = [], writes: string[] = [], rows: Record<string, unknown>[] = [];
  const plan = { tasks: [], byId: new Map() };
  const { parkedPr } = buildSweepEffects({
    owner: "fixture", repo: "remudero", repoRoot: publicDir,
    config: { root, claudeBin: "/bin/true" } as Config,
    ledgerPath: join(state, "ledger.ndjson"), runId: "fixture-sweep", log: () => {}, plan, reloadPlanForFixImpl: () => plan,
    readJsonImpl: async ([, path]) => {
      const repo = `repos/${OPS}`;
      if (path === repo) return { id: 215, full_name: OPS, default_branch: "main" };
      if (path === `${repo}/git/ref/heads/main`) return { object: { type: "commit", sha: served } };
      const [, kind, sha] = /\/git\/(commits|trees|blobs)\/([0-9a-f]{40})$/.exec(path ?? "") ?? [];
      assert.ok(sha, `unexpected ops API read ${path}`);
      if (kind === "commits") return { sha, tree: { sha: clone.git("rev-parse", `${sha}^{tree}`) } };
      if (kind === "trees") return { sha, truncated: false, tree: clone.git("ls-tree", sha).split("\n").map(line => {
        const [entry, path] = line.split("\t");
        const [mode, type, sha] = entry!.split(" ");
        return { path, mode, type, sha };
      }) };
      const text = `${clone.git("cat-file", "blob", sha)}\n`;
      return { sha, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") };
    },
    planRepairGitImpl: (_file, [, cwd, command, ...args]) => {
      assert.equal(cwd, opsDir);
      if (command === "show" && args[0]?.endsWith(`:${SHARD}`)) events.push(args[0]);
      if (["fetch", "cat-file", "ls-tree", "show"].includes(command!) ||
          command === "rev-parse" && args[0] === "refs/remotes/origin/main") return clone.git(command!, ...args);
      if (command === "rev-parse") return args.at(-1) === "origin/main" ? "mainsha" : "fixture-sha";
      if (command === "hash-object") return "fixture-blob";
      if (command === "write-tree") return "fixture-tree";
      if (command === "commit-tree") return "fixture-commit";
      return "";
    },
    ghJsonImpl: ([verb, command]) => {
      assert.equal(verb, "pr");
      if (command === "list") return [];
      assert.equal(command, "create");
      const url = `https://github.com/${OPS}/pull/48`;
      writes.push(url);
      return url;
    },
    planRepairReserveIdImpl: () => { events.push("reserve"); return HELD; },
    buildPlanPrBodyImpl: buildFixturePlanPrBody,
    planPrPreflightImpl: () => ({ ok: true, failures: [], unreadable: [] }),
  });
  assert.ok(parkedPr);
  const remedy = () => withLiveWritesAllowed(() => actOnParkedPr(pr, decision,
    { unmetCriteria: inputCriteria, taskCriteria: 2, redChecks: [], isPlanFiling: false }, rows, parkedPr,
    { runId: "fixture-sweep", ledgerTaskId: ID, nowIso: new Date().toISOString(), cause: "needs-design", text: "which store?",
      append: row => { rows.push(row); } }));
  const advanceMain = () => {
    writeFileSync(join(opsDir, SHARD), `${BASE.trimEnd()}\n  rationale: a newer ops edit\n`);
    clone.git("add", SHARD);
    clone.git("commit", "-qm", "edit task on main");
    clone.git("push", "-q", "origin", "main");
    return clone.git("rev-parse", "HEAD");
  };
  return { original, advanceMain, readFrom: (sha: string) => { served = sha; }, remedy, events, writes, rows,
    claims: join(state, "parked-pr-held-follow-up-claims"), pending: join(state, "task-files-landing-pending") };
}

test("a held follow-up whose ops file moved since its read reserves no task id", async t => {
  const f = fixture(t);
  const moved = f.advanceMain();
  await f.remedy();
  assert.deepEqual(f.events, [`${f.original}:${SHARD}`, `${f.original}:${SHARD}`, `${moved}:${SHARD}`]);
  assert.deepEqual(f.writes, []);
  assert.equal(existsSync(f.pending), false);
  assert.equal(existsSync(f.claims), false);
});

test("a moved ops file refuses the held follow-up unchanged with the moved path named", async t => {
  const f = fixture(t);
  const moved = f.advanceMain();
  const refused = await f.remedy();
  assert.equal(refused.remedy, "split-follow-up", refused.reason);
  assert.equal(refused.unchanged, true, refused.reason);
  assert.equal(refused.disposition, "wait");
  assert.ok(refused.reason.includes(`ops main changed ${SHARD}`), refused.reason);
  assert.match(refused.reason, /the next pass reads it again/);
  assert.deepEqual(f.rows, []);

  f.readFrom(moved);
  const next = await f.remedy();
  assert.equal(next.heldTaskId, HELD, next.reason);
  assert.match(readFileSync(join(f.pending, SHARD), "utf8"), /a newer ops edit/);
});

test("a held follow-up whose ops file has not moved is checked once and reserves exactly one id", async t => {
  const f = fixture(t);
  const result = await f.remedy();
  assert.equal(result.heldTaskId, HELD, result.reason);
  const read = `${f.original}:${SHARD}`;
  assert.deepEqual(f.events, [read, read, read, "reserve", read], "two draft reads, one pre-reservation check and one landing check");
  assert.deepEqual(f.writes, [`https://github.com/${OPS}/pull/48`]);
  assert.deepEqual(f.rows.map(row => [row.outcome, row.held_task_id]), [["taken", HELD]]);
  const [held] = parse(readFileSync(join(f.pending, HELD_SHARD), "utf8"));
  assert.equal(held.id, HELD);
  assert.deepEqual(held.acceptance.map((criterion: { claim: string }) => criterion.claim), [MOVED_CLAIM]);
});
