/**
 * W1-T17961 — a green pull request that only took in main runs the tests its change reaches on its last head's gates.
 *
 * `decideRefresh` is driven over real git repositories with a scripted `gh`; the workflow steps are the real step bodies of
 * ci.yml with stub binaries; the miss pass runs over real artifact zips and a scripted GitHub.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { parse as parseYaml } from "yaml";

// @ts-expect-error -- plain .mjs script, no type declarations
import { buildRecord, commitParents, decideRefresh as decide, main, needsFullRun } from "#scripts/refresh-short-run.mjs";
import { fixedClock } from "#src/lib/clock.js";
import {
  parseRefreshShortRunRecord, REFRESH_SHORT_RUN_MISS_STEP, REFRESH_SHORT_RUN_REPORT_STEP, runRefreshShortRunMisses,
} from "#src/lib/refresh-short-run-misses.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const owned: string[] = [];
after(() => { for (const path of owned) rmSync(path, { recursive: true, force: true }); });
function scratch(kind: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17961-${kind}-`));
  owned.push(dir);
  return dir;
}

// ---- the decision ----------------------------------------------------------------------------------------------

type Spawn = typeof spawnSync;
interface Scenario {
  /** Files main changes after the pull request's green head was cut. */
  mainChanges?: Record<string, string>;
  /** Files the pull request itself changes, beside src/feature.ts. */
  ownChanges?: Record<string, string>;
  /** A hand edit made inside the merge commit. */
  editInMerge?: boolean;
  /** The head is an ordinary commit and no merge at all. */
  plainHead?: boolean;
  /** Main moves again after the branch took it in; the run tests against this newer main. */
  mainMovesAgain?: Record<string, string>;
  ci?: string;
  onMain?: string;
}

/** A checkout shaped like actions/checkout's for a pull_request: HEAD merges the pull request's head into main. */
function refreshOf(s: Scenario) {
  const origin = gitRepo({ kind: "t17961-origin", seedCommit: false });
  const work = gitRepo({ kind: "t17961-work", seedCommit: false });
  owned.push(origin.dir, work.dir);
  const commit = (files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(origin.dir, path)), { recursive: true });
      writeFileSync(join(origin.dir, path), text);
    }
    origin.git("add", "-A");
    origin.git("commit", "-q", "-m", message);
    return origin.git("rev-parse", "HEAD");
  };
  for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"]) origin.git("config", key, "true");
  const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
  const from = commit({ "src/shared.ts": `${body}\n`, "src/other.ts": "1\n" }, "base");
  origin.git("checkout", "-q", "-b", "feature");
  // Both sides edit src/shared.ts, far apart: the usual case, and one an exact list of files would refuse.
  const previous = commit({ "src/feature.ts": "1\n", "src/shared.ts": `pull request\n${body}\n`, ...s.ownChanges }, "feature");
  origin.git("checkout", "-q", "main");
  const taken = commit(s.mainChanges ?? { "src/other.ts": "2\n", "src/shared.ts": `${body}\nmain\n` }, "main moves");
  origin.git("checkout", "-q", "feature");
  if (s.plainHead) commit({ "src/feature.ts": "2\n" }, "a new commit");
  else {
    origin.git("merge", "-q", "--no-ff", "--no-commit", "main");
    if (s.editInMerge) writeFileSync(join(origin.dir, "src/feature.ts"), "edited in the merge\n");
    origin.git("add", "-A");
    origin.git("commit", "-q", "-m", "merge main");
  }
  origin.git("checkout", "-q", "main");
  const tested = s.mainMovesAgain ? commit(s.mainMovesAgain, "main moves again") : taken;
  origin.git("checkout", "-q", "-b", "pull-merge");
  origin.git("merge", "-q", "--no-ff", "-m", "GitHub's test merge", "feature");
  work.addRemote("origin", `file://${origin.dir}`);
  work.git("fetch", "-q", "--no-tags", "--depth=2", "origin", "pull-merge");
  work.git("checkout", "-q", "FETCH_HEAD");
  const asked: string[] = [];
  const run = ((command: string, args: string[], options: object) => {
    if (command === "git") return spawnSync("git", args, { ...options, cwd: work.dir });
    asked.push(args[1]!);
    const answer = args[1]!.includes("actions/workflows/ci.yml/runs?") ? s.ci ?? "completed success"
      : args[1]!.includes("compare/main...") ? s.onMain ?? "behind" : from;
    return { status: 0, stdout: `${answer}\n`, stderr: "" };
  }) as unknown as Spawn;
  return { run, previous, from, tested, asked, answer: () => decide({ repo: "o/r", run }) };
}

