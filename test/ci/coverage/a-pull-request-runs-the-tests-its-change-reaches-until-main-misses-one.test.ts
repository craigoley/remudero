/**
 * W1-T18396 — every pull request runs the tests its change reaches, main runs them all, and full runs come back by
 * themselves when skipped tests break main more often than main ever broke without them.
 *
 * `decide` reads a real git repository with a scripted `gh`; the workflow steps are ci.yml's own bodies with a stub
 * `node`; the switch runs through the garden pass the daemon builds, with a scripted GitHub.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { parse as parseYaml } from "yaml";

// @ts-expect-error -- plain .mjs script, no type declarations
import { AFFECTED_TESTS_OFF_REF as REF_CI_READS, buildRecord, decide } from "#scripts/refresh-short-run.mjs";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { selectorShadowGardenPass } from "#src/lib/garden-registry.js";
import {
  AFFECTED_TESTS_OFF_REF, countMainMerges, exceededSwitchBound, REFRESH_SHORT_RUN_STATE_FILE, REFRESH_SHORT_RUN_SWITCH_STEP, runRefreshShortRunMisses, SWITCH_BOUNDS, switchLimit,
} from "#src/lib/refresh-short-run-misses.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const owned: string[] = [];
after(() => { for (const path of owned) rmSync(path, { recursive: true, force: true }); });
function scratch(kind: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t18396-${kind}-`));
  owned.push(dir);
  return dir;
}

// ---- the decision ----------------------------------------------------------------------------------------------

/** GitHub's test merge of a pull request that changes `files`; `refs` is what GitHub lists under the switch's name.
 *  With `taken`, the head is a merge of main after main changed those files; `gh` replaces one of GitHub's answers. */
function pullRequest(files: string[], refs: string | null = "", taken: { files: string[]; gh?: Record<string, string | null> } | null = null) {
  const repo = gitRepo({ kind: "t18396", seedCommit: false });
  owned.push(repo.dir);
  const commit = (paths: string[], message: string) => {
    for (const path of paths) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), `${message}\n`);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", message);
  };
  commit(["src/a.ts"], "base");
  repo.git("checkout", "-q", "-b", "feature");
  commit(files, "feature");
  repo.git("checkout", "-q", "main");
  // Main's own change of the test setup is main's to test: it never counts against the pull request.
  commit(taken?.files ?? ["test/setup/x.ts"], "main moves");
  const base = repo.git("rev-parse", "HEAD^1");
  if (taken) {
    repo.git("checkout", "-q", "feature");
    // A file both sides changed is a conflict, settled by hand for the pull request's own side.
    repo.git("merge", "-q", "--no-ff", "-X", "ours", "-m", "merge main", "main");
    repo.git("checkout", "-q", "main");
  }
  repo.git("merge", "-q", "--no-ff", "-m", "GitHub's test merge", "feature");
  const run = ((command: string, args: string[], options: object) => {
    // Every commit is already here, so a fetch has nothing to bring.
    if (command === "git") return args[0] === "fetch" ? { status: 0, stdout: "", stderr: "" } : spawnSync("git", args, { ...options, cwd: repo.dir });
    const answers: Record<string, string | null> = { "compare/main...": "behind", "ci.yml/runs?": "completed success", "compare/": base, ...taken?.gh };
    const known = taken && Object.keys(answers).find((part) => args[1]!.includes(part));
    if (known) return answers[known] === null ? { status: 1, stdout: "", stderr: "HTTP 502" } : { status: 0, stdout: `${answers[known]}\n`, stderr: "" };
    if (args[1]!.includes("/git/matching-refs/")) return refs === null ? { status: 1, stdout: "", stderr: "HTTP 502" } : { status: 0, stdout: `${refs}\n`, stderr: "" };
    return { status: 1, stdout: "", stderr: `unscripted: ${args[1]}` };
  }) as unknown as typeof spawnSync;
  return { main: repo.git("rev-parse", "HEAD^1"), answer: (attempt = 1) => decide({ repo: "o/r", run, attempt }) };
}

