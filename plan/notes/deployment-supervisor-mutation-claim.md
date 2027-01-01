# Deployment supervisor mutation claim

I read `test/deployment-supervisor.test.ts` at PR #25764 head
`e083ebf44fe211e16cb43d79f203a5db5b6d8fd1`. Line 233 closes the command-log
assertion that starts at line 229.

MUTANT-HARNESS: The test relies on its assertions to catch regressions. It never writes or runs a source mutant through `writeMutantModule`.

The fixture runs the checked-in `deploy/deployment-supervisor.sh` with Bash
at `test/deployment-supervisor.test.ts:121–128`. Its command shims supply
fixture responses and log invocations. At lines 226–228, the test writes
the same signed request back and expects the second run to report `replayed`.
The assertion at lines 229–233 checks that the log contains exactly one
pull, recycle, and verification with the expected arguments. These checks
exercise replay refusal and recycler arguments against the original script.

On `origin/main`, `test/helpers/mutant-module.ts:98–104` writes changed module
source to a temporary file and returns its path. The test in
`test/a-hand-rolled-mutation-test-collides-with-the-real-harness.test.ts:121–144`
checks that its mutation changes the source, imports the written copy, and
asserts the resulting behavior. The supervisor test supplies behavioral
coverage without that mutation evidence.

The filed proof matches the literal marker `RULING: (REWRITE|DROP)` using
basic grep syntax. The decision appears on the final line.

RULING: DROP the mutation claim
