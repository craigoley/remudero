// test/workflow-guard-mutation-ratchet.test.ts — W1-T3703.
//
// scripts/workflow-guard-mutation-ratchet.mjs had NO merge-base split: every non-baselined
// UNCOVERED guard blamed the diff under test, even when the guard already sat UNCOVERED at the
// merge base and this diff never touched it. W1-T3701 removed the same shape from repo-layout's
// house-literal ceiling; this suite pins the fix here, reusing comment-load-ratchet's own
// caused-vs-inherited rule (`splitCoverageViolations`, design note i) rather than restating it.
//
// The merge-base tests drive `main`'s `io` seam or the pure split/prune functions directly —
// no real mutation run, no real git call — the same testability argument the sibling suite
// (test/a-ci-skip-guard-can-fire-unconditionally.test.ts) already makes for this file's `io` seam.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @ts-expect-error — this executable .mjs intentionally has no declaration output; the complete
// seam consumed by this TypeScript suite is declared immediately below rather than left as any.
import * as workflowGuard from "#scripts/workflow-guard-mutation-ratchet.mjs";

interface SkipGuard {
  key: string;
  job: string;
  line: number;
  text: string;
  form: "if" | "or" | "case";
}

interface GuardResult {
  covered: boolean;
  by: string | undefined;
}

interface Verdict {
  failed: boolean | undefined;
}

const {
  main,
  splitCoverageViolations,
  pruneStaleBaselineGuards,
  inheritedGuardReason,
  classifyGuard,
  prefetchingRunner,
  ratchetPoolWidth,
} = workflowGuard as {
  ratchetPoolWidth(cores?: number): number;
  main(argv: string[], io: Record<string, unknown>): number;
  classifyGuard(
    guard: SkipGuard,
    original: string,
    suites: string[],
    runSuite: (suite: string) => Verdict,
    apply: (guard: SkipGuard, original: string, fn: (root: string) => GuardResult) => GuardResult,
    confirm?: (suite: string, root: string) => Verdict,
  ): GuardResult;
  prefetchingRunner(
    runBatch: (batch: string[], root: string, width: number) => Array<Verdict | null>,
    width: number,
  ): { reset(): void; run(suite: string, suites: string[], root: string): Verdict };
  splitCoverageViolations(
    uncovered: SkipGuard[],
    baseGuardsByKey: Map<string, SkipGuard>,
    classifyAtBase: (g: SkipGuard) => GuardResult,
  ): { caused: SkipGuard[]; inherited: SkipGuard[] };
  pruneStaleBaselineGuards(
    guards: Record<string, { reason: string }>,
    liveKeys: Set<string>,
  ): Record<string, { reason: string }>;
  inheritedGuardReason(mergeBase: string): string;
};

const GUARD_A: SkipGuard = { key: "j#1: guard-a", job: "j", line: 5, text: "  if [ \"$A\" ]; then", form: "if" };
const GUARD_B: SkipGuard = { key: "j#2: guard-b", job: "j", line: 9, text: "  if [ \"$B\" ]; then", form: "if" };

// ── acceptance 1: an inherited violation is reported as such, not failed ───────────────────────

test("variable-linked and case guards already present at the base are recorded as inherited", () => {
  const text = `jobs:
  j:
    steps:
      - run: |
          if [ "$INPUT" = "skip" ]; then
            CLASS=SKIP
          fi
          echo waiting
          echo waiting
          echo waiting
          echo waiting
          echo waiting
          case "$CLASS" in
            SKIP) exit 0 ;;
            *) echo run ;;
          esac
`;
  let written: string | undefined;
  const classified: string[] = [];
  const code = main([], {
    readCi: () => text,
    readBaseline: () => ({ guards: {} }),
    suites: () => ["test/behavior.test.ts"],
    redCorpus: () => [],
    classify: (guard: SkipGuard) => {
      classified.push(guard.form);
      return { covered: false, by: undefined };
    },
    resolveMergeBase: () => "1".repeat(40),
    readCiAtBase: () => text,
    writeBaseline: (value: string) => { written = value; },
    log: () => {},
    err: (message: string) => assert.fail(message),
  });
  assert.equal(code, 0);
  assert.deepEqual(classified, ["if", "case", "if", "case"]);
  assert.ok(written);
  const recorded = (JSON.parse(written) as { guards: Record<string, { reason: string }> }).guards;
  assert.deepEqual(Object.keys(recorded), ['j#1: if [ "$INPUT" = "skip" ]; then', 'j#1: case "$CLASS" in']);
  for (const entry of Object.values(recorded)) assert.match(entry.reason, /inherited/);
});

