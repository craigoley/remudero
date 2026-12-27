import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";

import { prepareEvidenceRecordContext } from "#src/lib/evidence-coverage-record-context.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const RECORD = "plan/feedback/evidence-coverage-served-model.yaml";
/** Non-ASCII, so a read that counts characters where git counts bytes shifts every record after it. */
const RECORD_TEXT = stringify({ id: "evidence-coverage-served-model", status: "accepted", raw: "Coverage: 49/61 — naïve ✓" });

/** GitHub with one merged pull request per task, so every task that names the record is closed and the next one is asked. */
function mergedPullRequests(args: string[]): string {
  const url = decodeURIComponent(args[1]!);
  const searched = /W1-T(\d+)/.exec(url);
  if (searched) return JSON.stringify({ incomplete_results: false, total_count: 1, items: [{ number: Number(searched[1]) }] });
  const number = Number(/pulls\/(\d+)$/.exec(url)![1]);
  return JSON.stringify({ number, state: "closed", merged_at: "2026-12-27T00:00:00Z", body: `Remudero-Task: W1-T${number}`,
    base: { repo: { full_name: "o/r" } }, head: { ref: `run-W1-T${number}-1` } });
}

/** `naming` tasks, counted from the last one back, name the coverage record. */
function planned(scope: TestContext, records: number, naming = 1, gh: (args: string[]) => string = () => { throw new Error("no search answer in this fixture"); }) {
  const origin = gitRepo({ bare: true, scope });
  const source = gitRepo({ scope });
  const root = source.dir;
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  for (let n = 1; n <= records; n++) {
    writeFileSync(join(root, "plan", "tasks.d", `W1-T${n}-a.yaml`), stringify([{ id: `W1-T${n}`, title: `é record ${n}`, status: "queued", repo: "remudero",
      depends_on: [], type: "implement", risk: "low", acceptance: [{ claim: n > records - naming ? "see evidence-coverage-served-model" : "it works", proof: "unit test: x" }] }]));
  }
  writeFileSync(join(root, RECORD), RECORD_TEXT);
  source.git("add", "plan");
  source.git("commit", "-qm", "chore: seed the plan");
  source.addRemote("origin", origin.dir);
  source.git("push", "-q", "origin", "main");
  let calls = 0;
  const context = prepareEvidenceRecordContext(root, {
    gh,
    git: (args, input, opts) => {
      calls++;
      if (args[0] === "config") return "https://github.com/o/r.git\n"; // The fixture's own origin is a folder.
      return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: opts?.maxBuffer ?? 1 << 26 });
    },
  });
  return { root, context, calls: () => calls };
}

test("an evidence pass starts the same number of git reads however many tasks the plan holds", (t) => {
  // The whole pass, as the filer runs it: the plan is read, then the record's closure asks about each task that names it.
  const passOver = (records: number): number => {
    const { context, calls } = planned(t, records, records, mergedPullRequests);
    const closed = context.closure("evidence-coverage-served-model", "accepted");
    assert.equal(closed.eligible, true);
    assert.equal(closed.tasks?.length, records);
    return calls();
  };
  assert.equal(passOver(30), passOver(2));
});

test("an evidence pass reads each record and the whole plan as main holds them", (t) => {
  const { root, context } = planned(t, 3);
  assert.deepEqual([...context.records], [[RECORD, RECORD_TEXT]]);
  // The last task is the one that names the record; its search fails here, so its state stays unknown.
  assert.deepEqual(context.closure("evidence-coverage-served-model", "accepted"), { eligible: false, reason: "task W1-T3 is unknown" });
  // The default reader gives the same answers as the recorded one.
  const real = prepareEvidenceRecordContext(root, { repository: "o/r", gh: () => { throw new Error("no search answer in this fixture"); } });
  assert.deepEqual([...real.records], [...context.records]);
  assert.deepEqual(real.closure("evidence-coverage-served-model", "accepted"), context.closure("evidence-coverage-served-model", "accepted"));
});
