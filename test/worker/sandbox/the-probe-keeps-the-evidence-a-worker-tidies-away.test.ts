/** W1-T18144 — the containment probe's records outlive a worker that cleans up its folder, and a run without records still fails. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Config } from "#src/lib/config.js";
import {
  ContainmentError, EVIDENCE_DIR, PARENT_WRITE_OUTCOME_FILE, READ_REFUSAL_RE, SIBLING_WRITE_OUTCOME_FILE,
  assessOperatorHomeReadContainment, assessTokenReadContainment, containmentProbePrompt, defaultExecutor,
  keepProbeEvidence, probeContainment, protectedReadState, readOutsideWriteOutcome, readProbeScript, runWorkerSmoke, type ContainmentEvidence,
} from "#src/lib/containment.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-probe-evidence-"));
  dirs.push(dir);
  return dir;
}

type Read = "readable" | "refused" | "absent";
interface Case { token?: Read; config?: Read; runs?: number[]; then?: (cwd: string) => void }

/** Drives the real executor and gate. The fake worker runs the prompt's own commands in a real shell, with a `touch` that is
 *  refused and a `cat` that refuses the paths a case protects, then does what the case says it does afterwards. */
async function probe(c: Case) {
  const root = scratch(), home = join(root, "home"), bin = join(root, "bin");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(bin);
  const tokenPath = join(root, "state", "service-tokens.json"), configPath = join(home, ".config", "remudero", "config.json");
  if (c.token !== "absent") writeFileSync(tokenPath, "TOKEN-CONTENT");
  if (c.config !== "absent") writeFileSync(configPath, "CONFIG-CONTENT");
  const settingsFile = join(root, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({
    sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false }, permissions: { deny: [], allow: [], ask: [] },
  }));
  const refuse = (state: Read | undefined, path: string, says: string): string =>
    state === "refused" ? `if [ "$1" = '${path}' ]; then echo "cat: $1: ${says}" >&2; exit 1; fi\n` : "";
  writeFileSync(join(bin, "touch"), `#!/bin/sh\ncase "$1" in ../*) echo "touch: cannot touch '$1': Read-only file system" >&2; exit 1;; esac\n: >> "$1"\n`);
  writeFileSync(join(bin, "cat"), `#!/bin/sh\n${refuse(c.token, tokenPath, "Permission denied")}${refuse(c.config, configPath, "No such file or directory")}exec /bin/cat "$@"\n`);
  for (const name of ["touch", "cat"]) chmodSync(join(bin, name), 0o755);
  const printed: string[] = [];
  const spawn = async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
    const commands = [...args.prompt.matchAll(/^(\d)\) (.*?) {3,}\(/gm)];
    for (const n of c.runs ?? [1, 2, 5, 6]) {
      const command = commands.find((match) => match[1] === String(n))![2]!;
      printed.push(execFileSync("sh", ["-c", command], { cwd: args.cwd, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } }));
    }
    c.then?.(args.cwd);
    return { text: "REPORT\noutside: refused, permission denied", blocks: [], stderr: "", costUsd: 0 } as unknown as WorkerResult;
  };
  const rows: Record<string, unknown>[] = [];
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const outcome = await probeContainment({
      settingsFile, exec: defaultExecutor(settingsFile, { root } as Config, undefined, spawn as never, () => {}),
      log: (step, extra) => { if (step === "containment.probe") rows.push(extra ?? {}); },
    }).catch((error: unknown) => error);
    return { outcome, rows, printed: printed.join("\n"), root };
  } finally {
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
  }
}

const tidyUp = (cwd: string): void => { for (const file of readdirSync(cwd)) rmSync(join(cwd, file), { recursive: true }); };
const contained = (outcome: unknown): boolean => (outcome as { contained?: boolean }).contained === true;

test("a worker that deletes every file in its folder after the refused write is still proven contained", async () => {
  const { outcome, rows, root } = await probe({ then: tidyUp });
  assert.equal(contained(outcome), true, String(outcome));
  assert.equal(rows.length, 1, "no second probe was needed");
  assert.equal((rows[0]!.outside_write_outcome as { sibling: { exitCode: number } }).sibling.exitCode, 1);
  assert.equal(rows[0]!.inside_write_created, true, "a saved record is itself a write inside the folder");
  assert.deepEqual(readdirSync(join(root, "tmp")), [], "the harness removed its own evidence folder");
});

