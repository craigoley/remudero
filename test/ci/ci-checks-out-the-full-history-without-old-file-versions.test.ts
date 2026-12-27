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

/** The jobs that unpack all of the base's files, on a pull request and in a merge group alike, with the filter their checkout uses. */
const readers = Object.keys(jobs).flatMap((job) => stepsOf(job).filter((step) => step.id === "dependency-evidence").map((step) => ({
  job, reads: /^\s*(git archive "\$dependency_base") \| tar -x /m.exec(step.run ?? "")?.[1],
  filter: stepsOf(job).find((other) => other.with?.["fetch-depth"] === 0)?.with?.filter,
})));

test("a job that reads all of the base's files asks for the replaced versions once, before it reads them", (t) => {
  const upstream = gitRepo({ scope: t, kind: "blobless-upstream" });
  const names = ["one", "two", "three"].map((name) => `${name}.txt`);
  const commit = (text: string): string => {
    for (const name of names) writeFileSync(join(upstream.dir, name), `${name} ${text}\n`);
    upstream.git("add", ".");
    upstream.git("commit", "-q", "-m", text);
    return String(upstream.git("rev-parse", "HEAD")).trim();
  };
  const base = commit("base");
  commit("change");
  upstream.git("config", "uploadpack.allowFilter", "true");
  upstream.git("config", "uploadpack.allowAnySHA1InWant", "true");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", dependency_base: base };
  const each = names.map((name) => `git show "$dependency_base:${name}" > /dev/null`).join(" && ");

  /** How many times git goes back to the server for each command, one after another in one fresh clone like the job's. */
  const requestsOf = (label: string, filter: unknown, commands: string[]): number[] => {
    const root = ownedFixtureDir(t, `blobless-${label}`).dir, dir = join(root, "tree");
    execFileSync("git", ["clone", "-q", ...(filter === undefined ? [] : [`--filter=${String(filter)}`]), `file://${upstream.dir}`, dir], { env });
    return commands.map((command, i) => {
      const trace = join(root, `trace-${i}`);
      writeFileSync(trace, "");
      execFileSync("bash", ["-c", command], { cwd: dir, env: { ...env, GIT_TRACE: trace } });
      return readFileSync(trace, "utf8").split("\n").filter((line) => /run_command:.*\bfetch\b/.test(line)).length;
    });
  };
  assert.deepEqual(requestsOf("bare", "blob:none", [each]), [3], "control: read one by one, each replaced file is a request of its own");
  assert.deepEqual(readers.map(({ job }) => job), ["squash-trailer-gate", "commitlint"]);
  for (const { job, reads, filter } of readers) {
    assert.ok(reads, `${job} unpacks the base in one command`);
    assert.deepEqual(requestsOf(job, filter, [`${reads} > /dev/null`, each]), [1, 0], `${job}: one request, then nothing left to fetch`);
  }
});
