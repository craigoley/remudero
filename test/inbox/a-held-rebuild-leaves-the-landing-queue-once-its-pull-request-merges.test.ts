import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landTaskFilesAsync, rebuiltPrOfTaskFileText, stagedTaskFiles } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T17803: wreckterra #109 carried a rebuild of #102 for hours after #102 merged. The review refused the record, the
// landing leaves the review out of its checks, and so nothing ever dropped the file or closed the pull request.

const SOURCE = "https://github.com/example/landing/pull/102";
const LANDING = "https://github.com/example/landing/pull/109";
let minted = 0;

/** A record as heldTaskFiles writes it: a rebuild replaces the pull request, a follow-up carries what it left out. */
function heldRecord(id: string, kind: "REBUILD" | "FOLLOW-UP"): string {
  return [`- id: ${id}`, "  title: Pin the tour cities", "  status: queued", "  needs_input:", "    question: may it merge?",
    `    source_pr: ${SOURCE}`, "  rationale: |", `    ${kind} of W1-T900803, filed by the sweep from ${SOURCE}.`, ""].join("\n");
}

function landing(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "held-rebuild-merged");
  const { origin, clone } = originWithClone(join(dir, "checkout"), { scope: t, seed: { "plan/tasks.d/.gitkeep": "" } });
  const repo = { owner: "example", repo: "landing" };
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const closed: string[] = [];
  let branch = "";
  let sourceState = (): string => "OPEN";
  const gh = (args: string[]): string => {
    const [noun, verb] = args;
    if (noun === "pr" && verb === "list") {
      return branch === "" || closed.length > 0 ? "[]" : JSON.stringify([{ url: LANDING, headRefOid: origin.git("rev-parse", `refs/heads/${branch}`),
        mergeable: "MERGEABLE", createdAt: "2026-12-22T00:34:14Z", statusCheckRollup: [
          { name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-22T00:34:20Z" },
          { context: "remudero-review", state: "FAILURE", startedAt: "2026-12-22T00:35:58Z" }] }]);
    }
    if (noun === "pr" && verb === "create") {
      branch = args[args.indexOf("--head") + 1]!;
      return LANDING;
    }
    if (noun === "pr" && verb === "view" && args[2] === SOURCE) return JSON.stringify({ state: sourceState() });
    if (noun === "pr" && verb === "close") {
      closed.push(args[2]!);
      return "";
    }
    if (noun === "api" && args[1]?.includes("/actions/runs?")) return JSON.stringify({ total_count: 0, workflow_runs: [] });
    return "{}";
  };
  return {
    dir, origin, rows, closed, head: () => origin.git("rev-parse", `refs/heads/${branch}`),
    source: (read: () => string) => { sourceState = read; },
    land: (files: Array<{ relPath: string; content: string }> = []) => withLiveWritesAllowed(() => landTaskFilesAsync(clone.dir,
      files.map((f) => ({ ...f, claim: `${f.relPath} is filed`, proof: `grep: Pin the tour cities in ${f.relPath}`, newFile: true as const })), {
        stateRoot: dir, gh, ghAsync: async (args) => gh(args), targetRepository: repo, sourceRepository: repo,
        planPrPreflight: () => ({ ok: true, failures: [], unreadable: [] }),
        log: (step, fields) => rows.push({ step, ...fields }),
      })),
  };
}

const held = (kind: "REBUILD" | "FOLLOW-UP") => {
  const id = `W1-T9008${String(++minted).padStart(2, "0")}`;
  return { relPath: `plan/tasks.d/${id}-pin.yaml`, content: heldRecord(id, kind) };
};

test("W1-T17803 criterion 1: a queued rebuild is set aside with its reason once the pull request it rebuilds has merged", async (t) => {
  const f = landing(t);
  const rebuild = held("REBUILD");
  assert.equal((await f.land([rebuild])).pushed, true);
  await f.land();
  assert.deepEqual(stagedTaskFiles(f.dir).map((s) => s.relPath), [rebuild.relPath], "an open pull request keeps its rebuild queued");
  assert.deepEqual(f.closed, []);

  f.source(() => "MERGED");
  const passed = await f.land();
  assert.deepEqual(passed.setAside.map((s) => s.path), [rebuild.relPath]);
  assert.deepEqual(stagedTaskFiles(f.dir), []);
  assert.deepEqual(f.closed, [LANDING], "the landing pull request that carried only that file is closed");
  const row = f.rows.find(({ step }) => step === "task_files_landing.set_aside");
  assert.equal(row?.path, rebuild.relPath);
  assert.equal(row?.reason, `the pull request it rebuilds, ${SOURCE}, has merged, so nothing is left to rebuild`);
  assert.ok(existsSync(join(f.dir, "state", "task-files-landing-refused", rebuild.relPath)), "the record is kept beside its reason");
});

test("W1-T17803 criterion 2: an open landing pull request is rebuilt without the answered file and keeps the others", async (t) => {
  const f = landing(t);
  const rebuild = held("REBUILD"), followUp = held("FOLLOW-UP");
  await f.land([rebuild, followUp]);
  const before = f.head();
  f.source(() => "MERGED");
  const passed = await f.land();
  assert.deepEqual(passed.setAside.map((s) => s.path), [rebuild.relPath]);
  assert.notEqual(f.head(), before);
  assert.deepEqual(f.closed, []);
  assert.deepEqual(f.origin.git("diff", "--name-only", "main", f.head()).split("\n"), [followUp.relPath],
    "a held follow-up carries criteria the merged pull request left out, so its merge does not answer it");
  assert.deepEqual(stagedTaskFiles(f.dir).map((s) => s.relPath), [followUp.relPath]);
});

test("W1-T17803 criterion 3: a rebuild whose pull request closed unmerged or cannot be read stays queued", async (t) => {
  const f = landing(t);
  const rebuild = held("REBUILD");
  await f.land([rebuild]);
  const head = f.head();
  f.source(() => "CLOSED");
  await f.land();
  f.source(() => { throw new Error("HTTP 502"); });
  await f.land();
  await f.land();
  assert.deepEqual(stagedTaskFiles(f.dir).map((s) => s.relPath), [rebuild.relPath]);
  assert.equal(f.head(), head);
  assert.deepEqual(f.closed, []);
  const unread = f.rows.filter(({ step, reason }) => step === "task_files_landing.waiting" && String(reason).includes("cannot be read"));
  assert.deepEqual(unread.map((r) => [r.files, r.reason]), [[[rebuild.relPath], `the pull request it rebuilds, ${SOURCE}, cannot be read: HTTP 502`]],
    "one row for the change, not one a pass");
});

test("W1-T17803: only a held rebuild names a pull request to rebuild", () => {
  assert.equal(rebuiltPrOfTaskFileText(heldRecord("W1-T900899", "REBUILD")), SOURCE);
  assert.equal(rebuiltPrOfTaskFileText(heldRecord("W1-T900899", "FOLLOW-UP")), undefined);
  assert.equal(rebuiltPrOfTaskFileText("- id: W1-T1\n  rationale: a plain task\n"), undefined);
  assert.equal(rebuiltPrOfTaskFileText("- id: W1-T1\n  rationale: REBUILD of W1-T2 with no question\n"), undefined);
  assert.equal(rebuiltPrOfTaskFileText("rationale: REBUILD of a file that holds no list\n"), undefined);
});
