# PR #21881 merge commit ancestry

PR #21881's merge commit is an ancestor of the checkout HEAD measured below.

OBSERVED HEAD-SHA: f109b67212524d9828c2e7581fe33104d07b3f58
OBSERVED MERGE-SHA: f4f379d6dadf55b03464efc55b7be1c1e9bc1325
OBSERVED MERGE-BASE-EXIT: 0
OBSERVED ANCESTRY-VERDICT: ancestor

OBSERVED: `git rev-parse HEAD origin/main` returned the HEAD-SHA above for both
refs. These are local checkout observations; the remote tip was not refreshed.

OBSERVED: `git log --diff-filter=A --format='%H %s' -- src/lib/target-profiles.ts`
returned the MERGE-SHA above with subject
`feat: a target's quality profile and suite roots are one reviewed, core-owned data… (W1-T15818) (#21881)`.
`git show --no-patch --format=fuller f4f379d6dadf55b03464efc55b7be1c1e9bc1325`
also showed `Remudero-Task: W1-T15818` in that commit's body.

OBSERVED: `git merge-base --is-ancestor f4f379d6dadf55b03464efc55b7be1c1e9bc1325 HEAD`
produced no stdout and exited 0 at the HEAD-SHA above. Repeating the check with
the explicit HEAD-SHA in place of `HEAD` also exited 0.

OBSERVED: `git log --grep='W1-T15818' --format='%H %s' HEAD` exited 0 and returned
exactly one line:

OBSERVED GREP-RESULT: f4f379d6dadf55b03464efc55b7be1c1e9bc1325 feat: a target's quality profile and suite roots are one reviewed, core-owned data… (W1-T15818) (#21881)

INFERRED: Message search and ancestry agree for this HEAD. Message search alone
would miss a commit whose message omitted the task id; exit 0 from
`merge-base --is-ancestor` establishes the commit graph relationship directly.

OBSERVED: `src/lib/target-profiles.ts:71-73` reads
`contracts/target-profiles.json` through `targetProfiles()`, and
`test/ci/parity/a-targets-quality-profile-is-reviewed-data.test.ts` imports the
reader and tests its behavior. These files show the implementation is present
at this HEAD; their presence alone does not establish commit ancestry.