test("W1-T17961 criterion 1: a clean merge of main into a green head runs the short selection", () => {
  const s = refreshOf({});
  assert.deepEqual({ ...s.answer(), reason: "" }, { decision: "narrow", reason: "", previous: s.previous, main_from: s.from, main_to: s.tested });
  assert.ok(s.asked.some((path) => path.includes(`head_sha=${s.previous}`)), "the previous head's own CI is what must be green");
});

test("W1-T17961 criterion 2: any other head, and every unread answer, runs the whole suite and says why", () => {
  const arms: Array<[string, Scenario, RegExp]> = [
    ["an ordinary commit", { plainHead: true }, /not a merge of two commits/],
    ["an edit made inside the merge", { editInMerge: true }, /holds an edit of its own/],
    ["a red previous head", { ci: "completed failure" }, /did not pass \(completed failure\)/],
    ["a previous head still running", { ci: "in_progress null" }, /did not pass/],
    ["a merge of some other branch", { onMain: "diverged" }, /is not on main \(diverged\)/],
  ];
  for (const [name, scenario, reason] of arms) {
    const answer = refreshOf(scenario).answer();
    assert.equal(answer.decision, "full", name);
    assert.match(answer.reason, reason, name);
  }
  const unread = decide({ repo: "o/r", run: (() => ({ status: 1, stdout: "", stderr: "HTTP 502\nbad gateway" })) as unknown as Spawn });
  assert.deepEqual(unread, { decision: "full", reason: "the check could not finish: git rev-parse HEAD^1 failed: HTTP 502 bad gateway" });
  assert.equal(decide({ repo: "", run: spawnSync }).decision, "full");
});

test("W1-T17961 criterion 3: a change to test setup, CI, the lockfile or the selector runs the whole suite", () => {
  for (const path of ["test/setup/tmp-hygiene.ts", "test/helpers/x.ts", ".github/workflows/ci.yml", "package-lock.json",
    "scripts/test-tier-manifest.mjs", "scripts/refresh-short-run.mjs", "scripts/coverage-baseline.json", "src/lib/affected-suites.ts",
    "src/lib/test-impact-map.ts", "src/lib/ci-parity.ts"]) assert.ok(needsFullRun(path), path);
  for (const path of ["src/run-task.ts", "test/a.test.ts", "scripts/test-tier-manifest.json", "docs/package.json.md"]) assert.ok(!needsFullRun(path), path);

  const merged = refreshOf({ mainChanges: { "package-lock.json": "{}\n" } }).answer();
  assert.match(merged.reason, /^main changed how tests are run or chosen: package-lock\.json$/);
  // The branch took in a harmless main, and the run tests against a newer one that changed the setup.
  const later = refreshOf({ mainMovesAgain: { "test/setup/x.ts": "1\n" } }).answer();
  assert.match(later.reason, /^main changed how tests are run or chosen: test\/setup\/x\.ts$/);
  const own = refreshOf({ ownChanges: { "src/lib/affected-suites.ts": "1\n" } }).answer();
  assert.match(own.reason, /^the pull request changes how tests are run or chosen: src\/lib\/affected-suites\.ts$/);
  for (const path of ["test/helpers/x.ts", "test/setup/x.ts"]) {
    const setup = refreshOf({ ownChanges: { [path]: "1\n" } }).answer();
    assert.equal(setup.decision, "full", path);
    assert.equal(setup.reason, `the pull request changes how tests are run or chosen: ${path}`);
  }
  assert.equal(refreshOf({ ownChanges: { "test/a.test.ts": "1\n" } }).answer().decision, "narrow", "an ordinary test file is no setup");
});

