/**
 * W1-T14833: the gardens and the retro follow-up filing dedupe a finding against the origins of
 * BOTH catalogs, so a finding already filed in ops is not filed again.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogOrigins } from "#src/lib/catalog-origins.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import type { Plan, Task } from "#src/lib/plan.js";

const planOf = (origins: (string | undefined)[]): Plan => {
  const tasks = origins.map((origin, i) => ({ id: `W1-T${i + 1}`, origin }) as unknown as Task);
  return { tasks, byId: new Map(tasks.map((t) => [t.id, t])) };
};
const counts = { treeEntries: 0, shards: 0, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 };
const snapshot = (outcome: OpsCatalogSnapshot["outcome"], plan?: Plan): OpsCatalogSnapshot => ({ outcome, plan, counts });

test("W1-T14833 criterion 1: an origin filed only in ops is reported present", () => {
  const publicPlan = planOf(["hot-file#a.ts", "followup#e1"]);
  const ops = snapshot("ok", planOf(["hot-file#b.ts", "host-resource#disk", undefined, ""]));
  const origins = catalogOrigins(publicPlan, ops);
  assert.ok(origins.has("hot-file#b.ts"), "the ops-only origin is present");
  assert.ok(origins.has("host-resource#disk"));
  assert.deepEqual([...origins].sort(), ["followup#e1", "host-resource#disk", "hot-file#a.ts", "hot-file#b.ts"]);
  assert.ok(!catalogOrigins(publicPlan, undefined).has("hot-file#b.ts"), "the public-only set misses it");
});

test("W1-T14833 criterion 2: every public origin is kept and an unreadable ops snapshot yields the public origins alone", () => {
  const publicPlan = planOf(["hot-file#a.ts", "followup#e1", undefined]);
  const publicOnly = ["followup#e1", "hot-file#a.ts"];
  assert.deepEqual([...catalogOrigins(publicPlan, undefined)].sort(), publicOnly);
  assert.deepEqual([...catalogOrigins(publicPlan, snapshot("unreadable"))].sort(), publicOnly);
  assert.deepEqual([...catalogOrigins(publicPlan, snapshot("malformed", planOf(["hot-file#b.ts"])))].sort(), publicOnly);
  assert.deepEqual([...catalogOrigins(publicPlan, snapshot("ok"))].sort(), publicOnly);
  for (const o of publicOnly) assert.ok(catalogOrigins(publicPlan, snapshot("ok", planOf(["hot-file#b.ts"]))).has(o));
});
