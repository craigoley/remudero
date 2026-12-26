import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { SKIP_BUILD_FILE, SKIP_BUILD_SCRIPT, VERCEL_JSON } from "#src/lib/fleet-standard.js";
import { buildProjectInit } from "#src/lib/project-init.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import type { FixtureScope } from "#test/helpers/owned-fixture-dir.js";

/** A repository that Vercel deploys, and whether the script skips the build of its newest commit. */
function site(t: FixtureScope) {
  const { dir, git } = gitRepo({ scope: t, seedCommit: false, kind: "skip-build" });
  const script = join(dir, ".git", "skip.sh");
  writeFileSync(script, SKIP_BUILD_SCRIPT);
  const commit = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    git("add", "-A");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  const skips = (previous: string, env = "production") => {
    const { status, stderr } = spawnSync("bash", [script], { cwd: dir, encoding: "utf8", env: { ...process.env, VERCEL_ENV: env, VERCEL_GIT_PREVIOUS_SHA: previous } });
    assert.ok(status === 0 || status === 1, `exit ${status}: ${stderr}`);
    return status === 0;
  };
  return { commit, skips, merged: (text: string) => commit("src/app.ts", text) };
}

test("W1-T18999 criterion 2: a commit that changes only files no site is built from is skipped, and any other change builds", (t) => {
  for (const [path, skipped] of [["plan/tasks.d/A-T1.yaml", true], ["docs/notes.md", true], [".github/workflows/ci.yml", true], [".remudero/a.yaml", true],
    ["README.md", true], ["src/app.ts", false], ["src/story.md", false], ["src/plan/route.ts", false], ["public/docs/help.html", false], ["vercel.json", false]] as const) {
    const s = site(t);
    const live = s.merged("one");
    s.commit(path, "two");
    assert.equal(s.skips(live), skipped, path);
  }
});

test("W1-T18999 criterion 2: whatever leaves a doubt builds", (t) => {
  const s = site(t);
  const first = s.merged("one");
  assert.equal(s.skips(""), false, "the first deployment, whose commit has no parent");
  const plan = s.commit("plan/a.yaml", "one");
  assert.equal(s.skips(plan), false, "the same commit again, to pick up a new setting");
  assert.equal(s.skips(""), false, "production with no deployment before it");
  assert.equal(s.skips("0123456789".repeat(4)), false, "the last deployment is not in the clone");
  s.commit("src/app.ts", "two");
  s.commit("plan/a.yaml", "two");
  assert.equal(s.skips(first), false, "a change that is not live yet, with a plan change after it");
  const undone = site(t);
  const live = undone.merged("one");
  undone.commit("src/app.ts", "two");
  undone.commit("src/app.ts", "one");
  assert.equal(undone.skips(live), false, "a quick revert: the change it undoes may still go live");
  const branch = site(t);
  branch.commit("src/app.ts", "one");
  branch.commit("plan/a.yaml", "one");
  assert.equal(branch.skips("", "preview"), false, "a new branch has no deployment to compare with");
  assert.equal(branch.skips("0123456789".repeat(4), "preview"), false, "a branch restarted from main may still show the work it dropped");
});

test("W1-T18999 criterion 3: a new repository with a live site gets the skip rule, and one without gets no Vercel file", () => {
  const stack = (liveUrl?: string) => buildProjectInit({ owner: "acme", repo: "widget", profile: "ts-node", liveUrl,
    baselines: { coveragePct: 73.4, branchesPct: 68.9, mutationScorePct: 61.2, dupPct: 4.2 } });
  const { configs, remaining } = stack("https://widget.example");
  assert.equal(configs[SKIP_BUILD_FILE], SKIP_BUILD_SCRIPT);
  assert.equal(configs["vercel.json"], VERCEL_JSON);
  assert.equal(remaining.some((gap) => gap.point === "build-skip"), false);
  const plain = stack().configs;
  assert.equal(SKIP_BUILD_FILE in plain || "vercel.json" in plain, false);
});
