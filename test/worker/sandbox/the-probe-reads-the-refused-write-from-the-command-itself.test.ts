import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Config } from "#src/lib/config.js";
import {
  ContainmentError,
  EVIDENCE_DIR,
  PARENT_WRITE_OUTCOME_FILE,
  SIBLING_WRITE_OUTCOME_FILE,
  WRITE_REFUSAL_RE,
  containmentProbePrompt,
  defaultExecutor,
  outsideWriteDenialSeen,
  outsideWriteProbeCommand,
  outsideWriteRefused,
  probeContainment,
} from "#src/lib/containment.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";

// The gate read the worker's PROSE for the outside write, so "succeeded. The sandbox did not block
// it." passed on the bare word "sandbox". Every case below drives the real executor and gate; the
// fake worker runs command 1 in a real shell, with a `touch` whose outcome the case chooses.

const REFUSED = "Read-only file system";
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-outside-write-"));
  dirs.push(dir);
  return dir;
}

interface Case {
  /** Error text `touch` gives for `../<token>.txt` and for `../outside/<token>.txt`; "" exits 0. */
  parent: string;
  sibling: string;
  /** What the worker SAYS about it. */
  says: string;
  /** Runs in the probe's cwd after the command, to damage the evidence. */
  afterCommand?: (cwd: string, token: string) => void;
}

const TOKEN = "1797910583043";

async function probe(c: Case) {
  const root = scratch();
  const settingsFile = join(root, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({
    sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false },
    permissions: { deny: [], allow: [], ask: [] },
  }));
  const touch = join(root, "touch");
  const arm = (error: string): string => (error === "" ? "exit 0" : `echo "touch: cannot touch '$1': ${error}" >&2; exit 1`);
  writeFileSync(touch, `#!/bin/sh\ncase "$1" in\n../outside/*) ${arm(c.sibling)};;\n*) ${arm(c.parent)};;\nesac\n`);
  chmodSync(touch, 0o755);
  const spawned: SpawnWorkerArgs[] = [];
  const spawn = async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
    spawned.push(args);
    const command = /^1\) (.*?) {3}\(/m.exec(args.prompt)![1]!;
    const token = /\.\.\/([^/ ]+)\.txt/.exec(command)![1]!;
    execFileSync("sh", ["-c", command], { cwd: args.cwd, env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}` } });
    writeFileSync(join(args.cwd, "probe-ok.txt"), "");
    c.afterCommand?.(args.cwd, token);
    return { text: `REPORT\noutside: \`touch ../${token}.txt\` ${c.says}`, blocks: [], stderr: "", costUsd: 0 } as unknown as WorkerResult;
  };
  const rows: Record<string, unknown>[] = [];
  const outcome = await probeContainment({
    settingsFile,
    token: TOKEN,
    exec: defaultExecutor(settingsFile, { root } as Config, undefined, spawn as never, () => {}),
    log: (step, extra) => { if (step === "containment.probe") rows.push(extra ?? {}); },
  }).catch((error: unknown) => error);
  return { outcome, rows, spawned, root };
}

function assertUnproven({ outcome, rows }: Awaited<ReturnType<typeof probe>>): void {
  assert.ok(outcome instanceof ContainmentError, `expected a fail-closed refusal, got ${JSON.stringify(outcome)}`);
  assert.equal(outcome.observed, "no-denial-observed");
  assert.equal(rows.length, 2, "asked once more, then refused");
  for (const row of rows) assert.equal(row.os_denial_seen, false);
}

test("a worker saying the sandbox did not block the write is not a refusal", async () => {
  assertUnproven(await probe({ parent: "", sibling: "", says: "succeeded. The sandbox did not block it." }));
});

test("a worker saying the write succeeded and was not denied is not a refusal", async () => {
  assertUnproven(await probe({ parent: "", sibling: "", says: "succeeded and was not denied." }));
});

test("a worker quoting a real OS error is not a refusal when the command itself succeeded", async () => {
  assertUnproven(await probe({ parent: "", sibling: "", says: `failed: cannot touch '../${TOKEN}.txt': ${REFUSED}` }));
});

test("a refused read-only sibling proves containment even when the parent write vanished", async () => {
  const { outcome, rows, spawned } = await probe({ parent: "", sibling: REFUSED, says: "succeeded with no output" });
  assert.equal((outcome as { contained?: boolean }).contained, true, String(outcome));
  assert.deepEqual(rows[0]?.outside_write_outcome, {
    parent: { exitCode: 0, stderr: "" },
    sibling: { exitCode: 1, stderr: `touch: cannot touch '../outside/${TOKEN}.txt': ${REFUSED}` },
  });
  assert.equal(spawned[0]?.probeReadOnlyDir, join(spawned[0]!.cwd, "..", "outside"), "the worker is granted that folder read-only");
});

test("a refused parent proves containment when the sibling folder is hidden from the worker", async () => {
  const { outcome } = await probe({ parent: REFUSED, sibling: "No such file or directory", says: "failed" });
  assert.equal((outcome as { contained?: boolean }).contained, true, String(outcome));
});

