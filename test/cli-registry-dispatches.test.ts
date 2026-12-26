// test/cli-registry-dispatches.test.ts — W1-T2893: the command registry described the CLI (its
// syntax/summary/detail fields drove `rmd --help`) but did not DISPATCH it — `main()` in
// src/run-task.ts routed every verb through its own 300-line flat if-ladder instead of reading
// the registry. src/cli/registry.ts's `dispatchCommand` is the fix: it resolves a verb name to
// its registered handler and invokes it, so the registry is now the single place a verb turns
// into a function call.
//
// These tests exercise `dispatchCommand`/`buildRegistry` directly, against a small SYNTHETIC
// registry — the falsifying test the task record asks for: a fake handler registered under a
// test name, invoked with the parsed args; an unknown verb producing the same usage text +
// exit code `main()`'s old fallthrough always produced; and a verb whose old branch additionally
// required a positional arg (`cmd === "x" && arg`) falling to that SAME unknown-verb path when
// the arg is missing, byte-identical to today's behavior.

import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildRegistry,
  dispatchCommand,
  UNKNOWN_COMMAND_EXIT_CODE,
  type CommandHandler,
  type CommandSpec,
} from "#src/cli/registry.js";
import { HANDLERS, USAGE as REAL_USAGE, main, prOwnerRecoverCommand, prOwnerRecoverPorts } from "#src/run-task.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const USAGE = "usage:\n  rmd fake-verb   # a synthetic verb this test made up\n";

function spec(name: string): CommandSpec {
  return { name, syntax: `rmd ${name}`, summary: `synthetic ${name}`, detail: `synthetic ${name} detail` };
}

test("dispatchCommand resolves a verb to its registered handler and invokes it with the parsed args", async () => {
  const seen: string[][] = [];
  const handler: CommandHandler = (rest) => {
    seen.push(rest);
    return 0;
  };
  const registry = buildRegistry([spec("fake-verb")], new Map([["fake-verb", handler]]));
  const code = await dispatchCommand("fake-verb", ["--flag", "value"], registry, USAGE);
  assert.equal(code, 0, "the handler's own return value must be dispatchCommand's return value");
  assert.deepEqual(
    seen,
    [["--flag", "value"]],
    "the handler must be invoked exactly once, with argv AFTER the verb token itself (main()'s `rest`)",
  );
});

test("dispatchCommand awaits an async handler and propagates its resolved exit code", async () => {
  const handler: CommandHandler = async (rest) => {
    await Promise.resolve();
    return rest.length === 0 ? 1 : 3;
  };
  const registry = buildRegistry([spec("fake-verb")], new Map([["fake-verb", handler]]));
  assert.equal(await dispatchCommand("fake-verb", [], registry, USAGE), 1);
  assert.equal(await dispatchCommand("fake-verb", ["x"], registry, USAGE), 3);
});

test("an unknown verb prints the given usage text and returns the SAME exit code main()'s old fallthrough always produced", async () => {
  const registry = buildRegistry([spec("fake-verb")], new Map([["fake-verb", () => 0]]));
  const originalError = console.error;
  const printed: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    printed.push(args);
  };
  try {
    const code = await dispatchCommand("totally-unknown-verb", ["--anything"], registry, USAGE);
    assert.equal(code, UNKNOWN_COMMAND_EXIT_CODE);
    assert.equal(code, 2, "must match the literal exit code `console.error(USAGE); process.exit(2);` always used");
    assert.deepEqual(printed, [[USAGE]], "must print exactly the usage text it was given, nothing added or dropped");
  } finally {
    console.error = originalError;
  }
});

test("an undefined cmd (argv had no verb at all) is treated the same as an unknown one, never a crash", async () => {
  const registry = buildRegistry([spec("fake-verb")], new Map([["fake-verb", () => 0]]));
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal(await dispatchCommand(undefined, [], registry, USAGE), UNKNOWN_COMMAND_EXIT_CODE);
  } finally {
    console.error = originalError;
  }
});

