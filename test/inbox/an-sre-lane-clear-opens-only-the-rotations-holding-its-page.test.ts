/**
 * The SRE-lane page's own rows come from the rotations whose key manifests hold its steps: a boot's clear, which the
 * daemon's exit waits on, opens no other rotation, and answers as the full union read does.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { IssueGateway } from "#src/lib/escalate.js";
import { escalateSreLaneUnresolvedCleared, SRE_LANE_UNRESOLVED_CLEARED_STEP, SRE_LANE_UNRESOLVED_ESCALATED_STEP } from "#src/lib/escalation-catalogue.js";
import { readLedgerUnionRecords } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const day = (d: number, h = 0) => `2026-10-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00.000Z`;
const filler = (d: number, i: number) => ({ ts: day(d, 1), run_id: `run-W1-T90${i}`, task_id: `W1-T90${i}`, step: "run.start" });
const URL_A = "https://github.com/craigoley/remudero/issues/9301";
const PAGE = "ledger.2026-10-04T00-00-00-000Z.ndjson.gz";

function fleet(t: TestContext) {
  const { dir, path } = writeLedger([filler(9, 1)], {
    scope: t,
    rotations: [
      { at: day(2), gz: true, rows: [filler(1, 1), filler(1, 2)] },
      { at: day(4), gz: true, rows: [filler(3, 3), { ts: day(3, 4), run_id: "DAEMON-1", task_id: "daemon",
        step: SRE_LANE_UNRESOLVED_ESCALATED_STEP, primary: "core", state_root: "/srv/a", issue_url: URL_A, delivered: true }] },
      { at: day(6), gz: true, rows: [filler(5, 5), filler(5, 6)] },
      { at: day(8), gz: true, rows: [filler(7, 7)] },
    ],
  });
  const closed: string[] = [];
  const issues: IssueGateway = {
    create() { throw new Error("a clear opens no issue"); },
    ensureLabel: () => true,
    closeWithComment(url) { closed.push(url); },
  };
  return { dir, ctx: { owner: "craigoley", repo: "remudero", ledgerPath: path, runId: "DAEMON-2", issues }, closed };
}

/** The archive paths `body` opens through the union's stream. */
async function opened(body: () => Promise<void>): Promise<string[]> {
  const original = fs.createReadStream;
  const paths: string[] = [];
  fs.createReadStream = ((path: fs.PathLike, options?: unknown) => {
    if (String(path).endsWith(".gz")) paths.push(String(path).slice(String(path).lastIndexOf("/") + 1));
    return Reflect.apply(original, fs, [path, options]);
  }) as typeof fs.createReadStream;
  syncBuiltinESMExports();
  try {
    await body();
  } finally {
    fs.createReadStream = original;
    syncBuiltinESMExports();
  }
  return paths;
}

test("W1-T15633 criterion 1: a warmed SRE-lane clear opens only the rotation holding its page", async (t) => {
  const f = fleet(t);
  await escalateSreLaneUnresolvedCleared({ stateRoot: "/srv/elsewhere", instance: "core" }, f.ctx); // builds the manifests
  assert.deepEqual(f.closed, [], "no page is open for another state root");
  assert.deepEqual(await opened(() => escalateSreLaneUnresolvedCleared({ stateRoot: "/srv/elsewhere", instance: "core" }, f.ctx)), [],
    "W1-T18634: an archive this read has seen is not opened again");
  fs.rmSync(join(f.dir, "cache", "rotation-digests", "dispatch-pages"), { recursive: true }); // the manifests stay; the kept rows go
  const paths = await opened(() => escalateSreLaneUnresolvedCleared({ stateRoot: "/srv/a", instance: "core" }, f.ctx));
  assert.deepEqual(paths, [PAGE], "only the rotation whose manifest holds a page step is opened");
  assert.deepEqual(f.closed, [URL_A], "the page an archived row left open is closed");
  await escalateSreLaneUnresolvedCleared({ stateRoot: "/srv/a", instance: "core" }, f.ctx);
  assert.deepEqual(f.closed, [URL_A], "the live cleared row is seen, so a second clear closes nothing");
  const rows = await readLedgerUnionRecords(f.dir, { step: [SRE_LANE_UNRESOLVED_ESCALATED_STEP, SRE_LANE_UNRESOLVED_CLEARED_STEP] });
  assert.deepEqual(rows.map((r) => [r.step, r.state_root]), [
    [SRE_LANE_UNRESOLVED_ESCALATED_STEP, "/srv/a"], [SRE_LANE_UNRESOLVED_CLEARED_STEP, "/srv/a"],
  ], "the full union read holds the same page and its one clear");
});