test("W1-T17961: the command writes one line per output, and a file name cannot add another", () => {
  const out = join(scratch("out"), "outputs.txt");
  const run = (() => ({ status: 1, stdout: "", stderr: "x\ndecision=narrow" })) as unknown as Spawn;
  const logged: string[] = [];
  assert.equal(main(["decide", "--github-output", out], { env: { GH_REPO: "o/r" }, run, log: (line: string) => logged.push(line) }), 0);
  assert.deepEqual(readFileSync(out, "utf8").split("\n").filter((line) => line.startsWith("decision=")), ["decision=full"]);
  assert.match(logged[0]!, /^refresh-short-run: full — /);
  assert.deepEqual(commitParents("tree t\nparent a\nparent b\nauthor x\n\nparent c\n"), ["a", "b"], "a message line is no parent");
  const usage = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/refresh-short-run.mjs")], { encoding: "utf8" });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^usage: /);
});

// ---- the workflow ----------------------------------------------------------------------------------------------

const CI = parseYaml(readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8")) as {
  env: Record<string, string>;
  jobs: Record<string, { outputs?: Record<string, string>; steps: Array<{ name?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }> }>;
};
function step(job: string, prefix: string) {
  const found = CI.jobs[job]!.steps.find((s) => s.name?.startsWith(prefix));
  assert.ok(found, `${job} has a step named ${prefix}`);
  return found;
}
const body = (job: string, prefix: string) => step(job, prefix).run!.replaceAll("${{ matrix.shard }}", "1")
  .replaceAll("${{ steps.classify.outputs.class }}", "SOURCE").replaceAll("${{ steps.coverage-artifact.outputs.class }}", "SOURCE");

const NODE_STUB = `#!/usr/bin/env bash
echo "node $*" >> "$CALL_LOG"
case "$*" in
  scripts/refresh-short-run.mjs\\ decide*) [ "\${DECIDE_EXIT:-0}" = 0 ] || exit "$DECIDE_EXIT"; echo "decision=narrow" >> "$GITHUB_OUTPUT" ;;
  scripts/refresh-short-run.mjs\\ record*) exec "$REAL_NODE" "$REPO/$1" "\${@:2}" ;;
  scripts/diff-coverage.mjs*) echo "report=[\${RMD_CI_REPORT}]"; exit 1 ;;
  *--import\\ tsx\\ -e*) for last; do :; done; printf '%b' "$SELECTED" > "$last" ;;
  *--select-candidates*) head -n 1 "$3" ;;
  *--select-all*) echo "test/all.test.ts" ;;
  *test-with-retry.mjs*) mkdir -p coverage/raw; echo "SF:src/a.ts" > coverage/lcov.info; echo "{}" > coverage/raw/coverage-1.json ;;
esac
`;
/** Runs one real step body in `dir` with a stub node and git. */
function runStep(text: string, env: Record<string, string>, dir = scratch("step")) {
  mkdirSync(join(dir, "bin"), { recursive: true });
  for (const [name, script] of [["node", NODE_STUB], ["git", "#!/usr/bin/env bash\n"]]) {
    writeFileSync(join(dir, "bin", name!), script!);
    chmodSync(join(dir, "bin", name!), 0o755);
  }
  writeFileSync(join(dir, "changed-files.txt"), "src/a.ts\n");
  writeFileSync(join(dir, "step.sh"), text);
  const r = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "step.sh"], { cwd: dir, encoding: "utf8", env: {
    PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, CALL_LOG: join(dir, "calls.log"),
    GITHUB_OUTPUT: join(dir, "outputs.txt"), GITHUB_STEP_SUMMARY: join(dir, "summary.md"), GITHUB_EVENT_NAME: "pull_request",
    GITHUB_RUN_ID: "77", REAL_NODE: process.execPath, REPO: REPO_ROOT, SELECTED: "test/n0.test.ts\\ntest/n1.test.ts\\n", ...env } });
  const read = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "");
  return { status: r.status, out: r.stdout + r.stderr, read, dir };
}

