// @source-text-subject: host declarations and shell portability across tests and workflow bodies.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parseSync } from "@swc/core";
import { parse } from "yaml";
import { gitRepo } from "#test/helpers/git-repo.js";
import { requiresLinux, requiresPosix } from "#test/helpers/host-requirement.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HELPER = "test/helpers/host-requirement.ts";
const PROCFS_ALLOWLIST = new Map([
  ["test/a-memory-estimate-is-learned-from-measured-tree-peaks.test.ts",
    "The real sampler asserts a positive peak on Linux and undefined on other hosts."],
  ["test/a-run-child-contract-round-trips-through-files.test.ts",
    "The round-trip compares containerGeneration to the same portable defaultGeneration on every host."],
]);

// SWC nodes are traversed generically; the handful of relevant shapes are inspected below.
type Node = { type?: string; [key: string]: any };
type Finding = { file: string; line: number; kind: "host-guard" | "procfs-default" | "gnu-flag"; detail: string };
function walk(node: Node, visit: (node: Node, parents: Node[]) => void, parents: Node[] = []): void {
  if (node.type) visit(node, parents);
  for (const [key, child] of Object.entries(node)) {
    if (key !== "span" && child && typeof child === "object") walk(child, visit, node.type ? [...parents, node] : parents);
  }
}
function name(node: Node | undefined): string | undefined {
  return node?.type === "Identifier" ? node.value : node?.type === "MemberExpression" ? name(node.property) : undefined;
}

/** Resolve literals, aliases, templates and joined script lines without evaluating test code. */
function text(node: Node | undefined, bindings: Map<string, Node>, seen = new Set<string>()): string {
  if (!node) return "";
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral") return node.quasis.map((q: Node, i: number) =>
    (q.cooked ?? q.raw) + (i < node.expressions.length ? text(node.expressions[i], bindings, seen) || "${dynamic}" : "")).join("");
  if (node.type === "Identifier" && !seen.has(node.value)) return text(bindings.get(node.value), bindings, new Set([...seen, node.value]));
  if (node.type === "BinaryExpression" && node.operator === "+") return text(node.left, bindings, seen) + text(node.right, bindings, seen);
  if (node.type === "CallExpression" && name(node.callee) === "join") {
    let array = node.callee.object;
    const visited = new Set(seen);
    while (array?.type === "Identifier" && bindings.has(array.value) && !visited.has(array.value)) {
      visited.add(array.value);
      array = bindings.get(array.value);
    }
    if (array?.type === "ArrayExpression") return array.elements.map((e: Node) => text(e?.expression, bindings, visited))
      .join(node.arguments[0] ? text(node.arguments[0].expression, bindings, seen) : ",");
  }
  return "";
}
function hostExpression(node: Node, bindings: Map<string, Node>, seen = new Set<string>()): boolean {
  if (node.type === "MemberExpression" && name(node.object) === "process" && name(node.property) === "platform") return true;
  if (node.type === "StringLiteral" && /^\/proc(?:\/|$)/.test(node.value)) return true;
  if (node.type === "TemplateLiteral" && /^\/proc(?:\/|$)/.test(node.quasis[0]?.raw ?? "")) return true;
  if (node.type === "Identifier" && bindings.has(node.value) && !seen.has(node.value)) {
    return hostExpression(bindings.get(node.value)!, bindings, new Set([...seen, node.value]));
  }
  return Object.entries(node).some(([key, child]) => key !== "span" && child && typeof child === "object" && hostExpression(child, bindings, seen));
}

