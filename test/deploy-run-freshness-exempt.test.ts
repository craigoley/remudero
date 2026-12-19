import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { CLI_EXIT_UNHANDLED_REJECTION, installUnhandledRejectionGuard, main } from "../src/run-task.js";
import { treeFfSafe } from "../src/lib/deployer.js";
import { checkCliFreshness } from "../src/lib/self-sync.js";
import { ledgerFreshnessExemption, READ_ONLY_FRESHNESS_EXEMPT_VERBS } from "#src/run-task.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// ── THE CIRCULAR REFUSAL ─────────────────────────────────────────────────────────────
// `deploy-run` is the deploy supervisor's cycle — the com.remudero.supervisor launchd unit
// invokes it every 120s — and its whole purpose is to fast-forward a stale checkout. But
// `checkCliFreshness` refuses when the tree is BEHIND *and* DIRTY (self-sync.ts:164-176),
// and `main()`'s entry gate (run-task.ts:10890) turned that into `process.exit(1)` BEFORE
// `deployRunCommand` (run-task.ts:6278) was ever entered. The verb that exists to fix
// staleness was refused for being stale. Reproduced live:
//
//   rmd is behind origin/main (e9fa9ac..97e6857) and the working tree has uncommitted
//   changes -- refusing to auto-sync
//
// The ledger carries ZERO deploy.* events across the live file and all 661 rotations.
//
// The outer gate is redundant here because the deployer owns a strictly better one:
// `treeFfSafe` (deployer.ts:102) refuses only when a locally-modified path is ALSO in the
// incoming diff, and it sits directly in front of `pullFf()` (deployer.ts:236-251). The
// blunt gate fired first, which is why the precise one had never run.

// W1-T11337: `main()` installs the process-wide rejection guard on its FIRST call, and that guard
// captures `process.exit` at install time -- inside a test that has mocked it. The retained mock
// then throws from a later escaped rejection and hides the real failure. Install a stable,
// test-local guard first (the production one is idempotent per target, so main()'s install is a
// no-op), record what escapes, and fail file teardown if anything did.
const escapedRejections: string[] = [];
const escapedReasons: unknown[] = [];
let escapedRejectionHandler: ((reason: unknown) => void) | undefined;
installUnhandledRejectionGuard({
  // Use the real target so main()'s default install sees this guard and stays idempotent.
  // The injected seams keep an escaped rejection observable without exiting the test process.
  target: process,
  log: (reason) => {
    escapedReasons.push(reason);
  },
  error: () => {},
  exit: (code) => {
    escapedRejections.push(`exit ${code}`);
  },
});
escapedRejectionHandler = process.listeners("unhandledRejection").at(-1) as
  | ((reason: unknown) => void)
  | undefined;

