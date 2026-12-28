import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import zlib from "node:zlib";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import {
  DECLARED_BRANCH_GUARDS, reapBranchesCommand, reapBranchesCommandAsync, runAutomaticBranchReapRung,
} from "#test/helpers/run-task-test.js";

const MEASURED = "run-wt-sbx-1-1700000000000";
const UNMEASURED = "run-wt-sbx-1-1700000000001";
const NAMES = [MEASURED, UNMEASURED];
const NOW = Date.parse("2026-12-11T00:00:00Z");
const plan = (): Plan => ({ tasks: [], byId: new Map() }) as Plan;

test("W1-T16938 criterion 1: production callers use async pair-row reads and never the sync wrapper", async (t) => {
  for (const driver of ["automatic", "async command", "sync control"] as const) {
    await t.test(driver, async (sub) => {
      // ledgerWipeTestPair writes arm run ids; only one of these remote attempts has a pair row.
      const fixture = writeLedger([], { scope: sub, rotations: [{ at: "2026-12-01T00:00:00.000Z", gz: true, rows: [{
        ts: "2026-12-01T00:00:00.000Z", run_id: "WIPETEST-1", task_id: "wt-sbx-1", step: "wipetest.pair",
        arm_a_run_id: MEASURED.slice(4), arm_b_run_id: "wt-sbx-1-1700000000002",
      }] }] });
      const calls: string[][] = [];
      const exec = (cmd: string, args: string[]): string => {
        calls.push([cmd, ...args]);
        if (args[0] === "ls-remote") return args.includes("refs/rmd-dispatch/*") ? "" :
          ["a1\trefs/heads/main", ...NAMES.map((n) => `b2\trefs/heads/${n}`)].join("\n");
        if (args.includes("--merged=origin/main")) return "origin/main\n";
        if (args[0] === "for-each-ref") return ["origin/main\ta1\t1", ...NAMES.map((n) => `origin/${n}\tb2\t1`)].join("\n");
        if (args[0] === "merge-base") throw new Error("not an ancestor");
        if (args[0] === "grep" && args.includes("-o")) return DECLARED_BRANCH_GUARDS.map((n) => `src/run-task.ts:1:${n}`).join("\n");
        if (args[0] === "grep") throw Object.assign(new Error("no match"), { status: 1 });
        if (cmd === "gh" && args[1]?.includes("state=all") && args[1].endsWith("page=1")) return `${UNMEASURED}\topen\tfalse\n`;
        return "";
      };
      const opts = { root: fixture.dir, ownerRepo: { owner: "acme", repo: "demo" }, exec,
        ledgerPath: fixture.path, quiet: true, plan, clock: { now: () => NOW } };
      const readFileSync = fs.readFileSync;
      const gunzipSync = zlib.gunzipSync;
      let rotationReads = 0, gunzips = 0;
      fs.readFileSync = ((path: unknown, ...rest: unknown[]) => {
        if (typeof path === "string" && path.startsWith(fixture.dir) && /ledger\.[^/]*\.ndjson(\.gz)?$/.test(path)) rotationReads += 1;
        return (readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
      }) as typeof fs.readFileSync;
      zlib.gunzipSync = ((...args: Parameters<typeof gunzipSync>) => {
        gunzips += 1;
        return gunzipSync(...args);
      }) as typeof zlib.gunzipSync;
      syncBuiltinESMExports();
      const logged: string[] = [];
      try {
        // Leave both pair and credit readers at their real defaults, as the sweep does.
        if (driver === "automatic") {
          await runAutomaticBranchReapRung("acme", "demo", { root: fixture.dir } as Config, fixture.path, "REAP",
            (step) => { logged.push(step); }, {}, { ...opts, prune: false });
        } else if (driver === "async command") {
          await reapBranchesCommandAsync([], opts);
        } else {
          reapBranchesCommand([], opts);
        }
      } finally {
        fs.readFileSync = readFileSync;
        zlib.gunzipSync = gunzipSync;
        syncBuiltinESMExports();
      }
      const shadows = readLedgerLines(fixture.path).filter((row) => row.step === "wipe_test.attempt_shadow");
      assert.equal(shadows.length, 1, "the caller reached the attempt pair-row read");
      const shadow = shadows[0]!;
      assert.equal(shadow.mode, "shadow");
      assert.equal(shadow.pair_rows_read, true);
      assert.equal(shadow.pair_read_error, undefined);
      assert.deepEqual([shadow.attempts, shadow.measured, shadow.unmeasured, shadow.open_pr], [2, 1, 1, 1]);
      assert.deepEqual(shadow.names, [
        { name: MEASURED, measured: true, reason: "named_by_pair_row", open_pr: false },
        { name: UNMEASURED, measured: false, reason: "no_pair_row_names_it", open_pr: true },
      ]);
      if (driver === "sync control") {
        assert.ok(rotationReads > 0 && gunzips > 0, "the instrumentation sees the synchronous wrapper scan");
      } else {
        assert.deepEqual({ rotationReads, gunzips }, { rotationReads: 0, gunzips: 0 });
      }
      if (driver === "automatic") assert.deepEqual(logged, ["branch_reap.sweep.started", "branch_reap.sweep.completed"]);
      assert.ok(!calls.some((call) => call.includes("push") || call.includes("--delete") || call.includes("update-ref")),
        "shadow counts authorize no branch writes");
    });
  }
});