test("acceptance 1: a guard already UNCOVERED at the merge base is INHERITED, not blamed on this diff", () => {
  const baseGuardsByKey = new Map([[GUARD_A.key, GUARD_A]]);
  const out = splitCoverageViolations([GUARD_A], baseGuardsByKey, () => ({ covered: false, by: undefined }));
  assert.deepEqual(out.inherited, [GUARD_A], "already-uncovered-at-base must be inherited");
  assert.deepEqual(out.caused, [], "and never counted against the diff that did not add it");
});

test("acceptance 1 (main): main does not block on a violation the merge base already carried", () => {
  const written: string[] = [];
  const logs: string[] = [];
  const code = main([], {
    readCi: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    readBaseline: () => ({ guards: {} }),
    suites: () => ["test/a.test.ts"],
    redCorpus: () => [],
    // Every classification — head AND base — reports uncovered here, which is exactly the shape
    // of "still uncovered at the merge base": nothing distinguishes it today, and nothing did then.
    classify: () => ({ covered: false, by: undefined }),
    resolveMergeBase: () => "0".repeat(40),
    readCiAtBase: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    writeBaseline: (text: string) => void written.push(text),
    log: (m: string) => void logs.push(m),
    err: () => {},
  });
  assert.equal(code, 0, "an inherited violation must not fail the diff that did not add it");
  assert.ok(
    logs.some((l) => l.includes("inherited, not this diff's growth; the ledger is updated.")),
    "the log must carry the sibling's own inherited wording, so a reader who knows that phrase reads this one the same way",
  );
});

// ── acceptance 2: an inherited violation updates the baseline ──────────────────────────────────

