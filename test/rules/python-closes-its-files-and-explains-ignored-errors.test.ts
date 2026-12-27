// @census-reads: deploy/ scripts/ .github/ — every tracked Python file.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

/** Names each file opened outside a `with`, and each `except` that only passes and doesn't say why. */
const CHECK = `
import ast, sys

def opens(call):
    f = call.func
    return (isinstance(f, ast.Name) and f.id == "open") or (
        isinstance(f, ast.Attribute) and f.attr == "open" and isinstance(f.value, ast.Name) and f.value.id in ("io", "gzip", "tarfile", "zipfile"))

for path in sys.argv[1:]:
    with open(path, encoding="utf-8") as source:
        text = source.read()
    lines, tree = text.split("\\n"), ast.parse(text)
    managed = {id(item.context_expr) for node in ast.walk(tree) if isinstance(node, (ast.With, ast.AsyncWith)) for item in node.items}
    for node in sorted((n for n in ast.walk(tree) if hasattr(n, "lineno")), key=lambda n: n.lineno):
        if isinstance(node, ast.Call) and opens(node) and id(node) not in managed:
            print(f"{path}:{node.lineno} opens a file outside a with statement: write \`with open(...) as f:\` so that it is always closed")
        elif isinstance(node, ast.ExceptHandler) and len(node.body) == 1 and isinstance(node.body[0], ast.Pass):
            if not any("#" in line for line in lines[node.lineno - 1:node.body[0].lineno]):
                print(f"{path}:{node.lineno} ignores an error silently: add a comment that says why this is safe")
`;

function complaints(root: string, files: string[]): string[] {
  const run = spawnSync("python3", ["-I", "-c", CHECK, ...files], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split("\n").filter(Boolean);
}

test("W1-T19438 criterion 1: every tracked Python file closes what it opens and says why an error is ignored", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "*.py"], { cwd: REPO_ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  assert.ok(files.includes("deploy/mac/preserve-retire.py"), "the check must see the tracked Python files");
  assert.deepEqual(complaints(REPO_ROOT, files), []);
});

test("W1-T19438 criterion 2: the check names an unclosed file and a silent except, and accepts the repaired forms", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}python-tidy-`));
  try {
    const write = (name: string, text: string) => { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); };
    write("bad.py", 'text = open("a").read()\ntry:\n    text.close()\nexcept OSError:\n    pass\n');
    write("good.py", 'with open("a") as f:\n    text = f.read()\ntry:\n    text.close()\nexcept OSError:\n    pass  # already closed\n');
    assert.deepEqual(complaints(root, ["bad.py", "good.py"]).map((line) => line.split(" ")[0]), ["bad.py:1", "bad.py:4"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
