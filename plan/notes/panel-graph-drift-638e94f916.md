# src/lib/panel-graph.ts drift check

- Base: 638e94f916
- Compared against origin/main at f0aec90ba91d0650bac755b7304d447b7c19d78e
- Command: `git diff 638e94f916 origin/main -- src/lib/panel-graph.ts`

DRIFT-VERDICT: drift

Diff stat: `src/lib/panel-graph.ts | 71 ++++++++++++++++++++++++++++++++++++--------------` (1 file changed, 52 insertions(+), 19 deletions(-)).

Only one commit touched the file in the range: dbd0c531b7 (W1-T15738, #24410), which moves the serve-path unmerged ops-ask credit read to the sliced async reader.

## Hunks

Line ranges are base-side / origin/main-side.

1. 40-46 / 40-47: imports `readMergeCreditedTaskIdsAsync`. It touches no feedback status transition, plan/feedback read or registry write site.
2. 2241-2266 / 2242-2271: splits `opsDeclineLapseFlags` into `opsDeclineLapseTasks`, a pure `opsDeclineLapseFlags(combined, tasks, credited)` and `opsDeclineCreditCandidates`. The merge-credit ledger read moves out to the caller. It does not change feedback status transitions or registry write sites. It reshapes where the ledger merge-credit read happens, and the proposals and plan are read exactly as before.
3. 2446-2474 / 2451-2487: adds the `InboxFingerprintStage` interface and renames `inboxFingerprint` to `inboxFingerprintStage`. The new function returns the credit candidates, the ledger lines and a `finish(credited)` closure. It does not change feedback status transitions or registry write sites. The plan and ledger reads are the same ones, now staged. `inboxWriteKey` is only a cache key and is unchanged.
4. 2474-2481 / 2487-2517: the key and fingerprint construction moves into `finish`. It adds a synchronous `inboxFingerprint` wrapper that uses `readMergeCreditedTaskIds`, and `inboxFingerprintSliced`, which uses `readMergeCreditedTaskIdsAsync`. There is no feedback status transition or registry write site. The ledger merge-credit read has two flavours now.
5. 2578 / 2611: `classifyAllProposalsSliced` awaits `inboxFingerprintSliced` instead of calling the synchronous `inboxFingerprint`. Nothing here is a feedback status transition or a registry write site.

Summary: the drift is confined to the inbox fingerprint and ops-decline merge-credit read path. None of the hunks touches the feedback status transitions or the registry write sites. The only plan/feedback-adjacent read affected is the ledger merge-credit read, which is now async on the serve path.
