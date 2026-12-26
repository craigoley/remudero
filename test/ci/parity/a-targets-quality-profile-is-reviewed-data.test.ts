// @source-text-subject: W1-T15818 criterion (d) is about which string literals ci-project-preflight.ts's source holds.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveProjectPreflight } from "#src/lib/ci-project-preflight.js";
import { parseWhitelistedProof, registeredSuiteTarget } from "#src/lib/review.js";
import { parseTargetProfiles, targetProfileFor, targetProfiles } from "#src/lib/target-profiles.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DATA = "contracts/target-profiles.json";
const data = () => JSON.parse(readFileSync(join(REPO_ROOT, DATA), "utf8"));

/** A copy of this harness whose profile file is `file`, so a child observes what the FILE decides. */
function harnessWith(t: TestContext, file: unknown) {
  const root = mkdtempSync(join(tmpdir(), "rmd-target-profiles-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(REPO_ROOT, "src"), join(root, "src"), { recursive: true });
  for (const name of ["node_modules", "packages", "scripts"]) symlinkSync(join(REPO_ROOT, name), join(root, name));
  for (const name of ["package.json", "tsconfig.json"]) cpSync(join(REPO_ROOT, name), join(root, name));
  mkdirSync(join(root, "contracts"));
  writeFileSync(join(root, DATA), JSON.stringify(file));
  return (body: string) => {
    const script = join(root, "probe.mts");
    const lib = (module: string) => JSON.stringify(join(root, "src/lib", module));
    writeFileSync(script, `
      import { resolveProjectPreflight } from ${lib("ci-project-preflight.ts")};
      import { parseWhitelistedProof, registeredSuiteTarget } from ${lib("review.ts")};
      process.stdout.write(JSON.stringify((() => { ${body} })()));
    `);
    return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", script], {
      cwd: root, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "" },
    }));
  };
}

const CHECKS = ["check-plan-dependencies", "check-core-contract-compatibility", "check-core-write-parity", "check-core-read-contract"];
const SCRIPTS: Record<string, Record<string, string>> = {
  "remudero-console": { typecheck: "tsc --noEmit", "test:unit": "vitest run tests/unit", build: "next build", "test:e2e": "playwright test" },
  wreckterra: {
    typecheck: "tsc --noEmit", test: "vitest run --maxWorkers=1", "test:coverage": "vitest run --coverage --maxWorkers=1",
    build: "tsc --noEmit && vite build", security: "npm audit --audit-level=low",
  },
};

/** A target checkout that satisfies the profile of `repo`, with only the tools named. */
function checkout(t: TestContext, repo: string, tools = ["tsc", "vitest", "vite", "next", "playwright"], owner = "craigoley") {
  const f = gitRepo({ kind: "target-profiles" });
  t.after(() => f.cleanup());
  f.addRemote("origin", `https://github.com/${owner}/${repo}.git`);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(f.dir, path)), { recursive: true });
    writeFileSync(join(f.dir, path), text);
  };
  const scripts = SCRIPTS[repo] ?? SCRIPTS["remudero-console"]!;
  put("package.json", JSON.stringify({ scripts }));
  put("tsconfig.json", "{}");
  const runs = [...Object.keys(scripts).map((name) => `npm run ${name}`), ...CHECKS.map((name) => `node scripts/${name}.mjs`), "npm audit --audit-level=high"];
  put(".github/workflows/ci.yml", `jobs:\n  quality:\n    steps:\n${runs.map((run) => `      - run: ${run}`).join("\n")}\n`);
  for (const name of CHECKS) put(`scripts/${name}.mjs`, "");
  for (const name of tools) {
    put(`node_modules/.bin/${name}`, "");
    chmodSync(join(f.dir, "node_modules/.bin", name), 0o755);
  }
  return f.dir;
}

