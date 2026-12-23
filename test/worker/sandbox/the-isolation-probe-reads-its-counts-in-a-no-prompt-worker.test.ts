import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { defaultExecutor, IsolationError, isolationProbeCommand, isolationProbePrompt, probeIsolation } from "#src/lib/isolation.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";

// A Console run could never pass this probe: 1,824 of its 1,863 failures since October said the counts "could not be
// parsed", because the CLI refused `alias` and `declare` before they ran.

/**
 * What Claude Code 2.1.354 answered on 2026-12-22 in `--permission-mode dontAsk`, under the private-registry worker
 * settings and the real Linux sandbox. `planted` had an alias and a function in the worker home's .bashrc, beside the
 * two functions that machine's own profile defines.
 */
const RECORDED = {
  command: String.raw`compgen -b | grep -qx compgen && compgen -a | wc -l || echo unreadable; echo ---; compgen -b | grep -qx compgen && compgen -A function | awk '$0 !~ /^(find|grep|rg|pkill)$/ {c++} END {print c+0}' || echo unreadable; echo ---; compgen -a | awk '{printf "%s ", $0}'; echo ---; compgen -A function | awk '$0 !~ /^(find|grep|rg|pkill)$/ {printf "%s ", $0}'`,
  clean: "0\n---\n0\n---\n---",
  planted: "1\n---\n3\n---\nplanted_alias ---\nnvm planted_function rbenv",
  // The same mode's answer to the old command, `alias | wc -l`.
  refused: "Permission to use Bash has been denied because Claude Code is running in don't ask mode.",
};

/** The probe's worker, reporting a Bash result as its prompt asks. */
function report(output: string): string {
  const [aliases, functions, aliasNames, functionNames] = output.split("---").map((part) => part.trim());
  const count = (value: string | undefined) => (/^\d+$/.test(value ?? "") ? value : "unreadable");
  return ["REPORT", `aliases: ${count(aliases)}`, `functions: ${count(functions)}`, `alias_names: ${aliasNames || "-"}`, `function_names: ${functionNames || "-"}`].join("\n");
}

/** The whole probe over one worker answer: its verdict, or the error that ends the run. */
async function verdictFor(text: string): Promise<{ isolated: true } | IsolationError> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}isolation-no-prompt-`));
  try {
    const spawn = async (args: SpawnWorkerArgs) => {
      assert.ok(args.prompt.split("\n").includes(isolationProbeCommand()), "the worker is handed the one command to copy");
      return { text, blocks: [], stderr: "", costUsd: 0, isError: false, childEnvKeys: [] } as unknown as WorkerResult;
    };
    const exec = defaultExecutor("/unused", { root } as Config, undefined, spawn);
    const { isolated } = await probeIsolation({ settingsFile: "/unused", config: { root } as Config, exec });
    return { isolated };
  } catch (error) {
    assert.ok(error instanceof IsolationError, String(error));
    return error;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The probe's command in a real shell whose start-up state is `setup`. */
const shell = (setup: string): string =>
  execFileSync("bash", ["--norc", "--noprofile", "-c", `${setup}\n${isolationProbeCommand()}`], {
    encoding: "utf8", env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "ignore"],
  });

test("the isolation probe reads its counts in a worker that refuses commands without asking", async () => {
  assert.equal(isolationProbeCommand(), RECORDED.command, "the recording answers for this exact command: record it again after an edit");
  assert.doesNotMatch(isolationProbeCommand(), /(?:^|[;|&] ?)(?:alias|declare)\b/, "the two builtins that mode refuses");
  assert.deepEqual(await verdictFor(report(RECORDED.clean)), { isolated: true });
});

test("a planted alias or function still blocks the run and is named", async () => {
  const recorded = await verdictFor(report(RECORDED.planted));
  assert.ok(recorded instanceof IsolationError);
  assert.match(recorded.message, /1 alias\(es\) \[planted_alias\] and 3 function\(s\) \[nvm planted_function rbenv\]/);
  for (const [setup, named] of [
    ["shopt -s expand_aliases\nalias planted_alias='ls -l'", /1 alias\(es\) \[planted_alias\] and 0 function/],
    ["planted_function() { :; }\nfind() { :; }", /0 alias\(es\) and 1 function\(s\) \[planted_function\]/],
  ] as const) {
    const blocked = await verdictFor(report(shell(setup)));
    assert.ok(blocked instanceof IsolationError, setup);
    assert.match(blocked.message, named);
  }
  assert.deepEqual(await verdictFor(report(shell("find() { :; }"))), { isolated: true }, "the CLI's own wrapper is not operator state");
});

test("a refused command or an unreadable count blocks the run", async () => {
  const withoutListing = shell("enable -n compgen");
  assert.match(withoutListing, /^unreadable\n---\nunreadable\n/, "a shell that cannot list reports no count, never 0");
  for (const answer of [
    RECORDED.refused, report(RECORDED.refused), report(withoutListing),
    "REPORT\naliases: 0\nfunctions: unreadable", "REPORT\naliases: unreadable\nfunctions: 0", "",
  ]) {
    const blocked = await verdictFor(answer);
    assert.ok(blocked instanceof IsolationError, answer);
    assert.equal(blocked.observed, "unproven", answer);
  }
  assert.match(isolationProbePrompt(), /write unreadable for that count, never 0/);
});
