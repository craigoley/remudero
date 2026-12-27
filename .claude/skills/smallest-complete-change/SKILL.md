---
name: smallest-complete-change
description: Make the smallest change that fully solves the task, reusing what the repository already has.
license: MIT
applies-to: implement
---

# Smallest Complete Change

Adapted from DietrichGebert/ponytail v5.4.0 skills/ponytail/SKILL.md (MIT, Copyright (c) 2026 DietrichGebert).

Before editing, read the code the task touches and list every place the change must reach: callers, tests,
fixtures, config, exports. That list is the scope. Features nobody asked for are not.

Then take the first option that fully works:

1. Does it need to exist? Skip options and flexibility the task does not ask for, and name them in one line.
2. Already in this repository (a helper, module, pattern)? Use it the way the surrounding code does.
3. The standard library or the platform? Use it, unless the repository has its own.
4. An installed dependency? Use it. Never add a dependency for a few lines.
5. Otherwise, the minimum new code that works.

- Finish every part the task needs, including callers, tests and fixtures the change breaks.
- No wrapper, option, config or "for later" code nobody asked for. Deletion beats addition.
- A bug fix: find every caller of the function first, then fix the root cause once in the shared code.
- Between options of equal size, take the one that is correct on edge cases.

Never cut: the task's acceptance proofs and declared tests, validation at trust boundaries, error handling that
prevents data loss, security, anything the task asks for.

Inside your REPORT, add one line naming what you skipped or did not check.
