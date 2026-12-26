# W1-T10603 ops-catalog file scope

Record identity: W1-T10603

The record is in `craigoley/remudero-ops` at main commit
`c521de1d7bfb23ad201531955a879767b3c92583`, blob
`d64ad88f887be05dc83e820215ef2ebe25f982a5`. Its target repository is
`remudero`. The core checkout at `c20b77aae430ec3532e32a5af7a11185bfd6cc33`
has no W1-T10603 record under `plan/`. The only match there is a reference
in W1-T11172.

The record declares two files.

- `scripts/comment-load-baseline.json`
- `test/gardeners/two-prs-never-conflict-on-file-10caec07148043cbf3043f51e5a316ebe96159e45.test.ts`

Scope finding: split=missing, ratchet=missing

- **Split.** The scope covers the existing baseline map and the conflict
  test. It omits the new per-entry baseline files needed to replace the map.
  The record specifies one file per entry and leaves their directory and
  filenames unspecified.
- **Ratchet.** The scope omits `scripts/comment-load-ratchet.mjs`. Its default
  baseline path points to the shared JSON map. The ratchet reads and writes
  that file and uses its path for merge-base ceiling lookups. All three
  operations need to use the split layout.
