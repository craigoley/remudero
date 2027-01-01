import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixLaneClassKey } from "#src/lib/fix-lane-gardener.js";
import { branch, runRound, source } from "#test/helpers/fix-preflight-round.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ref = `refs/heads/${branch}`;
const blocker = "stood-down:rung.preflight:branch moved by a non-rung push";

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

async function movedRound(t: TestContext, tipAfterProbe: "restored" | "compatible" | "conflicting" | "unreadable", stamp = "stored") {
  const originalPath = process.env.PATH;
  let remoteAfterProbe = "";
  let probeResult = "";
  try {
    const run = await runRound(t, [fx => {
      const origin = fx.repo.git("remote", "get-url", "origin");
      const writer = gitRepo({ scope: t, cloneFrom: origin });
      writer.git("checkout", "-q", branch);
      writeFileSync(join(writer.dir, source), 'export const stamp: string = "concurrent";\nexport const revision = 2;\n');
      writer.git("add", "--", source);
      writer.git("commit", "-qm", "fix(ci): concurrent repair");
      const conflict = writer.git("rev-parse", "HEAD");
      if (tipAfterProbe === "compatible") writer.git("revert", "--no-edit", conflict);
      if (tipAfterProbe === "conflicting") writer.git("commit", "--allow-empty", "-qm", "chore: advance the conflicting branch");
      remoteAfterProbe = tipAfterProbe === "restored" ? fx.start : writer.git("rev-parse", "HEAD");
      fx.writeSource(stamp, 1);

      const shim = "state/preflight-git/git";
      probeResult = join(fx.repo.dir, "state", "merge-probe");
      // Schedule writes at Git command boundaries and run the actual reads, fetch and merge probe.
      fx.write(shim, `#!/bin/sh
export PATH=${shellQuote(originalPath ?? "")}
marker=${shellQuote(probeResult)}
publish() (
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE
  exec git -C ${shellQuote(writer.dir)} push --quiet --force ${shellQuote(origin)} "$1":${shellQuote(ref)}
)
case " $* " in
  *" ls-remote origin ${ref} "*)
    if [ ! -f "$marker" ]; then
      publish ${conflict} || exit $?
    elif [ "${tipAfterProbe}" = "unreadable" ]; then
      echo "fatal: remote read forbidden" >&2
      exit 128
    fi
    ;;
  *" merge-tree --write-tree "*" ${conflict} "*)
    git "$@"
    status=$?
    echo "$status" > "$marker"
    if [ "$status" = 1 ] && [ "${tipAfterProbe}" != "unreadable" ]; then
      publish ${remoteAfterProbe} || exit 128
    fi
    exit "$status"
    ;;
esac
exec git "$@"
`);
      chmodSync(join(fx.repo.dir, shim), 0o755);
      process.env.PATH = `${join(fx.repo.dir, "state", "preflight-git")}:${originalPath ?? ""}`;
    }, () => {}], {
      budgetMs: 120_000,
      typecheck: async () => ({ status: 0, output: "", timedOut: false }),
    });
    assert.equal(readFileSync(probeResult, "utf8").trim(), "1", "the real merge probe found a conflict");
    return { ...run, remoteAfterProbe };
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
}

test("W1-T20567: fix-lane-stood-down-rung-preflight-branch-moved-by-a-non-rung-push clears without a person", async t => {
  const run = await movedRound(t, "restored");
  assert.equal(run.result.outcome, "fixed");
  assert.deepEqual(run.preflightRows.map(row => [row?.outcome, row?.suites]), [["passed", 1]]);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.equal(run.repo.git("rev-parse", `${run.remoteHead()}^`), run.start);
  assert.equal(run.prompts.length, 1);
});

test("W1-T20567: fix-lane-stood-down-rung-preflight-branch-moved-by-a-non-rung-push leaves other blockers held", async t => {
  const run = await movedRound(t, "compatible", "lost");
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.remoteAfterProbe);
  assert.equal(run.rows.find(row => row.step === "fix.commit_refused")?.reason, "affected-suite-red");
  assert.deepEqual(run.preflightRows[0]?.reapplicable_heads, [run.remoteAfterProbe]);
});

test("W1-T20567: fix-lane-stood-down-rung-preflight-branch-moved-by-a-non-rung-push still refuses while its cause is real", async t => {
  for (const mode of ["conflicting", "unreadable"] as const) {
    const run = await movedRound(t, mode);
    assert.equal(run.result.outcome, "stood_down");
    assert.equal(run.result.strikes, 0);
    assert.deepEqual(run.pushes, []);
    assert.equal(run.remoteHead(), run.remoteAfterProbe);
    const refusal = run.rows.find(row => row.step === "fix.stood_down");
    assert.equal(fixLaneClassKey(`stood-down:${refusal?.site}:${String(refusal?.reason).split(" — ")[0]}`), blocker);
    assert.match(String(refusal?.reason), /the round's commit conflicts with the moved head/);
    assert.equal(refusal?.moved_head_sha, run.remoteAfterProbe);
    assert.equal(run.rows.filter(row => row.step === "fix.strike_refunded").length, 1);
    assert.equal(run.preflightRows[0]?.unread_head_reads, mode === "unreadable" ? 1 : undefined);
  }
});
