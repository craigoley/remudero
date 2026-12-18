# Generated-entry follow-up for the scout rewrite-gap audit

The scout rewrite-gap audit was already in the generated documentation index when the follow-up was filed.

Origin record: [W1-T15250 in the ops catalog](https://github.com/craigoley/remudero-ops/blob/4812af0f0c5374d7a823075ade5b6bc4b85c8ff4/plan/tasks.d/W1-T15250-regenerate-docs-docs-index-json-so-the-scout-rewrite-gap-audit-is-discov.yaml)
at catalog commit `4812af0f0c5374d7a823075ade5b6bc4b85c8ff4`. The
[W1-T17318 filing](https://github.com/craigoley/remudero-ops/pull/4901) traces the
follow-up to W1-T15250. The source criterion requires the committed
`docs/docs-index.json` to match fresh generator output and list the scout
rewrite-gap audit. Its grep proof looks for `scout-test-only-rewrite-gap\.md`
in that index.

## Generated entry and check

The entry in [docs/docs-index.json](../docs-index.json) has path
`docs/audits/scout-test-only-rewrite-gap.md` and title “Scout test-only rewrite
gap: bounded diagnosis.” On December 13, 2026, commit
`d780bc9d1db75c22654ef57468402ae0fa7ff18c` added the entry alongside the
[audit](../audits/scout-test-only-rewrite-gap.md). Its parent lacks the entry.
GitHub records the change as merged under W1-T15249.
[PR #22162](https://github.com/craigoley/remudero/pull/22162)

The generator is [scripts/generate-docs-index.mjs](../../scripts/generate-docs-index.mjs).
`npm run --silent docs-index:check` invokes it with `--check`, which compares the
index byte for byte with a fresh in-memory regeneration from `docs/**/*.md`.
On both trees below, the grep proof matched and the check printed
`generate-docs-index: OK -- docs/docs-index.json matches the current docs/**/*.md.`
and exited 0.

| Tree inspected | Index match |
| --- | --- |
| December 16 follow-up head `e7cd08cf6ebd866ed7aaf467c84030ddc893109d` | Line 173 |
| December 18 checkout and local `origin/main` at `b3eb869b46365832809b02fe5067426a5b8855c3` | Line 203 |

The December 16 result comes from rerunning the check with the generator,
package script and docs exported from that commit. The original worker
transcript and its generator output remain unverified.

Acceptance disposition: Keep W1-T15250’s criterion. The existing entry and
the passing regeneration checks satisfy both parts of the criterion. The
requested index regeneration was already satisfied at the follow-up head.
