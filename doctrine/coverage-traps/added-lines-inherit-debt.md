- **`diff-coverage` flags added lines, so a restructured untested region inherits its debt at the
  gate. Measure main's coverage of that region before you blame the PR.** Rewriting a
  block converts a silent pre-existing gap into a blocking failure. *(#1399 — every line of the
  comment-assembly block scored 0 hits on origin/main; the PR only moved it)*