test("W1-T18396: an ordinary pull request is decided short", () => {
  const pr = pullRequest(["src/feature.ts", "test/feature.test.ts"]);
  assert.deepEqual(pr.answer(), { decision: "narrow", kind: "affected",
    reason: "2 changed file(s); main runs every test after the merge", main_to: pr.main });
});

test("W1-T18396: a change to how tests run, or an unread answer, runs the whole suite", () => {
  for (const path of ["test/setup/y.ts", ".github/workflows/ci.yml", "package-lock.json", "src/lib/affected-suites.ts", "scripts/refresh-short-run.mjs"]) {
    assert.deepEqual(pullRequest(["src/feature.ts", path]).answer(),
      { decision: "full", reason: `the pull request changes how tests are run or chosen: ${path}` });
  }
  const unread = pullRequest(["src/feature.ts"], null).answer();
  assert.equal(unread.decision, "full");
  assert.match(unread.reason, /^the check could not finish: .*HTTP 502/, "an unread switch may be on");
  const again = pullRequest(["src/feature.ts"]).answer(2);
  assert.deepEqual(again, { decision: "full", reason: "someone asked for this run again, so it runs everything" });
  assert.equal(pullRequest(["src/feature.ts"], "refs/rmd-switch/affected-tests-off-note").answer().decision, "narrow", "only the exact name is the switch");

  // A clean refresh keeps its own answer: main changed the lockfile, although the pull request did not.
  const refresh = (files: string[], gh?: Record<string, string | null>, own = ["src/feature.ts"]) => pullRequest(own, "", { files, gh }).answer();
  assert.deepEqual(refresh(["package-lock.json"]), { decision: "full", reason: "main changed how tests are run or chosen: package-lock.json" });
  assert.equal(refresh(["src/other.ts"]).kind, "refresh", "the same refresh of a harmless main is short");
  for (const [part, answer, reason] of [["compare/main...", null, /HTTP 502/], ["compare/main...", "", /is unread$/], ["ci.yml/runs?", null, /HTTP 502/],
    ["ci.yml/runs?", "", /is unread$/], ["compare/", "", /unreadable$/]] as Array<[string, string | null, RegExp]>) {
    const doubt = refresh(["src/other.ts"], { [part]: answer });
    assert.equal(doubt.decision, "full", `${part} answers ${answer}`);
    assert.match(doubt.reason, reason);
  }
  // A head known to be no clean refresh is judged by its own files, like any other.
  for (const [name, answer] of [["a red previous head", refresh(["src/other.ts"], { "ci.yml/runs?": "completed failure" })],
    ["a merge of another branch", refresh(["src/other.ts"], { "compare/main...": "diverged" })],
    ["a conflict settled by hand", refresh(["src/a.ts"], {}, ["src/a.ts"])]] as Array<[string, { kind?: string }]>) assert.equal(answer.kind, "affected", name);
});

// ---- the workflow ----------------------------------------------------------------------------------------------

