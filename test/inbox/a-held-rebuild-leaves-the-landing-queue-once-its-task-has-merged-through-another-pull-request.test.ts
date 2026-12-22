import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { landTaskFilesAsync, rebuiltTaskOfTaskFileText, refusalNotedInTaskFileText, stagedTaskFiles } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T17875: wreckterra #109 carried a rebuild of WRECK-T22 from closed #112, and a note of the refusal that stopped it.
// The work had merged through #118, so the review refused both files, and no other branch could withdraw the record.

const SOURCE = "https://github.com/example/landing/pull/112";
const LANDING = "https://github.com/example/landing/pull/109";
const HOUR = 3_600_000;
const before = new Date(Date.now() - HOUR).toISOString();
const after = new Date(Date.now() + HOUR).toISOString();
const TASK = "WRECK-T900822";
const TASK_PATH = `plan/tasks.d/${TASK}-favourites.yaml`;
const TASK_TEXT = `- id: ${TASK}\n  title: Keep favourites\n  status: queued\n`;

const rebuildText = (id: string, of: string, askedAt: string | undefined): string => [
  `- id: ${id}`, "  title: Keep favourites (held rebuild)", "  status: queued", "  rationale: |",
  `    REBUILD of ${of}, filed by the sweep from ${SOURCE}.`, "  needs_input:", "    question: may it merge?",
  `    source_pr: ${SOURCE}`, ...(askedAt === undefined ? [] : [`    asked_at: ${askedAt}`]), ""].join("\n");
const note = (at: string, id = TASK): string => `  # refusal-amendment (${id}, run stall-112@7ac83c4f, ${at}): the worker refused criterion 3\n`;

let minted = 0;
const rebuild = (askedAt: string | undefined, of = TASK) => {
  const id = `W1-T9087${String(++minted).padStart(2, "0")}`;
  return { relPath: `plan/tasks.d/${id}-favourites.yaml`, content: rebuildText(id, of, askedAt), newFile: true as const };
};

function landing(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "held-rebuild-task-merged");
  const { origin, clone } = originWithClone(join(dir, "checkout"), { scope: t, seed: { [TASK_PATH]: TASK_TEXT } });
  const repo = { owner: "example", repo: "landing" };
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const closed: string[] = [];
  let branch = "";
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
    if (noun === "pr" && verb === "view" && args[2] === SOURCE) return JSON.stringify({ state: "CLOSED" });
    if (noun === "pr" && verb === "close") {
      closed.push(args[2]!);
      return "";
    }
    if (noun === "api" && args[1]?.includes("/actions/runs?")) return JSON.stringify({ total_count: 0, workflow_runs: [] });
    return "{}";
  };
  return {
    dir, origin, rows, closed, head: () => origin.git("rev-parse", `refs/heads/${branch}`),
    staged: () => stagedTaskFiles(dir).map((s) => s.relPath).sort(),
    merge: (path: string, trailer: string): string => {
      const seq = String(++minted);
      mkdirSync(dirname(join(clone.dir, path)), { recursive: true });
      writeFileSync(join(clone.dir, path), `${seq}\n`);
      clone.git("add", "-A");
      clone.git("commit", "--quiet", "-m", `feat: change ${seq}\n\n${trailer}`);
      clone.git("push", "--quiet", "origin", "main");
      return clone.git("rev-parse", "HEAD").trim();
    },
    land: (files: Array<{ relPath: string; content: string; newFile?: true }> = []) => withLiveWritesAllowed(() => landTaskFilesAsync(clone.dir,
      files.map((f) => ({ ...f, claim: `${f.relPath} is filed`, proof: `grep: favourites in ${f.relPath}` })), {
        stateRoot: dir, gh, ghAsync: async (args) => gh(args), targetRepository: repo, sourceRepository: repo,
        planPrPreflight: () => ({ ok: true, failures: [], unreadable: [] }),
        log: (step, fields) => rows.push({ step, ...fields }),
      })),
  };
}

test("W1-T17875 criterion 1: a queued rebuild is set aside once its task has merged through another pull request", async (t) => {
  const f = landing(t);
  const held = rebuild(before);
  await f.land([held]);
  await f.land();
  assert.deepEqual(f.staged(), [held.relPath], "nothing built the task yet, so its rebuild waits");
  const sha = f.merge("src/start.ts", `Remudero-Task: ${TASK}`);
  const passed = await f.land();
  assert.deepEqual(passed.setAside.map((s) => s.path), [held.relPath]);
  assert.deepEqual(f.staged(), []);
  assert.deepEqual(f.closed, [LANDING], "the landing pull request that carried only that file is closed");
  assert.equal(f.rows.find(({ step }) => step === "task_files_landing.set_aside")?.reason,
    `${TASK} has merged since this file was written (${sha}), so nothing is left to ask`);
});

