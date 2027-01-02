import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { hasUsableTypecheckBuildInfo, installedTypescriptVersion, TYPECHECK_BUILDINFO_NAME } from "#src/lib/typecheck-buildinfo.js";
import { prepareTypecheckPasses, runTypecheck } from "#src/lib/typecheck-run.js";
import { worktreeAdd, worktreeAddAsync } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T20157: worktree.typecheck_seed_failed no longer recurs", async (t) => {
  const install = gitRepo({ scope: t, kind: "seed-upgrade-install" });
  mkdirSync(join(install.dir, "node_modules", ".bin"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules", "typescript"), join(install.dir, "node_modules", "typescript"));
  symlinkSync(join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"), join(install.dir, "node_modules", ".bin", "tsc"));
  mkdirSync(join(install.dir, "src"));
  mkdirSync(join(install.dir, "test"));
  writeFileSync(join(install.dir, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(install.dir, "test", "a.ts"), "export const b = 2;\n");
  writeFileSync(join(install.dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: { module: "nodenext", types: [], noEmit: true }, include: ["src/*.ts", "test/*.ts"],
  }));
  install.git("add", "src", "test", "tsconfig.json");
  install.git("commit", "-qm", "typecheck project");
  const donor = join(install.dir, ".git", TYPECHECK_BUILDINFO_NAME);
  // An upgrade changes the install without rewriting caches from the previous compiler's whole check.
  // This is the live donor's observed version, not a malformed buildinfo.
  writeFileSync(donor, JSON.stringify({ version: "7.0.2", fileNames: ["../src/a.ts"], fileInfos: ["old-hash"] }));
  utimesSync(donor, new Date(0), new Date(0));
  assert.equal(runTypecheck(install.dir, [], { partBytes: 20, acquireSlot: () => ({ outcome: "acquired", concurrency: 1, waitedMs: 0, note: "", refresh: () => {}, release: () => {} }), testSlot: { memoryHeadroom: () => undefined, ledger: () => {} }, log: () => {} }), 0);
  const parts = readdirSync(join(install.dir, ".git")).filter((name) => /^rmd-typecheck\.\d+of\d+\.tsbuildinfo$/.test(name));
  assert.ok(parts.length >= 2, "the real compiler produced the replacement part set");
  assert.equal(JSON.parse(readFileSync(donor, "utf8")).version, "7.0.2", "checking in parts leaves the obsolete whole donor untouched");

  for (const condition of [
    "missing-part", "old-parts", "wrong-version-part", "unusable-part", "failed-publication",
    "retirement-unwritable", "retirement-disappeared", "concurrent-whole-replacement", "complete",
  ] as const) {
    await t.test(condition, async (t: TestContext) => {
      const managed = gitRepo({ scope: t, cloneFrom: install.dir, kind: "seed-upgrade-managed" });
      symlinkSync(join(install.dir, "node_modules"), join(managed.dir, "node_modules"));
      const part = join(install.dir, ".git", parts[0]!);
      const saved = readFileSync(part, "utf8");
      const savedDonor = readFileSync(donor, "utf8");
      if (condition === "missing-part") rmSync(part);
      if (condition === "old-parts") utimesSync(donor, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
      if (condition === "wrong-version-part") writeFileSync(part, JSON.stringify({ ...JSON.parse(saved), version: "7.0.2" }));
      if (condition === "unusable-part") writeFileSync(part, JSON.stringify({ version: installedTypescriptVersion(install.dir) }));
      if (condition === "failed-publication") mkdirSync(join(managed.dir, ".git", parts[0]!));
      if (condition === "retirement-unwritable") {
        const rename = fs.renameSync;
        const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
          if (from === donor) throw Object.assign(new Error("retirement denied"), { code: "EACCES" });
          return rename(from, to);
        });
        syncBuiltinESMExports();
        t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
      }
      if (condition === "retirement-disappeared") {
        const rename = fs.renameSync;
        const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
          if (from === donor) {
            fs.unlinkSync(donor);
            throw Object.assign(new Error("donor disappeared"), { code: "ENOENT" });
          }
          return rename(from, to);
        });
        syncBuiltinESMExports();
        t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
      }
      if (condition === "concurrent-whole-replacement") {
        const rename = fs.renameSync;
        const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
          if (from === donor) {
            writeFileSync(donor, JSON.stringify({
              version: installedTypescriptVersion(install.dir), fileNames: ["fresh"], fileInfos: ["fresh"],
            }));
          }
          return rename(from, to);
        });
        syncBuiltinESMExports();
        t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
      }
      try {
        const failures: Array<Record<string, unknown>> = [];
        const log = (step: string, extra?: Record<string, unknown>) => { if (step === "worktree.typecheck_seed_failed") failures.push(extra!); };
        worktreeAdd(managed.dir, join(managed.dir, "lane-1"), "run-upgrade-1", "origin/main", { log, warn: () => {} });
        assert.equal(failures[0]?.outcome, "mismatch", "the initial failure remains observable");
        if (condition !== "complete" && condition !== "retirement-disappeared" && condition !== "concurrent-whole-replacement") {
          assert.ok(existsSync(donor), "a failed retirement or unproven replacement leaves the donor intact");
          if (condition === "retirement-unwritable") {
            assert.equal(failures[1]?.operation, "retire-superseded-whole");
            assert.equal(failures[1]?.outcome, "unwritable");
            assert.match(String(failures[1]?.error), /retirement denied/);
          }
          return;
        }
        if (condition === "concurrent-whole-replacement") {
          assert.equal(JSON.parse(readFileSync(donor, "utf8")).version, installedTypescriptVersion(install.dir),
            "retirement preserves a concurrent current-version whole-check donor");
        } else {
          assert.equal(existsSync(donor), false, "the obsolete donor is retired rather than retried forever");
        }
        assert.equal(failures.length, 1, "a donor already gone during retirement is not an unwritable failure");
        const version = installedTypescriptVersion(install.dir);
        for (const name of parts) assert.ok(hasUsableTypecheckBuildInfo(join(managed.dir, ".git", name), version));
        failures.length = 0;
        await worktreeAddAsync(managed.dir, join(managed.dir, "lane-2"), "run-upgrade-2", "origin/main", { log, warn: () => {} });
        worktreeAdd(managed.dir, join(managed.dir, "lane-3"), "run-upgrade-3", "origin/main", { log, warn: () => {} });
        assert.deepEqual(failures, [], "subsequent synchronous and asynchronous cuts no longer fail");
        const fresh = prepareTypecheckPasses(join(managed.dir, "lane-2"), undefined, 20);
        try {
          assert.equal(fresh.passes.length, parts.length);
          assert.equal(fresh.warm, true, "a fresh worktree actually consumes the replacement seeds");
        } finally { fresh.release(); }
        for (const name of parts) assert.ok(hasUsableTypecheckBuildInfo(join(managed.dir, ".git", name), version));
      } finally {
        writeFileSync(part, saved);
        writeFileSync(donor, savedDonor);
        utimesSync(donor, new Date(0), new Date(0));
      }
    });
  }
});