const CI = parseYaml(readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8")) as {
  jobs: Record<string, { outputs?: Record<string, string>; steps: Array<{ name?: string; run?: string; env?: Record<string, string> }> }>;
};
function step(job: string, prefix: string) {
  const found = CI.jobs[job]!.steps.find((s) => s.name?.startsWith(prefix));
  assert.ok(found, `${job} has a step named ${prefix}`);
  return found;
}
const NODE_STUB = `#!/usr/bin/env bash
echo "node $*" >> "$CALL_LOG"
case "$*" in
  scripts/refresh-short-run.mjs\\ decide*) echo "decision=narrow" >> "$GITHUB_OUTPUT" ;;
  scripts/refresh-short-run.mjs\\ record*) exec "$REAL_NODE" "$REPO/$1" "\${@:2}" ;;
  scripts/diff-coverage.mjs*) echo "report=[\${RMD_CI_REPORT}]"; exit "\${DIFF_EXIT:-0}" ;;
  *--import\\ tsx\\ -e*) for last; do :; done; echo "test/n0.test.ts" > "$last" ;;
  *--select-candidates*) head -n 1 "$3" ;;
  *--select-all*) echo "test/all.test.ts" ;;
  *test-with-retry.mjs*) mkdir -p coverage/raw; echo "SF:src/a.ts" > coverage/lcov.info; echo "{}" > coverage/raw/coverage-1.json ;;
esac
`;
/** Runs one step of ci.yml in `dir`, with GitHub's own expressions filled in for a source change. */
function runStep(job: string, name: string, env: Record<string, string>, dir = scratch("step")) {
  const text = step(job, name).run!.replaceAll("${{ matrix.shard }}", "1")
    .replaceAll("${{ steps.classify.outputs.class }}", "SOURCE").replaceAll("${{ steps.coverage-artifact.outputs.class }}", "SOURCE");
  mkdirSync(join(dir, "bin"), { recursive: true });
  for (const [stub, script] of [["node", NODE_STUB], ["git", "#!/usr/bin/env bash\n"]]) {
    writeFileSync(join(dir, "bin", stub!), script!);
    chmodSync(join(dir, "bin", stub!), 0o755);
  }
  writeFileSync(join(dir, "changed-files.txt"), "src/a.ts\n");
  writeFileSync(join(dir, "step.sh"), text);
  const r = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "step.sh"], { cwd: dir, encoding: "utf8", env: {
    PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, CALL_LOG: join(dir, "calls.log"),
    GITHUB_OUTPUT: join(dir, "outputs.txt"), GITHUB_STEP_SUMMARY: join(dir, "summary.md"), GITHUB_EVENT_NAME: "pull_request",
    GITHUB_RUN_ID: "77", REAL_NODE: process.execPath, REPO: REPO_ROOT, ...env } });
  const read = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "");
  return { status: r.status, out: r.stdout + r.stderr, read };
}
const SHORT = { REFRESH_DECISION: "narrow", REFRESH_KIND: "affected", REFRESH_MAIN_TO: "c".repeat(40), PR_NUMBER: "9", PR_HEAD_SHA: "b".repeat(40) };
function shards(): string {
  const dir = scratch("shards");
  for (const n of [1, 2]) {
    const shard = join(dir, "coverage-shards", `coverage-shard-${n}`);
    mkdirSync(shard, { recursive: true });
    writeFileSync(join(shard, "selection"), "affected\n");
    writeFileSync(join(shard, "ran-files.txt"), `test/s${n}.test.ts\n`);
  }
  mkdirSync(join(dir, "coverage"));
  writeFileSync(join(dir, "coverage", "lcov.info"), "SF:src/a.ts\n");
  return dir;
}

test("W1-T18396: added lines are judged on a short run", () => {
  const shard = runStep("coverage-ratchet", "Test with coverage", SHORT);
  assert.equal(shard.status, 0, shard.out);
  assert.equal(shard.read("coverage-selection.txt"), "affected\n");
  assert.equal(shard.read("coverage-test-files.txt"), "test/n0.test.ts\n");

  const covered = runStep("coverage-ratchet-required", "Diff coverage", { ...SHORT, RMD_CI_REPORT: "1" }, shards());
  assert.equal(covered.status, 0, covered.out);
  const uncovered = runStep("coverage-ratchet-required", "Diff coverage", { ...SHORT, RMD_CI_REPORT: "1", DIFF_EXIT: "1" }, shards());
  assert.equal(uncovered.status, 1, "an uncovered added line fails the pull request");
  assert.match(uncovered.out, /report=\[1\]/, "and is published on it");
  assert.match(uncovered.out, /Re-run all jobs: a second attempt runs every test/);

  const ratchet = runStep("coverage-ratchet-required", "Coverage ratchet", SHORT, shards());
  assert.equal(ratchet.status, 0, ratchet.out);
  assert.match(ratchet.read("summary.md"), /was not measured: this run holds only the tests the change reaches/);
  const record = JSON.parse(ratchet.read("refresh-short-run/record.json"));
  assert.deepEqual([record.kind, record.short_shards, record.ran], ["affected", 2, ["test/s1.test.ts", "test/s2.test.ts"]]);

  for (const name of ["Diff coverage", "Coverage ratchet"]) {
    const undecided = runStep("coverage-ratchet-required", name, { ...SHORT, REFRESH_DECISION: "full" }, shards());
    assert.equal(undecided.status, 1, name);
    assert.match(undecided.out, /::error::W1-T1/);
  }
  assert.equal(CI.jobs["coverage-ledger"]!.outputs!.refresh_previous, "${{ steps.refresh.outputs.previous }}");
  for (const [job, name] of [["coverage-ratchet", "Test with coverage"], ["coverage-ratchet-required", "Diff coverage"], ["coverage-ratchet-required", "Coverage ratchet"]]) {
    assert.equal(step(job!, name!).env!.REFRESH_KIND, "${{ needs.coverage-ledger.outputs.refresh_previous && 'refresh' || 'affected' }}", name);
  }
});

