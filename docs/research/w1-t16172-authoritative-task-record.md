# W1-T16172 authoritative task record

The authoritative W1-T16172 task record is in the `craigoley/remudero-ops` catalog.

## W1-T16172 lookup

I searched the tracked `plan/tasks.yaml` and `plan/tasks.d/` in each repository for
exact YAML task ID declarations. Both checked-out `origin/main` refs matched the
remote `main` tips at the time of the lookup.

| Repository and inspected ref | Commit | Result |
| --- | --- | --- |
| `craigoley/remudero` `HEAD` and `origin/main` | `2ddd808a0e0ffbb5c78795cb388947de8af7e81b` | Zero `W1-T16172` declarations. The same search found `W1-T3887` as a positive control. |
| `craigoley/remudero-ops` `origin/main` | `a555c972d2ddab5d658862aba39a81c90f331542` | One `W1-T16172` declaration, on the first line of the shard below. |

To repeat the search, set `commit` to the pinned SHA in each repository and run the command below.

```sh
git grep -nE '^[[:blank:]]*-[[:blank:]]+id:[[:blank:]]+W1-T16172[[:blank:]]*$' "$commit" -- plan/tasks.yaml plan/tasks.d
```

The public commit `350e9744435a89fdeb8783b8eeb58a4d8b119f03` carries
`Remudero-Task: W1-T16172` and records the implementation in core history.

## Authority disposition

The ops catalog's `CLAUDE.md` at the inspected commit identifies `plan/` as the home
for task contracts. The exact `W1-T16172` match is in this shard at that commit.

`plan/tasks.d/W1-T16172-a-scout-filing-quotes-the-reasons-its-rows-carry-and-retires-a-quiet-symptom.yaml`

The similarly named shard below is in the same ops commit and declares the
separate ID `W1-T16200`.

`plan/tasks.d/W1-T16200-a-scout-filing-quotes-the-reasons-its-rows-carry-and-retires-a-quiet-symptom.yaml`
