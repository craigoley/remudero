// @census-reads: .github/workflows/ci.yml
// The jobs that need the full history need its commits, not every old version of every file. Most of a full
// fetch was those old versions, so the jobs leave them out, and git asks for the few that a step reads.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Step = { id?: string; name?: string; uses?: string; run?: string; with?: Record<string, unknown> };
const { jobs } = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps?: Step[] }> };
const stepsOf = (job: string) => jobs[job]?.steps ?? [];

test("every full-history checkout in ci.yml leaves out the old file versions", () => {
  const full = Object.keys(jobs).flatMap((job) => stepsOf(job).filter((step) => step.with?.["fetch-depth"] === 0).map((step) => ({ job, filter: step.with!.filter })));
  assert.ok(full.length >= 12, `the full-history checkouts were found: ${full.length}`);
  assert.deepEqual(full.filter((checkout) => checkout.filter !== "blob:none"), []);
});

/** The step that asks for the replaced versions, in each job that then reads all of the base's files. */
const replaced = ["squash-trailer-gate", "commitlint"].map((job) => {
  const steps = stepsOf(job);
  return { job, at: steps.findIndex((step) => step.name?.startsWith("Fetch the file versions this change replaced")), readsBase: steps.findIndex((step) => step.id === "dependency-evidence"), steps };
});

test("a job that reads all of the base's files asks for the replaced versions once, before it reads them", (t) => {
  const upstream = gitRepo({ scope: t, kind: "blobless-upstream" });
  for (const name of ["one", "two", "three"]) writeFileSync(join(upstream.dir, `${name}.txt`), `${name} old\n`);
  upstream.git("add", ".");
  upstream.git("commit", "-q", "-m", "base");
  for (const name of ["one", "two", "three"]) writeFileSync(join(upstream.dir, `${name}.txt`), `${name} new\n`);
  upstream.git("commit", "-q", "-a", "-m", "change");
  upstream.git("config", "uploadpack.allowFilter", "true");
  upstream.git("config", "uploadpack.allowAnySHA1InWant", "true");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

  /** How many times git goes back to the server while `command` runs in a fresh clone like the job's. */
  const requestsOf = (label: string, before: string) => {
    const dir = join(ownedFixtureDir(t, `blobless-${label}`).dir, "tree");
    execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${upstream.dir}`, dir], { env });
    execFileSync("bash", ["-c", before], { cwd: dir, env });
    const trace = join(dir, "..", "trace");
    execFileSync("bash", ["-c", "git archive HEAD^1 | tar -t > /dev/null"], { cwd: dir, env: { ...env, GIT_TRACE: trace } });
    return readFileSync(trace, "utf8").split("\n").filter((line) => /run_command:.*\bfetch\b/.test(line)).length;
  };
  assert.ok(requestsOf("bare", ":") > 0, "control: without the step, git goes back to the server for the base's files");
  for (const { job, at, readsBase, steps } of replaced) {
    assert.ok(at >= 0 && at < readsBase, `${job} asks before it reads the base`);
    assert.equal(requestsOf(job, steps[at]!.run!), 0, `${job} reads the base with nothing left to fetch`);
  }
});
