import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { FIXTURE_CONFIG_PATH_SEGMENTS } from "#src/lib/config.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { buildPanelSkillRunRoutes, type RunSkillResult } from "#src/lib/panel-skill-run.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { loadPlan } from "#src/lib/plan.js";
import { daemonTargetRecordPath } from "#src/lib/repo-location.js";
import { skillsDir } from "#src/lib/skill.js";
import * as verbTasks from "#src/lib/verb-task-lookup.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PUBLIC = "W1-T900301";
const OPS = "W1-T900302";
const REPOSITORY = "fixture-private/ops";

function task(id: string, label: string) {
  return {
    id, title: `${label} task`, repo: "remudero", depends_on: [], type: "implement", status: "queued",
    verify: "auto", risk: "low", files: ["src/run-task.ts"],
    needs_input: { question: `${label} question?`, asked_at: "2026-11-24T00:00:00Z", source_pr: "#123" },
    acceptance: [{ claim: `${label} criterion`, proof: "grep: checkAcceptanceCommand in src/run-task.ts" }],
  };
}

function catalogRoutes() {
  const content = JSON.stringify([task(PUBLIC, "duplicate ops"), task(OPS, "ops")]);
  const hash = (s: string) => createHash("sha1").update(s).digest("hex");
  const commit = hash(content), rootTree = hash("root"), planTree = hash("plan");
  const blob = hash(`blob ${Buffer.byteLength(content)}\0${content}`);
  return Object.entries({
    "": { id: 42, full_name: REPOSITORY, default_branch: "main" },
    "/git/ref/heads/main": { object: { type: "commit", sha: commit } },
    [`/git/commits/${commit}`]: { sha: commit, tree: { sha: rootTree } },
    [`/git/trees/${rootTree}`]: { sha: rootTree, truncated: false, tree: [{ path: "plan", sha: planTree, type: "tree", mode: "040000" }] },
    [`/git/trees/${planTree}`]: { sha: planTree, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] },
    [`/git/blobs/${blob}`]: { sha: blob, encoding: "base64", size: Buffer.byteLength(content), content: Buffer.from(content).toString("base64") },
  }).map(([path, response]) => ({ when: `api repos/${REPOSITORY}${path}`, stdout: JSON.stringify(response) })).reverse();
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(os.tmpdir(), "rmd-verb-catalogs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "checkout"), inboxRoot = join(dir, "instance"), stateDir = join(inboxRoot, "state");
  const ledgerPath = ledgerPathFor({ root: inboxRoot }), planPath = join(root, "plan", "tasks.yaml");
  const configPath = join(dir, ...FIXTURE_CONFIG_PATH_SEGMENTS);
  mkdirSync(dirname(configPath), { recursive: true });
  mkdirSync(dirname(planPath), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(skillsDir(root), { recursive: true });
  const ops = gitRepo({ scope: t });
  ops.git("update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(join(inboxRoot, "repos"));
  renameSync(ops.dir, join(inboxRoot, "repos", "ops"));
  writeFileSync(configPath, JSON.stringify({ root: inboxRoot, claudeBin: "/bin/true" }));
  writeFileSync(planPath, JSON.stringify([task(PUBLIC, "public")]));
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: REPOSITORY, kinds: ["feedback"] }));
  writeFileSync(daemonTargetRecordPath(stateDir), JSON.stringify({ owner: "fixture", repo: "remudero", isSelf: false, checkoutRoot: root }));
  writeFileSync(join(skillsDir(root), "plan.yaml"), [
    "tools: [Read]", "permission_profile: implement", "output_contract: a PR", "grounding_sources: [plan/tasks.yaml]", "gate: ci", "tier: G-17",
  ].join("\n"));
  const homedir = t.mock.method(os, "homedir", () => dir);
  syncBuiltinESMExports();
  t.after(() => { homedir.mock.restore(); syncBuiltinESMExports(); });
  return { root, inboxRoot, stateDir, ledgerPath, planPath, home: dir };
}

async function refine(deps: ReturnType<typeof fixture>, taskId: string) {
  const route = buildPanelSkillRunRoutes(deps).find(route => route.path === "/v1/skills/run" && route.method === "POST");
  assert.ok(route);
  const body = { skill: "plan", mode: "clarify", taskId };
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { authorization: "Bearer write" } });
  let status = 0, text = "";
  const res = { writeHead(code: number) { status = code; }, end(chunk: string) { text = chunk; } };
  await route.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse, { params: {} });
  assert.equal(status, 200, text);
  return JSON.parse(text) as RunSkillResult;
}

