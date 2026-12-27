/**
 * W1-T18323 — the reach check that decides whether a refreshed head keeps its review was blind to a product's own tests:
 * it parsed each proof with no repository, so a product's `tests/` suite parsed to nothing and was skipped, and only
 * `test/` files were read for their imports. The reader now takes the repository and reads a product's proofs and suites
 * by that repository's registered suite roots.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Plan } from "#src/lib/plan.js";
import { mainDeltaReachingReview, reviewProofTestFiles, reviewReuseReachReader, type OpenPrView } from "#src/lib/sweep.js";
import { targetProfileFor } from "#src/lib/target-profiles.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PRODUCT = { owner: "craigoley", repo: "remudero-site" } as const;
const SUITE = "tests/unit/a-page-renders.test.ts";
const BODY = [
  "## Acceptance",
  "- claim: \"a page renders\"",
  `  proof: "\`unit test: ${SUITE}\`"`,
].join("\n");
const REFRESHED = { prNumber: 1, prUrl: "https://github.com/craigoley/remudero-site/pull/1", headSha: "e".repeat(40), body: BODY } as unknown as OpenPrView;

const readerFor = (mainChangedFiles: string[], closure: ReadonlyMap<string, ReadonlySet<string>> | undefined, target: { owner: string; repo: string } = PRODUCT) =>
  reviewReuseReachReader({
    plan: { tasks: [] } as unknown as Plan,
    repoRoot: REPO_ROOT,
    target,
    readFacts: () => ({ mainChangedFiles, prFiles: ["src/page.ts"], blobFallbackPaths: [] }),
    readTestImportClosure: async () => closure,
  })(REFRESHED, "b".repeat(40), "c".repeat(40));

test("W1-T18323 a product proof file that main changed is reached, so the proofs run again", async () => {
  assert.ok(targetProfileFor(PRODUCT.owner, PRODUCT.repo), "positive control: the product is a registered target");
  const own = await readerFor([SUITE, "docs/unrelated.md"], new Map([[SUITE, new Set([SUITE])]]));
  assert.deepEqual(own?.proofTestFiles, [SUITE], "the product's suite is read as a test file under its registered root");
  assert.deepEqual(mainDeltaReachingReview(own!), { counted: [SUITE], complete: true });

  // A module the product's suite imports is reached through the closure, which was never read before.
  const viaImport = await readerFor(["src/lib/dep.ts"], new Map([[SUITE, new Set([SUITE, "src/lib/dep.ts"])]]));
  assert.deepEqual(mainDeltaReachingReview(viaImport!), { counted: ["src/lib/dep.ts"], complete: true });

  // Nothing main changed is judged: the reach is complete and empty, so the verdict is reused.
  const unreached = await readerFor(["docs/unrelated.md"], new Map([[SUITE, new Set([SUITE])]]));
  assert.deepEqual(mainDeltaReachingReview(unreached!), { counted: [], complete: true });

  // The suite roots decide what a test file is: a product's file is one, a core `test/` file is not, and core is unchanged.
  const roots = targetProfileFor(PRODUCT.owner, PRODUCT.repo)!.suiteRoots;
  assert.deepEqual(reviewProofTestFiles([SUITE, "test/core.test.ts", "tests/helper.ts"], ["tests/b.spec.ts"], roots), ["tests/b.spec.ts", SUITE]);
  const core = targetProfileFor("craigoley", "remudero")!.suiteRoots;
  assert.deepEqual(reviewProofTestFiles([SUITE, "test/core.test.ts", "test/helper.ts", "test/x.spec.ts"], [], core), ["test/core.test.ts"]);
});

test("W1-T18323 a product test with an unknown import closure leaves the reach incomplete", async () => {
  const unread = await readerFor(["docs/unrelated.md"], undefined);
  assert.deepEqual(mainDeltaReachingReview(unread!), { counted: [], complete: false }, "no closure read at all");
  const missing = await readerFor(["docs/unrelated.md"], new Map());
  assert.deepEqual(mainDeltaReachingReview(missing!), { counted: [], complete: false }, "a closure with no entry for the suite");

  // A product proof that parses to nothing, or a title this checkout cannot search, never proves "unreached".
  const odd = (proof: string) => reviewReuseReachReader({
    plan: { tasks: [] } as unknown as Plan, repoRoot: REPO_ROOT, target: PRODUCT,
    readFacts: () => ({ mainChangedFiles: ["docs/unrelated.md"], prFiles: [], blobFallbackPaths: [] }),
    readTestImportClosure: async () => new Map(),
  })({ ...REFRESHED, body: `## Acceptance\n- claim: "c"\n  proof: "${proof}"` } as OpenPrView, "b".repeat(40), "c".repeat(40));
  assert.equal(mainDeltaReachingReview((await odd("unit test: a title in the product"))!).complete, false, "a vitest title is not searchable here");
  assert.equal(mainDeltaReachingReview((await odd("unit test: test/core-shaped.test.ts"))!).complete, false, "a path under no registered root parses to nothing");

  // An unregistered repository names no suite root, so none of its proofs can be read.
  const stranger = await readerFor(["docs/unrelated.md"], new Map([[SUITE, new Set([SUITE])]]), { owner: "someone", repo: "unregistered" });
  assert.equal(mainDeltaReachingReview(stranger!).complete, false);
});
