import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import {
  buildOperatorActivityProjection, buildOperatorActivityRoute, OPERATOR_ACTIVITY_MAX_ITEMS, OPERATOR_ACTIVITY_ROTATION_DIGEST, type PanelGraphDeps,
} from "#src/lib/panel-graph.js";
import type { Plan } from "#src/lib/plan.js";
import { readLedgerUnionBounded } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const plan = (): Plan => ({ tasks: [], byId: new Map() }) as unknown as Plan;
const at = (second: number): string => new Date(Date.UTC(2026, 8, 20, 10, 0, second)).toISOString();
/** `count` rows, one a second from `from`; every seventh names the same task, as real rows do. */
const rowsFrom = (tag: string, count: number, from: number) =>
  Array.from({ length: count }, (_, i) => ({ step: i % 3 === 0 ? "worker.turns" : "run.start", task_id: `${tag}-${i % 7}`, ts: at(from + i) }));

const OLD = { at: at(400), rows: rowsFrom("old", 400, 0) };
const NEW = { at: at(800), rows: rowsFrom("new", 400, 400), gz: true };

function corpus(t: TestContext, live: Array<Record<string, unknown>>, rotations = [NEW, OLD]) {
  const ledger = writeLedger(live, { scope: t, rotations });
  const archives = readdirSync(ledger.dir).filter((name) => name.startsWith("ledger.2")).sort();
  // A whole second, so that `garble` can put the time back exactly.
  for (const name of archives) utimesSync(join(ledger.dir, name), 1_800_000_000, 1_800_000_000);
  const kept = join(ledger.dir, "cache", "rotation-digests", OPERATOR_ACTIVITY_ROTATION_DIGEST.holder);
  return {
    ...ledger,
    /** Oldest first. */
    archives,
    kept: () => existsSync(kept) ? readdirSync(kept).map((name) => name.replace(/\.json$/, "")).sort() : [],
    keptPath: (archive: string) => join(kept, `${archive}.json`),
  };
}

/** What a serve started just now answers: each call builds the route anew. */
async function answerAfterRestart(ledgerPath: string): Promise<Record<string, unknown>> {
  let body = "";
  const deps = { root: "/tmp/repo", planPath: "/tmp/repo/plan/tasks.yaml", ledgerPath, github: {}, statusGithub: {}, inboxRoot: "/tmp/state", ratify: {} } as unknown as PanelGraphDeps;
  const response = { writeHead: () => undefined, end: (value: string) => { body = value; } };
  await buildOperatorActivityRoute(deps, plan).handler({} as never, response as never, { params: {} });
  return activitiesOf(JSON.parse(body) as Record<string, unknown>);
}

/** The answer less the time it was built at. */
function activitiesOf(answer: Record<string, unknown>): Record<string, unknown> {
  const { observedAt: _observedAt, items, ...rest } = answer;
  assert.ok(Array.isArray(items), `no items in ${JSON.stringify(answer)}`);
  return { ...rest, items: (items as Array<{ kind: string }>).filter((item) => item.kind === "activity") };
}

/** The same answer from every row of every archive, with nothing kept. */
const answerFromEveryArchive = (ledgerPath: string): Record<string, unknown> => activitiesOf(buildOperatorActivityProjection({
  plan: plan(), projection: new Map(), ledgerLines: readLedgerUnionBounded(ledgerPath),
}) as unknown as Record<string, unknown>);

/** Makes a file unreadable as an archive without changing its size or time, so only opening it can tell. */
function garble(path: string): void {
  const { size, mtime } = statSync(path);
  writeFileSync(path, Buffer.alloc(size, 0x21));
  utimesSync(path, mtime, mtime);
}

test("W1-T19221 criterion 1: after a restart a read opens no archive that an earlier read already reduced", async (t) => {
  // The newest 200 rows reach back into both archives.
  const ledger = corpus(t, rowsFrom("live", 20, 800), [{ ...NEW, rows: rowsFrom("new", 100, 700) }, OLD]);
  const before = await answerAfterRestart(ledger.path);
  assert.deepEqual(before, answerFromEveryArchive(ledger.path));
  assert.deepEqual(ledger.kept(), ledger.archives);
  for (const archive of ledger.archives) garble(join(ledger.dir, archive));
  assert.deepEqual(await answerAfterRestart(ledger.path), before);
});

test("W1-T19221 criterion 2: a changed archive or a damaged kept copy is read again, and the answer is the archive's", async (t) => {
  const ledger = corpus(t, rowsFrom("live", 20, 800));
  const first = await answerAfterRestart(ledger.path);
  const newest = ledger.archives.at(-1)!;
  for (const damage of [
    () => writeFileSync(join(ledger.dir, newest), gzipSync(rowsFrom("rewritten", 390, 405).map((row) => JSON.stringify(row)).join("\n") + "\n")),
    () => writeFileSync(ledger.keptPath(newest), "{ not json"),
    () => writeFileSync(ledger.keptPath(newest), readFileSync(ledger.keptPath(newest), "utf8").replace('"reducerVersion":"', '"reducerVersion":"older-')),
  ]) {
    damage();
    const answer = await answerAfterRestart(ledger.path);
    assert.deepEqual(answer, answerFromEveryArchive(ledger.path));
    assert.notDeepEqual(answer, first);
  }
});

test("the Workstreams page opens no archive older than every row it shows", async (t) => {
  const busy = corpus(t, rowsFrom("live", OPERATOR_ACTIVITY_MAX_ITEMS + 1, 801));
  assert.deepEqual(await answerAfterRestart(busy.path), answerFromEveryArchive(busy.path));
  assert.deepEqual(busy.kept(), []);

  // Just after a rotation the live file holds only a few new rows and some it carried over.
  const rotated = corpus(t, [...rowsFrom("carried", 300, 0), ...rowsFrom("live", 20, 800)]);
  assert.deepEqual(await answerAfterRestart(rotated.path), answerFromEveryArchive(rotated.path));
  assert.deepEqual(rotated.kept(), [rotated.archives.at(-1)]);
});
