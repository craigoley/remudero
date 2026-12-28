/**
 * W1-T9864: tests import src/, scripts/ and test/ helpers through the package.json subpath aliases
 * `#src/*`, `#scripts/*` and `#test/*`, so a test's CONTENT stops depending on its folder depth and a later
 * move is a pure rename (git pairs only exact renames once a move passes ~1,100 files).
 *
 * This file is itself location-free: it carries no relative specifier, and its fixtures build theirs from
 * variables so the file's own text never matches the pattern it counts.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
// @ts-ignore the executable .mjs module has no declaration file.
import { LOCATION_RELATIVE_ERE, aliasFor, folderMembers, hasLocationRelativeSpecifier, isTransientTestPath, main as codemodMain, rewriteSource } from "#scripts/test-location-codemod.mjs";
import { repoRoot } from "#test/helpers/repo-root.js";
import { extractTestFeatures } from "#src/lib/test-placement.js";

// The git repository the run is in: the W1-T10595 flake screen plants violations in a scratch copy and runs
// this file there, so the census below must read that repository, not this file's own checkout.
const ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** `git grep -l` exits 1 on no match — that is a count of 0, not a failure. */
function gitGrepFiles(flags: string[], rest: string[]): string[] {
  try {
    return git(["grep", "-l", "-E", ...flags, "-e", LOCATION_RELATIVE_ERE, ...rest]).split("\n").filter(Boolean);
  } catch (err) {
    if ((err as { status?: number }).status === 1) return [];
    throw err;
  }
}

/** One import line whose specifier is a variable, so this file's text never carries a relative specifier. */
const imp = (spec: string, name = "x"): string => `import { ${name} } from ${JSON.stringify(spec)};`;
const dyn = (spec: string): string => `const m = await import(${JSON.stringify(spec)});`;

function aliasFixtureRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "rmd-alias-fixture-")));
}

function populateAliasPackage(dir: string): void {
  const { type, imports } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type, imports }));
  for (const name of ["src", "scripts", "test"]) symlinkSync(join(ROOT, name), join(dir, name), "dir");
}

test("W1-T9864: package.json declares the three subpath aliases", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { imports?: Record<string, string> };
  assert.deepEqual(pkg.imports, { "#src/*": "./src/*", "#scripts/*": "./scripts/*", "#test/*": "./test/*" });
});