test("W1-T17961 criterion 4: one decision reaches every shard, and only a pull request asks for it", () => {
  const text = body("coverage-ledger", "Decide whether this pull request runs only");
  assert.equal(runStep(text, {}).read("outputs.txt"), "decision=narrow\n");
  assert.equal(runStep(text, { DECIDE_EXIT: "1" }).read("outputs.txt"), "decision=full\n", "a failed check is a full run, not a red job");
  const push = runStep(text, { GITHUB_EVENT_NAME: "merge_group" });
  assert.equal(push.read("outputs.txt"), "decision=full\n");
  assert.equal(push.read("calls.log"), "");
  assert.equal(CI.jobs["coverage-ledger"]!.outputs!.refresh_decision, "${{ steps.refresh.outputs.decision }}");
  for (const [job, name] of [["coverage-ratchet", "Test with coverage"], ["coverage-ratchet-required", "Diff coverage"], ["coverage-ratchet-required", "Coverage ratchet"]]) {
    assert.equal(step(job!, name!).env!.REFRESH_DECISION, "${{ needs.coverage-ledger.outputs.refresh_decision }}", name);
  }
});

test("W1-T17961 criterion 4: a shard runs the short selection for that head only, and the older flag stays off", () => {
  assert.equal(CI.env.RMD_AFFECTED_SUITE_LIVE, "0", "its floor pin is another lane's; the short run rests on the run's own decision");
  const text = body("coverage-ratchet", "Test with coverage");
  const short = runStep(text, { REFRESH_DECISION: "narrow" });
  assert.equal(short.status, 0, short.out);
  assert.equal(short.read("coverage-selection.txt"), "refresh\n");
  assert.equal(short.read("coverage-test-files.txt"), "test/n0.test.ts\n");
  assert.match(short.out, /^COVERAGE-SELECTION: narrow$/m, "the selector's own record must not count this run as a full one");
  assert.doesNotMatch(short.read("calls.log"), /--select-all|coverage-floor/);
  for (const [name, env] of [["no decision", {}], ["a full decision", { REFRESH_DECISION: "full" }],
    ["a merge group", { REFRESH_DECISION: "narrow", GITHUB_EVENT_NAME: "merge_group" }],
    ["a selection that cannot be computed", { REFRESH_DECISION: "narrow", SELECTED: "full\\n" }]] as Array<[string, Record<string, string>]>) {
    const whole = runStep(text, env);
    assert.equal(whole.status, 0, whole.out);
    assert.equal(whole.read("coverage-selection.txt"), "all\n", name);
    assert.match(whole.read("calls.log"), /--select-all/, name);
  }
});

function shards(selection: string, ran = true): string {
  const dir = scratch("shards");
  for (let n = 1; n <= 16; n++) {
    const shard = join(dir, "coverage-shards", `coverage-shard-${n}`);
    mkdirSync(shard, { recursive: true });
    writeFileSync(join(shard, "selection"), `${n === 16 ? "all" : selection}\n`);
    if (ran) writeFileSync(join(shard, "ran-files.txt"), `test/s${String(n).padStart(2, "0")}.test.ts\n`);
  }
  mkdirSync(join(dir, "coverage"));
  writeFileSync(join(dir, "coverage", "lcov.info"), "SF:src/a.ts\n");
  return dir;
}
const HEAD = "b".repeat(40);
const AGGREGATE = { REFRESH_DECISION: "narrow", REFRESH_PREVIOUS: "a".repeat(40), REFRESH_MAIN_TO: "c".repeat(40), PR_NUMBER: "9", PR_HEAD_SHA: HEAD };

test("W1-T17961 criterion 5: the coverage gates of a short run rest on the previous head's pass and say so", () => {
  const diff = runStep(body("coverage-ratchet-required", "Diff coverage"), AGGREGATE, shards("refresh"));
  assert.equal(diff.status, 0, diff.out);
  assert.match(diff.out, /report=\[\]/, "lines a skipped test covers are never published as failures of the pull request");
  assert.match(diff.read("summary.md"), new RegExp(`only merged main into ${"a".repeat(40)}`));

  const ratchet = runStep(body("coverage-ratchet-required", "Coverage ratchet"), AGGREGATE, shards("refresh"));
  assert.equal(ratchet.status, 0, ratchet.out);
  assert.doesNotMatch(ratchet.read("calls.log"), /coverage-ratchet\.mjs/);
  assert.equal(ratchet.read("coverage/lcov.info"), "", "a partial report never reaches a reader of the whole repository's coverage");
  const record = JSON.parse(ratchet.read("refresh-short-run/record.json"));
  assert.deepEqual({ ...record, ran: record.ran.length }, { schema: 1, pr: 9, head_sha: HEAD, run_id: 77, kind: "", previous_head: "a".repeat(40),
    main_sha: "c".repeat(40), short_shards: 15, full_shards: 1, ran: 16 });
  const upload = step("coverage-ratchet-required", "Upload the short run's record");
  assert.deepEqual([upload.with!.name, upload.with!.path, upload.with!["if-no-files-found"]], ["refresh-short-run", "refresh-short-run", "ignore"]);
});

