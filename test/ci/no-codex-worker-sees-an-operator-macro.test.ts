import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { makeTempDir } from "#src/lib/tmp.js";
import { WORKER_HOME_SYMLINKS } from "#src/lib/worker-home.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @ts-expect-error The JavaScript generator is outside the TypeScript project.
const { main } = (await import("#scripts/generate-macro-skills.mjs")) as {
  main: (argv: string[], deps: {
    tablePath?: string;
    log?: (message: string) => void;
    error?: (message: string) => void;
  }) => number;
};

// @ts-expect-error The JavaScript gate is outside the TypeScript project.
const { isOperatorOnlyMacroTable } = (await import("#scripts/prompt-surface-gate.mjs")) as {
  isOperatorOnlyMacroTable: (
    text: string,
    render?: (row: { name: string }) => string,
    renderCodex?: (row: { name: string }) => Record<string, string | undefined>,
  ) => boolean;
};

const table = readFileSync(join(REPO_ROOT, "settings", "macros.yaml"), "utf8");
const macros = parse(table).macros as { name: string; expansion: string }[];

function operatorHome(t: TestContext) {
  const home = realpathSync(makeTempDir("operator-macro"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function install(home: string, ...args: string[]) {
  const result = spawnSync("npm", ["run", "--silent", "macro-skills:codex", "--", ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: home, CODEX_HOME: join(home, "codex") },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  return result;
}

test("the default macro check verifies the generated Claude skills", () => {
  const log: string[] = [];
  const errors: string[] = [];
  const status = main(["--check"], {
    log: (message) => log.push(message),
    error: (message) => errors.push(message),
  });
  assert.equal(status, 0, errors.join("\n"));
  assert.deepEqual(log, [`macro-skills:check: OK — ${macros.length} generated skill(s) match settings/macros.yaml.`]);
});

test("the Codex installer refuses a macro name containing a path separator", (t) => {
  const home = operatorHome(t);
  const tablePath = join(home, "macros.yaml");
  writeFileSync(tablePath, "macros:\n  - name: invalid/name\n    summary: Example\n    expansion: Example instruction\n");
  const skills = join(home, "skills");
  const errors: string[] = [];
  const status = main([`--codex-home=${skills}`], {
    tablePath,
    error: (message) => errors.push(message),
  });
  assert.equal(status, 1);
  assert.deepEqual(errors, ["invalid Codex macro name: invalid/name"]);
  assert.equal(existsSync(skills), false);
});

test("W1-T13755 criterion 1: the operator npm command installs each explicit-only macro under HOME", (t) => {
  const home = operatorHome(t);
  const result = install(home);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(macros.length > 0);
  const skills = join(home, ".agents", "skills");
  for (const macro of macros) {
    const skill = readFileSync(join(skills, macro.name, "SKILL.md"), "utf8");
    const metadata = parse(readFileSync(join(skills, macro.name, "agents", "openai.yaml"), "utf8"));
    assert.ok(skill.includes(macro.expansion.trimEnd()), macro.name);
    assert.doesNotMatch(skill, /^\$ARGUMENTS$/m);
    assert.equal(metadata.policy.allow_implicit_invocation, false, macro.name);
  }
  const checked = install(home, "--check");
  assert.equal(checked.status, 0, checked.stderr);
  const policy = join(skills, macros[0].name, "agents", "openai.yaml");
  writeFileSync(policy, "policy:\n  allow_implicit_invocation: true\n");
  const stale = install(home, "--check");
  assert.equal(stale.status, 1);
  assert.ok(stale.stderr.includes(policy), stale.stderr);
  assert.equal(parse(readFileSync(policy, "utf8")).policy.allow_implicit_invocation, true);
});

test("W1-T13755 criterion 2: unsafe targets are refused before the installer writes anything", (t) => {
  const home = operatorHome(t);
  const codexHome = join(home, "codex");
  const alias = join(home, "alias");
  mkdirSync(codexHome);
  symlinkSync(codexHome, alias, "dir");
  const targets = [
    [join(codexHome, "skills"), /CODEX_HOME/],
    [join(alias, "skills"), /CODEX_HOME/],
    [join(REPO_ROOT, basename(home), "skills"), /git worktree/],
  ] as const;
  for (const [target, reason] of targets) {
    const result = install(home, `--codex-home=${target}`);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, reason);
    assert.equal(existsSync(target), false, target);
  }
  const skills = join(home, "skills");
  mkdirSync(skills);
  symlinkSync(codexHome, join(skills, macros.at(-1)!.name), "dir");
  const nested = install(home, `--codex-home=${skills}`);
  assert.equal(nested.status, 1);
  assert.match(nested.stderr, /unsafe Codex macro output path/);
  assert.equal(existsSync(join(skills, macros[0].name)), false);
});

test("W1-T13755 criterion 3: repository paths and worker HOME grants expose no Codex skills", () => {
  const tracked = execFileSync("git", [
    "ls-files", "-z", "--", ":(glob)**/.claude/skills/tddr/SKILL.md",
    ":(glob)**/.agents", ":(glob)**/.agents/skills", ":(glob)**/.agents/skills/**",
    ":(glob)**/.codex", ":(glob)**/.codex/skills", ":(glob)**/.codex/skills/**",
  ], { cwd: REPO_ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  assert.deepEqual(tracked, [".claude/skills/tddr/SKILL.md"]);
  assert.ok(WORKER_HOME_SYMLINKS.some(({ relPath }) => relPath === ".claude"));
  assert.deepEqual(WORKER_HOME_SYMLINKS.filter(({ relPath }) => /^\.agents(?:\/|$)/.test(relPath)), []);
});

test("W1-T13755 criterion 4: the prompt gate requires every Codex render to be explicit-only", (t) => {
  const home = operatorHome(t);
  const skills = join(home, "custom-skills");
  const result = install(home, `--codex-home=${skills}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(isOperatorOnlyMacroTable(table), true);
  const metadataPath = "agents/openai.yaml";
  const installed = (macro: { name: string }) => ({
    [metadataPath]: readFileSync(join(skills, macro.name, metadataPath), "utf8"),
  });
  assert.equal(isOperatorOnlyMacroTable(table, undefined, installed), true);
  const last = macros.at(-1)!.name;
  for (const render of [
    (macro: { name: string }) => macro.name === last ? {} : installed(macro),
    (macro: { name: string }) => macro.name === last ? { [metadataPath]: "policy:\n  allow_implicit_invocation: true\n" } : installed(macro),
  ]) {
    assert.equal(isOperatorOnlyMacroTable(table, undefined, render), false);
  }
});
