# W1-T17182 authoritative task record

W1-T17182 lookup result: Located in `craigoley/remudero-ops`, at inspected commit ref `d955b48ca33e5be8607271ffbeaf49da60b74133`.

The exact tracked path is
[`plan/tasks.d/W1-T17182-record-the-verified-w1-t15353-audit-locator.yaml`](https://github.com/craigoley/remudero-ops/blob/d955b48ca33e5be8607271ffbeaf49da60b74133/plan/tasks.d/W1-T17182-record-the-verified-w1-t15353-audit-locator.yaml).
Its title is “Record the verified W1-T15353 audit locator.” This is a catalog
declaration, independently retrieved through GitHub's file API on December 19,
2026; it was not reconstructed from implementation changes.

W1-T17182 source evidence: The pinned file's first physical line is exactly `- id: W1-T17182`; GitHub returned blob `607a2f7dca5b74d184144d5f63e2f039a8a0c499`.

## Catalog searches and controls

- **Authoritative ops catalog:** GitHub code search for `W1-T17182` in
  `craigoley/remudero-ops` returned the exact path above. Search was discovery
  only; the subsequent file read used the immutable commit ref. A separate
  positive-control read of
  [`plan/tasks.d/W1-T17420-locate-w1-t17182-s-authoritative-task-record-and-record-the-source.yaml`](https://github.com/craigoley/remudero-ops/blob/d955b48ca33e5be8607271ffbeaf49da60b74133/plan/tasks.d/W1-T17420-locate-w1-t17182-s-authoritative-task-record-and-record-the-source.yaml)
  at the same commit returned `- id: W1-T17420` and blob
  `52199049619587211529c913dd3840c53cc9f585`. This confirms access to the intended
  catalog snapshot, without claiming exhaustive coverage of GitHub's search index.
- **Public plan:** Inspected repository `craigoley/remudero`, local `HEAD` and
  `origin/main`, both pinned to `14d06ab6cfd82ba651a972f081092f3e982e0553`.
  `git ls-tree -r --name-only HEAD plan` enumerated 6,352 tracked paths.
  `git grep -n -E '^ *-? *id: W1-T17182[[:space:]]*$' HEAD -- plan`
  returned no declaration (exit 1). Positive control:
  `git grep -n -e '^ *- id: W1-T171$' origin/main -- plan` returned
  `plan/tasks.yaml:13042:- id: W1-T171`. The negative result applies only to
  this pinned public plan, not the private catalog or newer remote trees.

## Relevant history

In the public checkout, `git log --all -S'W1-T17182' -- plan` and
`git log --all -- '*17182*'` returned no commits. The checkout reports
`git rev-parse --is-shallow-repository` as `false`; these searches cover local
refs and available history, not undiscovered remote refs.

Ops commit search for `W1-T17182` identified
[`62c80b428754a1bd01c1b8d79bec4c846372ad96`](https://github.com/craigoley/remudero-ops/commit/62c80b428754a1bd01c1b8d79bec4c846372ad96).
Its fetched diff modifies the same exact shard path without renaming it.
The shard read at that commit returns the same first-line declaration and blob
as the pinned snapshot. Reading the same path at that commit's first parent
(`62c80b428754a1bd01c1b8d79bec4c846372ad96^`) also returned the exact ID,
with earlier blob `7c5c9930257ae25c04a6124570707d7922be6587`.
These reads establish a prior version at the same filename; they do not establish
the original filing commit or exclude older alternate filenames.

As a separate public-history positive control, local
`git show 3a0de6bfe8dfa9d0c87654d43cbdfb2e04203bc0` resolves and carries
`Remudero-Task: W1-T17182`. It adds the W1-T15353 locator in
`docs/audits/README.md`, still present at checkout HEAD line 67. This corroborates
implementation history only; it neither supplies the authoritative task record
nor verifies PR #22629's merge state through GitHub's API.

## Inspection limits

W1-T17182 unavailable sources: Exhaustive private-catalog tree/history enumeration, including all earlier filenames and remote-only refs, was unavailable through the GitHub connector's exposed read tools.

The ops catalog itself was accessible, including the pinned record and the prior
version described above. Whole-history coverage was not established by commit
search. Live remote freshness and PR #22629's API merge state were not verified;
neither is needed to identify the pinned declaration. Uninspected versions are
unavailable evidence, not proof that a record or alternate filename is absent.
