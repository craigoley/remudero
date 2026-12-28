import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { judgeSelfServeRound, WRITE_ONLY_LEDGER_BASELINE } from "#src/lib/baseline-self-serve.js";
import { judgeStaleWriteOnlyRemoval } from "#src/lib/instrument-grant.js";
import { ratchetEmittedSteps } from "#src/lib/merged-ratchet-worker.js";
import { instrumentScopeForRound } from "#src/lib/proof-amendment.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { prBranchRepo } from "#test/helpers/pr-branch-repo.js";

const ledger = (writeOnly: string[]) => JSON.stringify({ writeOnly, recordOnly: {} }, null, 2) + "\n";

function removal(t: TestContext, removed: readonly string[], sourceEdits: Record<string, string> = {}) {
  const debt = ["debt.inherited", "debt.live", "debt.stale", "debt.stale_other"];
  const { repo, head, write } = prBranchRepo(t, {
    kind: "self-serve-debt",
    branch: "run-W1-T18649-1",
    main: {
      [WRITE_ONLY_LEDGER_BASELINE]: ledger(debt),
      "src/writer.ts": debt.map((step) => `log("${step}", {});\n`).join(""),
      "src/reader.ts": 'export const reads = row => row.step === "debt.inherited";\n',
    },
    pr: { "src/new-reader.ts": "export {};\n" },
  });
  const source = { "src/new-reader.ts": 'export const reads = row => ["debt.stale", "debt.stale_other"].includes(row.step);\n', ...sourceEdits };
  for (const [path, text] of Object.entries(source)) write(path, text);
  write(WRITE_ONLY_LEDGER_BASELINE, ledger(debt.filter((step) => !removed.includes(step))));
  repo.git("commit", "-qam", "remove a debt entry");
  const nextHead = repo.git("rev-parse", "HEAD");
  const round = { worktreePath: repo.dir, roundStartSha: head, headSha: nextHead };
  return {
    selfServe: () => judgeSelfServeRound(
      (args, input) => hostWorktreeGitAsync(repo.dir, args, { input, maxBuffer: 1 << 26 }),
      { priorHead: head, nextHead, declaredFiles: [], scan: ratchetEmittedSteps },
    ),
    round,
  };
}

test("W1-T18649 criterion 1: a debt removal the ratchet does not call stale is refused by the self-serve judge", async (t) => {
  assert.equal((await removal(t, ["debt.live"]).selfServe()).kind, "refused", "the step remains write-only");
  assert.equal((await removal(t, ["debt.inherited"]).selfServe()).kind, "refused", "the step already had a reader on main");
});

test("W1-T18649 criterion 2: a removal of a stale writeOnly entry is still admitted and named", async (t) => {
  assert.deepEqual(await removal(t, ["debt.stale"]).selfServe(), {
    kind: "admitted", path: WRITE_ONLY_LEDGER_BASELINE,
    removedDebt: ["debt.stale"], removedRecordOnly: [], recordedSteps: [],
  });
  assert.equal((await removal(t, ["debt.stale", "debt.live"]).selfServe()).kind, "refused",
    "a stale removal does not authorize a live removal in the same edit");
});

test("W1-T18649 criterion 3: the refusal names the step and that the ratchet does not call it stale", async (t) => {
  const verdict = await removal(t, ["debt.inherited"]).selfServe();
  assert.equal(verdict.kind, "refused");
  assert.match(verdict.refusal.text, /debt\.inherited.*the ratchet does not call it stale/);
});

test("W1-T18649 criterion 4: the instrument removal judge still refuses a removal the ratchet does not call stale", async (t) => {
  const { round, selfServe } = removal(t, ["debt.inherited"], { "src/new-reader.ts": "export {};\n" });
  const reason = "the removals are not exactly the ratchet's STALE list for this head";
  assert.deepEqual(await judgeStaleWriteOnlyRemoval(round), { admitted: false, reason });
  assert.deepEqual(await instrumentScopeForRound([WRITE_ONLY_LEDGER_BASELINE], round), {
    blocked: [WRITE_ONLY_LEDGER_BASELINE], admitted: [], reason,
  });
  assert.equal((await selfServe()).kind, "refused", "both judges refuse the same inherited removal");
});

test("a debt removal is refused when the ratchet cannot measure the head", async (t) => {
  const empty = await removal(t, ["debt.stale"], { "src/writer.ts": "export {};\n" }).selfServe();
  assert.equal(empty.kind, "refused");
  assert.match(empty.refusal.text, /the ratchet found no emitted ledger steps/);

  const broken = await removal(t, ["debt.stale"], { "src/writer.ts": "const = ;\n" }).selfServe();
  assert.equal(broken.kind, "refused");
  assert.match(broken.refusal.text, /cannot parse src\/writer\.ts/);
});