test("W1-T20157: the symptom is still recorded when its failure occurs", async (t) => {
  const version = installedTypescriptVersion(REPO_ROOT);
  assert.equal(typeof version, "string");
  for (const [text, reason, donorVersion] of [
    [JSON.stringify({ version: "0.0.1" }), "version-mismatch", "0.0.1"],
    ["{", "invalid-json", null],
    ["null", "invalid-object", null],
    ["{}", "missing-version", null],
    [undefined, "unreadable", null],
  ] as const) {
    await t.test(reason, (t) => {
      const install = gitRepo({ scope: t, kind: "seed-diagnostic-install" });
      const managed = gitRepo({ scope: t, cloneFrom: install.dir, kind: "seed-diagnostic-managed" });
      mkdirSync(join(install.dir, "node_modules"));
      symlinkSync(join(REPO_ROOT, "node_modules", "typescript"), join(install.dir, "node_modules", "typescript"));
      symlinkSync(join(install.dir, "node_modules"), join(managed.dir, "node_modules"));
      const donor = join(install.dir, ".git", TYPECHECK_BUILDINFO_NAME);
      const partName = "rmd-typecheck.1of2.tsbuildinfo";
      if (text === undefined) mkdirSync(donor);
      else writeFileSync(donor, text);
      writeFileSync(join(install.dir, ".git", partName), JSON.stringify({ version }));
      const worktreePath = join(managed.dir, "lane");
      const ledger = join(managed.dir, "ledger.ndjson");
      worktreeAdd(managed.dir, worktreePath, "run-seed-diagnostic", "origin/main", {
        warn: () => {},
        log: (step, extra) => appendLedger(ledger, { run_id: "seed-diagnostic", task_id: "W1-T20157", step, ...extra }),
      });
      const rows = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const failures = rows.filter((row) => row.step === "worktree.typecheck_seed_failed");
      assert.equal(failures.length, 1);
      const row = failures[0];
      assert.equal(row.outcome, reason === "unreadable" ? "unwritable" : "mismatch");
      assert.equal(row.worktreePath, worktreePath);
      assert.equal(row.observedAfterRefresh, true);
      assert.equal(row.compilerVersion, version);
      assert.equal(row.donorRoot, install.dir);
      assert.deepEqual(row.donors.map(({ path, donorVersion, reason }: Record<string, unknown>) => ({ path, donorVersion, reason })), [
        { path: donor, donorVersion, reason },
        { path: join(install.dir, ".git", partName), donorVersion: version, reason: "compatible" },
      ]);
      if (reason === "invalid-json") assert.match(row.donors[0].error, /SyntaxError/);
      if (reason === "unreadable") assert.match(row.donors[0].error, /EISDIR/);
      assert.equal(existsSync(join(managed.dir, ".git", TYPECHECK_BUILDINFO_NAME)), false);
      assert.equal(existsSync(join(managed.dir, ".git", partName)), true, "compatible parts still publish despite another donor's mismatch");
    });
  }
});