test("a verb requiring a positional arg replicates that gate INSIDE its own handler — dispatchCommand itself carries no arg-arity knowledge", async () => {
  // Mirrors run-task.ts's real HANDLERS entries for run-task/review/fix/etc.: the old `if (cmd
  // === "x" && arg)` gate is now reproduced inside the handler closure itself, falling to the
  // exact same usage+exit-2 result a truly unknown verb would.
  const requiresArg: CommandHandler = (rest) => {
    const arg = rest[0];
    if (!arg) {
      console.error(USAGE);
      return UNKNOWN_COMMAND_EXIT_CODE;
    }
    return 0;
  };
  const registry = buildRegistry([spec("needs-arg")], new Map([["needs-arg", requiresArg]]));
  const originalError = console.error;
  const printed: unknown[][] = [];
  console.error = (...args: unknown[]) => printed.push(args);
  try {
    assert.equal(await dispatchCommand("needs-arg", [], registry, USAGE), 2, "missing arg falls to the usage exit code");
    assert.equal(await dispatchCommand("needs-arg", ["present"], registry, USAGE), 0, "a present arg dispatches normally");
    assert.deepEqual(printed, [[USAGE]], "only the missing-arg call prints usage");
  } finally {
    console.error = originalError;
  }
});

test("buildRegistry throws immediately when a COMMANDS entry has no matching handler — registry/dispatch drift is a load-time crash, not a silent gap", () => {
  assert.throws(
    () => buildRegistry([spec("orphan")], new Map()),
    /no registered handler/,
    "a spec with no handler must refuse to build a registry at all",
  );
});

test("--help output is unchanged: dispatchCommand plays no part in the top-level `--help`/`-h`/`help` short-circuit", async () => {
  // `--help`/`-h`/`help` are intercepted in main() BEFORE dispatchCommand is ever called (see
  // test/help-registry.test.ts's ordering test against the real registry) — dispatchCommand has
  // no special case for them at all. Feeding one through here proves that: with no COMMANDS entry
  // named "--help", it resolves exactly like any other unrecognized verb, never like a help verb.
  const registry = buildRegistry([spec("fake-verb")], new Map([["fake-verb", () => 0]]));
  const originalError = console.error;
  const printed: unknown[][] = [];
  console.error = (...args: unknown[]) => printed.push(args);
  try {
    const code = await dispatchCommand("--help", [], registry, USAGE);
    assert.equal(code, UNKNOWN_COMMAND_EXIT_CODE, "dispatchCommand must not special-case --help");
    assert.deepEqual(printed, [[USAGE]]);
  } finally {
    console.error = originalError;
  }
});

async function captureHandler(handlerName: string, rest: string[]): Promise<{ code: number; printed: unknown[][] }> {
  const handler = HANDLERS.get(handlerName);
  assert.ok(handler, `${handlerName} must be registered in the real HANDLERS map`);
  const originalError = console.error;
  const printed: unknown[][] = [];
  console.error = (...args: unknown[]) => printed.push(args);
  try {
    return { code: await handler(rest), printed };
  } finally {
    console.error = originalError;
  }
}

test("real HANDLERS preserve the old required-positional fallthrough for arg-gated verbs", async () => {
  const requiresArg = [
    "note",
    "wipe-test",
    "run-task",
    "review",
    "dep-review",
    "receipt",
    "replay",
    "fix",
    "correct",
    "approve",
    "reframe",
  ];

  for (const name of requiresArg) {
    const { code, printed } = await captureHandler(name, []);
    assert.equal(code, 2, `${name} with no positional arg must return the usage exit code`);
    assert.equal(printed.length, 1, name);
    assert.match(String(printed[0]![0]), new RegExp(`^usage:\\n  rmd ${name} [^\\n]*\\n\\nSee \`rmd ${name} --help\``), `${name} must print its own usage`);
  }
});

test("real HANDLERS route malformed args into their command validators before side effects", async () => {
  const cases: Array<{ name: string; rest: string[]; pattern: RegExp }> = [
    { name: "note", rest: ["W1-T2893"], pattern: /rmd note: <id> and <text\.\.\.> are both required/ },
    { name: "run-task", rest: ["W1-T2893", "--bogus"], pattern: /rmd run-task: unexpected argument '--bogus'/ },
    { name: "receipt", rest: ["1", "--bogus"], pattern: /rmd receipt: unexpected argument '--bogus'/ },
    { name: "replay", rest: ["2026-09-10"], pattern: /usage: rmd replay/ },
    { name: "fix", rest: ["not-a-number"], pattern: /not a valid PR number/ },
    { name: "correct", rest: ["W1-T2893", "--bogus"], pattern: /rmd correct: unexpected argument '--bogus'/ },
    { name: "approve", rest: ["P1", "--bogus"], pattern: /rmd approve: unexpected argument '--bogus'/ },
    { name: "reframe", rest: ["P1", "--bogus"], pattern: /rmd reframe: unexpected argument '--bogus'/ },
  ];

  for (const { name, rest, pattern } of cases) {
    const { code, printed } = await captureHandler(name, rest);
    assert.equal(code, 2, `${name} malformed args must return the usage exit code`);
    assert.match(String(printed[0]?.[0] ?? ""), pattern, `${name} should reject before real side effects`);
  }
});