function consoleOutput(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  return lines;
}

function runRmd(host: ReturnType<typeof fixture>, args: string[]) {
  return execFileSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src/run-task.ts"), ...args], {
    encoding: "utf8",
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: host.home },
  });
}

async function checkAcceptance(host: ReturnType<typeof fixture>, taskId: string) {
  const { root } = host;
  const path = join(root, "pr-body.md");
  writeFileSync(path, `## Acceptance\n- body criterion | grep: checkAcceptanceCommand in src/run-task.ts\n\nRemudero-Task: ${taskId}\n`);
  return runRmd(host, ["check-acceptance", path, "--repo-root", root]);
}

test("W1-T14831 criterion 1: console Refine opens a grill for an ops-only task", async t => {
  const host = fixture(t);
  assert.equal(loadPlan(host.planPath).byId.has(OPS), false);
  await withGhShim(catalogRoutes(), async shim => {
    const result = await refine(host, OPS);
    assert.equal(result.taskId, OPS);
    assert.equal(result.feedback.status, "grilling");
    assert.equal(result.landing, "queued");
    assert.match(result.feedback.raw, /Refine W1-T900302 \("ops task"\)/);
    assert.ok(shim.calls().some(call => call.includes(`api repos/${REPOSITORY}/git/ref/heads/main`)));
  });
});

test("W1-T14831 criterion 2: the listing keeps public order and public copies and falls back on a refused read", async t => {
  const host = fixture(t), plan = loadPlan(host.planPath);
  const deps = { plan, stateDir: host.stateDir };
  await withGhShim(catalogRoutes(), async shim => {
    assert.deepEqual((await verbTasks.catalogTasksForVerb(deps)).map(task => task.title), ["public task", "ops task"]);
    shim.addRoute({ when: `api repos/${REPOSITORY}`, exit: 1 });
    assert.deepEqual(await verbTasks.catalogTasksForVerb(deps), plan.tasks);
  });
});

test("W1-T14831 criterion 3: public Refine, acceptance criteria and held question keep their output", async t => {
  const host = fixture(t), lines = consoleOutput(t);
  await withGhShim(catalogRoutes(), async shim => {
    const result = await refine(host, PUBLIC);
    assert.equal(result.feedback.status, "grilling");
    assert.match(result.feedback.raw, /Refine W1-T900301 \("public task"\)/);
    assert.match(result.feedback.raw, /\[plan\/tasks.yaml\].*W1-T900301/);
    lines.push(await checkAcceptance(host, PUBLIC));
    assert.match(lines[0]!, new RegExp(`criteria source: ${PUBLIC}'s shard via the body trailer`));
    assert.match(lines[0]!, /  \[1\] claim: public criterion/);
    assert.deepEqual(shim.calls(), [], "public per-task hits never read ops");
    lines.length = 0;
    lines.push(runRmd(host, ["inbox", "--dry-run"]));
    assert.ok(lines[0]?.split("\n").includes(`  ${PUBLIC}: public question? (source pull request: #123)`));
    assert.doesNotMatch(lines.join("\n"), /duplicate ops/);
  });
});

test("check-acceptance uses the ops trailer criteria", async t => {
  const host = fixture(t), lines = consoleOutput(t);
  await withGhShim(catalogRoutes(), async () => {
    lines.push(await checkAcceptance(host, OPS));
    assert.match(lines[0]!, new RegExp(`criteria source: ${OPS}'s shard via the body trailer`), lines.join("\n"));
    assert.match(lines[0]!, /  \[1\] claim: ops criterion/);
  });
});

test("inbox prints the ops question without any proposals", async t => {
  const host = fixture(t);
  const lines = consoleOutput(t);
  await withGhShim(catalogRoutes(), async () => {
    lines.push(runRmd(host, ["inbox", "--dry-run"]));
    assert.match(lines[0]!, /HELD FOR YOUR ANSWER \(2\)/);
    assert.ok(lines[0]?.split("\n").includes(`  ${OPS}: ops question? (source pull request: #123)`));
  });
});