function seedRetirementFixture(t: TestContext, whole: string | undefined) {
  const install = gitRepo({ scope: t, kind: "seed-retirement-install" });
  const managed = gitRepo({ scope: t, cloneFrom: install.dir, kind: "seed-retirement-managed" });
  mkdirSync(join(install.dir, "node_modules"));
  symlinkSync(join(REPO_ROOT, "node_modules", "typescript"), join(install.dir, "node_modules", "typescript"));
  symlinkSync(join(install.dir, "node_modules"), join(managed.dir, "node_modules"));
  const version = installedTypescriptVersion(install.dir);
  assert.ok(version);
  const donor = join(install.dir, ".git", TYPECHECK_BUILDINFO_NAME);
  if (whole === undefined) mkdirSync(donor);
  else writeFileSync(donor, whole);
  utimesSync(donor, 1, 1);
  const parts = ["rmd-typecheck.1of2.tsbuildinfo", "rmd-typecheck.2of2.tsbuildinfo"].map((name, i) => {
    const source = join(install.dir, ".git", name);
    writeFileSync(source, JSON.stringify({ version, fileNames: [`../src/part${i}.ts`], fileInfos: ["hash"] }));
    utimesSync(source, 2, 2);
    return { source, target: join(managed.dir, ".git", name) };
  });

  function cut(lane = "lane") {
    const failures: Array<Record<string, unknown>> = [];
    worktreeAdd(managed.dir, join(managed.dir, lane), `run-seed-retirement-${lane}`, "origin/main", {
      warn: () => {},
      log: (step, extra) => { if (step === "worktree.typecheck_seed_failed" && extra) failures.push(extra); },
    });
    return failures;
  }
  return { donor, donorRoot: install.dir, parts, version, cut };
}

