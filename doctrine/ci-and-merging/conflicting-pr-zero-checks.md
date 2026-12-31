- **Before you wait on CI, check mergeability: a conflicting PR registers zero check runs, so
  `total: 0` means `mergeable_state: dirty`, not "still queued".** *(#1399 — a full CI cycle
  spent waiting on checks that were never going to start)*