/** Commands must begin at a shell boundary; a stub comparing "$a" to "-printf" is not find. */
function gnuFlags(shell: string): string[] {
  const commands = /(?:^|[\n;|&(`]|\b(?:then|do|exec|sudo|xargs)\s+)\s*(?:\/(?:[\w.-]+\/)*)?(?:cp|sed|readlink|date|stat|find|grep)\b[^\n;|&)]*/g;
  return [...shell.matchAll(commands)].map(m => m[0].trim()).filter(command =>
    /\bcp\s+(?:[^\n]*\s)?-t(?:\s|$)/.test(command) ||
    /\bsed\s+-i(?:\s+(?!["']{2}(?:\s|$))|$)/.test(command) ||
    /\breadlink\s+-f(?:\s|$)/.test(command) || /\bdate\s+-d(?:\s|$)/.test(command) ||
    /\bdate\s+.*%\d*N/.test(command) || /\bstat\s+-c(?:\s|$)/.test(command) ||
    /\bfind\s+.*\s-printf(?:\s|$)/.test(command) || /\bgrep\s+-P(?:\s|$)/.test(command));
}

function scanTest(file: string, source: string): Finding[] {
  // Most suites contain neither a host requirement nor any of the shell flags being judged.
  const host = /process\s*\.\s*platform|\/proc\b|createTreePeakSampler|defaultProbe|defaultGeneration/.test(source);
  const shell = /cp|sed|readlink|date|stat|find|grep/.test(source) && /-(?:t|i|f|d|c|printf|P)\b|%\d*N/.test(source);
  if (!host && !shell) return [];
  // SWC spans are byte offsets, so use the module's first byte as this parse's origin.
  const bytes = Buffer.from(`0;\n${source}`);
  const tree = parseSync(bytes.toString(), { syntax: "typescript", target: "es2022" }) as unknown as Node;
  const bindings = new Map<string, Node>();
  let importsHelper = false;
  walk(tree, node => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) bindings.set(node.id.value, node.init);
    if (node.type === "ImportDeclaration" && /(?:^|\/)host-requirement\.js$/.test(node.source.value)) importsHelper = true;
  });
  const findings: Finding[] = [];
  const add = (node: Node, kind: Finding["kind"], detail: string) => {
    const offset = node.span.start - tree.span.start;
    findings.push({ file, line: bytes.subarray(0, offset).toString().split("\n").length - 1, kind, detail });
  };
  walk(tree, (node, parents) => {
    if (file !== HELPER && node.type === "KeyValueProperty" && (node.key.value === "skip") && hostExpression(node.value, bindings)) {
      add(node.key, "host-guard", "skip option reads the host directly; declare its requirement through the helper");
    }
    if (file !== HELPER && node.type === "CallExpression" && node.callee.type === "MemberExpression" && name(node.callee) === "skip") {
      const guards = parents.flatMap(p => p.type === "IfStatement" || p.type === "ConditionalExpression" ? [p.test]
        : p.type === "BinaryExpression" && ["&&", "||"].includes(p.operator) ? [p.left] : []);
      if (guards.some(g => hostExpression(g, bindings)) || node.arguments.some((a: Node) => hostExpression(a.expression, bindings))) {
        add(node, "host-guard", "skip call is guarded by the host directly; declare its requirement through the helper");
      }
    }
    if (node.type !== "CallExpression") return;
    const called = name(node.callee);
    const args = node.arguments.map((a: Node) => a.expression);
    if (file.endsWith(".test.ts") && !importsHelper && !PROCFS_ALLOWLIST.has(file) && (
      (called === "createTreePeakSampler" && args.length === 0) ||
      called === "defaultProbe" || called === "defaultGeneration" ||
      (["readFileSync", "existsSync", "readdirSync"].includes(called ?? "") && /^\/proc(?:\/|$)/.test(text(args[0], bindings))))) {
      add(node, "procfs-default", `${called} reaches a real procfs default without a host declaration or a documented portable assertion`);
    }
    let shell = "";
    if (/^exec(?:Sync)?$/.test(called ?? "")) shell = text(args[0], bindings);
    if (/^(?:spawn|execFile)(?:Sync)?$/.test(called ?? "")) {
      const executable = text(args[0], bindings);
      const argv = args[1]?.type === "ArrayExpression" ? args[1].elements.map((e: Node) => text(e?.expression, bindings)) : [];
      const commandIndex = argv.indexOf("-c");
      shell = /(?:^|\/)(?:bash|sh|zsh)$/.test(executable) ? commandIndex < 0 ? "" : argv[commandIndex + 1] ?? "" : [executable, ...argv].join(" ");
    }
    if (called === "writeFileSync") {
      const body = text(args[1], bindings);
      if (/^#!.*\b(?:bash|sh|zsh)\b/.test(body)) shell = body;
    }
    for (const flag of gnuFlags(shell)) add(node, "gnu-flag", flag);
  });
  return findings;
}

function census(root: string): { files: string[]; findings: Finding[] } {
  const files = execFileSync("git", ["ls-files", "-z", "test", ".github/workflows"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const findings: Finding[] = [];
  for (const file of files) {
    if (!(file.startsWith("test/") ? /\.[cm]?ts$/ : /\.ya?ml$/).test(file)) continue;
    const source = readFileSync(join(root, file), "utf8");
    if (file.startsWith("test/")) findings.push(...scanTest(file, source));
    else {
      const workflow = parse(source);
      let cursor = 0;
      for (const job of Object.values(workflow?.jobs ?? {}) as Array<{ steps?: Array<{ run?: string }> }>) {
        for (const step of job.steps ?? []) for (const flag of gnuFlags(step.run ?? "")) {
          const offset = source.indexOf(flag, cursor);
          findings.push({ file, line: source.slice(0, offset).split("\n").length, kind: "gnu-flag", detail: flag });
          if (offset >= 0) cursor = offset + flag.length;
        }
      }
    }
  }
  return { files, findings };
}

let measured: ReturnType<typeof census> | undefined;
function realCensus() {
  measured ??= census(REPO_ROOT);
  assert.ok(measured.files.includes("test/a-run-childs-memory-is-reserved-on-its-own-root.test.ts"));
  assert.ok(measured.files.includes(".github/workflows/ci.yml"));
  assert.ok(measured.files.filter(f => f.endsWith(".test.ts")).length > 400, "the census saw the test corpus");
  return measured.findings;
}

test("W1-T9310: requiresLinux never skips on Linux and names its reason elsewhere", () => {
  for (const platform of ["linux", "darwin", "win32", "freebsd"] as const) {
    assert.equal(requiresLinux("reads /proc", { platform }), platform === "linux" ? false : "Linux-only: reads /proc");
    assert.equal(requiresPosix("permission bits", { platform }), platform === "win32" ? "POSIX-only: permission bits" : false);
  }
  assert.equal(requiresLinux("native host"), requiresLinux("native host", { platform: process.platform }));
  assert.equal(requiresPosix("native host"), requiresPosix("native host", { platform: process.platform }));
});

test("W1-T9310: a test names its host requirement only through the shared helper", () => {
  const findings = realCensus().filter(f => f.kind !== "gnu-flag");
  assert.equal(findings.length, 0, findings.map(f => `${f.file}:${f.line}: ${f.kind}: ${f.detail}`).join("\n"));
});

test("W1-T9310: no shell text a test can run uses a GNU-only flag", () => {
  const findings = realCensus().filter(f => f.kind === "gnu-flag");
  assert.equal(findings.length, 0, findings.map(f => `${f.file}:${f.line}: ${f.detail}`).join("\n"));
});

test("W1-T9310: the census reddens on each planted violation", t => {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "host-requirement" });
  const put = (file: string, body: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), body);
  };
  const platform = 'test("host", { skip: process.platform !== "linux" }, () => {});';
  const sampler = "createTreePeakSampler();";
  const workflow = "jobs:\n  collect:\n    steps:\n      - run: cp -t out input\n";
  for (const [file, body, kind] of [
    ["test/platform.test.ts", platform, "host-guard"],
    ["test/sampler.test.ts", sampler, "procfs-default"],
    [".github/workflows/collect.yml", workflow, "gnu-flag"],
  ] as const) {
    put(file, body);
    repo.git("add", file);
    assert.ok(census(repo.dir).findings.some(f => f.file === file && f.kind === kind), `${file} must redden`);
    put(file, file.endsWith(".yml") ? "jobs: {}\n" : 'test("portable", () => {});');
    assert.deepEqual(census(repo.dir).findings, [], "removing the planted violation restores green");
  }
  for (const body of [
    'const linux = process.platform === "linux"; test("x", { skip: !linux }, () => {});',
    'test("x", t => { if (!existsSync("/proc/self/stat")) t.skip("no proc"); });',
    'test("x", t => process.platform !== "linux" && t.skip("Linux required"));',
  ]) assert.ok(scanTest("test/guard.test.ts", body).some(f => f.kind === "host-guard"));
  for (const body of ['defaultProbe(process.pid);', 'defaultGeneration();', 'readFileSync("/proc/self/stat", "utf8");', 'readdirSync("/proc");']) {
    assert.ok(scanTest("test/proc.test.ts", body).some(f => f.kind === "procfs-default"), body);
  }
  assert.deepEqual(scanTest("test/portable.test.ts", 'import { requiresLinux } from "#test/helpers/host-requirement.js"; test("x", { skip: requiresLinux("proc") }, () => createTreePeakSampler());'), []);
  assert.deepEqual(scanTest(HELPER, 'const skip = process.platform !== "linux";'), []);
  assert.deepEqual(scanTest("test/data.test.ts", 'const fixture = \'test("x", { skip: process.platform !== "linux" }, () => createTreePeakSampler());\';'), []);
  for (const command of ["cp -t out in", "sed -i 's/a/b/' file", "readlink -f link", "date -d yesterday", "date +%s%3N", "stat -c %s file", "find . -printf '%p'", "grep -P pattern file"]) {
    assert.ok(gnuFlags(command).length > 0, command);
    assert.ok(scanTest("test/shell.test.ts", `spawnSync("bash", ["-c", ${JSON.stringify(command)}]);`).some(f => f.kind === "gnu-flag"), command);
    assert.ok(scanTest("test/exec.test.ts", `execSync(${JSON.stringify(command)});`).some(f => f.kind === "gnu-flag"), command);
    assert.ok(scanTest("test/script.test.ts", `writeFileSync("tool", ${JSON.stringify(`#!/bin/sh\n${command}\n`)});`).some(f => f.kind === "gnu-flag"), command);
  }
  assert.ok(scanTest("test/alias.test.ts", 'const flag = "-t"; const command = `cp ${flag} out input`; spawnSync("sh", ["-c", command]);').some(f => f.kind === "gnu-flag"));
  assert.deepEqual(gnuFlags('if [ "$a" = "-printf" ]; then exit 1; fi'), []);
  assert.deepEqual(gnuFlags("sed -i '' 's/a/b/' file\ncp input out/"), []);
});
