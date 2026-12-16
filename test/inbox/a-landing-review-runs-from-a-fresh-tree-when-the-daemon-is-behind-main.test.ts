/**
 * W1-T17088: the daemon's feedback-landing review starts through the run child's start check.
 *
 * It used to call `reviewCommand` in the daemon process. When main had materially advanced past the loaded reviewer
 * code, the review ran to its end and its verdict was then refused at publication, and the next poll did it again.
 *
 * These tests start the real `daemonCommand` and take the review request it hands the landing sweep. The checkout, its
 * origin, the freshness read, the fresh tree and the child process are real. The child is a stand-in `bin/rmd` that the
 * fixture commits on origin/main, so it runs only if a tree at origin/main was cut and entered.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { LandingReviewRequest } from "#src/lib/feedback-landing.js";
import { daemonCommand } from "#src/run-task.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown> & { step: string };
type DaemonSeams = NonNullable<Parameters<typeof daemonCommand>[1]>;

const PR_NUMBER = 22173;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;

/** A stand-in `rmd`: records its argv and cwd, writes `cause` where `--exit-cause-file` says, and ends with `code`. */
const standInRmd = (record: string, code: number, cause: string): string => [
  "#!/bin/sh",
  `printf '%s\\n' "$PWD" "$@" > ${JSON.stringify(record)}`,
  "while [ $# -gt 0 ]; do",
  `  if [ "$1" = "--exit-cause-file" ]; then printf '%s\\n' ${cause} > "$2"; fi`,
  "  shift",
  "done",
  `exit ${code}`,
  "",
].join("\n");

/**
 * The daemon's checkout and the review request its landing sweep is handed. With `behind`, origin/main carries one more
 * commit that changes package.json, which a computed verdict depends on.
 */
async function landingRequest(t: TestContext, opts: { behind: boolean; childExit?: number }) {
  const base = ownedFixtureDir(t, "landing-review-fresh").dir;
  const record = join(base, "child-argv");
  const { clone } = originWithClone(join(base, "checkout"));
  mkdirSync(join(clone.dir, "bin"), { recursive: true });
  writeFileSync(join(clone.dir, ".gitignore"), "node_modules\n");
  writeFileSync(join(clone.dir, "package.json"), '{"name":"fixture","version":"1.0.0"}\n');
  writeFileSync(join(clone.dir, "bin", "rmd"), "#!/bin/sh\nexit 97\n");
  chmodSync(join(clone.dir, "bin", "rmd"), 0o755);
  clone.git("add", ".gitignore", "package.json", "bin/rmd");
  clone.git("commit", "--quiet", "-m", "the code the daemon loaded");
  mkdirSync(join(clone.dir, "node_modules"));
  if (opts.behind) {
    writeFileSync(join(clone.dir, "package.json"), '{"name":"fixture","version":"2.0.0"}\n');
    writeFileSync(join(clone.dir, "bin", "rmd"), standInRmd(record, opts.childExit ?? 0, "review-claim-held"));
    clone.git("commit", "--quiet", "-am", "main moves on");
  }
  clone.git("push", "--quiet", "origin", "HEAD:main");
  if (opts.behind) clone.git("reset", "--quiet", "--hard", "HEAD~1");

  const home = join(base, "home");
  const root = join(base, "root");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  const planPath = join(home, "tasks.yaml");
  writeFileSync(planPath, "[]\n");

  const inProcess: Array<{ prArg: string; rest: string[]; start?: string; mode?: string }> = [];
  let request: LandingReviewRequest | undefined;
  const seams: DaemonSeams = {
    repoRoot: clone.dir,
    reviewCommand: async (prArg: string, rest: string[], deps: { reviewStartFreshness?: { status: string }; executionMode?: string }) => {
      inProcess.push({ prArg, rest, start: deps.reviewStartFreshness?.status, mode: deps.executionMode });
      return 0;
    },
    feedbackLandingSweepRungs: ((_root: string, landing: { requestReview?: LandingReviewRequest }) => {
      request = landing.requestReview;
      return { boot: async () => undefined, perPoll: async () => undefined };
    }) as unknown as DaemonSeams["feedbackLandingSweepRungs"],
    runDaemon: async () => ({ attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 }),
  };
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  });
  assert.equal(await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], seams), 0);
  assert.ok(request, "the daemon hands its landing sweep a review request");
  const rows = (): Row[] => readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  /** The first `step` row. A reviewer that starts in the daemon instead fails here, since no such row would follow. */
  const settled = async (step: string): Promise<Row> => {
    for (;;) {
      assert.deepEqual(inProcess, [], "no reviewer starts on the daemon's older code");
      const row = rows().find((candidate) => candidate.step === step);
      if (row) return row;
      await delay(20);
    }
  };
  return { clone, record, request, inProcess, rows, settled };
}

test("W1-T17088 criterion 1: a landing review requested while the daemon is behind main runs from a tree at main, not in the daemon", { timeout: 60_000 }, async (t) => {
  const { clone, record, request, rows, settled } = await landingRequest(t, { behind: true });
  request(PR_URL);
  const ran = await settled("review.ran_from_fresh_tree");
  const [cwd, ...argv] = readFileSync(record, "utf8").trim().split("\n");
  assert.notEqual(cwd, clone.dir, "the child runs in its own tree");
  assert.equal(JSON.parse(readFileSync(join(cwd!, "package.json"), "utf8")).version, "2.0.0", "that tree is at origin/main");
  assert.deepEqual(argv.slice(0, 6), ["review", String(PR_NUMBER), "--repo", "craigoley/remudero", "--execution-mode", "deterministic"]);
  assert.ok(argv.includes("--judge-at-own-start"), "the child takes its own start reading");
  assert.deepEqual([ran.pr, ran.exit_code, ran.ended_as], [String(PR_NUMBER), 0, "verdict"]);
  assert.equal(rows().some((row) => row.step === "feedback.landing_review.failed"), false);
});

test("W1-T17088 criterion 2: a landing review that ends without a verdict leaves a row naming why, and the next poll asks again", { timeout: 60_000 }, async (t) => {
  const { record, request, rows, settled } = await landingRequest(t, { behind: true, childExit: 2 });
  request(PR_URL);
  const failed = await settled("feedback.landing_review.failed");
  assert.deepEqual([failed.pr_url, failed.exit_code], [PR_URL, 2]);
  const ran = rows().filter((row) => row.step === "review.ran_from_fresh_tree");
  assert.deepEqual(ran.map((row) => [row.pr, row.exit_code, row.exit_cause]), [[String(PR_NUMBER), 2, "review-claim-held"]]);
  await delay(0); // the request leaves the in-flight set after the row is written
  writeFileSync(record, "");
  request(PR_URL);
  while (rows().filter((row) => row.step === "feedback.landing_review.failed").length < 2) await delay(20);
  assert.match(readFileSync(record, "utf8"), /^review$/m, "the settled request was released, so the review ran again");
});

test("W1-T17088 criterion 3: a landing review requested on current code still runs in the daemon, with its start reading", { timeout: 60_000 }, async (t) => {
  const { record, request, inProcess, rows } = await landingRequest(t, { behind: false });
  request(PR_URL);
  while (inProcess.length === 0) await delay(20);
  assert.deepEqual(inProcess, [{ prArg: String(PR_NUMBER), rest: ["--repo", "craigoley/remudero"], start: "fresh", mode: "deterministic" }]);
  assert.equal(existsSync(record), false, "no child process is started");
  assert.equal(rows().some((row) => row.step === "review.ran_from_fresh_tree"), false);
});
