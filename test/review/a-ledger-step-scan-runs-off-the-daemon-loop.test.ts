/**
 * Judging a round's edit of the write-only ledger parses every module of src/ twice. It did that on the daemon's loop.
 *
 * OBSERVED 2026-12-26 on core: two judgements held the loop for 22.8 s, one stall of 12.4 s among them. The scan now runs
 * on the thread module that already judges merges, and a scan that gives no answer refuses the edit.
 */
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { WRITE_ONLY_LEDGER_BASELINE, type SelfServeGit } from "#src/lib/baseline-self-serve.js";
import { judgeStaleWriteOnlyRemoval } from "#src/lib/instrument-grant.js";
import * as ratchetWorker from "#src/lib/merged-ratchet-worker.js";
import { admittedOutsideScope } from "#src/lib/review-scope-admission.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { scanLedgerSteps } from "#scripts/write-only-ledger-step-ratchet.mjs";
import { prBranchRepo } from "#test/helpers/pr-branch-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ledger = (writeOnly: string[], recordOnly: Record<string, string>) =>
  `${JSON.stringify({ _comment: "debt only shrinks", writeOnly, recordOnly }, null, 2)}\n`;

/** Counts the threads started while `work` runs. */
async function threadsDuring<T>(work: () => Promise<T>): Promise<{ answer: T; threads: number }> {
  let threads = 0;
  const onThread = (): void => { threads += 1; };
  subscribe("worker_threads", onThread);
  try {
    return { answer: await work(), threads };
  } finally {
    unsubscribe("worker_threads", onThread);
  }
}

/** A pull request that adds a step and its own `recordOnly` row, or removes a debt entry it gave a reader. */
function pr(t: TestContext, files: Record<string, string>) {
  const f = prBranchRepo(t, { kind: "ledger-step-scan", branch: "run-W1-T1-1",
    main: { [WRITE_ONLY_LEDGER_BASELINE]: ledger(["a.debt"], {}), "src/main.ts": 'log("a.debt", {});\n' }, pr: { "src/start.ts": "export {};\n" } });
  for (const [path, text] of Object.entries(files)) f.write(path, text);
  f.repo.git("add", "-A");
  f.repo.git("commit", "-qm", "the round");
  const git: SelfServeGit = (args, input) => hostWorktreeGitAsync(f.repo.dir, args, { input });
  return { ...f, git, next: f.repo.git("rev-parse", "HEAD") };
}

const added = { "src/new.ts": 'log("d.new_step", {});\n', [WRITE_ONLY_LEDGER_BASELINE]: ledger(["a.debt"], { "d.new_step": "an audit row" }) };
const admission = (f: ReturnType<typeof pr>) => admittedOutsideScope({ files: ["src/new.ts"],
  diffPaths: ["src/new.ts", WRITE_ONLY_LEDGER_BASELINE], mergeBase: f.head, headSha: f.next, git: f.git });

test("a review and a fix round scan src/ for ledger steps on worker threads, one for each side they compare", { timeout: 120_000 }, async (t) => {
  const reviewed = pr(t, added);
  const review = await threadsDuring(() => admission(reviewed));
  assert.deepEqual([...review.answer.paths], [WRITE_ONLY_LEDGER_BASELINE], review.answer.notes.join("; "));
  assert.equal(review.threads, 2);

  const repaired = pr(t, { "src/reader.ts": 'export const reads = (row) => row.step === "a.debt";\n', [WRITE_ONLY_LEDGER_BASELINE]: ledger([], {}) });
  const round = await threadsDuring(() => judgeStaleWriteOnlyRemoval({ worktreePath: repaired.repo.dir, roundStartSha: repaired.head, headSha: repaired.next }));
  assert.deepEqual(round.answer, { admitted: true, removed: ["a.debt"] });
  assert.equal(round.threads, 2);
});

test("the scan on a worker thread finds what the gate's own scan finds", { timeout: 120_000 }, async () => {
  const lib = join(REPO_ROOT, "src", "lib");
  const sources = readdirSync(lib).filter((name) => /^[d-h].*\.ts$/.test(name))
    .map((name) => ({ path: `src/lib/${name}`, text: readFileSync(join(lib, name), "utf8") }));
  const inPlace = scanLedgerSteps(sources) as { emitted: Map<string, unknown>; writeOnly: string[] };
  assert.ok(inPlace.emitted.size > 50, `a real corpus: ${inPlace.emitted.size} steps`);
  assert.deepEqual(await ratchetWorker.scanLedgerStepsInWorker(sources), { emitted: [...inPlace.emitted.keys()], writeOnly: inPlace.writeOnly });
  assert.deepEqual([...await ratchetWorker.ratchetEmittedSteps(sources)], [...inPlace.emitted.keys()]);
});

test("a scan that gives no answer refuses the ledger edit and names why", { timeout: 120_000 }, async (t) => {
  await assert.rejects(ratchetWorker.scanLedgerStepsInWorker([{ path: "src/a.ts", text: "" }],
    { workerUrl: new URL('data:text/javascript,throw new Error("forced scan crash")') }),
  /^Error: the ledger step scan gave no answer: the ratchet worker exited with code 1 before it answered: forced scan crash$/);
  const broken = await admission(pr(t, { ...added, "src/broken.ts": "const = ;\n" }));
  assert.deepEqual([...broken.paths], []);
  assert.match(broken.notes.join("; "), /self-serve baseline edit refused: could not read the edit to judge it: the ledger step scan gave no answer: .*cannot parse src\/broken\.ts/s);
});
