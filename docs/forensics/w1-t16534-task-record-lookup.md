# W1-T16534 task record lookup

verdict: FOUND

The public plan search at `origin/main` commit
`c7c1a75278787792cce6eedc233fe1f5fdb8b097` returned zero exact `id:` matches.
The same search matched the positive controls `W1-T279` in `plan/tasks.yaml`
and `W1-T9707` in `plan/tasks.d/`.

```sh
git grep -n -E '^[[:space:]]*(-[[:space:]]+)?id:[[:space:]]+W1-T16534[[:space:]]*$' \
  c7c1a75278787792cce6eedc233fe1f5fdb8b097 -- plan/tasks.yaml plan/tasks.d/
```

The ops read outcome was `ok`. The same exact-ID search across both plan
paths in the ops catalog at pinned commit
`efc3e748f2fdf4dc273242059725e855280c52a4` returned one match in
`plan/tasks.d/W1-T16534-document-the-previewsurface-config-and-the-rendered-evidence-section-in.yaml`.
GitHub confirmed that the pinned commit matched the catalog's `main` at lookup
time. The pinned tree and the GitHub file read agreed on blob SHA
`b54815d690a191f0b8dd53468ada62d4d0a0aa57`.

The record's `acceptance` section makes all three criteria recoverable, along
with their proof definitions.

W1-T2631 owns the worker-facing empty-pointer defect. This lookup files no
duplicate task.
