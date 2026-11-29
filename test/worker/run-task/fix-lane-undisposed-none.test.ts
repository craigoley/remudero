import assert from "node:assert/strict";
import test from "node:test";
import { filterFixLaneInterventions, readFixLanePrOpenings } from "#test/helpers/run-task-test.js";

const source = { owner: "example", repo: "fleet" };
const opened = "2026-10-16T18:00:21Z";
const initial = "2026-10-16T17:58:19Z";
const repair = "2026-10-16T18:12:00Z";
const since = Date.parse("2026-10-16T17:00:00Z");

function page(nodes: readonly unknown[], hasNextPage: boolean, endCursor: string | null = null) {
  return { data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage, endCursor } } } } };
}

test("W1-T10531: fix-lane-undisposed-none clears without a person", async () => {
  const checkpoint = { pr: 12388, at: initial, kind: "push", actor: "worker-local-name", ref: "ac538e1e1", detail: "worker checkpoint" } as const;
  const handPush = { pr: 12388, at: repair, kind: "push", actor: "operator", ref: "123456789", detail: "post-open repair" } as const;
  const closure = { pr: 12389, at: repair, kind: "close", actor: "operator", detail: "closed manually" } as const;
  const oldPrRepair = { ...handPush, pr: 12387 };
  const queries: string[] = [];
  const openings = await readFixLanePrOpenings(source, since, async args => {
    assert.deepEqual(args.slice(0, 3), ["api", "graphql", "-f"]);
    queries.push(args[3]!);
    if (queries.length === 1) return page([{ number: 12389, createdAt: repair }], true, "second-page");
    assert.equal(queries.length, 2);
    return page([{ number: 12388, createdAt: opened }, { number: 12387, createdAt: "2026-10-15T18:00:00Z" }], true, "too-old");
  });
  assert.equal(queries.length, 2);
  assert.match(queries[0]!, /after:null/);
  assert.match(queries[1]!, /after:"second-page"/);
  const read = filterFixLaneInterventions({ ok: true, interventions: [checkpoint, handPush, closure, oldPrRepair] }, openings);
  assert.deepEqual(read, { ok: true, interventions: [handPush, closure, oldPrRepair] });
});

test("the fix-lane read reports missing opening evidence as unknown", async () => {
  const readWith = (fetch: () => unknown) => readFixLanePrOpenings(source, since, async () => fetch());
  for (const row of [null, { number: 12388, createdAt: 0 }, { number: 12388, createdAt: "invalid date" }]) {
    assert.deepEqual(await readWith(() => page([row], false)), {
      ok: false, reason: "fix-lane PR opening time unreadable",
    });
  }
  const incomplete = await readWith(() => page([{ number: 12388, createdAt: opened }], true));
  assert.deepEqual(filterFixLaneInterventions({ ok: true, interventions: [] }, incomplete), {
    ok: false, reason: "fix-lane PR opening times pagination incomplete",
  });
  assert.deepEqual(await readWith(() => ({ errors: [{ message: "partial data" }] })), {
    ok: false, reason: "fix-lane PR opening times returned GraphQL errors",
  });
  assert.deepEqual(await readWith(() => ({ data: { repository: {} } })), {
    ok: false, reason: "fix-lane PR opening times missing from GraphQL response",
  });
  assert.deepEqual(await readWith(() => ({ data: { repository: { pullRequests: {} } } })), {
    ok: false, reason: "fix-lane PR opening times returned no node list",
  });
  assert.deepEqual(await readWith(() => { throw new Error("transport failed"); }), {
    ok: false, reason: "fix-lane PR opening times unreadable: Error: transport failed",
  });
});
