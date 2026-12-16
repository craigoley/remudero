# W1-T16098 task record lookup

No W1-T16098 task record exists in the plan history reachable from origin/main.

At the time of the lookup, both the remote `refs/heads/main` and the local
`origin/main` resolved to `9a2d679c97b00b7b7350db69edb24f926e360122`
(2026-12-16 13:10:43 UTC). Git reported a non-shallow checkout.

The tree listing covered `plan/tasks.yaml` and 5,350 paths under `plan/tasks.d/`.
Neither the filenames nor the plan contents matched `W1-T16098`. The plan
history searches found no change containing that ID and no historical shard
filename beginning with it. The positive control, `W1-T10000`, appeared in the
tree, in a YAML `id` field, and in plan history. Commit `b5bc797efe` added its
shard.

The only text match in the `origin/main` tree was the test title at
`test/plan/a-rendered-acceptance-block-keeps-the-guard-kind-of-each-criterion.test.ts:141`.
Commit `c3736a402e38df112a1f696111b84a58d457bc5c` added that test and modified
`src/lib/plan-pr-emitter.ts`. It also carries the `Remudero-Task: W1-T16098`
trailer. Its changed paths contain no task record. The lookup covers Git
history reachable from the verified main tip.

## Git commands run

```sh
git ls-remote origin refs/heads/main
git rev-parse HEAD origin/main
git rev-parse --is-shallow-repository
git log -1 --format='%H %cI' origin/main
git ls-tree origin/main plan/tasks.yaml plan/tasks.d/
git ls-tree -r --name-only origin/main -- plan/tasks.yaml plan/tasks.d/ | awk 'NR <= 3 || /W1-T(16098|16183|10000)([^0-9]|$)/ { print } END { print "total paths:", NR }'
git ls-tree origin/main plan/tasks.yaml plan/tasks.d/ | awk 'tolower($0) ~ /w1-t(16098|16183|10000)([^0-9]|$)/ || $NF == "plan/tasks.yaml" { print } END { print "total paths:", NR }'
git grep -n -i -E 'W1-T(16098|16183)([^[:digit:]]|$)' origin/main -- plan/
git grep -n -E '(^|[[:space:]])id:[[:space:]]+W1-T(16098|16183|10000)([[:space:]]|$)' origin/main -- plan/
git log origin/main -S 'W1-T16098' -- plan/
git log --full-history -m --format='%h %s' --name-status origin/main -G '[Ww]1-[Tt]16098' -- plan/
git log --full-history --format='%h %s' --name-status origin/main -- ':(icase,glob)plan/**/W1-T16098*' ':(icase,glob)plan/**/W1-T10000-*'
git log -1 --format='%h %s' origin/main -S 'W1-T10000' -- plan/
git grep -n -F 'W1-T16098' origin/main
git log -1 --format='%h %s' --name-status origin/main -S 'W1-T16098' -- test/plan/a-rendered-acceptance-block-keeps-the-guard-kind-of-each-criterion.test.ts
git show --format='%H %cI' --name-status c3736a402e
```
