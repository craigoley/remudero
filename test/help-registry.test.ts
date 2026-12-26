import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { COMMANDS, HANDLERS, USAGE, commandHelp } from "#src/run-task.js";

// W1-T47: COMMANDS is the ONE source of truth `rmd --help` (USAGE) and `rmd <cmd>
// --help` (commandHelp) are BOTH generated from — these tests pin that relationship so
// a future edit can't let the two help surfaces drift apart, or add a dispatched
// command that the registry (and therefore --help) doesn't know about.

const runTaskSrc = readFileSync(fileURLToPath(new URL("../src/run-task.ts", import.meta.url)), "utf8");

test("USAGE is generated FROM COMMANDS — every registry entry's syntax + summary line appears verbatim", () => {
  for (const spec of COMMANDS) {
    assert.ok(
      USAGE.includes(spec.syntax),
      `USAGE is missing the ${spec.name} registry entry's syntax — it must be generated from COMMANDS, not hand-duplicated`,
    );
    assert.ok(
      USAGE.includes(spec.summary),
      `USAGE is missing the ${spec.name} registry entry's summary — the top level must print a summary, not the full detail`,
    );
  }
});

test("USAGE has no stray command lines beyond COMMANDS — same count of 'rmd <name>' lines as registry entries", () => {
  const usageCommandLines = USAGE.split("\n").filter((line) => /^  rmd /.test(line));
  assert.equal(
    usageCommandLines.length,
    COMMANDS.length,
    "USAGE line count must match COMMANDS.length exactly — a mismatch means USAGE has a line the registry doesn't (or vice versa)",
  );
});

test("commandHelp(spec) prints exactly that command's syntax + full detail — no other command's text leaks in", () => {
  for (const spec of COMMANDS) {
    const help = commandHelp(spec);
    assert.ok(help.includes(spec.syntax), `commandHelp for ${spec.name} must include its own syntax`);
    assert.ok(help.includes(spec.detail), `commandHelp for ${spec.name} must include its own full detail`);
    const others = COMMANDS.filter((c) => c.name !== spec.name);
    for (const other of others) {
      // A command's own syntax must not equal another's — otherwise this check is vacuous.
      assert.notEqual(other.syntax, spec.syntax);
    }
  }
});

// W1-T2893: main() no longer dispatches through a flat if-ladder (`if (cmd === "<name>") { ... }`,
// once per verb) that a regex could scan for — every verb's handler is now a HANDLERS map entry
// that src/cli/registry.ts's dispatchCommand resolves `cmd` against. The two tests below replace
// the old source-text scan with a direct structural check of that same map, in BOTH directions:
// a COMMANDS entry with no handler (help promises a verb main() can't run) is exactly as broken
// as a handler with no COMMANDS entry (a live, undocumented, unhelpable verb) — see the ~W1-T2893
// PR body for a captured red run of each direction (drop an entry from either side, run this
// file, get the failure below; restore it, get green again).

test("every COMMANDS entry has a matching HANDLERS entry — the registry can't silently drift from what's actually dispatched", () => {
  const missing = COMMANDS.map((spec) => spec.name).filter((name) => !HANDLERS.has(name));
  assert.deepEqual(
    missing,
    [],
    `COMMANDS lists these verbs but HANDLERS has no entry for them (undispatchable — buildRegistry would already throw at module load): ${JSON.stringify(missing)}`,
  );
});

test("HELP-COVERAGE (the reverse direction): every HANDLERS entry has a COMMANDS entry — no live, undocumented verb", () => {
  const registered = new Set(COMMANDS.map((c) => c.name));
  const undocumented = [...HANDLERS.keys()].filter((name) => !registered.has(name));
  assert.deepEqual(
    undocumented,
    [],
    `verb(s) dispatched via HANDLERS but MISSING a COMMANDS entry (undocumented in rmd --help / rmd <cmd> --help): ${JSON.stringify(undocumented)} — add each to COMMANDS in src/run-task.ts`,
  );
});

test("HANDLERS and COMMANDS name exactly the same number of verbs — a fast sanity check the two directions above aren't each silently vacuous", () => {
  assert.equal(HANDLERS.size, COMMANDS.length, "HANDLERS.size must equal COMMANDS.length");
});

test("`rmd <cmd> --help` is checked BEFORE any verb's business-logic dispatch, so it never spawns a side effect (e.g. `rmd notify --help` must not send a notification)", () => {
  const helpCheckIdx = runTaskSrc.indexOf("COMMANDS.find((c) => c.name === cmd)");
  const dispatchIdx = runTaskSrc.indexOf("await dispatchCommand(cmd, rest, REGISTRY, USAGE)");
  assert.ok(helpCheckIdx >= 0, "main() must look up the command spec for per-command help");
  assert.ok(dispatchIdx >= 0, "main() must still call dispatchCommand for its business-logic dispatch");
  assert.ok(helpCheckIdx < dispatchIdx, "the --help intercept must run before the registry dispatch call");
});

/** One dispatched verb's exit code and everything it printed to stderr. */
async function refusal(t: TestContext, verb: string, rest: string[]): Promise<{ code: number | void; err: string }> {
  const error = t.mock.method(console, "error", () => {});
  const code = await HANDLERS.get(verb)!(rest);
  const err = error.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  error.mock.restore();
  return { code, err };
}

test("an argument error prints that command's own usage, not every command's", async (t) => {
  // Report-only verbs, so a regression that accepts the argument prints a report and changes nothing.
  for (const verb of ["census-membership", "caller-sweep", "board", "rule-efficacy"]) {
    const { code, err } = await refusal(t, verb, ["--no-such-flag"]);
    assert.equal(code, 2, verb);
    assert.match(err, /unexpected argument '--no-such-flag'/, verb);
    assert.ok(err.includes(`usage:\n  ${COMMANDS.find((c) => c.name === verb)!.syntax}\n`), `${verb} prints its own syntax`);
    assert.ok(err.includes(`rmd ${verb} --help`), `${verb} names where its arguments are explained`);
    assert.equal(err.split("\n").filter((line) => /^ {2}rmd /.test(line)).length, 1, `${verb} lists no other command`);
  }
});

test("a verb called without its required argument prints its own usage", async (t) => {
  for (const verb of ["run-task", "review", "receipt"]) {
    const { code, err } = await refusal(t, verb, []);
    assert.equal(code, 2, verb);
    assert.ok(err.includes(COMMANDS.find((c) => c.name === verb)!.syntax), verb);
    assert.ok(!err.includes(USAGE), verb);
  }
});

test("every usageOf call names a registered command, so an argument error can never throw instead of explaining itself", () => {
  const named = [...runTaskSrc.matchAll(/usageOf\("([^"]+)"\)/g)].map((m) => m[1]!);
  assert.ok(named.length > 100, `read ${named.length} usageOf call(s)`);
  const known = new Set<string>(COMMANDS.map((c) => c.name));
  assert.deepEqual([...new Set(named)].filter((name) => !known.has(name)), []);
});