// W1-T12527: the deploy-run cases below set HOME (and clear the instance-registry selectors) so the
// in-process `main()` reads nothing from the host it runs on. Snapshot those values once, restore
// them after every case, and again in `after()` as the backstop.
const ISOLATED_ENV_KEYS = ["HOME", "RMD_SELECTED_INSTANCE_REGISTRY", "RMD_INSTANCE_REGISTRY"] as const;
const originalEnv: Record<string, string | undefined> = Object.fromEntries(
  ISOLATED_ENV_KEYS.map((key) => [key, process.env[key]]),
);
function restoreIsolatedEnv(): void {
  for (const key of ISOLATED_ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
}

after(() => {
  restoreIsolatedEnv();
  assert.deepEqual(
    escapedReasons.map((r) => String((r as Error)?.stack ?? r)),
    [],
    "an unhandled rejection escaped from the in-process CLI calls in this file",
  );
});

class ProcessExitCalled extends Error {
  constructor(public code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

/** The exact shape `checkCliFreshness` returns for a behind-AND-dirty checkout. */
const REFUSED_BEHIND_AND_DIRTY = () =>
  ({
    status: "refused" as const,
    reason: "dirty" as const,
    message:
      "rmd is behind origin/main (e9fa9ac..97e6857) and the working tree has uncommitted " +
      "changes -- refusing to auto-sync (never mutating uncommitted local state).",
  });

// W1-T1134: the shape `checkCliFreshness` returns for the daemon's OWN boot state --
// `deploy/entrypoint.sh` runs `git checkout --detach <target>` on every restart, so `branch` is
// `undefined` (self-sync.ts:392-404) and the message names "a DETACHED HEAD", not a branch.
const REFUSED_DETACHED_AND_BEHIND = () =>
  ({
    status: "refused" as const,
    reason: "off-main" as const,
    message:
      "rmd is behind origin/main (c66b504..2e93251) but this checkout is on a DETACHED HEAD, " +
      "not `main` -- refusing to auto-sync (never moving a ref that is not main). Self-sync " +
      "exists to keep the operator's own `main` checkout fresh; fast-forwarding here would " +
      "move your work's base out from under it. Run `rmd sync` yourself if that is really " +
      "what you want.",
  });

/** Drives `main()` for one verb with the freshness check pinned to the refusal (default: the
 *  behind-and-dirty shape; W1-T1134's tests pass {@link REFUSED_DETACHED_AND_BEHIND} — the
 *  daemon's own boot-state shape), and reports whether the process exited (the gate fired) or
 *  execution continued into the verb. */
async function runVerbUnderRefusal(
  t: { mock: { method: typeof import("node:test").mock.method } },
  argv: string[],
  checkFreshness: typeof checkCliFreshness = REFUSED_BEHIND_AND_DIRTY,
  dispatch?: NonNullable<Parameters<typeof main>[0]>["dispatch"],
): Promise<{ exited: boolean; code?: number; errs: string[]; reached: boolean }> {
  const errs: string[] = [];
  t.mock.method(
    process,
    "exit",
    ((code?: number): never => {
      throw new ProcessExitCalled(code);
    }) as typeof process.exit,
  );
  t.mock.method(console, "error", (...a: unknown[]) => {
    errs.push(a.map(String).join(" "));
  });
  const originalArgv = process.argv;
  process.argv = ["node", "run-task.js", ...argv];
  try {
    let caught: unknown;
    await main({ checkFreshness, ...(dispatch ? { dispatch } : {}) }).catch((e) => {
      caught = e;
    });
    const exited = caught instanceof ProcessExitCalled;
    const code = exited ? (caught as ProcessExitCalled).code : undefined;
    // The gate's refusal is identified by its own message. If execution got past the gate,
    // that message is absent — whatever happens later in the verb is a different failure.
    const gateRefused = errs.some((e) => e.includes("refusing to auto-sync"));
    return { exited, code, errs, reached: !gateRefused };
  } finally {
    process.argv = originalArgv;
  }
}

// ── VALIDATION 4: deploy-run ENTERS its own logic ────────────────────────────────────
/** W1-T12527: runs `main()` for `deploy-run --dry-run` with HOME, the instance config and the state
 *  root all under a temp dir, so `deployRunCommand` stops at its own no-op (no install checkout under
 *  the empty state root) before any host config, install root, launchd/process-table or ledger read.
 *  `homeFor` picks HOME: a fresh empty dir, or a path that fails on any read. The environment is
 *  restored in `finally`, whatever happens. */
async function runDeployRunIsolated(
  t: { mock: { method: typeof import("node:test").mock.method } },
  homeFor: (scratch: string) => string,
): Promise<Awaited<ReturnType<typeof runVerbUnderRefusal>> & { logs: string[]; home: string }> {
  const scratch = mkdtempSync(join(tmpdir(), "rmd-w1-t12527-"));
  const stateRoot = join(scratch, "state-root");
  mkdirSync(stateRoot);
  const home = homeFor(scratch);
  const logs: string[] = [];
  t.mock.method(console, "log", (...a: unknown[]) => {
    logs.push(a.map(String).join(" "));
  });
  process.env.HOME = home;
  delete process.env.RMD_SELECTED_INSTANCE_REGISTRY;
  delete process.env.RMD_INSTANCE_REGISTRY;
  try {
    const r = await runVerbUnderRefusal(t, ["deploy-run", "--dry-run", "--state-root", stateRoot]);
    return { ...r, logs, home };
  } finally {
    restoreIsolatedEnv();
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("W1-T12527 criterion 1: deploy-run on a behind-and-dirty checkout is NOT refused by the entry gate — it reaches its own logic without reading the host", async (t) => {
  const r = await runDeployRunIsolated(t, (scratch) => {
    const home = join(scratch, "home");
    mkdirSync(home);
    return home;
  });

  // THE ASSERTION THAT MATTERS: the gate's refusal message never appears, so execution
  // continued past run-task.ts:10890 into deployRunCommand rather than exiting there.
  assert.ok(
    r.reached,
    `the freshness refusal must NOT fire for deploy-run; stderr was ${JSON.stringify(r.errs)}`,
  );
  assert.ok(
    !r.errs.some((e) => e.includes("refusing to auto-sync")),
    "the circular refusal is gone",
  );
  // deployRunCommand's own no-op answered, from the temp state root alone.
  assert.ok(
    r.logs.some((l) => l.includes("### rmd deploy-run — no-op")),
    `deployRunCommand must have run to its own no-op; stdout was ${JSON.stringify(r.logs)}`,
  );
});

test("W1-T12527 criterion 2: HOME and the instance config on a path that fails on any read give the same result", async (t) => {
  // HOME is a regular FILE, so `<HOME>/.config/remudero/config.json` fails ENOTDIR on every read.
  const r = await runDeployRunIsolated(t, (scratch) => {
    const home = join(scratch, "home-is-a-file");
    writeFileSync(home, "not a directory\n", "utf8");
    return home;
  });

  assert.ok(r.reached, `the freshness refusal must NOT fire for deploy-run; stderr was ${JSON.stringify(r.errs)}`);
  assert.ok(
    r.logs.some((l) => l.includes("### rmd deploy-run — no-op")),
    `an unreadable HOME must not change the outcome; stdout was ${JSON.stringify(r.logs)}`,
  );
  // No escaped rejection: the file's own guard recorded none (after() fails the file otherwise).
  assert.deepEqual(escapedReasons, []);
});

test("W1-T12527 criterion 3: the deploy-run cases leave the host environment as they found it", async (t) => {
  // The same cases pass on any host because each one supplies its own HOME, config and state root;
  // what they must not do is leak that HOME into the next case or the process.
  await runDeployRunIsolated(t, (scratch) => {
    const home = join(scratch, "home");
    mkdirSync(home);
    return home;
  });
  for (const key of ISOLATED_ENV_KEYS) {
    assert.equal(process.env[key], originalEnv[key], `${key} is restored after the isolated deploy-run case`);
  }
});

// ── VALIDATION 7: REGRESSION LOCK — every other verb still refuses ───────────────────
test("REGRESSION LOCK: a plan-reading verb still refuses on a behind-and-dirty checkout — the gate was narrowed, not removed", async (t) => {
  const r = await runVerbUnderRefusal(t, ["lint-plan"]);

  assert.ok(r.exited, "lint-plan still exits at the gate");
  assert.equal(r.code, 1, "and exits 1, exactly as before");
  assert.ok(
    r.errs.some((e) => e.includes("refusing to auto-sync")),
    "the operator still gets the remedy message — a stale plan gives a wrong answer",
  );
});

test("REGRESSION LOCK: `deploy` (the marker-writing operator trigger) is NOT exempted — only deploy-run is", async (t) => {
  const r = await runVerbUnderRefusal(t, ["deploy"]);

  assert.ok(r.exited, "`rmd deploy` still exits at the gate");
  assert.equal(r.code, 1);
  assert.ok(
    r.errs.some((e) => e.includes("refusing to auto-sync")),
    "deploy is an interactive operator trigger with a human present to act on the remedy",
  );
});

// ── VALIDATIONS 5 & 6: the guard that REPLACES the outer gate ───────────────────────
// After this change `treeFfSafe` is the only thing between a dirty tree and a bad
// fast-forward, so both directions of its predicate are pinned here.

test("deployer guard: a dirty path that IS in the incoming diff conflicts — this is what replaces the outer gate", () => {
  const r = treeFfSafe({
    dirtyFiles: ["src/lib/deployer.ts", "DECISIONS.md"],
    incomingFiles: ["src/lib/deployer.ts", "README.md"],
  });

  assert.equal(r.ok, false, "a locally-modified file that the fast-forward would overwrite must abort");
  assert.deepEqual(r.conflicting, ["src/lib/deployer.ts"], "and it names exactly the conflicting path");
});

test("deployer guard: a dirty path NOT in the incoming diff proceeds — the case blocked for five days", () => {
  // This is the live shape: the canonical checkout is dirty with the daemon's own writes
  // (DECISIONS.md, plan/feedback/*.yaml, state/) while the incoming diff touches src/.
  const r = treeFfSafe({
    dirtyFiles: ["DECISIONS.md", "plan/feedback/fb-1784770185732-e025c1.yaml"],
    incomingFiles: ["src/lib/sweep.ts", "test/sweep.test.ts"],
  });

  assert.equal(r.ok, true, "dirt that the fast-forward does not touch must NOT block the deploy");
  assert.deepEqual(r.conflicting, [], "nothing conflicts");
});

// ── W1-T1134: THE GATE REFUSES READ-ONLY VERBS ON THE ONE HOST THAT HOLDS THEIR DATA ─────
//
// `deploy/entrypoint.sh` runs `git checkout --detach <target>` on every daemon boot, so the
// daemon's own checkout is detached by design. `checkCliFreshness`'s off-main arm refuses a
// detached-and-behind checkout — correctly, for a verb that DECIDES from the plan and then
// ACTS — but `main()`'s blanket `else` escalated that into `process.exit(1)` for `doctor` and
// `status` too, which only read the ledger/state/plan and print. That left the daemon host
// without its own diagnostic instrument in exactly the window (a restart, before the next
// merge to `main`) an operator reaches for one.
//
// This does not touch `checkCliFreshness` itself (self-sync.ts, W1-T446's territory) — only
// where `main()` applies its result. `doctor`/`status` are exempted by a DECLARED list
// (`READ_ONLY_FRESHNESS_EXEMPT_VERBS` in run-task.ts), the same shape as the existing
// `deploy-run`/`sync` carve-outs just above, not a heuristic over the verb name or a
// `--dry-run` flag sniff.

test("W1-T1134: a read-only verb runs from a detached checkout that is behind", async (t) => {
  // `doctor`'s own unknown-argument guard exits 64 (DOCTOR_USAGE_EXIT — doctor.ts:68, chosen so
  // "any exit code but 0/1/2/64 always means a check failed and never a typo"); `status` shares
  // the ordinary `unknownArgError` exit 2. Different codes, same point: each is the VERB'S own
  // arg guard answering, not the gate.
  for (const [verb, expectCode] of [
    ["doctor", 64],
    ["status", 2],
  ] as const) {
    // A deliberately invalid flag (same trick test/sync-freshness-exempt.test.ts uses): past
    // the gate, doctorCommand/statusCommand's own unknown-argument guard answers immediately,
    // before either reads real ledger/state files or (for `status`) writes its cache — so this
    // proves the gate was cleared without touching any real state on disk.
    const r = await runVerbUnderRefusal(t, [verb, "--not-a-real-flag"], REFUSED_DETACHED_AND_BEHIND);

    assert.ok(
      r.reached,
      `${verb} on a detached-and-behind checkout must NOT be refused by the entry gate; ` +
        `stderr was ${JSON.stringify(r.errs)}`,
    );
    assert.ok(
      !r.errs.some((e) => e.includes("DETACHED HEAD")),
      `${verb} must never see the gate's off-main refusal message`,
    );
    // Execution really reached the verb's own dispatch: its unknown-argument guard fired.
    assert.ok(r.exited, `${verb} still exits — through the verb's own arg guard, not the gate`);
    assert.equal(r.code, expectCode, `${verb} exits with its own unknown-argument code`);
  }
});

test("W1-T1134: a dispatching verb still refuses on the same checkout", async (t) => {
  // Reuses the detached-and-behind refusal, not the dirty one — this is the shape the task
  // record measured live: "rmd is behind origin/main (...) but this checkout is on a
  // DETACHED HEAD". A dispatching verb (one that reads the plan and then ACTS on it) must
  // still be refused before it ever reaches its own logic.
  for (const argv of [["lint-plan"], ["run-task", "T1"], ["triage"], ["fix", "1"], ["drain"]]) {
    const r = await runVerbUnderRefusal(t, argv, REFUSED_DETACHED_AND_BEHIND);

    assert.ok(r.exited, `\`rmd ${argv.join(" ")}\` still exits at the gate`);
    assert.equal(r.code, 1, "and exits 1, exactly as before");
    assert.ok(
      r.errs.some((e) => e.includes("DETACHED HEAD")),
      `\`rmd ${argv.join(" ")}\` still gets the remedy message — a stale plan gives a wrong answer`,
    );
  }
});

test("W1-T1134: the exempt set is declared, not inferred from the verb name", async (t) => {
  // `sweep`/`inbox` both have a genuinely read-only `--dry-run` form, and the task record's
  // design (ii) explicitly refuses to exempt them: a flag can be absent and the verb still
  // dispatch, so exempting the VERB would also exempt its non-dry-run (real) dispatch. Passing
  // `--dry-run` here must NOT be enough to pass the gate — proving the exemption is keyed on the
  // declared verb list, never on "does this invocation look read-only".
  for (const argv of [["sweep", "--dry-run"], ["inbox", "--dry-run"]]) {
    const r = await runVerbUnderRefusal(t, argv, REFUSED_DETACHED_AND_BEHIND);

    assert.ok(r.exited, `\`rmd ${argv.join(" ")}\` still exits at the gate despite --dry-run`);
    assert.equal(r.code, 1);
    assert.ok(
      r.errs.some((e) => e.includes("DETACHED HEAD")),
      `--dry-run alone must not exempt \`rmd ${argv.join(" ")}\` — only the declared list does`,
    );
  }
});

/** A real origin + a real clone, the clone one commit BEHIND — mirrors
 *  test/self-sync-branch-guard.test.ts's own fixture (that file sits outside this task's
 *  `files:` scope; this is a fresh, minimal copy of the same shape, not an import from it). */
function behindFixture(materialAdvance = false): { originDir: string; localDir: string } {
  const git = (dir: string, args: string[]): string => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t1134-"));
  const originDir = join(root, "origin");
  const localDir = join(root, "local");
  mkdirSync(join(originDir, "plan"), { recursive: true });
  if (materialAdvance) mkdirSync(join(originDir, "src"), { recursive: true });
  git(originDir, ["init", "--quiet", "-b", "main"]);
  git(originDir, ["config", "user.email", "test@example.com"]);
  git(originDir, ["config", "user.name", "Test"]);
  writeFileSync(join(originDir, "plan", "tasks.yaml"), "- id: T1\n  title: \"origin\"\n  repo: remudero\n  type: implement\n", "utf8");
  if (materialAdvance) writeFileSync(join(originDir, "src", "main.ts"), "export const value = 1;\n", "utf8");
  git(originDir, ["add", "."]);
  git(originDir, ["commit", "--quiet", "-m", "init"]);
  execFileSync("git", ["clone", "--quiet", originDir, localDir], { encoding: "utf8" });
  git(localDir, ["config", "user.email", "test@example.com"]);
  git(localDir, ["config", "user.name", "Test"]);
  writeFileSync(join(originDir, "plan", "tasks.yaml"), "- id: T1\n  title: \"newer\"\n  repo: remudero\n  type: implement\n", "utf8");
  if (materialAdvance) writeFileSync(join(originDir, "src", "main.ts"), "export const value = 2;\n", "utf8");
  git(originDir, ["add", "."]);
  git(originDir, ["commit", "--quiet", "-m", "newer"]);
  return { originDir, localDir };
}

test("W1-T1134: the freshness predicate is unchanged by this task", () => {
  // This task changes only WHERE main()'s gate applies (the verb dispatch), never WHAT
  // `checkCliFreshness` decides — design (i) of the task record, and self-sync.ts is not in
  // this task's `files:` at all. Drives the real predicate directly, on a real detached-and-
  // behind repo, and pins it to the exact contract W1-T445 established: still `refused`, still
  // reason `off-main`, still names "a DETACHED HEAD" and the `git pull --ff-only` remedy.
  const { localDir } = behindFixture(true);
  execFileSync("git", ["checkout", "--quiet", "--detach", "HEAD"], { cwd: localDir, encoding: "utf8" });

  const result = checkCliFreshness(localDir, {}, { say: () => {}, warn: () => {} });

  assert.equal(result.status, "refused");
  assert.equal(result.status === "refused" ? result.reason : undefined, "off-main");
  assert.match(result.status === "refused" ? result.message : "", /DETACHED HEAD/);
  assert.match(result.status === "refused" ? result.message : "", /git pull --ff-only/);
});

test("W1-T1134: the existing deploy-run and sync carve-outs are unchanged", async (t) => {
  // Same detached-and-behind refusal the new doctor/status exemption is proven against above —
  // `deploy-run` and `sync` must keep bypassing the gate exactly as they did before this task
  // (design iv/v of the task record touches neither carve-out). Invalid flags, same trick as
  // the doctor/status case above and as test/sync-freshness-exempt.test.ts, so neither verb's
  // real logic (a real fast-forward / a real sync classification) ever runs.
  for (const argv of [["deploy-run", "--not-a-real-flag"], ["sync", "--not-a-real-flag"]]) {
    const r = await runVerbUnderRefusal(t, argv, REFUSED_DETACHED_AND_BEHIND);

    assert.ok(
      r.reached,
      `\`rmd ${argv.join(" ")}\` must still NOT be refused by the entry gate; stderr was ${JSON.stringify(r.errs)}`,
    );
    assert.ok(
      !r.errs.some((e) => e.includes("DETACHED HEAD")),
      `\`rmd ${argv.join(" ")}\` must never see the gate's refusal message`,
    );
    assert.ok(r.exited, `\`rmd ${argv.join(" ")}\` still exits — through the verb, not the gate`);
    assert.equal(r.code, 2, "with the verb's own unknown-argument code, proving dispatch was reached");
  }
});

test("W1-T11337 criterion 3: freshness-exemption tests surface escaped rejections during teardown", (t) => {
  // The guard is the file's own, installed before any mocked main() call: a mocked process.exit
  // is never what an escaped rejection reaches.
  assert.ok(escapedRejectionHandler, "a test-local unhandled-rejection guard is installed");
  assert.ok(process.listeners("unhandledRejection").includes(escapedRejectionHandler!));
  let mockedExitCalls = 0;
  t.mock.method(process, "exit", ((): never => {
    mockedExitCalls++;
    throw new ProcessExitCalled(undefined);
  }) as typeof process.exit);
  const before = escapedReasons.length;
  escapedRejectionHandler!(new Error("probe rejection"));
  assert.equal(mockedExitCalls, 0, "the guard does not retain a per-test process.exit mock");
  assert.equal(escapedReasons.length, before + 1, "the escaped reason is recorded for teardown");
  assert.deepEqual(escapedRejections.splice(0), [`exit ${CLI_EXIT_UNHANDLED_REJECTION}`]);
  escapedReasons.splice(before, 1);
});


// ── W1-T11788: THE READ BROKER IS EXEMPT FROM THE CLI FRESHNESS REFUSAL ──────────────────
//
// OBSERVED 2026-11-08: the unit running `rmd gh-broker serve` restarted 15,000+ times, one
// `self_sync.refused` (dirty) row every 11 s, because the operator checkout was behind origin/main
// with untracked plan/feedback files. A broker that never writes the tree was down, and every
// session's GitHub read fell back to the 180 s floor.

/** The diverged shape `checkCliFreshness` returns for a checkout with unpublished commits. */
const REFUSED_DIVERGED = () =>
  ({
    status: "refused" as const,
    reason: "diverged" as const,
    message:
      "rmd has diverged from origin/main (c66b504 vs 2e93251) -- not a fast-forward, refusing to " +
      "auto-sync (never merging or rebasing on your behalf).",
  });

/** Runs `fn` with HOME (and so the CLI ledger) under a temp dir; returns the ledger's rows. */
async function withIsolatedLedger<T>(fn: () => Promise<T>): Promise<{ value: T; rows: Array<Record<string, unknown>> }> {
  const scratch = mkdtempSync(join(tmpdir(), "rmd-w1-t11788-"));
  const home = join(scratch, "home");
  const root = join(scratch, "root");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root }), "utf8");
  process.env.HOME = home;
  delete process.env.RMD_SELECTED_INSTANCE_REGISTRY;
  delete process.env.RMD_INSTANCE_REGISTRY;
  try {
    const value = await fn();
    const ledger = join(root, "state", "ledger.ndjson");
    const rows = existsSync(ledger)
      ? readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
    return { value, rows };
  } finally {
    restoreIsolatedEnv();
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A dispatch stand-in that records the verb the gate let through and answers 0, so no real verb runs. */
function recordingDispatch(): { calls: Array<{ cmd: string; rest: string[] }>; dispatch: NonNullable<Parameters<typeof main>[0]>["dispatch"] } {
  const calls: Array<{ cmd: string; rest: string[] }> = [];
  return {
    calls,
    dispatch: async (cmd, rest) => {
      calls.push({ cmd: cmd ?? "", rest: [...rest] });
      return 0;
    },
  };
}

test("W1-T11788 criterion 1: gh-broker, with any subcommand, is exempt and never refused for a dirty, diverged or off-main checkout", async (t) => {
  assert.equal(READ_ONLY_FRESHNESS_EXEMPT_VERBS.has("gh-broker"), true, "gh-broker is in the declared exempt set");
  const refusals = [REFUSED_BEHIND_AND_DIRTY, REFUSED_DIVERGED, REFUSED_DETACHED_AND_BEHIND];
  for (const checkFreshness of refusals) {
    for (const sub of [["serve"], ["status"], ["status", "--since", "1h"], ["stop"], ["not-a-subcommand"], []]) {
      const { calls, dispatch } = recordingDispatch();
      const { value: r } = await withIsolatedLedger(() => runVerbUnderRefusal(t, ["gh-broker", ...sub], checkFreshness, dispatch));
      const label = `gh-broker ${sub.join(" ")} under ${checkFreshness().reason}`;
      assert.ok(r.reached, `${label} must not be refused by the entry gate; stderr was ${JSON.stringify(r.errs)}`);
      assert.deepEqual(calls, [{ cmd: "gh-broker", rest: sub }], `${label} reaches the gh-broker dispatch`);
      assert.equal(r.code, 0, `${label} exits with the verb's own code, not the gate's 1`);
    }
  }
});

test("W1-T11788 criterion 2: every verb that was not exempt before, including gh and ledger-grep, is still refused on a dirty checkout", async (t) => {
  // The declared set grew by exactly gh-broker. `gh` stays OUT: its read dispatch runs before
  // this gate, and listing it here would exempt nothing but the declaration's honesty.
  assert.deepEqual(
    [...READ_ONLY_FRESHNESS_EXEMPT_VERBS].sort(),
    ["doctor", "gh-broker", "pr-owner", "preflight", "status"],
  );
  assert.equal(READ_ONLY_FRESHNESS_EXEMPT_VERBS.has("gh"), false, "the gh verb is not exempt");
  assert.equal(READ_ONLY_FRESHNESS_EXEMPT_VERBS.has("ledger-grep"), false, "ledger-grep is not exempt");
  for (const argv of [
    ["ledger-grep", "self_sync"], ["lint-plan"], ["run-task", "T1"], ["drain"], ["triage"], ["fix", "1"],
    ["review", "1"], ["deploy"], ["sweep", "--dry-run"], ["inbox", "--dry-run"],
  ]) {
    const { calls, dispatch } = recordingDispatch();
    const r = await runVerbUnderRefusal(t, argv, REFUSED_BEHIND_AND_DIRTY, dispatch);
    assert.ok(r.exited, `\`rmd ${argv.join(" ")}\` still exits at the gate`);
    assert.equal(r.code, 1, `\`rmd ${argv.join(" ")}\` exits 1, exactly as before`);
    assert.ok(r.errs.some((e) => e.includes("refusing to auto-sync")), `\`rmd ${argv.join(" ")}\` still prints the refusal`);
    assert.deepEqual(calls, [], `\`rmd ${argv.join(" ")}\` never reaches its dispatch`);
  }
});

test("W1-T11788 criterion 3: a broker started on a dirty checkout does not move or write the tree and ledgers the exemption once", async (t) => {
  // Through main(): one self_sync.exempt row, and never the refused row the gate used to write.
  const { calls, dispatch } = recordingDispatch();
  const { rows } = await withIsolatedLedger(() => runVerbUnderRefusal(t, ["gh-broker", "serve"], REFUSED_BEHIND_AND_DIRTY, dispatch));
  assert.deepEqual(calls, [{ cmd: "gh-broker", rest: ["serve"] }]);
  const selfSync = rows.filter((row) => String(row.step).startsWith("self_sync."));
  assert.equal(selfSync.length, 1, `exactly one self_sync row; got ${JSON.stringify(selfSync)}`);
  assert.equal(selfSync[0]!.step, "self_sync.exempt");
  assert.equal(selfSync[0]!.verb, "gh-broker");
  assert.equal(selfSync[0]!.reason, "dirty");

  // Against a REAL behind checkout whose dirt the fast-forward would also write: the real check,
  // the real git, and nothing in the tree moves.
  const git = (dir: string, args: string[]): string => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const { localDir } = behindFixture();
  writeFileSync(join(localDir, "plan", "tasks.yaml"), "- id: T1\n  title: \"local edit\"\n", "utf8");
  writeFileSync(join(localDir, "plan", "feedback.yaml"), "untracked\n", "utf8");
  const head = git(localDir, ["rev-parse", "HEAD"]);
  const porcelain = git(localDir, ["status", "--porcelain"]);
  const ledgerDir = mkdtempSync(join(tmpdir(), "rmd-w1-t11788-ledger-"));
  const ledger = join(ledgerDir, "ledger.ndjson");
  assert.equal(ledgerFreshnessExemption("gh-broker", localDir, {}, undefined, () => ledger), "exempt");
  assert.equal(git(localDir, ["rev-parse", "HEAD"]), head, "HEAD did not move");
  assert.equal(git(localDir, ["status", "--porcelain"]), porcelain, "the working tree is exactly as it was");
  assert.equal(readFileSync(join(localDir, "plan", "tasks.yaml"), "utf8"), "- id: T1\n  title: \"local edit\"\n");
  const written = readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(written.length, 1, "the exemption is ledgered once");
  assert.deepEqual([written[0]!.step, written[0]!.verb, written[0]!.reason], ["self_sync.exempt", "gh-broker", "dirty"]);

  // Clean, behind and on main — the one case the real gate fast-forwards. Exempt, it moves nothing.
  const clean = behindFixture().localDir;
  const cleanHead = git(clean, ["rev-parse", "HEAD"]);
  const cleanLedger = join(ledgerDir, "clean.ndjson");
  assert.equal(ledgerFreshnessExemption("gh-broker", clean, {}, undefined, () => cleanLedger), "would-sync");
  assert.equal(git(clean, ["rev-parse", "HEAD"]), cleanHead, "the exempt broker never fast-forwards");
  assert.equal(existsSync(cleanLedger), false, "nothing was refused, so nothing is ledgered");
  rmSync(ledgerDir, { recursive: true, force: true });
  for (const dir of [localDir, clean]) rmSync(dirname(dir), { recursive: true, force: true });
});

test("W1-T11788: an exempt assessment that cannot run or cannot ledger still lets the broker proceed", (t) => {
  const errs: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => {
    errs.push(a.map(String).join(" "));
  });
  const stderr: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
  const throwing = (): never => {
    throw new Error("status unreadable");
  };
  assert.equal(ledgerFreshnessExemption("gh-broker", REPO_ROOT, {}, throwing), "unassessed");
  assert.ok(errs.some((e) => e.includes("freshness assessment failed") && e.includes("status unreadable")));

  const scratch = mkdtempSync(join(tmpdir(), "rmd-w1-t11788-unwritable-"));
  const blocker = join(scratch, "a-file");
  writeFileSync(blocker, "x", "utf8");
  const status = ledgerFreshnessExemption("gh-broker", REPO_ROOT, {}, REFUSED_BEHIND_AND_DIRTY, () => join(blocker, "ledger.ndjson"));
  assert.equal(status, "exempt");
  const line = stderr.find((s) => s.includes("self_sync.exempt"));
  assert.ok(line, `the unwritable row reaches stderr; got ${JSON.stringify(stderr)}`);
  assert.match(JSON.parse(line!).ledger_error, /ENOTDIR|EEXIST/);
  rmSync(scratch, { recursive: true, force: true });

  // On its own checkout under the test runner, with nothing injected, it never touches git.
  assert.equal(ledgerFreshnessExemption("gh-broker", REPO_ROOT, process.env), "guarded");
});