test("W1-T9864: a nested test importing through the aliases runs and typechecks", () => {
  // Scratch has a real package scope; its aliases read the actual, unchanged source donors.
  const dir = aliasFixtureRoot();
  try {
    populateAliasPackage(dir);
    const nested = join(dir, "a", "b", "c");
    mkdirSync(nested, { recursive: true });
    const probe = join(nested, "probe.ts");
    writeFileSync(
      probe,
      [
        imp("#src/lib/ledger-path.js", "LEDGER_FILENAME"),
        `import type { Config } from "#src/lib/config.js";`,
        `export const typed: Config | null = null;`,
        imp("#test/helpers/git-repo.js", "GIT_REPO_FIXTURE_IDENTITY"),
        `// @ts-ignore the executable .mjs module has no declaration file.`,
        imp("#scripts/test-location-codemod.mjs", "aliasFor"),
        dyn("#src/lib/ledger-path.js"),
        `if (LEDGER_FILENAME !== "ledger.ndjson" || typeof aliasFor !== "function" || !GIT_REPO_FIXTURE_IDENTITY || m.LEDGER_FILENAME !== LEDGER_FILENAME) throw new Error("alias did not resolve");`,
        `process.stdout.write("alias-ok");`,
        "",
      ].join("\n"),
    );
    const ran = execFileSync(process.execPath, ["--import", "tsx", probe], { cwd: ROOT, encoding: "utf8" });
    assert.equal(ran, "alias-ok", "the aliases resolve to the .ts sources under tsx, from a nested folder");

    const tsconfig = join(dir, "tsconfig.json");
    const { rootDir: _rootDir, ...compilerOptions } = JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8")).compilerOptions;
    writeFileSync(
      tsconfig,
      JSON.stringify({ compilerOptions: { ...compilerOptions, noEmit: true, typeRoots: [join(ROOT, "node_modules", "@types")] }, include: [probe], exclude: [] }),
    );
    const tsc = join(ROOT, "node_modules", ".bin", "tsc");
    execFileSync(tsc, ["-p", tsconfig], { cwd: ROOT, encoding: "utf8" });

    // Control: an alias that names no module must fail the typecheck, or the pass above proves nothing.
    writeFileSync(probe, `${imp("#src/lib/this-module-does-not-exist.js")}\nexport {};\n`);
    assert.throws(
      () => execFileSync(tsc, ["-p", tsconfig], { cwd: ROOT, encoding: "utf8", stdio: "pipe" }),
      (error: { stdout?: string }) => /TS2307/.test(error.stdout ?? ""),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T9864: location-relative test files never rise above the merge base", (t) => {
  let base: string;
  try {
    base = git(["merge-base", "HEAD", "origin/main"]).trim();
  } catch {
    t.skip("no origin/main ref in this checkout, so there is no merge base to hold the count against");
    return;
  }
  const atBase = gitGrepFiles([], [base, "--", "test"]).length;
  const atHead = new Set(gitGrepFiles(["--untracked"], ["--", "test"]).filter((f) => !isTransientTestPath(f))).size;
  // W1-T9865: the batch-1 folders' representative tests were rewritten, so they must stay location-free —
  // a state only the codemod's output has, which the merge base does not.
  const rewrittenAtBatch1 = [
    "a-better-drafter-retries-the-proposals-a-worse-one-failed",
    "a-capped-pr-exhausts-repair-before-it-reaches-a-human",
    "a-cash-worker-reaches-the-web-only-through-an-attributed-search",
    "a-cancelled-run-is-not-a-failing-check",
    "a-base-probe-that-contradicts-mains-green-ci-parks-no-pr",
    "a-blocked-task-with-no-disposition-is-reported",
    // W1-T9866: batch 2 — one representative each from github, ledger, console-api and gardeners.
    "a-closing-keyword-never-closes-another-open-pr",
    "a-capped-pr-with-repairable-proofs-is-repaired-not-escalated",
    "a-board-projection-shares-equal-string-values-within-its-rows",
    "a-backlog-gardener-prioritizes-or-retires-unprioritized-tasks",
    // W1-T9868: batch 4 — learning, sre, rules, dispatch, infra, daemon, memory and deploy.
    "a-ci-state-forensics-skill-is-selectable-and-bounded",
    "a-github-actions-incident-pauses-the-lanes-that-spend-ci",
    "a-posted-gate-never-shares-a-name-with-a-job",
    "a-hand-build-takes-the-dispatch-claim-the-fleet-honours",
    "a-reader-never-parses-a-half-written-config",
    "a-build-is-not-resumed-for-a-tip-the-harness-wrote",
    "a-container-projection-defers-only-when-its-flags-have-preceded-pressure",
    "a-baked-path-fix-is-recycled-in-not-waited-out",
  ].map((name) => `test/${name}.test.ts`);
  // The representative files live in this file's checkout; the screen's scratch repository holds only its plants.
  const stillRelative = rewrittenAtBatch1.filter((f) => hasLocationRelativeSpecifier(readFileSync(join(repoRoot(), f), "utf8")));
  assert.deepEqual(stillRelative, [], "the migrated batches' representative tests import through the aliases");
  assert.ok(
    atHead <= atBase,
    `${atHead} test files carry a location-relative specifier at HEAD, ${atBase} at merge base ${base.slice(0, 9)} — ` +
      `import through #src/*, #scripts/* and #test/* (scripts/test-location-codemod.mjs rewrites a file)`,
  );
});

test("W1-T9864: a new test file carries no location-relative specifier", (t) => {
  let base: string;
  try {
    base = git(["merge-base", "HEAD", "origin/main"]).trim();
  } catch {
    t.skip("no origin/main ref in this checkout, so there is no merge base to find new files against");
    return;
  }
  const added = [
    ...git(["diff", "--name-only", "--diff-filter=A", base, "--", "test"]).split("\n"),
    ...git(["status", "--porcelain", "--untracked-files=all", "--", "test"])
      .split("\n")
      .filter((line) => line.startsWith("?? "))
      .map((line) => line.slice(3)),
  ].filter((f) => f.endsWith(".test.ts") && !isTransientTestPath(f));
  const offenders = added.filter((f) => hasLocationRelativeSpecifier(readFileSync(join(ROOT, f), "utf8")));
  assert.deepEqual(offenders, [], "a new test imports through #src/*, #scripts/* and #test/*, never a relative path");
});

test("W1-T9864: the codemod rewrites relative specifiers to the aliases", () => {
  const file = "test/nested/deep/thing.test.ts";
  const input = [
    `// ${file}`,
    imp("../../../src/lib/ledger-path.js"),
    imp("../../../scripts/test-location-codemod.mjs"),
    imp("../../helpers/git-repo.js"),
    imp("./sibling.js"),
    imp("../../../package.json"),
    dyn("../../../src/lib/config.js"),
    "",
  ].join("\n");
  const out = rewriteSource(input, file);
  assert.equal(
    out.text,
    [
      imp("#src/lib/ledger-path.js"),
      imp("#scripts/test-location-codemod.mjs"),
      imp("#test/helpers/git-repo.js"),
      imp("#test/nested/deep/sibling.js"),
      imp("../../../package.json"),
      dyn("#src/lib/config.js"),
      "",
    ].join("\n"),
  );
  assert.equal(out.rewritten, 5);
  assert.equal(out.selfPathRemoved, true, "the first-line self-path comment is removed");
  assert.equal(out.unresolved.length, 1, "the package.json read is listed, never guessed");
  assert.match(out.unresolved[0], /package\.json/);
  assert.equal(hasLocationRelativeSpecifier(out.text), true, "the unrewritten package.json specifier is still relative");
  assert.equal(hasLocationRelativeSpecifier(rewriteSource(imp("../src/a.js"), "test/a.test.ts").text), false);

  // A self-path comment naming ANOTHER file is not this file's own line and stays.
  assert.equal(rewriteSource(`// test/other.test.ts\n`, file).selfPathRemoved, false);
  // Runtime reads are reported, not rewritten.
  const runtime = rewriteSource(`const p = join(import.meta.dirname, "fixtures/a.json");\n`, file);
  assert.equal(runtime.rewritten, 0);
  assert.ok(runtime.unresolved.length >= 1);
  assert.equal(aliasFor("package.json"), null);
});

test("W1-T9866: the codemod rewrites code but leaves import-like text inside a string or template literal as written", () => {
  // Source a test writes to a scratch dir, hands to --eval or feeds a recognizer resolves from where THAT code
  // runs; rewriting it to `#test/...` broke the harness pre-push fixture and the --eval children.
  const file = "test/nested/deep/thing.test.ts";
  const data = imp("./lib/record.mjs", "record");
  const lines = (spec: string, helper: string): string[] => [
    `const single = '${data}';`,
    "const tpl = `" + data + "\n" + data + "`;",
    "const sub = `${" + dyn(spec) + "}`;",
    "const re = /[\"']/;",
    imp(helper),
    "",
  ];
  const out = rewriteSource(lines("../../../src/lib/config.js", "../../helpers/git-repo.js").join("\n"), file);
  assert.equal(out.text, lines("#src/lib/config.js", "#test/helpers/git-repo.js").join("\n"));
  assert.equal(out.rewritten, 2, "the substitution's import and the real import are code");
  assert.equal(out.unresolved.length, 3, "each string-embedded specifier is listed, never guessed");
  assert.ok(out.unresolved.every((item: string) => /inside a string or template literal/.test(item)));
});

test("W1-T9864: the codemod writes a file in place, and --folder degrades when the placement table is absent", () => {
  const root = aliasFixtureRoot();
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  let stderr = "";
  try {
    mkdirSync(join(root, "test", "nested"), { recursive: true });
    const target = join(root, "test", "nested", "a.test.ts");
    writeFileSync(target, `${imp("../../src/lib/x.js")}\n`);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string) => ((stderr += chunk), true)) as typeof process.stderr.write;
    assert.equal(codemodMain(["test/nested/a.test.ts"], root), 0);
    assert.equal(readFileSync(target, "utf8"), `${imp("../../src/lib/x.js")}\n`, "a dry run changes nothing");
    assert.equal(codemodMain(["--write", "--folder", "nowhere", "test/nested/a.test.ts"], root), 0);
    assert.equal(readFileSync(target, "utf8"), `${imp("#src/lib/x.js")}\n`);
    assert.match(stderr, /test-folders\.tsv does not exist yet/);
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T9864: --folder selects the tests the placement table maps to that folder", () => {
  const root = aliasFixtureRoot();
  const out = process.stdout.write.bind(process.stdout);
  let stdout = "";
  try {
    mkdirSync(join(root, "test", "nested"), { recursive: true });
    mkdirSync(join(root, "scripts", "test-placement"), { recursive: true });
    const mapped = join(root, "test", "nested", "a.test.ts");
    const other = join(root, "test", "nested", "b.test.ts");
    writeFileSync(mapped, `${imp("../../src/lib/x.js")}\n`);
    writeFileSync(other, `${imp("../../src/lib/y.js")}\n`);
    writeFileSync(join(root, "scripts", "test-placement", "test-folders.tsv"),
      "test/nested/a.test.ts\tunit\ntest/nested/b.test.ts\tintegration\n\n");
    process.stdout.write = ((chunk: string) => ((stdout += chunk), true)) as typeof process.stdout.write;
    assert.equal(codemodMain(["--write", "--folder", "unit"], root), 0);
    assert.equal(readFileSync(mapped, "utf8"), `${imp("#src/lib/x.js")}\n`, "the mapped test is rewritten");
    assert.equal(readFileSync(other, "utf8"), `${imp("../../src/lib/y.js")}\n`, "a test mapped to another folder is untouched");
    assert.match(stdout, /1 of 1 file\(s\) rewritten/);
  } finally {
    process.stdout.write = out;
    rmSync(root, { recursive: true, force: true });
  }
});

test("alias fixture package uses supplied scratch and real source bindings", () => {
  const donors = ["src/lib/ledger-path.ts", "test/helpers/git-repo.ts", "scripts/test-location-codemod.mjs"];
  const before = donors.map((file) => readFileSync(join(ROOT, file)));
  const dir = aliasFixtureRoot();
  try {
    assert.ok(dir.startsWith(realpathSync(tmpdir()) + sep), "the actual supplied temporary root owns every fixture write");
    populateAliasPackage(dir);
    const actual = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), { type: actual.type, imports: actual.imports });
    for (const name of ["src", "scripts", "test"]) assert.equal(realpathSync(join(dir, name)), realpathSync(join(ROOT, name)));
    for (const [index, file] of donors.entries()) assert.deepEqual(readFileSync(join(dir, file)), before[index]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(existsSync(dir), false);
  for (const [index, file] of donors.entries()) assert.deepEqual(readFileSync(join(ROOT, file)), before[index]);
});

test("alias codemod fixtures use supplied scratch without mutating donors", () => {
  const donor = join(ROOT, "scripts", "test-location-codemod.mjs");
  const before = readFileSync(donor);
  const dir = aliasFixtureRoot();
  try {
    assert.ok(dir.startsWith(realpathSync(tmpdir()) + sep), "codemod output belongs to the supplied temporary root");
    mkdirSync(join(dir, "test", "nested"), { recursive: true });
    const target = join(dir, "test", "nested", "portable.test.ts");
    writeFileSync(target, `${imp("../../src/lib/x.js")}\n`);
    assert.equal(codemodMain(["--write", "test/nested/portable.test.ts"], dir), 0);
    assert.equal(readFileSync(target, "utf8"), `${imp("#src/lib/x.js")}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(existsSync(dir), false);
  assert.deepEqual(readFileSync(donor), before);
});

test("W1-T9868: fixture paths keep their values after the rewritten test changes folders", () => {
  const file = "test/original/probe.test.ts";
  const source = [
    '// @not-a-rule-suite: fixture paths are the subject.',
    '// @ts-ignore keep this attached to the original import.',
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const __dirname = dirname(fileURLToPath(import.meta.url));',
    'const root = join(__dirname, "..", "..");',
    'const fixture = join(__dirname, "fixtures", "a b.json");',
    'const dynamic = "a%20b.json?query#fragment";',
    'const url = new URL(dynamic, import.meta.url);',
    'const identity = <T>(value: T) => value;',
    'export const values = identity([root, fixture, url.href]);',
    '',
  ].join("\n");
  const rewritten = rewriteSource(source, file);
  assert.notEqual(rewritten.text, source);
  assert.ok(rewritten.text.startsWith(source.split("\n").slice(0, 3).join("\n")), "header markers and import pragmas stay in place");
  assert.equal(rewriteSource(rewritten.text, file).text, rewritten.text, "a second pass changes nothing");
  assert.equal(rewritten.text.includes("import.meta."), false, "executable fixture paths no longer depend on the caller");
  const dir = aliasFixtureRoot();
  try {
    populateAliasPackage(dir);
    const moved = join(dir, "deeper", "than", "before");
    mkdirSync(moved, { recursive: true });
    const entry = join(moved, "probe.ts");
    writeFileSync(entry, rewritten.text + '\nprocess.stdout.write(JSON.stringify(values));\n');
    const result = execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), entry], { cwd: tmpdir(), encoding: "utf8" });
    assert.deepEqual(JSON.parse(result), [
      repoRoot(), join(repoRoot(), "test/original/fixtures/a b.json"),
      new URL("test/original/a%20b.json?query#fragment", `file://${repoRoot()}/`).href,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const data = 'const fixture = "new URL(\\\"./a.json\\\", import.meta.url)";\n';
  assert.equal(rewriteSource(data, file).text, data, "source examples remain data");
  const census = [
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'import { execFileSync } from "node:child_process";',
    'const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");',
    'const files = execFileSync("git", ["ls-files", "src/**/*.ts"], { cwd: ROOT });',
  ].join("\n");
  assert.equal(extractTestFeatures(file, census).kind, "rule");
  assert.equal(extractTestFeatures(file, rewriteSource(census, file).text).kind, "rule", "root aliases preserve census placement");
  const client = imp("../packages/api-client/src/client.js", "createDaemonClient");
  assert.equal(rewriteSource(client, "test/client.test.ts").text, imp("@remudero/api-client/client", "createDaemonClient"), "workspace imports use their declared runtime export");
});

test("W1-T9868: folder selection includes moved and new tests and ignores deleted table entries", () => {
  const root = aliasFixtureRoot();
  try {
    mkdirSync(join(root, "test/nested"), { recursive: true });
    mkdirSync(join(root, "scripts/test-placement"), { recursive: true });
    writeFileSync(join(root, "scripts/test-placement/subsystem-map.json"), readFileSync(join(ROOT, "scripts/test-placement/subsystem-map.json")));
    writeFileSync(join(root, "scripts/test-placement/test-folders.tsv"), [
      "test/moved.test.ts\tlearning\tunit\thigh",
      "test/deleted.test.ts\tlearning\tunit\thigh",
      "test/other.test.ts\tdeploy\tunit\thigh", "",
    ].join("\n"));
    writeFileSync(join(root, "test/nested/moved.test.ts"), imp("#src/lib/clock.js"));
    writeFileSync(join(root, "test/fresh-daemon.test.ts"), imp("#src/lib/daemon.js"));
    writeFileSync(join(root, "test/other.test.ts"), imp("#src/lib/clock.js"));
    assert.deepEqual(folderMembers("learning", root), ["test/nested/moved.test.ts"]);
    assert.deepEqual(folderMembers("daemon", root), ["test/fresh-daemon.test.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T9868: workspace imports without a matching runtime export stay unresolved", () => {
  const root = aliasFixtureRoot();
  try {
    const directory = join(root, "packages", "example");
    mkdirSync(directory, { recursive: true });
    const manifest = join(directory, "package.json");
    writeFileSync(manifest, JSON.stringify({
      name: "@fixture/example",
      exports: {
        ".": { types: "./src/private.ts", import: "./src/index.js" },
        "./types": { types: "./src/types.ts" },
        "./client": "./src/client.ts",
      },
    }));
    const file = "test/probe.test.ts";
    assert.equal(rewriteSource(imp("../packages/example/src/index.js"), file, root).text,
      imp("@fixture/example"), "the manifest's public runtime export is recognized");
    assert.equal(rewriteSource(imp("../packages/example/src/client.js"), file, root).text,
      imp("@fixture/example/client"), "a TypeScript runtime target maps to its JavaScript specifier");
    for (const spec of ["../packages/example/src/private.js", "../packages/example/src/types.js"]) {
      const result = rewriteSource(imp(spec), file, root);
      assert.equal(result.text, imp(spec), "type-only and private targets keep their original specifiers");
      assert.equal(result.rewritten, 0);
      assert.deepEqual(result.unresolved, [`${spec} (leaves src/, scripts/ and test/)`]);
    }
    writeFileSync(manifest, JSON.stringify({ name: "@fixture/example" }));
    const spec = "../packages/example/src/index.js";
    const result = rewriteSource(imp(spec), file, root);
    assert.equal(result.text, imp(spec), "a package without an exports map has no declared runtime alias");
    assert.equal(result.rewritten, 0);
    assert.deepEqual(result.unresolved, [`${spec} (leaves src/, scripts/ and test/)`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T9868: malformed runtime paths are preserved and reported while imports are rewritten", () => {
  const runtime = 'const fixture = new URL("fixtures/a.json", import.meta.url);\nconst unfinished = ;\n';
  const result = rewriteSource(imp("../src/lib/config.js") + "\n" + runtime, "test/probe.test.ts");
  assert.equal(result.text, imp("#src/lib/config.js") + "\n" + runtime);
  assert.equal(result.rewritten, 1);
  assert.equal(result.runtimeRewritten, 0, "the real parser's syntax error prevents runtime path rewriting");
  assert.deepEqual(result.unresolved, [
    `path derived from the file's own location: ${runtime.split("\n")[0]}`,
    `runtime read of ./fixtures: ${runtime.split("\n")[0]}`,
  ]);
});