function denySeedRetirement(t: TestContext, donor: string, onAttempt?: () => void) {
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (from === donor) {
      onAttempt?.();
      throw Object.assign(new Error("retirement denied"), { code: "EACCES" });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

const staleWhole = JSON.stringify({ version: "0.0.1", fileNames: ["../src/a.ts"], fileInfos: ["old-hash"] });

test("W1-T20659 criterion 1: an unwritable retirement row carries the donor observation", (t) => {
  const { cut, donor, donorRoot, parts, version } = seedRetirementFixture(t, staleWhole);
  denySeedRetirement(t, donor, () => {
    // A part can be replaced after refresh. The row must keep the earlier diagnostic.
    writeFileSync(parts[0]!.source, staleWhole);
  });

  const failures = cut();
  assert.equal(failures.length, 2);
  const [observed, retirement] = failures;
  assert.equal(observed?.outcome, "mismatch");
  assert.equal(retirement?.outcome, "unwritable");
  assert.equal(retirement?.operation, "retire-superseded-whole");
  assert.match(String(retirement?.error), /retirement denied/);
  const donors = [
    { path: donor, donorVersion: "0.0.1", reason: "version-mismatch" },
    ...parts.map(({ source }) => ({ path: source, donorVersion: version, reason: "compatible" })),
  ];
  for (const row of failures) {
    assert.equal(row.compilerVersion, version);
    assert.equal(row.donorRoot, donorRoot);
    assert.deepEqual(row.donors, donors);
  }
});

test("W1-T20659 criterion 2: only a superseded whole-check donor is retired", async (t) => {
  for (const condition of [
    "complete", "current-whole", "missing-part", "older-parts", "failed-publication", "failed-retirement",
  ] as const) {
    await t.test(condition, (t) => {
      const whole = condition === "current-whole"
        ? JSON.stringify({ ...JSON.parse(staleWhole), version: installedTypescriptVersion(REPO_ROOT) })
        : staleWhole;
      const { cut, donor, parts, version } = seedRetirementFixture(t, whole);
      if (condition === "missing-part") rmSync(parts[1]!.source);
      if (condition === "older-parts") utimesSync(donor, 3, 3);
      if (condition === "failed-publication") mkdirSync(parts[0]!.target);
      if (condition === "failed-retirement") denySeedRetirement(t, donor);

      const failures = cut();
      const outcomes = failures.map((row) => row.outcome);
      if (condition === "failed-retirement") {
        assert.deepEqual(outcomes, ["mismatch", "unwritable"]);
        assert.equal(failures[1]?.operation, "retire-superseded-whole");
        assert.deepEqual(failures[1]?.donors, failures[0]?.donors, "the failed retirement identifies the retained donor");
      } else {
        assert.deepEqual(outcomes, condition === "current-whole" ? [] : ["mismatch"]);
      }
      if (condition === "complete") {
        assert.equal(existsSync(donor), false);
        for (const { source, target } of parts) {
          assert.ok(hasUsableTypecheckBuildInfo(source, version));
          assert.ok(hasUsableTypecheckBuildInfo(target, version));
        }
      } else {
        assert.equal(readFileSync(donor, "utf8"), whole);
      }
    });
  }
});

test("W1-T20659 criterion 3: unwritable and invalid donors keep their recorded rows and stay on disk", async (t) => {
  for (const [reason, whole] of [
    ["version-mismatch", staleWhole], ["invalid-json", "{"], ["invalid-object", "null"],
    ["missing-version", "{}"], ["unreadable", undefined],
  ] as const) {
    await t.test(reason, (t) => {
      const { cut, donor, donorRoot, parts, version } = seedRetirementFixture(t, whole);
      const denied = reason === "version-mismatch";
      if (denied) denySeedRetirement(t, donor);

      for (const lane of ["first", "second"]) {
        const failures = cut(lane);
        assert.deepEqual(failures.map((row) => row.outcome),
          denied ? ["mismatch", "unwritable"] : [reason === "unreadable" ? "unwritable" : "mismatch"]);
        if (denied) assert.equal(failures[1]?.operation, "retire-superseded-whole");
        const donors = [
          { path: donor, donorVersion: denied ? "0.0.1" : null, reason },
          ...parts.map(({ source }) => ({ path: source, donorVersion: version, reason: "compatible" })),
        ];
        for (const row of failures) {
          assert.equal(row.compilerVersion, version);
          assert.equal(row.donorRoot, donorRoot);
          const observed = row.donors as Array<Record<string, unknown>>;
          assert.ok(Array.isArray(observed));
          assert.deepEqual(observed.map(({ path, donorVersion, reason }) => ({ path, donorVersion, reason })), donors);
          if (reason === "invalid-json") assert.match(String(observed[0]?.error), /SyntaxError/);
          if (reason === "unreadable") assert.match(String(observed[0]?.error), /EISDIR/);
        }
        if (whole === undefined) assert.ok(fs.statSync(donor).isDirectory());
        else assert.equal(readFileSync(donor, "utf8"), whole);
        for (const { target } of parts) assert.ok(hasUsableTypecheckBuildInfo(target, version));
      }
    });
  }
});
