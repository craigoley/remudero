# Measure whether the retry rebuild path enforces the expected head pin, and record the answer with the command output that shows it

## Authoritative record

W1-T14119's authoritative record moved to the private Ops Catalog at
`craigoley/remudero-ops@529848cb9cb701c25bb3e33fd6f22e0ae69ae900`, under
`plan/tasks.d/W1-T14119-node-internals-run-only-on-the-pinned-node.yaml`.
The move trailer in merge commit `dc6733383d` names that location and blob
`517fdfb3a74433c93e87615df126e44cdbed4550`. The historical plan file at
`dc6733383d^` hashes to the same blob. It specifies the `.nvmrc` version
check for coverage rebuild and merge tooling. The Git head check measured
below belongs to the fix-round push path. [Filing PR #20004](https://github.com/craigoley/remudero/pull/20004)
· [Catalog migration PR #20823](https://github.com/craigoley/remudero/pull/20823)
· [Implementation PR #22963](https://github.com/craigoley/remudero/pull/22963)

## Method

Measured checkout `db58db956d1e1c0b6408d896e481e1600ac52712` with Node
`v24.24.0` and Git `2.39.5`. The fix rung supplies the harness commit and
the round's starting branch tip to `pushFixRoundPrechecked`. After a lost
lease, it passes that commit and lease base to `reapplyFixRoundOnMovedTip`.
The retry uses the merge result as `expectedHeadSha` and the fetched tip
as the remote lease. The push leaf compares local HEAD with that expected
SHA immediately before running the push.
[Fix rung](../../src/cli/commands/fix.ts) · [Retry caller](../../src/run-task.ts)
· [Rebuild](../../src/lib/fix-round-reapply.ts) · [Push leaf](../../src/lib/git-push.ts)

The command copied the bare-origin fixture from
`test/git-push-head-confirmation.test.ts` into a temporary test. A second
clone advanced the remote as the first push attempt began and before Git
checked its lease. Both the rebuild and the pushes used real Git. The probe
reset local HEAD at two different boundaries in separate runs, with an
undisturbed run as a control. Each run checked the resulting remote ref and
counted the Git push calls.

<details>
<summary>Reproduction command</summary>

```bash
set -eu
probe=$(mktemp test/.tmp-w1-t18182-XXXXXX.ts)
trap 'unlink "$probe"' EXIT
fixture=test/git-push-head-confirmation.test.ts
{
  sed -n '1,8p; /^const GIT_ENV = {/,/^};/p; /^function git(/,/^}/p; /^function seedFixRungRepo(/,/^}/p' "$fixture"
  cat <<'TS'
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { pushFixRound, pushFixRoundPrechecked } from "#test/helpers/run-task-test.js";

for (const drift of ["none", "before-rebuild", "after-rebuild"]) {
  test("moved remote, local drift " + drift, async () => {
    const branch = "run-W1-T18182-1000000000000";
    const ref = "refs/heads/" + branch;
    const repo = seedFixRungRepo(branch);
    const writer = mkdtempSync(join(tmpdir(), "headconfirm-writer-"));
    try {
      const local = () => git(repo.wt, "rev-parse", "HEAD").trim();
      const remote = () => git(repo.bare, "rev-parse", ref).trim();
      execFileSync("git", ["clone", "--quiet", "-b", branch, repo.bare, writer], { env: GIT_ENV });
      writeFileSync(join(repo.wt, "work.txt"), "fix from this round\n");
      git(repo.wt, "commit", "-qam", "round fix");
      const committed = local();
      writeFileSync(join(writer, "other.txt"), "concurrent change\n");
      git(writer, "add", "other.txt");
      git(writer, "commit", "-qm", "concurrent writer");
      assert.equal(remote(), repo.oldSha);
      const moved = git(writer, "rev-parse", "HEAD").trim();
      let attempts = 0;
      let pushes = 0;
      let firstRejected = false;
      let rebuilt: unknown;
      const log = (step: string, row?: Record<string, unknown>) => {
        if (step === "fix.round_reapply_refused" || step === "fix.round_reapplied") {
          console.log(step, row?.reason);
        }
        if (step === "fix.round_reapplied") {
          rebuilt = row?.merged_head_sha;
          if (drift === "after-rebuild") git(repo.wt, "reset", "--hard", moved);
        }
      };
      const push: typeof pushFixRound = async (wt, br, expected, lease) => {
        attempts++;
        if (attempts === 1) git(writer, "push", "--quiet", "origin", branch);
        console.log("attempt", attempts, "expected", expected, "HEAD", local(), "lease", lease, "remote", remote());
        try {
          return await pushFixRound(wt, br, expected, lease, { exec: (file, args) => {
            pushes++;
            try {
              execFileSync(file, args, { encoding: "utf8", env: GIT_ENV, stdio: "pipe" });
            } catch (error) {
              const { stderr } = error as { stderr?: string };
              if (pushes === 1 && stderr?.includes("(stale info)")) {
                firstRejected = true;
                console.log("first Git push rejected (stale info)");
              }
              throw error;
            }
          } });
        } catch (error) {
          if (attempts === 1 && drift === "before-rebuild") git(repo.wt, "reset", "--hard", repo.oldSha);
          throw error;
        }
      };
      const run = () => withLiveWritesAllowed(() =>
        pushFixRoundPrechecked(log, repo.wt, branch, committed, {}, push, repo.oldSha));
      if (drift === "none") {
        assert.deepEqual(await run(), { fixRoundPushedHead: rebuilt });
        assert.equal(attempts, 2);
        assert.equal(pushes, 2);
        assert.equal(remote(), rebuilt);
        const parents = git(repo.bare, "log", "-1", "--format=%P", ref).trim();
        assert.equal(parents, committed + " " + moved);
        console.log("landed", remote(), "parents", parents);
      } else {
        await assert.rejects(run, drift === "after-rebuild" ? /local ref moved/ : /stale info/);
        assert.equal(attempts, drift === "after-rebuild" ? 2 : 1);
        assert.equal(pushes, 1);
        assert.equal(remote(), moved);
        if (drift === "after-rebuild") console.log("retry refused: local ref moved");
        console.log("remote retained", remote(), "Git push calls", pushes);
      }
      assert.equal(firstRejected, true);
    } finally {
      rmSync(writer, { recursive: true, force: true });
      repo.cleanup();
    }
  });
}
TS
} > "$probe"
ls "$fixture" "$probe"
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  GIT_AUTHOR_DATE=2026-12-29T00:00:00Z GIT_COMMITTER_DATE=2026-12-29T00:00:00Z \
  node --import tsx --test --test-reporter=tap "$probe"
```

</details>

## Observed behavior

The first push lost its lease in all three runs. With local HEAD intact,
the retry landed the merge with the round's original commit as first parent
and the concurrent writer's commit as second parent. Resetting HEAD before
the rebuild prevented the merge. Resetting HEAD after the rebuild caused
the retry's head check to refuse before calling Git push. Both refusals left
the concurrent writer's tip on the remote.

<details>
<summary>Command output (exit 0)</summary>

```text
test/.tmp-w1-t18182-ckKXA0.ts
test/git-push-head-confirmation.test.ts
TAP version 13
# attempt 1 expected 863dbbc8feff09eb5662841f66ba3696ccbc038d HEAD 863dbbc8feff09eb5662841f66ba3696ccbc038d lease 64c44c95e3688cd9e736a14cdb17ef052f2a9c10 remote bfddaadab0be3a2c0ff916acd1eae7011a4a0947
# first Git push rejected (stale info)
# fix.round_reapplied the branch moved 64c44c9 -> bfddaad while the round ran
# attempt 2 expected 106740ba88beecce45fb73653b4f9e5eed5bc0ec HEAD 106740ba88beecce45fb73653b4f9e5eed5bc0ec lease bfddaadab0be3a2c0ff916acd1eae7011a4a0947 remote bfddaadab0be3a2c0ff916acd1eae7011a4a0947
# landed 106740ba88beecce45fb73653b4f9e5eed5bc0ec parents 863dbbc8feff09eb5662841f66ba3696ccbc038d bfddaadab0be3a2c0ff916acd1eae7011a4a0947
# Subtest: moved remote, local drift none
ok 1 - moved remote, local drift none
  ---
  duration_ms: 8478.157548
  type: 'test'
  ...
# attempt 1 expected 863dbbc8feff09eb5662841f66ba3696ccbc038d HEAD 863dbbc8feff09eb5662841f66ba3696ccbc038d lease 64c44c95e3688cd9e736a14cdb17ef052f2a9c10 remote bfddaadab0be3a2c0ff916acd1eae7011a4a0947
# first Git push rejected (stale info)
# fix.round_reapply_refused the worktree head 64c44c9 is not this round's commit
# remote retained bfddaadab0be3a2c0ff916acd1eae7011a4a0947 Git push calls 1
# Subtest: moved remote, local drift before-rebuild
ok 2 - moved remote, local drift before-rebuild
  ---
  duration_ms: 6175.210777
  type: 'test'
  ...
# attempt 1 expected 863dbbc8feff09eb5662841f66ba3696ccbc038d HEAD 863dbbc8feff09eb5662841f66ba3696ccbc038d lease 64c44c95e3688cd9e736a14cdb17ef052f2a9c10 remote bfddaadab0be3a2c0ff916acd1eae7011a4a0947
# first Git push rejected (stale info)
# fix.round_reapplied the branch moved 64c44c9 -> bfddaad while the round ran
# attempt 2 expected 106740ba88beecce45fb73653b4f9e5eed5bc0ec HEAD bfddaadab0be3a2c0ff916acd1eae7011a4a0947 lease bfddaadab0be3a2c0ff916acd1eae7011a4a0947 remote bfddaadab0be3a2c0ff916acd1eae7011a4a0947
# retry refused: local ref moved
# remote retained bfddaadab0be3a2c0ff916acd1eae7011a4a0947 Git push calls 1
# Subtest: moved remote, local drift after-rebuild
ok 3 - moved remote, local drift after-rebuild
  ---
  duration_ms: 5044.833335
  type: 'test'
  ...
1..3
# tests 3
# suites 0
# pass 3
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 51153.15514
```

</details>

## Recommended implementation task

None is needed for the original-commit check before rebuilding or the
rebuilt-commit check before the retry push.

## Verdict

ENFORCED
