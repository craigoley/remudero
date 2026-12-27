# W1-T13212 ops shard restoration draft

This draft updates the existing W1-T13212 shard in `craigoley/remudero-ops`.
Apply the title and acceptance block after operator review. The ops record supplies the
rest of the shard, including its move metadata, so the catalog move stays intact.
The [live verification](w1-t13212-ops-record-live-verification.md) identifies the
source record and the earlier comment-only proof hit.

```yaml
  title: "The read broker refuses a socket path too long to bind with a line that names the path, its length and the limit, and the in-process client suite builds its broker under a root short enough for every host"
  acceptance:
    - claim: "A broker asked to serve a directory whose socket path is longer than the platform's socket-path capacity refuses before it binds, with a message that names the path, its length in bytes and the limit"
      proof: "grep: W1-T13212 criterion 1 in test/github/every-mac-session-reads-github-through-one-broker.test.ts"
    - claim: "The in-process client suite builds its broker directory through the shared short-path rule, so its live-broker test binds on a host whose temp root is long"
      proof: "unit test: W1-T13212 criterion 2: under a long temp root the suite's broker directory still holds a socket path that binds"
      kind: guard
    - claim: "invariant:a-refused-broker-changes-nothing — the refusal comes before the broker removes a socket file or writes a heartbeat, so a live broker's socket in that directory survives it, and a path that fits is served exactly as on origin/main"
      proof: "grep: W1-T13212 criterion 3 in test/github/every-mac-session-reads-github-through-one-broker.test.ts"
```

Criterion 2 is a guard because the in-process client suite on core `origin/main`
already builds its scene root through `shortPathWhenTooLong`. The named test
sets a long `TMPDIR`, checks the resulting broker socket path's byte length,
and binds a Unix socket at that path. At the refused head, the earlier grep
matched only a comment.