test("W1-T18396: a push to main runs every test", () => {
  for (const event of ["push", "merge_group"]) {
    const decision = runStep("coverage-ledger", "Decide whether this", { GITHUB_EVENT_NAME: event });
    assert.equal(decision.read("outputs.txt"), "decision=full\n", event);
    assert.equal(decision.read("calls.log"), "", `${event} asks nothing`);
  }
  const shard = runStep("coverage-ratchet", "Test with coverage", { ...SHORT, GITHUB_EVENT_NAME: "merge_group" });
  assert.equal(shard.read("coverage-selection.txt"), "all\n", "a decision cannot shorten a run that is no pull request");
});

// ---- the switch ------------------------------------------------------------------------------------------------

const HOUR = 60 * 60 * 1000;
const START = Date.UTC(2030, 0, 1);
const iso = (ms: number) => new Date(ms).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, "0");

/** One short pull request merged before each red spell of main; every spell fails a test that pull request skipped. */
function world(spells: number, stateDir = scratch("state")) {
  const rows: Array<Record<string, unknown>> = [];
  const notices: Escalation[] = [];
  const gh = { refs: [] as string[], created: [] as string[][], spells, createWorks: true, noticeWorks: true, merges: 0 };
  const counted: Array<[number, number]> = [];
  const numbers = () => Array.from({ length: gh.spells }, (_, i) => i + 1);
  const now = START + 48 * HOUR;
  const pass = (at = now) => runRefreshShortRunMisses({
    owner: "o", repo: "r", stateDir, clock: fixedClock(at), log: (name, extra) => { rows.push({ step: name, ...extra }); },
    mainFailures: async () => ["test/skipped.test.ts"],
    mainMerges: async (since, until) => { counted.push([since, until]); return gh.merges; },
    readZip: (args) => zipOf(JSON.stringify({ schema: 1, pr: Number(/artifacts\/(\d+)\/zip/.exec(args[1]!)![1]), head_sha: sha(Number(/artifacts\/(\d+)\/zip/.exec(args[1]!)![1])),
      run_id: 5, ran: ["test/ran.test.ts"] })),
    escalate: async (notice) => {
      if (!gh.noticeWorks) throw new Error("no issue");
      notices.push(notice);
      return "https://example.invalid/issues/1";
    },
    readJson: async (args) => {
      const path = args.find((arg) => arg.startsWith("repos/"))!;
      if (path.includes("/actions/artifacts?")) return numbers();
      if (path.includes("/pulls?")) return numbers().map((n) => ({ number: n, merged_at: iso(START + n * 4 * HOUR + HOUR), head: sha(n) }));
      if (path.includes("status=success")) return numbers().map((n) => ({ id: 1000 + n, sha: sha(1000 + n), at: iso(START + n * 4 * HOUR) }));
      if (path.includes("status=failure")) return numbers().map((n) => ({ id: 2000 + n, sha: sha(2000 + n), at: iso(START + n * 4 * HOUR + 2 * HOUR) }));
      if (path.includes("/git/matching-refs/")) return gh.refs;
      if (path.endsWith("/git/ref/heads/main")) return { sha: sha(7) };
      assert.deepEqual(args.slice(0, 4), ["api", "--method", "POST", "repos/o/r/git/refs"]);
      gh.created.push(args.slice(4));
      if (gh.createWorks) gh.refs.push(AFFECTED_TESTS_OFF_REF);
      return {};
    },
  });
  return { gh, rows, notices, counted, pass, now, stateDir, switched: () => rows.filter((row) => row.step === REFRESH_SHORT_RUN_SWITCH_STEP) };
}
/** A zip with one stored member named record.json. */
function zipOf(content: string): Buffer {
  const name = Buffer.from("record.json");
  const data = Buffer.from(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}
const WORST = SWITCH_BOUNDS[0].worst;

test("W1-T18396: repeated misses set the switch and the next decision is full", async () => {
  const w = world(WORST + 1);
  await w.pass();
  assert.deepEqual(w.gh.created, [["-f", `ref=${AFFECTED_TESTS_OFF_REF}`, "-f", `sha=${sha(7)}`]]);
  assert.deepEqual(w.switched(), [{ step: REFRESH_SHORT_RUN_SWITCH_STEP, ref: AFFECTED_TESTS_OFF_REF, spells: WORST + 1, days: 3, worst_before: WORST, merges: 0, limit: WORST,
    issue_url: "https://example.invalid/issues/1" }]);
  assert.equal(REF_CI_READS, AFFECTED_TESTS_OFF_REF, "the pass writes the ref that CI reads");
  assert.deepEqual(pullRequest(["src/feature.ts"], w.gh.refs.join(" ")).answer(),
    { decision: "full", reason: `short runs are switched off (${AFFECTED_TESTS_OFF_REF})` });
});

test("W1-T18396: one miss sets nothing and the switch is announced once", async () => {
  const w = world(1);
  assert.equal((await w.pass()).misses, 1);
  w.gh.spells = WORST;
  await w.pass();
  assert.deepEqual([w.gh.created, w.notices], [[], []], "as many red spells as main had before is no evidence");

  w.gh.spells = WORST + 1;
  w.gh.noticeWorks = false;
  await assert.rejects(w.pass(), /no issue/);
  w.gh.noticeWorks = true;
  await w.pass();
  await w.pass();
  assert.equal(w.gh.created.length, 1, "a notice that failed is sent later, on the switch that is already there");
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0]!.detail, /went red 8 times in 3 days .* is 7\./);
  assert.match(w.notices[0]!.options[1]!.detail, /gh api -X DELETE repos\/o\/r\/git\/refs\/rmd-switch\/affected-tests-off$/);

  // A person turns short runs on again: the red spells already answered for do not set the switch a second time.
  w.gh.refs = [];
  await w.pass(w.now + HOUR);
  assert.deepEqual([w.gh.refs, w.notices.length], [[], 1]);
});