test("W1-T17961 criterion 5: a short shard without the run's decision, or without its list of files, fails the gate", () => {
  for (const name of ["Diff coverage", "Coverage ratchet"]) {
    const undecided = runStep(body("coverage-ratchet-required", name), { ...AGGREGATE, REFRESH_DECISION: "full" }, shards("refresh"));
    assert.equal(undecided.status, 1, name);
    assert.match(undecided.out, /::error::W1-T17961/);
    const whole = runStep(body("coverage-ratchet-required", name), { ...AGGREGATE, REFRESH_DECISION: "full" }, shards("all"));
    assert.doesNotMatch(whole.read("summary.md"), /W1-T17961/, `${name} judges a full run as before`);
    assert.match(whole.read("calls.log"), name === "Diff coverage" ? /diff-coverage\.mjs/ : /coverage-ratchet\.mjs --lcov coverage\/lcov\.info/);
  }
  assert.equal(runStep(body("coverage-ratchet-required", "Coverage ratchet"), AGGREGATE, shards("refresh", false)).status, 1);
  assert.equal(buildRecord(join(shards("all"), "coverage-shards"), {}), undefined);
  const out = join(scratch("record"), "deep", "record.json");
  const said: string[] = [];
  assert.equal(main(["record", "--shards", join(shards("all"), "coverage-shards"), "--out", out], { env: {}, log: (line: string) => said.push(line) }), 0);
  assert.equal(existsSync(out), false);
  assert.match(said[0]!, /nothing to record/);
});

test("W1-T17961: a shard stages the list of files it ran", () => {
  const dir = scratch("stage");
  writeFileSync(join(dir, "coverage-test-files.txt"), "test/n0.test.ts\n");
  assert.equal(runStep(body("coverage-ratchet", "Stage this coverage shard"), {}, dir).read("coverage-artifact/ran-files.txt"), "test/n0.test.ts\n");
});

// ---- the record of misses --------------------------------------------------------------------------------------