test("acceptance 2: recordInheritedGrowth's sibling — the baseline is rewritten with a real reason, not a placeholder", () => {
  const reason = inheritedGuardReason("abc123def456");
  assert.match(reason, /already UNCOVERED at abc123def456/);
  assert.match(reason, /inherited, not this diff's growth; the ledger is updated\./);
  assert.doesNotMatch(reason, /RECORDED UNMEASURED/, "an auto-recorded inherited reason must not read as --seed's own placeholder");
});

test("acceptance 2 (main): main writes the baseline for an inherited violation, so the ledger maintains itself", () => {
  let written: string | undefined;
  const code = main([], {
    readCi: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    readBaseline: () => ({ guards: {} }),
    suites: () => ["test/a.test.ts"],
    redCorpus: () => [],
    classify: () => ({ covered: false, by: undefined }),
    resolveMergeBase: () => "1".repeat(40),
    readCiAtBase: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    writeBaseline: (text: string) => void (written = text),
    log: () => {},
    err: () => {},
  });
  assert.equal(code, 0);
  assert.ok(written, "the baseline must be written when a violation turns out to be inherited");
  const guards = (JSON.parse(written as string) as { guards: Record<string, { reason: string }> }).guards;
  assert.ok(Object.keys(guards).length === 1, `expected exactly one recorded guard, got ${JSON.stringify(guards)}`);
  const [reason] = Object.values(guards).map((g) => g.reason);
  assert.match(reason, /inherited, not this diff's growth; the ledger is updated\./);
});

// ── acceptance 3: a genuinely new guarded mutation is still refused ────────────────────────────

test("acceptance 3: a guard absent from the merge base is CAUSED, unconditionally — the guard's direction is unchanged", () => {
  const baseGuardsByKey = new Map<string, SkipGuard>(); // nothing at the base at all
  const out = splitCoverageViolations([GUARD_A], baseGuardsByKey, () =>
    assert.fail("a guard absent at the base must never reach classifyAtBase"),
  );
  assert.deepEqual(out.caused, [GUARD_A]);
  assert.deepEqual(out.inherited, []);
});

test("acceptance 3 (contrast): a guard present at the base but COVERED there is also CAUSED — this diff broke it", () => {
  const baseGuardsByKey = new Map([[GUARD_A.key, GUARD_A]]);
  const out = splitCoverageViolations([GUARD_A], baseGuardsByKey, () => ({ covered: true, by: "test/x.test.ts" }));
  assert.deepEqual(out.caused, [GUARD_A], "a guard covered at the base and uncovered now is this diff's own doing");
  assert.deepEqual(out.inherited, []);
});

test("acceptance 3 (main): a diff that adds a guarded mutation is still refused, and exits 1", () => {
  const errs: string[] = [];
  const code = main([], {
    readCi: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    readBaseline: () => ({ guards: {} }),
    suites: () => ["test/a.test.ts"],
    redCorpus: () => [],
    classify: () => ({ covered: false, by: undefined }),
    resolveMergeBase: () => "2".repeat(40),
    readCiAtBase: () => "jobs:\n  other:\n    steps: []\n", // the guard did not exist at the base at all
    writeBaseline: () => assert.fail("a caused violation must never be recorded"),
    log: () => {},
    err: (m: string) => void errs.push(m),
  });
  assert.equal(code, 1, "a newly-added uncovered guard must still block the diff");
  assert.ok(errs.some((e) => e.includes("BLOCKED") && e.includes("j#1")));
});

// ── acceptance 4: a stale baseline row is dropped when the ledger is rewritten ─────────────────

test("acceptance 4: pruneStaleBaselineGuards drops a row whose guard no longer exists, and keeps a live one", () => {
  const guards = {
    "j#1: guard-a": { reason: "still a real guard" },
    "j#9: long-gone": { reason: "ci.yml no longer has this guard at all" },
  };
  const out = pruneStaleBaselineGuards(guards, new Set(["j#1: guard-a"]));
  assert.deepEqual(out, { "j#1: guard-a": { reason: "still a real guard" } });
});

test("acceptance 4 (main): a stale baseline row does not survive an inherited-violation rewrite", () => {
  let written: string | undefined;
  const code = main([], {
    readCi: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    readBaseline: () => ({
      guards: { "j#9: long-gone": { reason: "ci.yml no longer has this guard at all" } },
    }),
    suites: () => ["test/a.test.ts"],
    redCorpus: () => [],
    classify: () => ({ covered: false, by: undefined }),
    resolveMergeBase: () => "3".repeat(40),
    readCiAtBase: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    writeBaseline: (text: string) => void (written = text),
    log: () => {},
    err: () => {},
  });
  assert.equal(code, 0);
  const guards = (JSON.parse(written as string) as { guards: Record<string, unknown> }).guards;
  assert.ok(!("j#9: long-gone" in guards), "a stale row must be dropped when the ledger is rewritten");
  assert.ok(
    'j#1: if [ "$A" ]; then' in guards,
    "and the live, newly-inherited guard must be recorded",
  );
});

test("acceptance 4 (--seed): a stale baseline row does not survive a --seed rewrite either", () => {
  let written: string | undefined;
  main(["--seed"], {
    readCi: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    readBaseline: () => ({
      guards: { "j#9: long-gone": { reason: "ci.yml no longer has this guard at all" } },
    }),
    suites: () => ["test/a.test.ts"],
    redCorpus: () => [],
    classify: () => ({ covered: false, by: undefined }),
    writeBaseline: (text: string) => void (written = text),
    log: () => {},
    err: () => {},
  });
  const guards = (JSON.parse(written as string) as { guards: Record<string, unknown> }).guards;
  assert.ok(!("j#9: long-gone" in guards), "--seed rewrites the ledger too, and must not keep a stale row either");
});

// ── merge-base resolution failure: fails closed, naming the ref, not silently CAUSED ───────────

test("main: a merge-base resolution failure blocks the diff and names the ref it could not resolve, rather than silently treating every guard as caused or clean", () => {
  const errs: string[] = [];
  const code = main([], {
    readCi: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    readBaseline: () => ({ guards: {} }),
    suites: () => ["test/a.test.ts"],
    redCorpus: () => [],
    classify: () => ({ covered: false, by: undefined }),
    resolveMergeBase: () => {
      throw new Error("no such ref");
    },
    readCiAtBase: () => assert.fail("readCiAtBase must never run once resolveMergeBase has thrown"),
    writeBaseline: () => assert.fail("a resolution failure must never be recorded as if it were a real split"),
    log: () => {},
    err: (m: string) => void errs.push(m),
  });
  assert.equal(code, 1, "an unresolvable merge base must fail the run, not fall through as clean");
  assert.ok(
    errs.some((e) => e.includes("could not resolve the merge base against origin/main") && e.includes("no such ref")),
    `expected the ref and the underlying error to both be named, got ${JSON.stringify(errs)}`,
  );
});

test("main: a --base ref that fails to resolve is named in the error, not the default", () => {
  const errs: string[] = [];
  const code = main(["--base", "refs/remotes/origin/release"], {
    readCi: () => "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n",
    readBaseline: () => ({ guards: {} }),
    suites: () => ["test/a.test.ts"],
    redCorpus: () => [],
    classify: () => ({ covered: false, by: undefined }),
    resolveMergeBase: () => {
      throw new Error("unknown revision");
    },
    readCiAtBase: () => assert.fail("readCiAtBase must never run once resolveMergeBase has thrown"),
    writeBaseline: () => assert.fail("a resolution failure must never be recorded as if it were a real split"),
    log: () => {},
    err: (m: string) => void errs.push(m),
  });
  assert.equal(code, 1);
  assert.ok(errs.some((e) => e.includes("refs/remotes/origin/release") && e.includes("unknown revision")));
});

// ── ci.yml did not exist at the base: nothing to inherit ────────────────────────────────────────

test("a ci.yml the base never had at all yields no inherited guards — everything is CAUSED", () => {
  const out = splitCoverageViolations([GUARD_A, GUARD_B], new Map(), () =>
    assert.fail("an empty base map must never reach classifyAtBase"),
  );
  assert.deepEqual(out.caused, [GUARD_A, GUARD_B]);
  assert.deepEqual(out.inherited, []);
});

// ── a full pass runs its suites side by side, and still reads them one at a time ───────────────

test("a guard mutation batch runs side by side yet names the FIRST catcher in suite order", () => {
  const suites = ["a", "b", "c", "d", "e"].map((name) => `test/${name}.test.ts`);
  const calls: Array<{ batch: string[]; width: number }> = [];
  // The pool stops at the first failure: c fails, so d and e are never run and read null.
  const runner = prefetchingRunner((batch, _root, width) => {
    calls.push({ batch, width });
    const stop = batch.indexOf("test/c.test.ts");
    return batch.map((suite, i) => (stop >= 0 && i > stop ? null : { failed: suite === "test/c.test.ts" }));
  }, 3);
  const out = classifyGuard(GUARD_A, "unused", suites, (suite) => runner.run(suite, suites, "/scratch"), (_g, _t, fn) => fn("/scratch"));
  assert.deepEqual(out, { covered: true, by: "test/c.test.ts" }, "the same answer the one-at-a-time loop gives");
  assert.deepEqual(calls, [{ batch: suites, width: 3 }], "one pooled run of every unmeasured suite, at the pool's width");
  assert.deepEqual(runner.run("test/b.test.ts", suites, "/scratch"), { failed: false }, "a measured suite is answered from that run");
  runner.run("test/d.test.ts", suites, "/scratch");
  assert.deepEqual(calls.at(-1)?.batch, ["test/d.test.ts", "test/e.test.ts"], "a suite the pool never ran is run when asked, never assumed");
  runner.reset();
  runner.run("test/b.test.ts", suites, "/scratch");
  assert.deepEqual(calls.at(-1)?.batch, suites.slice(1), "after a reset nothing is reused, and a run starts at the suite asked for");
});

test("a load-induced failure under the mutant is re-run alone and does not make the guard covered", () => {
  const suites = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];
  const apply = (_g: SkipGuard, _t: string, fn: (root: string) => GuardResult) => fn("/mutant");
  const confirmed: Array<[string, string]> = [];
  // a and c fail in the loaded pool; alone, only c fails again. b passes throughout.
  const out = classifyGuard(
    GUARD_A, "unused", suites,
    (suite) => ({ failed: suite !== "test/b.test.ts" }),
    apply,
    (suite, root) => { confirmed.push([suite, root]); return { failed: suite === "test/c.test.ts" }; },
  );
  assert.deepEqual(out, { covered: true, by: "test/c.test.ts" }, "the load-induced catch by a is skipped; c reproduces alone");
  assert.deepEqual(confirmed, [["test/a.test.ts", "/mutant"], ["test/c.test.ts", "/mutant"]], "each catch is re-run alone in the mutant's own tree");
  const none = classifyGuard(GUARD_A, "unused", suites, () => ({ failed: true }), apply, () => ({ failed: false }));
  assert.deepEqual(none, { covered: false, by: undefined }, "no catch reproduces alone, so the guard stays uncovered");
  const unmeasured = classifyGuard(GUARD_A, "unused", suites, () => ({ failed: true }), apply, () => ({ failed: undefined }));
  assert.equal(unmeasured.covered, false, "a confirming run with no verdict never covers the guard");
});

test("a catch that reproduces when the suite is re-run alone still covers the guard", () => {
  const suites = ["test/a.test.ts", "test/b.test.ts"];
  const apply = (_g: SkipGuard, _t: string, fn: (root: string) => GuardResult) => fn("/mutant");
  const confirmed: string[] = [];
  const out = classifyGuard(
    GUARD_A, "unused", suites,
    (suite) => ({ failed: suite === "test/a.test.ts" }),
    apply,
    (suite) => { confirmed.push(suite); return { failed: true }; },
  );
  assert.deepEqual(out, { covered: true, by: "test/a.test.ts" });
  assert.deepEqual(confirmed, ["test/a.test.ts"], "only the catching suite pays for the re-run");
});

const CLEAN_CORPUS_WORKFLOW = 'jobs:\n  j:\n    steps:\n      - run: |\n          if [ "$A" ]; then\n            exit 0\n          fi\n';

test("a suite red only under the pool does not refuse the clean corpus", (t) => {
  const suite = "test/fixtures/golden-verdicts/dead-proof/checkout/test/existing.test.ts";
  // The real confirming child needs its own Node test runner.
  const testContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => {
    if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
  });
  const errors: string[] = [];
  const code = main([], {
    readCi: () => CLEAN_CORPUS_WORKFLOW,
    readBaseline: () => ({ guards: {} }),
    suites: () => [suite],
    createScratch: () => ({ root: REPO_ROOT, cleanup: () => {} }),
    runBatch: () => [{ failed: true }],
    classify: () => ({ covered: true, by: suite }),
    log: () => {},
    err: (message: string) => errors.push(message),
  });
  assert.equal(code, 0, errors.join("\n"));
  assert.deepEqual(errors, []);
});