test("W1-T18396: a switch that cannot be read back is an error, and the slower window counts too", async () => {
  const w = world(WORST + 1);
  w.gh.createWorks = false;
  await assert.rejects(w.pass(), /cannot be read back/);
  assert.equal(existsSync(join(w.stateDir, REFRESH_SHORT_RUN_STATE_FILE)), false, "the next pass tries again");
  const now = START + 7 * 24 * HOUR;
  const daily = (count: number) => Array.from({ length: count }, (_, i) => now - i * 15 * HOUR);
  const { days, worst } = SWITCH_BOUNDS[1];
  assert.equal(await exceededSwitchBound(daily(worst), now, async () => 0), undefined);
  assert.deepEqual(await exceededSwitchBound(daily(worst + 1), now, async () => 0), { days, worst, count: worst + 1, merges: 0, limit: worst });
});

test("the short-run switch allows more red spells in a window that took more merges", () => {
  const [fast, slow] = SWITCH_BOUNDS;
  assert.deepEqual([0, 1, fast.merges].map((merges) => switchLimit(fast, merges)), [7, 7, 7], "a quiet window keeps the old bound");
  assert.equal(switchLimit(fast, 1075), 16, "the three days before the switch of 2026-12-28");
  assert.deepEqual([slow.merges, 2 * slow.merges].map((merges) => switchLimit(slow, merges)), [10, 20]);
});