/** A zip with one deflated member, as actions/upload-artifact writes it. */
function zip(name: string, text: string): Buffer {
  const data = deflateRawSync(Buffer.from(text));
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  local.write(name, 30);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt16LE(name.length, 28);
  central.write(name, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(local.length + data.length, 16);
  return Buffer.concat([local, data, central, end]);
}
const at = (minute: number) => new Date(Date.UTC(2030, 0, 1, 12, minute)).toISOString();
const sha = (c: string) => c.repeat(40);
const record = (pr: number, head: string, ran: string[]) => JSON.stringify({ schema: 1, pr, head_sha: head, run_id: pr * 10, ran });

function world() {
  const stateDir = scratch("state");
  const rows: Array<Record<string, unknown>> = [];
  const gh = {
    artifacts: { 1: record(1, sha("1"), ["test/a.test.ts"]), 2: record(2, sha("2"), ["test/a.test.ts", "test/b.test.ts"]),
      3: record(3, sha("3"), ["test/a.test.ts"]), 4: "not json" } as Record<string, string>,
    merged: [{ number: 1, merged_at: at(10), head: sha("1") }, { number: 2, merged_at: at(12), head: sha("2") },
      { number: 3, merged_at: at(11), head: sha("9") }], // pull request 3 merged at a later head than its short run
    success: [{ id: 100, sha: sha("d"), at: at(5) }],
    failure: [{ id: 101, sha: sha("e"), at: at(20) }],
    failed: ["test/a.test.ts", "test/b.test.ts"] as readonly string[] | undefined,
    downloads: 0,
  };
  const pass = () => runRefreshShortRunMisses({ owner: "o", repo: "r", stateDir, clock: fixedClock(Date.parse(at(30))),
    log: (name, extra) => { rows.push({ step: name, ...extra }); }, mainFailures: async () => gh.failed,
    mainMerges: async () => assert.fail("one miss asks for no count of merges"),
    escalate: async () => assert.fail("one miss is no reason to switch"),
    readZip: (args) => { gh.downloads++; return zip("record.json", gh.artifacts[/artifacts\/(\d+)\/zip/.exec(args[1]!)![1]!]!); },
    readJson: async (args) => {
      const path = args[1]!;
      if (path.includes("/actions/artifacts?")) return Object.keys(gh.artifacts).map(Number);
      if (path.includes("/pulls?")) return gh.merged;
      return path.includes("status=success") ? gh.success : gh.failure;
    } });
  return { gh, rows, pass, misses: () => rows.filter((r) => r.step === REFRESH_SHORT_RUN_MISS_STEP) };
}

test("W1-T17961 criterion 6: a file main later fails is written once for the merged pull request that skipped it", async () => {
  const w = world();
  assert.deepEqual(await w.pass(), { short_runs: 3, merged: 2, main_red_runs: 1, misses: 1 });
  assert.deepEqual(w.misses(), [{ step: REFRESH_SHORT_RUN_MISS_STEP, pr: 1, file: "test/b.test.ts", ci_run_id: 10, head_sha: sha("1"),
    main_run_id: 101, main_sha: sha("e"), suspects: 2 }], "pull request 2 ran the file, and pull request 3 merged at another head");
  assert.deepEqual(w.rows.filter((r) => r.step === "refresh_short_run.record_unreadable").map((r) => r.artifact_id), [4]);
  // Main stays red on the same file: its next run is no second miss, and no artifact is listed as new.
  w.gh.failure.push({ id: 102, sha: sha("f"), at: at(25) });
  assert.deepEqual(await w.pass(), { short_runs: 3, merged: 2, main_red_runs: 1, misses: 0 });
  assert.equal(w.misses().length, 1);
  assert.equal(w.rows.filter((r) => r.step === REFRESH_SHORT_RUN_REPORT_STEP).length, 2, "every pass says how much it looked at, so a zero can be read");
});

test("W1-T17961 criterion 6: a red run of main is matched only to merges since main was last green, and waits for its log", async () => {
  const w = world();
  w.gh.success.push({ id: 103, sha: sha("a"), at: at(11) });
  assert.equal((await w.pass()).misses, 0, "pull request 1 merged before main's last green run");
  const pending = world();
  pending.gh.failed = undefined;
  assert.deepEqual(await pending.pass(), { short_runs: 3, merged: 2, main_red_runs: 0, misses: 0 });
  pending.gh.failed = ["test/b.test.ts"];
  pending.gh.artifacts[1] = "not json";
  await assert.rejects(pending.pass(), /artifact 1 no longer holds its record/, "a lost list never makes every failure a miss");
  pending.gh.artifacts[1] = record(1, sha("1"), ["test/a.test.ts"]);
  assert.equal((await pending.pass()).misses, 1, "the unread run is asked again");
});

test("W1-T17961 criterion 6: an unreadable answer from GitHub fails the pass and is never read as no miss", async () => {
  for (const broken of ["/actions/artifacts?", "/pulls?", "status=success"]) {
    const stateDir = scratch("broken");
    await assert.rejects(runRefreshShortRunMisses({ owner: "o", repo: "r", stateDir, log: () => undefined, mainFailures: async () => [], mainMerges: async () => 0, escalate: async () => "",
      clock: fixedClock(Date.parse(at(30))), readZip: () => zip("record.json", record(1, sha("1"), ["test/a.test.ts"])),
      readJson: async (args) => (args[1]!.includes(broken) ? null : args[1]!.includes("/actions/artifacts?") ? [1]
        : args[1]!.includes("/pulls?") ? [{ number: 1, merged_at: at(10), head: sha("1") }] : []) }), /refresh short run: /, broken);
  }
  assert.equal(parseRefreshShortRunRecord(JSON.stringify({ schema: 2 })), undefined);
  assert.equal(parseRefreshShortRunRecord(record(1, sha("1"), [])), undefined, "an empty list would make every failure a miss");
});
