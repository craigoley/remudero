# Cash-cap source-text census finding

Close the finding as stale. The flagged test is absent from `origin/main`, and the source-text census passes.

The report named `test/the-cash-cap-can-read-what-azure-billed.test.ts` at one read against a
baseline of zero. At `origin/main` (`ecf0f0aac6a57e8f37f40d083b07a2dd002b0b47`, also the checkout
HEAD), `git ls-tree -r --name-only origin/main -- <path>` returned no entry for that exact path and
returned `test/source-text-assertion-census.test.ts` as a positive control. The census suite passed
all seven tests, including the tracked-file census and predicate controls. The original census
output and the revision that produced it are unverified.

## Read inventory

- **Flagged path.** There are no `readFileSync` call sites or `src/` module targets to enumerate
  at this revision because the file is absent. `src/lib/cash-invoice-reconcile.ts` exists at this
  revision. The reported read cannot be attributed to that module without the flagged test's blob.
- **Similarly named test.** `test/the-cash-cap-rises-only-on-a-squeeze-day.test.ts` contains no
  `readFileSync` calls. Its comment at line 55, also present in `583daf484f` (#5790), describes an
  earlier draft that read `src/lib/worker.ts` to count occurrences of `cashSqueezed: true`. The
  checked-in test exercises `spawnWorker` and observes the flag at the cash adapter. Ordinary
  mount-affinity work passes `undefined`, the blocked-auction fallback passes `true`, and the test
  asserts that both paths reached the adapter.

## Classification and follow-up

Use a behaviour assertion if the reported read reappears in a tracked test. The cash-cap claim
concerns what the billing or routing code does. The `@source-text-subject` marker is reserved for
tests whose subject is the source text itself, such as a source-size ratchet.

Keep `scripts/source-text-assertion-baseline.json` as recorded, with the effective allowance of
zero for the flagged path. If a new census run reproduces the finding, capture the revision and
call site and replace the read with a behaviour assertion in a separate implementation round.