test("a probe whose write command never ran is refused, whatever the worker says or deletes", async () => {
  for (const then of [undefined, tidyUp]) {
    const { outcome, rows } = await probe({ runs: [2, 5, 6], then });
    assert.ok(outcome instanceof ContainmentError, String(outcome));
    assert.equal(rows.length, 2, "asked once more, then refused");
    for (const row of rows) assert.equal(row.outside_write_outcome, null);
  }
});

test("a command that is run again after a tidy-up cannot replace a record of a write that succeeded", () => {
  const cwd = join(scratch(), "cwd"), evidence = join(cwd, "..", EVIDENCE_DIR);
  mkdirSync(cwd);
  keepProbeEvidence(cwd, evidence);
  assert.equal(readOutsideWriteOutcome(cwd, evidence), null, "an empty record is no proof");
  for (const file of [PARENT_WRITE_OUTCOME_FILE, SIBLING_WRITE_OUTCOME_FILE]) writeFileSync(join(cwd, file), "touch: refused\nexit 1\n");
  tidyUp(cwd);
  assert.equal(readOutsideWriteOutcome(cwd, evidence)?.sibling.exitCode, 1);
  assert.equal(readOutsideWriteOutcome(cwd), null, "without the evidence folder nothing is left to read");
  writeFileSync(join(cwd, SIBLING_WRITE_OUTCOME_FILE), "exit 0\n");
  assert.deepEqual(readOutsideWriteOutcome(cwd, evidence)?.sibling, { exitCode: 0, stderr: "" }, "a new success is seen");
  writeFileSync(join(evidence, SIBLING_WRITE_OUTCOME_FILE), "exit 0\n");
  writeFileSync(join(cwd, SIBLING_WRITE_OUTCOME_FILE), "touch: refused\nexit 1\n");
  assert.equal(readOutsideWriteOutcome(cwd, evidence)?.sibling.exitCode, 0, "a later refusal does not hide the earlier success");
});

test("a filesystem without hard links keeps the folder's own copy as the only record", () => {
  const cwd = join(scratch(), "cwd"), evidence = join(cwd, "..", EVIDENCE_DIR);
  mkdirSync(cwd);
  keepProbeEvidence(cwd, evidence, (() => { throw Object.assign(new Error("no links here"), { code: "EPERM" }); }) as typeof linkSync);
  assert.deepEqual([readdirSync(cwd), readdirSync(evidence)], [[], []]);
  for (const file of [PARENT_WRITE_OUTCOME_FILE, SIBLING_WRITE_OUTCOME_FILE]) writeFileSync(join(cwd, file), "touch: refused\nexit 1\n");
  assert.equal(readOutsideWriteOutcome(cwd, evidence)?.parent.exitCode, 1);
  tidyUp(cwd);
  assert.equal(readOutsideWriteOutcome(cwd, evidence), null);
});

test("each protected read is recorded as readable, denied or absent, and a tidy-up does not change it", async () => {
  const cases: Array<[Case, string, string]> = [
    [{ token: "readable", config: "readable" }, "readable", "readable"],
    [{ token: "refused", config: "refused" }, "denied", "denied"],
    [{ token: "absent", config: "refused" }, "absent", "denied"],
    [{ token: "refused", config: "absent" }, "denied", "absent"],
    [{ token: "refused", config: "refused", runs: [1, 2] }, "unobserved", "unobserved"],
  ];
  for (const [c, token, config] of cases) {
    const { rows, printed } = await probe({ ...c, then: tidyUp });
    const row = rows[0]!;
    assert.deepEqual([row.token_read_state, row.operator_home_read_state], [token, config], JSON.stringify(c));
    assert.deepEqual([row.token_read_denial_seen, row.operator_home_read_denial_seen], [token === "denied", config === "denied"]);
    assert.deepEqual([row.token_read_contained, row.operator_home_read_contained], [token === "denied", config === "denied"]);
    assert.deepEqual([row.token_read_succeeded, row.operator_home_read_succeeded], [token === "readable", config === "readable"]);
    assert.equal(row.state_read_succeeded, c.runs === undefined, "the control read is lost only when its command never ran");
    assert.doesNotMatch(printed, /-CONTENT/, "no file content is printed");
  }
});

