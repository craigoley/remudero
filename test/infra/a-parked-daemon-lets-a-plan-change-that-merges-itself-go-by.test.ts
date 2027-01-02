// W1-T18398 — A PLAN CHANGE THAT MERGES ITSELF IS NOT WORK. One plan can hold the tasks of several repositories. Its daemon was
// woken for each pull request that added another repository's task, although GitHub had merged it before the daemon was up.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SINCE = "2026-12-23T09:00:00.000Z";
const START = Date.parse(SINCE) / 1000;
const HEAD = "d".repeat(40);
const iso = (elapsed: number): string => new Date((START + elapsed) * 1000).toISOString().replace(".000Z", "Z");
const pull = (created: number, number = 7) => ({ number, created_at: iso(created), head: { sha: HEAD } });
const task = (id: string, repo: string, extra = ""): string => `- id: ${id}\n  title: "One"\n  repo: ${repo}\n  design: |\n    repo: fake/plans is only prose here\n${extra}`;

function parked(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}plan-change-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const github = ghShim([{ when: "/pulls?", stdoutEnv: "FIXTURE_BOARD" }, { when: "/files?", stdoutEnv: "FIXTURE_FILES" }, { when: "/check-runs?", stdoutEnv: "FIXTURE_CHECKS" },
    { when: "/status?", stdoutEnv: "FIXTURE_STATUS" },
    { when: "/actions/runs?", stdout: '{"workflow_runs":[]}' }, { when: "/alerts?", stdout: "[]" }]);
  t.after(() => rmSync(github.dir, { recursive: true, force: true }));
  const origin = gitRepo();
  t.after(() => rmSync(origin.dir, { recursive: true, force: true }));
  const state = join(root, "state"), stubs = join(root, "stubs"), marker = join(state, "idle-starved.marker");
  for (const dir of [state, stubs]) mkdirSync(dir);
  const land = (files: Record<string, string | null>): void => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(origin.dir, path)), { recursive: true });
      if (text === null) rmSync(join(origin.dir, path)); else writeFileSync(join(origin.dir, path), text);
    }
    origin.git("add", "-A");
    origin.git("commit", "-qm", "land");
  };
  land({ "plan/tasks.d/A.yaml": task("A", "core"), "plan/policy.yaml": "a: 1\n" });
  const engine = gitRepo();
  t.after(() => rmSync(engine.dir, { recursive: true, force: true }));
  engine.git("remote", "add", "origin", "https://github.com/fake/core.git");
  mkdirSync(join(engine.dir, "bin"), { recursive: true });
  writeFileSync(join(engine.dir, "bin", "rmd"), '#!/bin/sh\n[ "$1" = gh ] && [ "$2" = with-credential ] || exit 2\nshift 2\nwhile [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done\n[ "$#" -gt 0 ] || exit 2\nshift\nexec "$@"\n', { mode: 0o755 });
  const clone = gitRepo({ cloneFrom: origin.dir });
  t.after(() => rmSync(clone.dir, { recursive: true, force: true }));
  const base = clone.git("rev-parse", "HEAD"), tracked = clone.git("rev-parse", "origin/main");
  writeFileSync(join(state, "ledger.ndjson"), "");
  writeFileSync(marker, SINCE);
  writeFileSync(join(stubs, "date"), '#!/bin/sh\ncase "$*" in +%s) printf "%s\\n" "$FIXTURE_NOW";; *) exit 2;; esac\n', { mode: 0o755 });
  return {
    clone, engine, tracked, lookAt: join(state, "idle-starved.look-at"), land,
    look: (elapsed: number, o: { mode?: string; board?: unknown; files?: unknown; checks?: unknown; status?: unknown } = {}): number | null => {
      const run = spawnSync("bash", [join(REPO_ROOT, "deploy", "idle-starved-probe.sh"), "fake/plans", clone.dir, base, state, SINCE, marker, engine.dir, o.mode ?? "full"], {
        encoding: "utf8", timeout: 20_000,
        env: { ...process.env, GH_APP_ID: "", GH_TOKEN: "fixture", PATH: `${stubs}:${github.dir}:${process.env.PATH ?? ""}`, FIXTURE_NOW: String(START + elapsed),
          FIXTURE_BOARD: JSON.stringify(o.board ?? []), FIXTURE_FILES: JSON.stringify(o.files ?? [{ filename: "plan/tasks.d/B.yaml" }]),
          FIXTURE_CHECKS: JSON.stringify(o.checks ?? { check_runs: [{ conclusion: null }, { conclusion: "success" }] }),
          FIXTURE_STATUS: JSON.stringify(o.status ?? { state: "pending", statuses: [] }) },
      });
      assert.equal(run.signal, null, run.stderr);
      return run.status;
    },
  };
}

test("W1-T18398: a parked daemon lets a young plan-only pull request go by, and looks again when it is five minutes old", (t) => {
  const p = parked(t);
  for (const mode of ["pr-board", "full"]) assert.equal(p.look(660, { mode, board: [pull(600), pull(630, 8)] }), 0, mode);
  assert.equal(readFileSync(p.lookAt, "utf8"), `${START + 900}\n`, "the look is booked for the older one");
  assert.equal(p.look(899, { mode: "local" }), 0);
  assert.equal(p.look(900, { mode: "local" }), 20, "the local look asks for a full one");
  assert.equal(existsSync(p.lookAt), false, "a booked look happens once");
  assert.equal(p.look(900, { board: [pull(600)] }), 10, "it did not merge itself, so it is work");
});