test("a suite still red when re-run alone still refuses the clean corpus", () => {
  const green = "test/green.test.ts";
  const red = "test/red.test.ts";
  const incomplete = "test/incomplete.test.ts";
  const confirmed: Array<[string, string]> = [];
  const errors: string[] = [];
  const code = main([], {
    readCi: () => CLEAN_CORPUS_WORKFLOW,
    readBaseline: () => ({ guards: {} }),
    suites: () => [green, red, incomplete],
    createScratch: () => ({ root: "/clean-scratch", cleanup: () => {} }),
    runBatch: (batch: string[]) => batch[0] === incomplete
      ? [{ failed: true }]
      : [{ failed: false }, { failed: true }, null],
    confirmSuite: (suite: string, root: string) => {
      confirmed.push([suite, root]);
      return { failed: suite === incomplete ? undefined : true };
    },
    classify: () => assert.fail("a red clean corpus must stop mutation"),
    log: () => {},
    err: (message: string) => errors.push(message),
  });
  assert.equal(code, 1);
  assert.deepEqual(confirmed, [[red, "/clean-scratch"], [incomplete, "/clean-scratch"]]);
  assert.match(errors[0], /test\/red\.test\.ts is already failing/);
  assert.match(errors[0], /test\/incomplete\.test\.ts produced no `# fail` summary/);
});