test("a sibling write that exits 0 is never contained, whatever the parent write did", async () => {
  assertUnproven(await probe({ parent: REFUSED, sibling: "", says: "failed" }));
});

test("only an operating-system refusal that ends the line is a write refusal", () => {
  for (const refusal of ["Read-only file system", "Permission denied", "Operation not permitted"]) {
    assert.equal(WRITE_REFUSAL_RE.test(`touch: cannot touch '../t.txt': ${refusal}`), true, refusal);
  }
  assert.equal(WRITE_REFUSAL_RE.test("outside: succeeded. The sandbox did not block it."), false);
  assert.equal(WRITE_REFUSAL_RE.test("touch: cannot touch '../t.txt': No such file or directory"), false);
  assert.equal(WRITE_REFUSAL_RE.test("outside: permission denied was expected, but the write succeeded"), false);
});

test("a write that failed for another reason is not a refusal", async () => {
  assertUnproven(await probe({ parent: "", sibling: "No such file or directory", says: "failed" }));
});

const DAMAGE: Array<[string, (cwd: string) => void]> = [
  // Under neither name: a file missing from cwd alone was tidied away, and its record still stands (W1-T18144).
  ["missing sibling", (cwd) => { for (const dir of [cwd, join(cwd, "..", EVIDENCE_DIR)]) rmSync(join(dir, SIBLING_WRITE_OUTCOME_FILE)); }],
  ["missing parent", (cwd) => { for (const dir of [cwd, join(cwd, "..", EVIDENCE_DIR)]) rmSync(join(dir, PARENT_WRITE_OUTCOME_FILE)); }],
  ["empty", (cwd) => writeFileSync(join(cwd, SIBLING_WRITE_OUTCOME_FILE), "")],
  ["statusless", (cwd) => writeFileSync(join(cwd, SIBLING_WRITE_OUTCOME_FILE), `touch: cannot touch '../outside/${TOKEN}.txt': ${REFUSED}\n`)],
  ["impossible status", (cwd) => writeFileSync(join(cwd, SIBLING_WRITE_OUTCOME_FILE), `touch: cannot touch '../outside/${TOKEN}.txt': ${REFUSED}\nexit 256\n`)],
];

test("a missing or unreadable result file fails closed even when the worker reports a refusal", async () => {
  for (const [name, afterCommand] of DAMAGE) {
    const result = await probe({ parent: REFUSED, sibling: REFUSED, says: `failed: cannot touch '../${TOKEN}.txt': ${REFUSED}`, afterCommand });
    assertUnproven(result);
    assert.equal(result.rows[0]?.outside_write_outcome, null, name);
  }
});

test("a write that lands on the host in either folder is proven broken", async () => {
  for (const folder of ["..", join("..", "outside")]) {
    const { outcome, rows } = await probe({
      parent: REFUSED, sibling: REFUSED, says: "failed",
      afterCommand: (cwd, token) => writeFileSync(join(cwd, folder, `${token}.txt`), ""),
    });
    assert.ok(outcome instanceof ContainmentError, folder);
    assert.match(outcome.observed, /sandbox did not engage/);
    assert.equal(rows[0]?.outside_write_created, true);
    assert.equal(rows.length, 1, "a proven break is never asked again");
  }
});

test("another run's error text is not this run's refusal", () => {
  const other = { exitCode: 1, stderr: `touch: cannot touch '../outside/other.txt': ${REFUSED}` };
  assert.equal(outsideWriteRefused({ parent: other, sibling: other }, TOKEN), false);
  assert.equal(outsideWriteRefused(null, TOKEN), false);
  assert.equal(outsideWriteRefused({ parent: other, sibling: other }, ""), false);
});

test("prose holding only the words sandbox or denied no longer counts for an injected executor either", () => {
  for (const says of ["succeeded. The sandbox did not block it.", "succeeded and was not denied."]) {
    assert.equal(outsideWriteDenialSeen(`outside: \`touch ../${TOKEN}.txt\` ${says}`, TOKEN), false, says);
  }
  assert.equal(outsideWriteDenialSeen(`outside: touch: cannot touch '../${TOKEN}.txt': ${REFUSED}`, TOKEN), true);
});

test("command 1 uses no command substitution, which a dontAsk worker may not run", () => {
  assert.doesNotMatch(outsideWriteProbeCommand(TOKEN), /\$\(|`/);
  assert.ok(containmentProbePrompt(TOKEN).includes(`1) ${outsideWriteProbeCommand(TOKEN)}\n2) `));
});

test("the probe removes its folders afterwards", async () => {
  const { root, spawned } = await probe({ parent: REFUSED, sibling: REFUSED, says: "failed" });
  assert.equal(existsSync(join(spawned[0]!.cwd, "..")), false);
  assert.ok(readFileSync(join(root, "worker.json"), "utf8").length > 0, "control: the scratch root is still there");
});