test("W1-T17875 criterion 2: a note of a refusal leaves with the rebuild once its task has merged", async (t) => {
  const f = landing(t);
  const held = rebuild(before), noted = { relPath: TASK_PATH, content: TASK_TEXT + note(before) };
  await f.land([held, noted]);
  assert.deepEqual(f.staged(), [held.relPath, TASK_PATH].sort());
  f.merge("src/start.ts", `Remudero-Task: ${TASK}`);
  const passed = await f.land();
  assert.deepEqual(passed.setAside.map((s) => s.path).sort(), [held.relPath, TASK_PATH].sort());
  assert.deepEqual(f.closed, [LANDING], "with both files gone the landing pull request has nothing left to carry");
});

test("W1-T17875 criterion 3: a merge that does not build the task after the file was written answers nothing", async (t) => {
  const f = landing(t);
  const early = rebuild(after), undated = rebuild(undefined), filing = rebuild(before, `the plan filing ${SOURCE}`), held = rebuild(before);
  f.merge("src/start.ts", `Remudero-Task: ${TASK}`); // before `early` was asked; `held` waits on another task below
  const other = { ...held, content: held.content.replaceAll(TASK, "WRECK-T900823") };
  await f.land([early, undated, filing, other]);
  const head = f.head();
  f.merge("plan/notes.md", "Remudero-Task: WRECK-T900823"); // plan only: it filed something and built nothing
  f.merge("src/more.ts", "Remudero-Task: WRECK-T9008231"); // a longer id
  f.merge("src/again.ts", "Mentions Remudero-Task: WRECK-T900823 in passing");
  await f.land();
  assert.deepEqual(f.staged(), [early, undated, filing, other].map((r) => r.relPath).sort());
  assert.equal(f.head(), head);
  assert.deepEqual(f.closed, []);
});

test("W1-T17875: a rebuild names its task and when it was asked", () => {
  const sinceMs = Date.parse(before);
  assert.deepEqual(rebuiltTaskOfTaskFileText(rebuildText("W1-T1", TASK, before)), { taskId: TASK, sinceMs });
  assert.deepEqual(rebuiltTaskOfTaskFileText(rebuildText("W1-T1", TASK, `"${before}"`)), { taskId: TASK, sinceMs });
  assert.equal(rebuiltTaskOfTaskFileText(rebuildText("W1-T1", TASK, undefined)), undefined);
  assert.equal(rebuiltTaskOfTaskFileText(rebuildText("W1-T1", TASK, "soon")), undefined);
  assert.equal(rebuiltTaskOfTaskFileText(rebuildText("W1-T1", `the plan filing ${SOURCE}`, before)), undefined);
  assert.equal(rebuiltTaskOfTaskFileText(rebuildText("W1-T1", "[a-z].*", before)), undefined);
  assert.equal(rebuiltTaskOfTaskFileText(rebuildText("W1-T1", TASK, before).replace("REBUILD of", "FOLLOW-UP of")), undefined);
});

test("W1-T17875: only an edit that adds notes of one task's refusal, and nothing else, is read as one", () => {
  const read = (text: string, base = TASK_TEXT) => refusalNotedInTaskFileText(text, base);
  assert.deepEqual(read(TASK_TEXT + note(before)), { taskId: TASK, sinceMs: Date.parse(before) });
  assert.deepEqual(read(TASK_TEXT + note(after) + note(before)), { taskId: TASK, sinceMs: Date.parse(after) }, "the newest note counts");
  assert.deepEqual(read(TASK_TEXT + note(before) + note(after), TASK_TEXT + note(before)), { taskId: TASK, sinceMs: Date.parse(after) });
  assert.equal(read(TASK_TEXT), undefined);
  assert.equal(read(TASK_TEXT + note(before) + "  # more\n", TASK_TEXT + note(before)), undefined, "the note was already on main");
  assert.equal(read(TASK_TEXT + note(before) + note(before, "WRECK-T900899")), undefined);
  assert.equal(read(TASK_TEXT.replace("queued", "blocked") + note(before)), undefined, "the edit changes the record too");
});