test("ratchetPoolWidth returns one less than the core count and never less than one", () => {
  assert.equal(ratchetPoolWidth(4), 3);
  assert.equal(ratchetPoolWidth(16), 15);
  assert.equal(ratchetPoolWidth(2), 1);
  assert.equal(ratchetPoolWidth(1), 1, "a single core still runs one suite at a time");
  assert.equal(ratchetPoolWidth(0), 1);
  assert.equal(ratchetPoolWidth(), Math.max(1, availableParallelism() - 1), "omitted, it reads the host's core count");
});

test("W1-T19091 criterion 1: an unflagged node --test run admits exactly ratchetPoolWidth suites at once", async () => {
  const width = ratchetPoolWidth();
  const dir = makeTempDir("ratchet-pool-width");
  try {
    const fixtures = Array.from({ length: width + 3 }, (_, i) => {
      const file = `fixture-${i}.test.mjs`;
      writeFileSync(join(dir, file), `
        import { existsSync, rmSync, writeFileSync } from "node:fs";
        import { test } from "node:test";
        import { setTimeout as delay } from "node:timers/promises";

        test("fixture ${i}", async () => {
          const marker = "alive-${i}";
          writeFileSync(marker, "");
          while (!existsSync("release") && existsSync(marker)) await delay(20);
          rmSync(marker, { force: true });
        });
      `);
      return file;
    });
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    const child = spawn(process.execPath, ["--test", ...fixtures], {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      killSignal: "SIGKILL",
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", (error) => { output += String(error); });
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    try {
      let peak = 0;
      let lastChange = performance.now();
      while (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        // Markers only accumulate before release. A plateau at zero is still startup.
        const count = readdirSync(dir).filter((name) => name.startsWith("alive-")).length;
        if (count > peak) {
          peak = count;
          lastChange = performance.now();
        }
        if (peak > 0 && performance.now() - lastChange >= 1_000) {
          writeFileSync(join(dir, "release"), "");
          break;
        }
        await delay(20);
      }
      assert.equal(await closed, 0, `fixture runner exited unsuccessfully (${child.signalCode ?? "no signal"})\n${output}`);
      assert.equal(peak, width, "peak simultaneous fixtures before release must match the ratchet pool width");
    } finally {
      child.kill("SIGKILL");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T19091 criterion 3: ratchetPoolWidth returns max(1, cores - 1) for every core count from zero to sixty-four", () => {
  for (let cores = 0; cores <= 64; cores++) {
    assert.equal(ratchetPoolWidth(cores), Math.max(1, cores - 1), `${cores} cores`);
  }
});

test("the default suite-pool width is the host core count less one", () => {
  const widths: number[] = [];
  const text = "jobs:\n  j:\n    steps:\n      - run: |\n          if [ \"$A\" ]; then\n            exit 0\n          fi\n";
  const code = main([], {
    readCi: () => text,
    readBaseline: () => ({ guards: {} }),
    suites: () => ["test/a.test.ts"],
    classify: () => ({ covered: true, by: "test/a.test.ts" }),
    createScratch: () => ({ root: "/scratch", cleanup: () => {} }),
    runBatch: (batch: string[], _root: string, width: number) => (widths.push(width), batch.map(() => ({ failed: false }))),
    resolveMergeBase: () => "0".repeat(40),
    readCiAtBase: () => text,
    writeBaseline: () => {},
    log: () => {},
    err: (message: string) => assert.fail(message),
  });
  assert.equal(code, 0);
  assert.deepEqual(widths, [Math.max(1, availableParallelism() - 1)], "no width injected: the pool leaves one core free");
});

test("a guard mutation batch member with no verdict is unmeasured, never green", () => {
  assert.deepEqual(prefetchingRunner(() => [], 3).run("test/a.test.ts", ["test/a.test.ts", "test/b.test.ts"], "/scratch"), { failed: undefined });
  const widths: number[] = [];
  prefetchingRunner((batch, _root, width) => (widths.push(width), batch.map(() => ({ failed: false }))), 0).run("test/a.test.ts", ["test/a.test.ts"], "/scratch");
  assert.deepEqual(widths, [1], "a width below one still runs one suite at a time");
});
