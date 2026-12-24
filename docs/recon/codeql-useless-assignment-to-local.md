# Alert inventory for js/useless-assignment-to-local

W1-T18219, written 2026-12-23 against source commit `8c69387422`.

**The alert locations could not be read.** No state, path, line or analyzed commit below is known,
and no alert has been checked against the source.

## The failed read

One paginated list read was attempted, through `rmd gh`:

```
rmd gh -- api --paginate 'repos/craigoley/remudero/code-scanning/alerts?per_page=100&tool_name=CodeQL'
```

It never reached GitHub. The `deny-floor` hook refused it:

```
deny-floor: blocked - a read-shaped `gh` call 0s after the last one (floor 180s, W1-T3275).
```

The floor was not overridden. No live read broker was serving this host, so every session shared the
floor. A search of local harness state for the locations found none. No `codeql` binary was
available to reproduce the analysis locally.

## Inventory

The alert numbers come from the task's snapshot. Whether each one is still open is also UNKNOWN. A
verdict is one of: remove the dead store, keep the right-hand side for its side effect, or not a real
defect. None can be given without a location.

| Alert | State | Path | Line | Analyzed commit | Verdict |
| --- | --- | --- | --- | --- | --- |
| alert #125 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #251 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #253 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #327 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #398 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #408 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #483 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1080 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1081 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1082 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1085 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1157 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1165 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1199 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1234 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1292 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1293 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1294 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1314 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1420 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| alert #1459 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |

## Proposed cleanup scope

**No scope can be set.** Without paths and lines, none of the following can be named:

- **Files:** none.
- **Alerts covered:** none.
- **Guarding tests:** none.
- **Left out:** all 21 alerts in the table, because their locations are unread.

To fill in the inventory, run this from a session that is allowed a GitHub read:

```
rmd gh -- api --paginate 'repos/craigoley/remudero/code-scanning/alerts?per_page=100&tool_name=CodeQL' \
  --jq '.[] | select(.rule.id=="js/useless-assignment-to-local")
        | [.number, .state, .most_recent_instance.location.path,
           .most_recent_instance.location.start_line, .most_recent_instance.commit_sha] | @tsv'
```

Then check each open site against current source, and propose one cleanup task from the results.