test("W1-T15818: an owner/repo with no profile row resolves unavailable", (t) => {
  for (const [owner, repo] of [["craigoley", "unregistered"], ["someone", "remudero-console"], ["someone", "oley-arcade"]]) {
    const result = resolveProjectPreflight(checkout(t, repo!, undefined, owner));
    assert.equal(result.kind, "unavailable");
    assert.match(result.kind === "unavailable" ? result.reason : "", new RegExp(`unregistered quality profile: ${owner}/${repo}`));
  }
  assert.equal(targetProfileFor("someone", "wreckterra"), undefined);
  assert.equal(parseWhitelistedProof("unit test: tests/a.test.ts", { owner: "someone", repo: "wreckterra" }), null);

  // Deleting a row from the file is what unregisters a repository.
  const file = data();
  file.targets = file.targets.filter((row: { repo: string }) => row.repo !== "wreckterra");
  const dir = checkout(t, "wreckterra");
  assert.equal(resolveProjectPreflight(dir).kind, "consumer");
  const probe = harnessWith(t, file);
  const without = probe(`return resolveProjectPreflight(${JSON.stringify(dir)});`);
  assert.equal(without.kind, "unavailable");
  assert.match(without.reason, /unregistered quality profile: craigoley\/wreckterra/);
});

test("W1-T15818: console and wreckterra resolve the same commands as before the move", (t) => {
  const resolved = (dir: string, options = {}) => {
    const result = resolveProjectPreflight(dir, options);
    if (result.kind !== "consumer") assert.fail(JSON.stringify(result));
    return result.commands.map((c) => c.file === "npm" ? `npm ${c.args.join(" ")}` : `node ${c.args.join(" ").replace(`${dir}/`, "")}`);
  };
  const consoleDir = checkout(t, "remudero-console");
  const checks = CHECKS.map((name) => `node scripts/${name}.mjs`);
  const unit = [...checks, "npm run typecheck", "npm run test:unit -- --maxWorkers=1"];
  assert.deepEqual(resolved(consoleDir), unit);
  assert.deepEqual(resolved(consoleDir, { ciParity: true }), [...unit, "npm run build", "npm run test:e2e", "npm audit --audit-level=high"]);
  const noCoverage = resolveProjectPreflight(consoleDir, { coverage: true });
  assert.match(noCoverage.kind === "unavailable" ? noCoverage.reason : "", /target declares no coverage command/);

  const wreckDir = checkout(t, "wreckterra");
  const wreck = (test: string) => ["npm run typecheck", `npm run ${test}`, "npm run build", "npm run security"];
  assert.deepEqual(resolved(wreckDir), wreck("test"));
  assert.deepEqual(resolved(wreckDir, { coverage: true }), wreck("test:coverage"));
  assert.deepEqual(resolved(wreckDir, { ciParity: true }), wreck("test:coverage"));

  // The tools each profile requires: console's parity-only pair, and wreckterra's vite.
  const consoleBare = checkout(t, "remudero-console", ["tsc", "vitest"]);
  assert.equal(resolveProjectPreflight(consoleBare).kind, "consumer");
  assert.equal(resolveProjectPreflight(consoleBare, { ciParity: true }).kind, "unavailable");
  assert.equal(resolveProjectPreflight(checkout(t, "wreckterra", ["tsc", "vitest"])).kind, "unavailable");
  assert.equal(resolveProjectPreflight(REPO_ROOT).kind, "core");
  // Where those commands now come from: one row each, with the coverage command and parity tools as fields.
  const field = (repo: string) => {
    const quality = targetProfileFor("craigoley", repo)?.preflight;
    return quality?.kind === "consumer" ? { coverage: quality.coverage?.script, parity: quality.parity?.tools } : undefined;
  };
  assert.deepEqual(field("wreckterra"), { coverage: "test:coverage", parity: undefined });
  assert.deepEqual(field("remudero-console"), { coverage: undefined, parity: ["next", "playwright"] });
});

