// A red main's failing tests are re-run at each new head. On 2026-12-26 they passed at five heads in a row, but main moved
// before each pass was read, so every one was dropped: a fix run was spent and a revert opened over a main already repaired.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { BaseProbeOutcome, BaseProbeResult } from "#src/lib/base-reproduction.js";
import { buildMainHealthRung } from "#src/lib/main-health-rung.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

type Row = Record<string, unknown>;
const GREEN = "f".repeat(40);
const RED = "e".repeat(40);
const HEADS = ["1", "2", "3", "4", "5"].map((digit) => digit.repeat(40));
const FILE = "test/ledger/red-on-main.test.ts";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Main at RED, then one more merge at every look; only GREEN and RED have a completed run. */
function movingMain(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}moving-main-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rows: Row[] = [];
  const ran: string[] = [];
  const fixes: string[] = [];
  const reverts: string[] = [];
  const finish = new Map<string, (outcome: BaseProbeOutcome) => Promise<void>>();
  let at = -1;
  let clock = Date.parse("2026-12-26T23:10:00Z");
  const chain = () => [...HEADS.slice(0, at + 1).reverse(), RED, GREEN];
  const jobs = new Map([[RED, "failure"], [GREEN, "success"]]);
  const fetch = ((args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/"))?.replace("repos/o/r", "") ?? "";
    if (path === "") return { default_branch: "main" };
    if (path === "/commits/main") return { sha: HEADS[at] };
    if (path.includes("/check-runs?")) return { check_runs: [] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.startsWith("/actions/runs?")) {
      return { workflow_runs: chain().map((sha, i) => ({ id: 100 - i, name: "CI", head_sha: sha,
        status: jobs.has(sha) || i > 0 ? "completed" : "in_progress", conclusion: jobs.get(sha) ?? (i > 0 ? "cancelled" : null) })) };
    }
    if (path.startsWith("/commits?")) {
      return chain().map((sha, i, all) => ({ sha, parents: all[i + 1] ? [{ sha: all[i + 1] }] : [],
        commit: { committer: { date: new Date(clock - i * 60_000).toISOString() } } }));
    }
    const run = Number(/\/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1]);
    if (run) {
      const sha = chain()[100 - run]!;
      return { jobs: [{ id: run, name: "ci", status: jobs.has(sha) || run < 100 ? "completed" : "in_progress", conclusion: jobs.get(sha) ?? (run < 100 ? "cancelled" : null) }] };
    }
    const sha = /^\/commits\/([a-f0-9]{40})$/.exec(path)?.[1];
    if (sha) return { parents: [{ sha: chain()[chain().indexOf(sha) + 1] }], files: [{ filename: "src/lib/daemon.ts", additions: 1 }] };
    throw new Error(`unrouted: ${path}`);
  }) as GhApiFetcher;
  const rung = buildMainHealthRung("o", "r", {
    fetch, ledgerPath: join(root, "ledger.ndjson"), runId: "MOVING-MAIN", now: () => clock,
    log: (step, extra) => { rows.push({ step, ...extra }); },
    issues: { create: () => "https://github.com/o/r/issues/1", listOpen: () => [], closeWithComment: () => {} },
    readRequiredChecks: () => ["ci"],
    readCiFailures: () => [{ name: "ci", conclusion: "FAILURE", logTail: `not ok 1 - ${FILE}` }],
    mergeReader: { prMerge: () => undefined, mergeBase: () => GREEN, prsMergedBetween: () => [] },
    reproduceAt: (sha, files) => new Promise<BaseProbeResult>((resolve) => {
      ran.push(sha);
      finish.set(sha, async (outcome) => { resolve(files.map((file) => ({ file, outcome, cached: false, duration_ms: 1 }))); await flush(); });
    }),
    repair: {
      openFixPr: async (request) => { fixes.push(request.headSha); return "https://github.com/o/r/pull/1"; },
      readPr: async () => ({ state: "closed" }),
      openRevertPr: async (request) => { reverts.push(request.offendingSha); return { prUrl: "https://github.com/o/r/pull/2" }; },
    },
  });
  /** One merge lands, then the rung looks. */
  const mergeAndLook = async (): Promise<Row> => {
    at += 1;
    clock += 60_000;
    await rung();
    await flush();
    const observed = rows.filter((row) => row.step === "main.health.observed").at(-1);
    assert.equal(observed?.sha, HEADS[at], "this look read the newest commit");
    assert.equal(observed?.decided_by_sha, RED);
    return observed!;
  };
  return { ran, fixes, reverts, mergeAndLook, finish: (i: number, outcome: BaseProbeOutcome) => finish.get(HEADS[i]!)!(outcome) };
}

test("W1-T19262 a pass at a later main commit stops the repair while main keeps moving", async (t) => {
  const main = movingMain(t);
  const first = await main.mergeAndLook();
  assert.equal(first.state, "red", "nothing has passed yet, so the red stands");
  assert.equal(first.head_reproduction, "pending");
  await main.finish(0, "passes");
  for (let i = 1; i < HEADS.length; i++) {
    const look = await main.mergeAndLook();
    assert.equal(look.state, "undetermined", "never red again, and never green without a completed run");
    assert.equal(look.head_reproduction, "cleared");
    assert.match(String(look.reason), new RegExp(`cleared at the later main commit ${HEADS[i - 1]}`));
    await main.finish(i, "passes");
  }
  assert.deepEqual(main.ran, HEADS, "the failing test still runs at every new head");
  assert.equal(main.fixes.length, 1, "only the look before any pass asked for a fix");
  assert.deepEqual(main.reverts, []);
});

test("W1-T19262 a later failure takes the pass back", async (t) => {
  const main = movingMain(t);
  await main.mergeAndLook();
  await main.finish(0, "passes");
  assert.equal((await main.mergeAndLook()).head_reproduction, "cleared");
  await main.finish(1, "fails");
  const look = await main.mergeAndLook();
  assert.equal(look.state, "red");
  assert.equal(look.head_reproduction, "pending");
});

test("W1-T19262 a pass that finishes after a newer failure does not count", async (t) => {
  const main = movingMain(t);
  await main.mergeAndLook();
  await main.mergeAndLook();
  await main.finish(1, "fails");
  await main.finish(0, "passes");
  assert.equal((await main.mergeAndLook()).state, "red");
});