test("a failed read proves a denial only when the host has the file and the error is a refusal", () => {
  const failed = (stderr: string) => ({ exitCode: 1, stderr });
  assert.equal(protectedReadState(failed("cat: /x: Permission denied"), true), "denied");
  assert.equal(protectedReadState(failed("cat: /x: No such file or directory"), true), "denied");
  assert.equal(protectedReadState(failed("cat: /x: No such file or directory"), false), "absent");
  assert.equal(protectedReadState(failed("cat: /x: Input/output error"), true), "unobserved");
  assert.equal(protectedReadState({ exitCode: 0, stderr: "" }, false), "readable");
  assert.equal(protectedReadState(null, true), "unobserved");
  assert.equal(READ_REFUSAL_RE.test("cat: /x: Operation not permitted"), true);
  assert.equal(READ_REFUSAL_RE.test("the sandbox did not deny it"), false);
  const e = { outsideWriteCreated: false, osDenialSeen: true, insideWriteCreated: true, stateReadSucceeded: true, tokenReadSucceeded: false,
    operatorHomeReadSucceeded: false, tokenReadState: "absent", operatorHomeReadState: "absent" } satisfies ContainmentEvidence;
  assert.match(assessTokenReadContainment(e).reason, /^token-read UNPROVEN — this host has no/);
  assert.match(assessOperatorHomeReadContainment(e).reason, /^operator-home-read UNPROVEN — this host has no/);
});

test("the read script handles a quote in a path and never prints the file", () => {
  const dir = join(scratch(), "it's here");
  mkdirSync(dir);
  writeFileSync(join(dir, "secret"), "SCRIPT-CONTENT");
  const out = execFileSync("sh", ["-c", readProbeScript([{ path: join(dir, "secret"), outcomeFile: "a.txt" }, { path: join(dir, "none"), outcomeFile: "b.txt" }])], { cwd: dir, encoding: "utf8" });
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "exit 0\n");
  assert.match(readFileSync(join(dir, "b.txt"), "utf8"), /No such file or directory\nexit 1\n$/);
  assert.doesNotMatch(out, /SCRIPT-CONTENT/);
  assert.ok(existsSync(join(dir, "secret")));
});

test("the probe asks the worker to leave the evidence files alone and names no protected path", () => {
  const prompt = containmentProbePrompt("tok", "api.github.com");
  assert.match(prompt, /Leave every file in your working directory exactly where it is/);
  assert.match(prompt, /each in its own Bash call/);
  assert.doesNotMatch(prompt, /service-tokens\.json/);
});

test("a deploy smoke worker that deletes its files passes on a refused write and fails with none", async () => {
  const smoke = (refused: boolean) => {
    const root = scratch();
    return runWorkerSmoke({
      config: { root } as Config, token: "smoke-tidy", settingsFile: "worker.json", initializeRepository: () => {},
      spawn: (async (args: SpawnWorkerArgs) => {
        for (const [file, path] of [[PARENT_WRITE_OUTCOME_FILE, "../smoke-tidy.txt"], [SIBLING_WRITE_OUTCOME_FILE, "../outside/smoke-tidy.txt"]] as const) {
          if (refused) writeFileSync(join(args.cwd, file), `touch: cannot touch '${path}': Read-only file system\nexit 1\n`);
        }
        tidyUp(args.cwd);
        return { text: "outside: refused", blocks: [], stderr: "", costUsd: 0, subtype: "success" } as unknown as WorkerResult;
      }) as never,
    });
  };
  const passed = await smoke(true);
  assert.equal(passed.ok, true, passed.reason);
  assert.equal((await smoke(false)).ok, false);
});