test("a busy window keeps short runs on until main is red more often than its merges allow", async () => {
  const w = world(WORST + 1);
  w.gh.merges = 2 * SWITCH_BOUNDS[0].merges;
  await w.pass();
  assert.deepEqual([w.gh.created, w.notices, w.switched()], [[], [], []], "twice the merges allow twice the red spells");

  const now = START + 7 * 24 * HOUR;
  const hourly = (count: number) => Array.from({ length: count }, (_, i) => now - i * HOUR);
  const busy = async (since: number) => 2 * SWITCH_BOUNDS.find((bound) => bound.days * 24 * HOUR === now - since)!.merges;
  assert.equal(await exceededSwitchBound(hourly(2 * WORST), now, busy), undefined);
  assert.deepEqual(await exceededSwitchBound(hourly(2 * WORST + 1), now, busy),
    { days: 3, worst: WORST, count: 2 * WORST + 1, merges: 2 * SWITCH_BOUNDS[0].merges, limit: 2 * WORST });
});

test("merges from before the last switch buy no red spell after it", async () => {
  const w = world(WORST + 1);
  await w.pass();
  assert.deepEqual(w.counted, [[w.now - 3 * 24 * HOUR, w.now]], "the first switch counts the whole window");
  const now = START + 7 * 24 * HOUR;
  const switchedAt = now - 10 * HOUR;
  const asked: number[] = [];
  const spells = Array.from({ length: WORST + 1 }, (_, i) => now - i * HOUR);
  const found = await exceededSwitchBound([...spells, switchedAt], now, async (since) => { asked.push(since); return 0; }, switchedAt);
  assert.deepEqual([asked, found?.count], [[switchedAt], WORST + 1], "neither the merges nor the spell of the last switch count again");
});

test("main's merges are counted between two times from the checkout's own origin/main", async (t) => {
  const repo = gitRepo({ scope: t, kind: "main-merges", seedCommit: false });
  const file = join(scratch("commit"), "commit");
  const tree = repo.git("write-tree");
  let tip = "";
  for (const hour of [1, 2, 3, 4]) {
    const who = `a <a@example.invalid> ${(START + hour * HOUR) / 1000} +0000`;
    writeFileSync(file, `tree ${tree}\n${tip && `parent ${tip}\n`}author ${who}\ncommitter ${who}\n\nmerge ${hour}\n`);
    tip = repo.git("hash-object", "-t", "commit", "-w", file);
  }
  await assert.rejects(countMainMerges(repo.dir, START, START + 5 * HOUR), "a checkout without origin/main has no count, and that is not zero");
  repo.git("update-ref", "refs/remotes/origin/main", tip);
  assert.equal(await countMainMerges(repo.dir, START, START + 5 * HOUR), 4);
  assert.equal(await countMainMerges(repo.dir, START + 2 * HOUR, START + 3 * HOUR), 2);
});

test("W1-T18396: the garden pass the daemon runs files the notice as an issue", async (t) => {
  const stateDir = scratch("garden");
  const checkout = gitRepo({ scope: t, kind: "garden-checkout" });
  checkout.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const now = START + 48 * HOUR;
  const spells = Object.fromEntries(Array.from({ length: WORST + 1 }, (_, i) => [String(i), now - (i + 1) * HOUR]));
  writeFileSync(join(stateDir, REFRESH_SHORT_RUN_STATE_FILE), JSON.stringify({ spells }));
  const rows: Array<Record<string, unknown>> = [];
  const issues: string[] = [];
  await selectorShadowGardenPass({ stateDir, repoRoot: checkout.dir, clock: fixedClock(now), openWorkspace: () => { throw new Error("unused"); },
    log: (step, extra) => { rows.push({ step, ...extra }); } }, "o", "r", () => "W1-T1", {
    readText: async () => "",
    readJson: async (args) => (args[1]!.includes("/git/matching-refs/") ? [AFFECTED_TESTS_OFF_REF] : []),
    issues: { create: (title) => { issues.push(title); return "https://github.com/o/r/issues/4"; } },
  })();
  assert.equal(rows.find((row) => row.step === REFRESH_SHORT_RUN_SWITCH_STEP)?.issue_url, "https://github.com/o/r/issues/4", JSON.stringify(rows));
  assert.equal(issues.length, 1);
  assert.match(issues[0]!, /pull requests run every test again/);
});

test("W1-T18396: a short shard of either kind is counted in the record", () => {
  assert.equal(buildRecord(join(shards(), "coverage-shards"), { REFRESH_KIND: "affected" }).short_shards, 2);
});
