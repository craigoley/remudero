import assert from "node:assert/strict";
import { test } from "node:test";
import { validityShareNearAge, validitySharesNear } from "#src/lib/dispatch-value.js";

test("the validity evidence is checked and ordered once, however many ages are asked", () => {
  let reads = 0;
  const samples = Array.from({ length: 400 }, (_, i) => {
    const tally = { valid: i % 2, total: 1 };
    return [i * 10, { get total() { reads += 1; return tally.total; }, valid: tally.valid }] as const;
  }).reverse();
  const near = validitySharesNear(samples);
  assert.ok(reads >= samples.length, "positive control: preparing reads every run");
  const ages = Array.from({ length: 200 }, (_, i) => i * 23 - 100);
  reads = 0;
  const answers = ages.map(near);
  // Each age pools the sqrt(400) = 20 nearest runs, and one more when two are equally near.
  assert.ok(reads <= ages.length * 21, `${reads} runs read for ${ages.length} ages`);
  assert.deepEqual(answers, ages.map((age) => validityShareNearAge(samples, age)));
});

test("validity evidence that is empty or invalid answers as it does for one age", () => {
  assert.deepEqual(validitySharesNear([])(5), { valid: 0, total: 0 });
  assert.throws(() => validitySharesNear([[1, { valid: 2, total: 1 }]]), /Invalid age-validity evidence/);
  assert.throws(() => validitySharesNear([[1, { valid: 1, total: 1 }]])(Number.NaN), /Invalid age-validity evidence/);
});