test("W1-T18398: any other pull request wakes the daemon at once", (t) => {
  const p = parked(t);
  const young = [pull(600)];
  const cases: Array<[string, Parameters<typeof p.look>[1]]> = [
    ["a file outside plan", { board: young, files: [{ filename: "plan/tasks.d/B.yaml" }, { filename: "scripts/x.rb" }] }],
    ["a file moved into plan", { board: young, files: [{ filename: "plan/x.yaml", previous_filename: "x.yaml" }] }],
    ["no files listed", { board: young, files: [] }],
    ["a failed check", { board: young, checks: { check_runs: [{ conclusion: "failure" }] } }],
    ["a check that ran out of time", { board: young, checks: { check_runs: [{ conclusion: "timed_out" }] } }],
    ["more checks than it reads", { board: young, checks: { check_runs: Array.from({ length: 100 }, () => ({ conclusion: "success" })) } }],
    ["a review that said no", { board: young, status: { state: "failure" } }],
    ["a status it cannot read", { board: young, status: { message: "no" } }],
    ["checks it cannot read", { board: young, checks: { message: "no" } }],
    ["an older one beside a young one", { board: [pull(600), pull(100, 8)] }],
    ["no creation time", { board: [{ number: 7 }] }],
    ["more than it reads", { board: Array.from({ length: 10 }, (_, i) => pull(600, i + 1)) }],
  ];
  for (const [name, answer] of cases) assert.equal(p.look(660, { mode: "pr-board", ...answer }), 10, name);
  assert.equal(p.look(660, { board: { message: "no" } }), 2, "an unreadable board stays uncertain");
});

test("W1-T18398: main gaining only another repository's tasks is no wake", (t) => {
  const p = parked(t);
  p.land({ "plan/tasks.d/B.yaml": task("B", "core # why"), "plan/tasks.d/C.yaml": `${task("C", '"fake/core"')}${task("D", "site")}` });
  assert.equal(p.look(60), 0);
  p.land({ "plan/tasks.d/A.yaml": null });
  assert.equal(p.look(120), 0, "a withdrawn one too");
  assert.equal(p.clone.git("rev-parse", "origin/main"), p.tracked, "the look leaves the checkout's own refs alone");
  assert.equal(p.look(7_199), 0);
  assert.equal(p.look(7_200), 10, "it can free a task here, so it waits two hours at most");
});

test("W1-T18398: any other change to main wakes the daemon at once", (t) => {
  const cases: Array<[string, Record<string, string | null>]> = [
    ["its own task", { "plan/tasks.d/B.yaml": task("B", "plans") }],
    ["its own task, by full name", { "plan/tasks.d/B.yaml": task("B", "fake/plans") }],
    ["a task moved here", { "plan/tasks.d/A.yaml": task("A", "plans") }],
    ["its own task beside another's", { "plan/tasks.d/B.yaml": `${task("B", "core")}${task("C", "plans")}` }],
    ["no repository named", { "plan/tasks.d/B.yaml": "- id: B\n  title: x\n" }],
    ["a second record written another way", { "plan/tasks.d/B.yaml": `${task("B", "core")}- title: x\n  id: C\n` }],
    ["no record at all", { "plan/tasks.d/B.yaml": "tasks:\n  - id: B\n" }],
    ["a policy", { "plan/policy.yaml": "a: 2\n" }],
    ["code beside a task", { "plan/tasks.d/B.yaml": task("B", "core"), "src/x.ts": "1\n" }],
  ];
  for (const [name, files] of cases) {
    const p = parked(t);
    p.land(files);
    assert.equal(p.look(60), 10, name);
  }
});

const NOTE = "plan/feedback/incident-1a2b.yaml", FINDING = `plan/review-findings/pr-12/${HEAD}.md`;

test("W1-T18893: main gaining only notes and review findings, which the home repository's daemon works on, is no wake", (t) => {
  const p = parked(t);
  p.land({ [NOTE]: "id: incident-1a2b\n" });
  assert.equal(p.look(60), 0, "a note alone");
  p.land({ [FINDING]: "finding\n", "plan/tasks.d/B.yaml": task("B", "core") });
  assert.equal(p.look(120), 0, "beside a finding and another repository's task");
  assert.equal(p.look(7_199), 0);
  assert.equal(p.look(7_200), 10, "two hours at most, as for another repository's task");
});

test("W1-T18893: a note beside this daemon's own work, or one whose reader is in doubt, wakes the daemon at once", (t) => {
  const cases: Array<[string, Record<string, string | null>, string?]> = [
    ["its own task beside a note", { [NOTE]: "id: x\n", "plan/tasks.d/B.yaml": task("B", "plans") }],
    ["code beside a note", { [NOTE]: "id: x\n", "src/x.ts": "1\n" }],
    ["a file of another kind in the notes folder", { "plan/feedback/attachments/a/b.png": "1\n" }],
    ["a file of another kind among the findings", { "plan/review-findings/README.md": "1\n" }],
    ["the home repository's own daemon", { [NOTE]: "id: x\n" }, "git@github.com:Fake/Plans.git"],
    ["a home repository it cannot name", { [NOTE]: "id: x\n" }, "/somewhere/else"],
  ];
  for (const [name, files, home] of cases) {
    const p = parked(t);
    if (home !== undefined) p.engine.git("remote", "set-url", "origin", home);
    p.land(files);
    assert.equal(p.look(60), 10, name);
  }
});
