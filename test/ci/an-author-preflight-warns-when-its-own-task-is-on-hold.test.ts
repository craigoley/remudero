// W1-T17941: #23219 and #23224 were opened with their own task on hold; their authors learned of it an hour later.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";

type Reading = { outcome: string; reason?: string };
// @ts-ignore the executable .mjs module has no declaration file.
const author = (await import("#scripts/preflight-author.mjs")) as { main: (argv: string[], deps: Record<string, unknown>) => number };
// @ts-ignore the executable .mjs module has no declaration file.
const hold = (await import("#scripts/lib/author-task-hold.mjs")) as {
  readTaskHoldInChild: (taskId: string, headRef: string | undefined, deps?: Record<string, unknown>) => Reading;
  authorTaskHoldLine: (taskId: string, reading: Reading) => string | undefined;
};
const TASK = "W1-T1";

/** One dry run over a real, tiny repository whose head commit names the task; answers its status and warnings. */
function dryRun(t: TestContext, reading: Reading | undefined) {
  const repo = gitRepo({ kind: "author-task-hold", seedCommit: false });
  t.after(() => repo.cleanup());
  const write = (path: string, text: string) => { mkdirSync(dirname(join(repo.dir, path)), { recursive: true }); writeFileSync(join(repo.dir, path), text); repo.git("add", "."); };
  write(".nvmrc", `${process.versions.node}\n`);
  write(".gitignore", "coverage\n");
  write("plan/tasks.yaml", `- id: ${TASK}\n  repo: remudero\n  title: fixture\n  type: implement\n  files: [src/leaf.ts]\n`);
  write("src/leaf.ts", "export const leaf = 1;\n");
  write("test/leaf.test.ts", "// never executed\n");
  repo.git("commit", "-m", "test: baseline");
  repo.addRemote("origin", repo.dir);
  repo.git("checkout", "-b", `run-${TASK}-1796708799366`);
  write("src/leaf.ts", "export const leaf = 2;\n");
  repo.git("commit", "-m", `fix: change the leaf\n\nRemudero-Task: ${TASK}`);
  const warned: string[] = [], asked: string[] = [];
  const mocks = [t.mock.method(console, "warn", (line: string) => { warned.push(line); }), t.mock.method(console, "log", () => {}), t.mock.method(console, "error", () => {})];
  const status = author.main(["--dry-run"], { root: repo.dir, select: () => ({ suites: ["test/leaf.test.ts"], fullRun: false }),
    readTaskHold: reading && ((id: string) => { asked.push(id); return reading; }) });
  for (const mock of mocks) mock.mock.restore();
  return { status, warned: warned.filter((line) => line.startsWith("task hold:")), asked };
}

test("W1-T17941: the author preflight warns that its own task is on hold", (t) => {
  const clear = dryRun(t, { outcome: "clear" });
  const held = dryRun(t, { outcome: "held" });
  assert.deepEqual(held.asked, [TASK]);
  assert.equal(held.warned.length, 1);
  assert.match(held.warned[0]!, /^task hold: WARNING W1-T1 is on hold \(dispatch_hold: true\)/);
  assert.deepEqual(clear.warned, []);
  assert.equal(held.status, clear.status, "the warning changes no verdict");
  const unread = dryRun(t, { outcome: "unread", reason: "ops-unreadable" });
  assert.deepEqual(unread.warned, ["task hold: W1-T1's hold could not be read (ops-unreadable)"]);
  assert.equal(unread.status, clear.status);
});

test("W1-T17941: a hold reader that answers nothing prints as unread", () => {
  const read = (result: object) => hold.readTaskHoldInChild(TASK, "run-W1-T1-1", { spawn: () => result });
  assert.deepEqual(read({ stdout: 'noise\n{"outcome":"held","taskId":"W1-T1"}\n' }), { outcome: "held", taskId: TASK });
  assert.deepEqual(read({ stdout: "", status: 1 }), { outcome: "unread", reason: "the hold reader exited 1" });
  assert.deepEqual(read({ stdout: "", error: new Error("spawnSync ETIMEDOUT") }), { outcome: "unread", reason: "spawnSync ETIMEDOUT" });
});

test("W1-T17941: the hold reader's real child answers one reading", () => {
  // `PR-1` names no filed task, so the shared reader answers without a plan or catalog read; with no state dir it is unread.
  assert.match(hold.readTaskHoldInChild("PR-1", undefined).outcome, /^(clear|unread)$/);
});
