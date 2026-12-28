// @census-reads: .github/workflows/ci.yml
// The job that merges the coverage shards starts after the last shard, so every pull request waits for each of its
// seconds. It reads every file of the merge commit and compares that commit with its first parent, and nothing older.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Step = { id?: string; name?: string; uses?: string; run?: string; with?: Record<string, unknown> };
const { jobs } = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps: Step[] }> };
const { steps } = jobs["coverage-ratchet-required"]!;

test("the coverage merge job gets every file and its pull request's diff without any older history", (t) => {
  const upstream = gitRepo({ scope: t, kind: "ratchet-upstream" });
  const commit = (file: string, text: string): void => {
    writeFileSync(join(upstream.dir, file), text);
    upstream.git("add", ".");
    upstream.git("commit", "-q", "-m", `${file} ${text}`);
  };
  const main = String(upstream.git("rev-parse", "--abbrev-ref", "HEAD")).trim();
  for (const n of [1, 2, 3]) commit("main.txt", `main ${n}\n`);
  upstream.git("checkout", "-q", "-b", "change");
  commit("change.txt", "first\n");
  commit("change.txt", "second\n");
  upstream.git("checkout", "-q", "-b", "somebody-else", main);
  commit("other.txt", "other\n");
  upstream.git("checkout", "-q", main);
  commit("main.txt", "main 4\n");
  upstream.git("merge", "-q", "--no-ff", "-m", "the pull request's merge commit", "change");
  upstream.git("config", "uploadpack.allowFilter", "true");
  upstream.git("config", "uploadpack.allowAnySHA1InWant", "true");

  const dir = join(ownedFixtureDir(t, "ratchet-job").dir, "tree");
  const env = { PATH: process.env.PATH, HOME: join(dir, ".."), GIT_CONFIG_NOSYSTEM: "1", GITHUB_EVENT_NAME: "pull_request", GITHUB_STEP_SUMMARY: "/dev/null" };
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"))!;
  // actions/checkout asks for no file versions when it is given a sparse list.
  execFileSync("git", ["clone", "-q", "--no-checkout", "--single-branch", "--filter=blob:none", `--depth=${String(checkout.with!["fetch-depth"])}`,
    `file://${upstream.dir}`, dir], { env });
  git("sparse-checkout", "set", "--no-cone", "main.txt");
  git("checkout", "-q", main);
  assert.equal(existsSync(join(dir, "change.txt")), false, "control: the first checkout holds only the listed files");
  const known = git("rev-list", "--all", "--count");

  const run = (step: Step | undefined): void => {
    assert.ok(step?.run, "the step was found");
    const script = step.run.replaceAll("${{ steps.coverage-artifact.outputs.class }}", "SOURCE");
    execFileSync("bash", ["-e", "-c", script], { cwd: dir, env, stdio: "pipe" });
  };
  run(steps.find((step) => step.id === "coverage-full-checkout"));
  assert.equal(readFileSync(join(dir, "change.txt"), "utf8"), "second\n", "every file is there");
  assert.equal(git("rev-list", "--all", "--count"), known, "no older commit and no other branch was downloaded");

  run(steps.find((step) => step.run?.includes("> pr.diff")));
  const added = readFileSync(join(dir, "pr.diff"), "utf8").split("\n").filter((line) => /^[+-](?![+-])/.test(line));
  assert.deepEqual(added, ["+second"], "the diff is the pull request's own");
});