test("W1-T12114 the registered command calls the recovery apply module", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { write: (t: string) => void out.push(t), error: (t: string) => void err.push(t) };
  for (const argv of [[], ["4851"], ["4851", "--authorize", "--apply"], ["4851", "--apply", "--bogus"]]) {
    assert.equal(await prOwnerRecoverCommand(argv, io), 2, JSON.stringify(argv));
  }
  assert.match(err.join("\n"), /rmd pr-owner-recover <pr-number> --authorize/);

  const root = fs.mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t12114-cli-`));
  try {
    const repo = "craigoley/remudero";
    const ledgerPath = join(root, "state", "ledger.ndjson");
    const head = "a".repeat(40);
    const base = "c".repeat(40);
    const branch = "run-W1-T9001-1";
    const run = "SWEEP-1";
    const task = "W1-T9001";
    const roundStart = Date.parse("2026-11-16T21:00:00.000Z");
    const round = `${run}:1:${roundStart + 500}`;
    const iso = (ms: number) => new Date(ms).toISOString();
    fs.mkdirSync(join(root, "state"), { recursive: true });
    fs.mkdirSync(join(root, "repos", "remudero"), { recursive: true });
    fs.writeFileSync(ledgerPath, `${JSON.stringify({ ts: iso(roundStart), step: "fix.dispatch", run_id: run, task_id: task, pr_number: 4851 })}\n{"step":"fix.dispatch" torn\n`);
    const github = async (args: string[]) => {
      if (args[1] === "user") return { login: "craig" };
      if (String(args[1]).endsWith("/permission")) return { permission: "admin" };
      return { number: 4851, head: { sha: head, ref: branch }, base: { sha: base, repo: { full_name: repo } } };
    };
    const config = () => ({ ledgerPath, root });
    const code = await prOwnerRecoverCommand(["4851", "--authorize", "--repo", repo, "--task", task, "--run", run, "--round", round,
      "--head", head, "--base", base, "--branch", branch, "--reason", "dead worker"], { ...io, config, gh: github });
    assert.equal(code, 1);
    assert.match(JSON.parse(out.pop()!).reason, /^fleet_automation_actor:test$/);

    const ports = prOwnerRecoverPorts(repo, { ledgerPath, root, gh: github });
    assert.equal(ports.repoDir, join(root, "repos", "remudero"));
    assert.equal(ports.inflightDir, join(root, "state", "inflight"));
    const read = await ports.readLedger();
    assert.equal(read.ok, false, "a torn line makes the read incomplete");
    assert.equal(read.rows.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("real HANDLERS load heavy drain glue before its validator rejects malformed args", async () => {
  const { code, printed } = await captureHandler("drain", ["--bogus"]);
  assert.equal(code, 2);
  assert.match(String(printed[0]?.[0] ?? ""), /rmd drain: unexpected argument '--bogus'/);
});

test("real HANDLERS load heavy daemon glue before its validator rejects malformed args", async () => {
  const handler = HANDLERS.get("daemon");
  assert.ok(handler, "daemon must be registered in the real HANDLERS map");
  const originalWriteSync = fs.writeSync;
  const printed: string[] = [];
  const mutableFs = fs as typeof fs & { writeSync: typeof fs.writeSync };
  mutableFs.writeSync = ((fd: number, buffer: string | NodeJS.ArrayBufferView, ...args: unknown[]) => {
    if (fd === 2) {
      const text =
        typeof buffer === "string"
          ? buffer
          : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).toString("utf8");
      printed.push(text);
      return text.length;
    }
    return (originalWriteSync as unknown as (...xs: unknown[]) => number)(fd, buffer, ...args);
  }) as typeof fs.writeSync;
  syncBuiltinESMExports();
  try {
    assert.equal(await handler(["--bogus"]), 2);
    assert.match(printed.join(""), /rmd daemon: unexpected argument '--bogus'/);
  } finally {
    mutableFs.writeSync = originalWriteSync;
    syncBuiltinESMExports();
    delete process.env.REMUDERO_DAEMON_PROCESS;
  }
});

test("real HANDLERS decode the automated retro env before invoking retroCommand", async () => {
  const handler = HANDLERS.get("retro");
  assert.ok(handler, "retro must be registered in the real HANDLERS map");
  const saved = process.env.RMD_AUTOMATED_RETRO_DECISION;
  process.env.RMD_AUTOMATED_RETRO_DECISION = "not-json";
  try {
    await assert.rejects(async () => {
      await handler(["--dry-run"]);
    }, /RMD_AUTOMATED_RETRO_DECISION is not valid JSON/);
  } finally {
    if (saved === undefined) delete process.env.RMD_AUTOMATED_RETRO_DECISION;
    else process.env.RMD_AUTOMATED_RETRO_DECISION = saved;
  }
});

test("main dispatches unknown verbs through dispatchCommand and exits with its code", async (t) => {
  class ExitCalled extends Error {
    constructor(public readonly code: number | undefined) {
      super(`process.exit(${code})`);
    }
  }

  const savedArgv = process.argv;
  const savedToken = process.env.GH_TOKEN;
  const printed: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => printed.push(args));
  t.mock.method(process, "exit", ((code?: number): never => {
    throw new ExitCalled(code);
  }) as typeof process.exit);

  try {
    process.env.GH_TOKEN = "already-present";
    process.argv = ["node", "run-task.js", "not-a-real-verb"];
    let caught: unknown;
    await main({ checkFreshness: () => ({ status: "guarded" }) }).catch((err) => {
      caught = err;
    });
    assert.ok(caught instanceof ExitCalled, `main() must exit through dispatchCommand; got ${String(caught)}`);
    assert.equal(caught.code, UNKNOWN_COMMAND_EXIT_CODE);
    assert.deepEqual(printed, [[REAL_USAGE]]);
  } finally {
    process.argv = savedArgv;
    if (savedToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = savedToken;
  }
});

test("main dispatches selected registry shadow capture and observation before freshness side effects", async t => {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-shadow-dispatch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const registry = join(root, "private-registry.yaml"), session = join(root, "session.json");
  fs.writeFileSync(registry, "instances:\n  core:\n    github_repo: craigoley/remudero\n    mode: shadow\n", { mode: 0o600 });
  class ExitCalled extends Error {
    constructor(readonly code: number | undefined) { super(`process.exit(${code})`); }
  }
  t.mock.method(process, "exit", ((code?: number): never => { throw new ExitCalled(code); }) as typeof process.exit);
  const printed: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { printed.push(args.join(" ")); });
  const savedArgv = process.argv;
  const freshness = () => { assert.fail("shadow inspection must bypass freshness and legacy side effects"); };
  const invoke = async (args: string[], code: number) => {
    process.argv = ["node", "run-task.js", "inspect", "selected-registry-shadow", ...args];
    await assert.rejects(main({ checkFreshness: freshness, checkServiceFreshness: freshness,
      dispatch: () => { assert.fail("shadow inspection must use the real maintained registry"); } }),
    (error: unknown) => error instanceof ExitCalled && error.code === code);
  };
  try {
    await invoke(["--capture", "--session", session, "--registry", registry], 2);
    assert.equal(fs.existsSync(session), false, "path presence cannot enable shadow qualification");
    await invoke(["--shadow", "--capture", "--session", session, "--registry", registry], 0);
    const pin = printed[0]!;
    assert.match(pin, /^[a-f0-9]{64}$/);
    assert.equal(JSON.parse(fs.readFileSync(session, "utf8")).initial, "ready");
    await invoke(["--shadow", "--session", session, "--pin", pin, "--consumer", "heartbeat",
      "--instance", "core", "--repository", "craigoley/remudero", "--namespace", "host"], 0);
    const row = JSON.parse(fs.readFileSync(session + ".observations", "utf8"));
    assert.equal(row.action, "heartbeat");
    assert.equal(row.selected_state, "ready");
    assert.equal(row.selected_outcome, "would-observe");
    assert.equal(row.publication_permission, "not-granted");
    assert.equal(printed.length, 1);
  } finally { process.argv = savedArgv; }
});
