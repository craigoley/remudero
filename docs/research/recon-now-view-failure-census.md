# Now-view failure census

Verified on 2026-12-16 at `6ab6377ffa894fcebd0d627112f6b82254784e4f`.

The [failure handler](../../src/lib/now-view.ts#L1642) emits
`read_model.now_view_failed` when an instance first fails or its failure class
or error message changes. A retry with the same class and error updates the
backoff without emitting another row. A successful build clears the failure
state. The ledger counts would therefore measure emitted rows by class.

| Class | When the failure handler selects it | Direct assertion | Live ledger rows |
| --- | --- | --- | --- |
| `unmounted` | The instance's ledger directory fails the existence check. This takes precedence over the build stage. | [serve-backs-off-an-instance-it-cannot-read.test.ts](../../test/serve-backs-off-an-instance-it-cannot-read.test.ts#L95) leaves the state directory absent, fails the plan read, and asserts the row's class and mount action. | Unreadable |
| `plan-unreadable` | The ledger directory exists and the build has reached stage 0, the plan stage. | [serve-backs-off-an-instance-it-cannot-read.test.ts](../../test/serve-backs-off-an-instance-it-cannot-read.test.ts#L103) fails the plan read with the state directory present and asserts the row's class. | Unreadable |
| `build-failed` | The ledger directory exists and the caught failure falls outside stage 0, including when a stage has yet to be recorded. | [serve-backs-off-an-instance-it-cannot-read.test.ts](../../test/serve-backs-off-an-instance-it-cannot-read.test.ts#L111) lets the plan stage succeed, throws at the GitHub stage, and asserts the row's class. | Unreadable |

The live ledger is **unreadable** from this worker. The worktree has no state
directory or ledger files, and the host state directory is outside the worker's
read permissions. The total and each per-class count are unknown.