test("W1-T15818: SUITE_REGISTRY entries are read from the profile file", (t) => {
  for (const row of targetProfiles()) {
    const target = { owner: row.owner, repo: row.repo };
    const path = `${row.suiteRoots[0]!.root}a.test.ts`;
    const parsed = parseWhitelistedProof(`unit test: ${path}`, target);
    assert.equal(parsed?.label, path);
    assert.equal(parsed?.runner ?? "node", row.suiteRoots[0]!.runner);
    assert.deepEqual(registeredSuiteTarget(row.repo), target);
  }
  // This repository, named explicitly as the reviewer names it, parses as the unnamed default does.
  for (const proof of ["unit test: a bare title", "unit test: test/a.test.ts"]) {
    assert.deepEqual(parseWhitelistedProof(proof, { owner: "craigoley", repo: "remudero" }), parseWhitelistedProof(proof));
  }

  const file = data();
  file.targets.find((row: { repo: string }) => row.repo === "wreckterra").suiteRoots = [{ root: "spec/", runner: "vitest" }];
  file.targets.push({ owner: "someone", repo: "added", suiteRoots: [{ root: "checks/", runner: "vitest", configPath: "checks.config.ts" }] });
  const seen = harnessWith(t, file)(`
    const wreck = { owner: "craigoley", repo: "wreckterra" };
    const added = { owner: "someone", repo: "added" };
    return {
      moved: parseWhitelistedProof("unit test: spec/a.test.ts", wreck)?.label ?? null,
      old: parseWhitelistedProof("unit test: tests/a.test.ts", wreck),
      args: parseWhitelistedProof("unit test: checks/a.test.ts", added)?.args.slice(1),
      named: registeredSuiteTarget("added"),
    };
  `);
  assert.deepEqual(seen, {
    moved: "spec/a.test.ts",
    old: null,
    args: ["run", "--config", "checks.config.ts", "checks/a.test.ts"],
    named: { owner: "someone", repo: "added" },
  });
});

test("oley-arcade has a reviewed target-profiles row with its suite root", () => {
  const rows = targetProfiles().filter((row) => row.owner === "craigoley" && row.repo === "oley-arcade");
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.suiteRoots, [{ root: "tests/", runner: "vitest" }]);
  // Beside the suite root: the consumer preflight W1-T18748 requires, the same lint and test v0-word-archipelago runs.
  assert.deepEqual(rows[0]!.preflight, {
    kind: "consumer",
    scripts: { lint: "eslint", test: "vitest run" },
    scriptArgs: { test: ["--", "--maxWorkers=1"] },
    ciCommands: { lint: "pnpm lint", test: "pnpm test" },
    checks: [],
    run: ["lint", "test"],
    tools: ["eslint", "vitest"],
  });
});

test("an oley-arcade unit-test proof runs under its own suite", () => {
  const arcade = { owner: "craigoley", repo: "oley-arcade" };
  const proof = parseWhitelistedProof("unit test: tests/game-picker.test.tsx", arcade);
  assert.ok(proof, "the proof is not refused");
  assert.match(JSON.stringify(proof), /vitest/);
  assert.match(JSON.stringify(proof), /tests\/game-picker\.test\.tsx/);
  assert.equal(parseWhitelistedProof("unit test: tests/game-picker.test.tsx", { owner: "craigoley", repo: "unregistered" }), null);
});

test("W1-T15818: a profile file that names an undeclared script or repeats a row is refused", () => {
  const undeclared = data();
  undeclared.targets.find((row: { repo: string }) => row.repo === "wreckterra").preflight.run.push("lint");
  assert.throws(() => parseTargetProfiles(JSON.stringify(undeclared)), /undeclared script: lint/);
  const repeated = data();
  repeated.targets.push(repeated.targets[0]);
  assert.throws(() => parseTargetProfiles(JSON.stringify(repeated)), /duplicate target row: craigoley\/remudero/);
});

test("W1-T15818: ci-project-preflight holds no craigoley/ string literal", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/ci-project-preflight.ts"), "utf8");
  assert.equal(source.includes("craigoley/"), false);
});
