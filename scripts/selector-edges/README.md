# Recorded selector edges

The affected-suite selector (`src/lib/affected-suites.ts`) finds most suites through imports and recorded file reads.
When a full coverage run shows it missed one, the missing edge is recorded here: one JSON file per suite, so two
repairs for two suites never edit the same lines.

```json
{
  "suite": "test/ledger-rotation.test.ts",
  "edges": [
    {
      "path": "src/lib/sweep.ts",
      "recordedBy": "coverage run 39573110596"
    }
  ]
}
```

- The file is named after the suite's basename: `ledger-rotation.json`. A moved suite keeps its file.
- Each changed path is its own edge. A change to any one of them selects the suite.
- `recordedBy` is the task or coverage run that recorded the edge.
- Edges are sorted by path. `recordSelectorEdges` creates or extends a file in exactly this form.
- A file that does not validate, or whose suite is not a tracked test, makes every selection a full run until it is
  fixed, and fails `test/gardeners/a-recorded-selector-edge-is-one-data-file.test.ts`.
