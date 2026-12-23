import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error This JavaScript CLI module has no declaration file; this test covers its runtime path.
import { fittingSubset, priceSelection } from "#scripts/preflight-author.mjs";

type Subset = { ran: string[]; skipped: string[]; costMs: number };
type Options = { changed?: string[]; narrow?: string[]; includeRest?: boolean };

const suiteNames = (count: number): string[] => Array.from({ length: count }, (_, i) => `test/s${String((i * 37) % count).padStart(4, "0")}.test.ts`);

/** The order fittingSubset promises, each suite priced alone through the exported price. */
function pricedOneByOne(suites: string[], manifest: unknown, budgetMs: number, { changed = [], narrow = [], includeRest = true }: Options = {}): Subset {
  const cost = (suite: string): number => priceSelection([suite], manifest).costMs;
  const tier = (suite: string): number => (changed.includes(suite) ? 0 : narrow.includes(suite) ? 1 : 2);
  const ordered = suites.filter((suite) => includeRest || tier(suite) < 2)
    .sort((a, b) => tier(a) - tier(b) || cost(a) - cost(b) || a.localeCompare(b));
  const ran: string[] = [];
  let costMs = 0;
  for (const suite of ordered) if (costMs + cost(suite) <= budgetMs) { ran.push(suite); costMs += cost(suite); }
  return { ran: ran.sort(), skipped: suites.filter((suite) => !ran.includes(suite)).sort(), costMs };
}

test("W1-T18333 criterion 1: ordering more suites reads the whole timing manifest no more often", () => {
  const wholeReads = (count: number): number => {
    let reads = 0;
    const files = new Proxy(Object.fromEntries(suiteNames(400).map((suite, i) => [suite, 1000 + (i * 7919) % 90_000])), {
      ownKeys: (target) => { reads += 1; return Reflect.ownKeys(target); },
    });
    const { ran, skipped } = fittingSubset(suiteNames(count), { files }, { budgetMs: 500_000 }) as Subset;
    assert.equal(ran.length + skipped.length, count);
    return reads;
  };
  const few = wholeReads(3);
  assert.ok(few > 0, "control: the proxy sees a read of the whole manifest");
  assert.equal(wholeReads(400), few);
});

test("W1-T18333 criterion 2: the suites chosen, the suites skipped and the cost equal pricing each suite alone", () => {
  const suites = suiteNames(120);
  const files: Record<string, number> = Object.fromEntries(suites.map((suite, i) => [suite, 400 + (i * 7919) % 60_000]));
  delete files[suites[4]!]; // no measurement
  files[suites[9]!] = 0; // the seed placeholder
  files[suites[12]!] = files[suites[13]!]!; // a tie, broken by name
  delete files[suites[20]!];
  files[`test/moved/${suites[20]!.slice("test/".length)}`] = 77_000; // matched by its file name
  const cases: Options[] = [{}, { changed: suites.slice(0, 3), narrow: suites.slice(30, 60) },
    { changed: suites.slice(0, 3), narrow: suites.slice(30, 60), includeRest: false }];
  for (const manifest of [{ files }, { files: {} }, undefined]) {
    for (const options of cases) {
      for (const budgetMs of [0, 300_000, 2_000_000, Number.MAX_SAFE_INTEGER]) {
        assert.deepEqual(fittingSubset(suites, manifest, { budgetMs }, options), pricedOneByOne(suites, manifest, budgetMs, options));
      }
    }
  }
});
