// @source-text-subject: resource ownership and exception handling in tracked Python source.
// @census-reads: .github/semgrep/**/*.py deploy/**/*.py scripts/lib/**/*.py
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const checker = String.raw`
import ast
import io
import json
import sys
import tokenize


def name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return name(node.value) + "." + node.attr
    return ""


def call_name(node):
    return name(node.func) if isinstance(node, ast.Call) else ""


def closes(statements, fd):
    for stmt in statements:
        if (isinstance(stmt, ast.Expr) and call_name(stmt.value) == "os.close"
                and stmt.value.args and name(stmt.value.args[0]) == fd):
            return True
        if isinstance(stmt, ast.Try) and closes(stmt.finalbody, fd):
            return True
        if isinstance(stmt, ast.If) and ast.unparse(stmt.test) == f"{fd} is not None" and closes(stmt.body, fd):
            return True
    return False


def findings(path, source):
    tree = ast.parse(source, filename=path)
    lines = source.splitlines()
    nodes = list(ast.walk(tree))
    parents = {child: node for node in nodes for child in ast.iter_child_nodes(node)}
    comments = {token.start[0]: token.string[1:].strip()
                for token in tokenize.generate_tokens(io.StringIO(source).readline) if token.type == tokenize.COMMENT}
    # A URL opener's .open() acquires a network response.
    url_openers = {name(target) + ".open" for node in nodes if isinstance(node, ast.Assign)
                   and call_name(node.value) == "urllib.request.build_opener" for target in node.targets}
    stacks = {name(node.optional_vars) for node in nodes if isinstance(node, ast.withitem)
              and call_name(node.context_expr) in {"ExitStack", "contextlib.ExitStack"}}

    def managed(call):
        parent = parents.get(call)
        if isinstance(parent, ast.withitem):
            return parent.context_expr is call
        if isinstance(parent, ast.Call) and parent.args and parent.args[0] is call:
            if call_name(parent) in {"closing", "contextlib.closing"}:
                return managed(parent)
            return call_name(parent) in {stack + ".enter_context" for stack in stacks}
        return False

    def wraps_fd(call):
        return (call_name(call) == "os.fdopen" and managed(call)
                and all(kw.arg != "closefd" or (
                    isinstance(kw.value, ast.Constant) and kw.value.value is True) for kw in call.keywords)
                and (len(call.args) < 7 or isinstance(call.args[6], ast.Constant) and call.args[6].value is True))

    def next_statement(node):
        for _, block in ast.iter_fields(parents[node]):
            if isinstance(block, list) and node in block:
                following = block[block.index(node) + 1:]
                return following[0] if following else None
        return None

    def descriptor_managed(call):
        assign = parents[call]
        if wraps_fd(assign) and assign.args and assign.args[0] is call:
            return True
        if not isinstance(assign, ast.Assign) or len(assign.targets) != 1 or assign.value is not call:
            return False
        target = assign.targets[0]
        if call_name(call) == "tempfile.mkstemp" and isinstance(target, ast.Tuple):
            target = target.elts[0]
        fd = name(target)
        if not fd:
            return False
        if comments.get(call.lineno - 1, "").startswith("Descriptor ownership: "):
            return True  # A cross-function transfer has to name its owner at the acquisition.
        block = parents[assign]
        if isinstance(block, ast.Try) and block.body == [assign] and all(
                isinstance(handler.body[-1], ast.Raise) for handler in block.handlers):
            assign = block  # A failed acquisition reports its error and leaves no descriptor.
        following = next_statement(assign)
        if isinstance(following, ast.Try):
            if closes(following.finalbody, fd):
                return True
            following = following.body[0]
        return isinstance(following, ast.With) and any(
            wraps_fd(item.context_expr) and item.context_expr.args and name(item.context_expr.args[0]) == fd
            for item in following.items)

    def has_reason(handler):
        first = handler.body[0].lineno
        last = handler.end_lineno
        # A handler's final comment can explain a fallthrough after a conditional raise.
        while last + 1 in comments and lines[last].lstrip().startswith("#") and (
                len(lines[last]) - len(lines[last].lstrip()) > handler.col_offset):
            last += 1
        return any(text and not text.startswith(("noqa", "type:", "pylint:", "pragma:"))
                   for line, text in comments.items() if handler.lineno <= line <= first or (
                       first < line <= last and len(lines[line - 1]) - len(lines[line - 1].lstrip()) ==
                       handler.body[0].col_offset))

    def reports(value):
        if isinstance(value, ast.Constant):
            return isinstance(value.value, str) and bool(value.value.strip())
        if isinstance(value, ast.JoinedStr):
            return True
        if isinstance(value, ast.Tuple):
            return any(reports(item) for item in value.elts)
        if isinstance(value, ast.Dict):
            return any(reports(item) for item in value.values)
        return call_name(value) in {"refuse", "subprocess.CompletedProcess"}

    def handles_error(handler):
        if all(isinstance(stmt, (ast.Pass, ast.Break, ast.Continue)) for stmt in handler.body):
            return False
        if handler.name and any(isinstance(node, ast.Name) and node.id == handler.name
                                and isinstance(node.ctx, ast.Load) for node in ast.walk(handler)):
            return True
        for stmt in handler.body:
            if isinstance(stmt, ast.Raise):
                return True
            if isinstance(stmt, ast.Return) and reports(stmt.value):
                return True
            if isinstance(stmt, ast.Assign) and (isinstance(stmt.value, ast.Dict) or any(
                    name(target).endswith(".hold") for target in stmt.targets)) and reports(stmt.value):
                return True
            if isinstance(stmt, ast.Expr) and call_name(stmt.value) in {"log", "print", "refuse_client", "say"}:
                return True
        # A probe can report the observed error as a flag and raise if the call unexpectedly succeeded.
        parent = parents[handler]
        return bool(parent.orelse and isinstance(parent.orelse[-1], ast.Raise)
                    and isinstance(handler.body[-1], ast.Assign))

    problems = []
    for node in nodes:
        call = call_name(node)
        if call in {"os.open", "tempfile.mkstemp"}:
            if not descriptor_managed(node):
                problems.append((node.lineno, "unclosed file descriptor"))
        elif (call.split(".")[-1] == "open" and call not in url_openers or call in {
                "os.fdopen", "os.scandir", "gzip.GzipFile", "zipfile.ZipFile", "tempfile.TemporaryFile",
                "tempfile.NamedTemporaryFile", "tempfile.SpooledTemporaryFile"}):
            if not managed(node):
                problems.append((node.lineno, "unclosed file: use with or ExitStack"))
        if isinstance(node, ast.ExceptHandler) and not has_reason(node) and not handles_error(node):
            problems.append((node.lineno, "silent except: explain why the error can be ignored"))
    return [f"{path}:{line}: {problem}" for line, problem in sorted(problems)]


results = []
if sys.argv[1] == "--source":
    results = findings(sys.argv[2], sys.stdin.read())
else:
    for path in sys.argv[1:]:
        with tokenize.open(path) as source:
            results.extend(findings(path, source.read()))
print(json.dumps(results))
`;

function check(files: string[], input?: string): string[] {
  const result = execFileSync("python3", ["-c", checker, ...files], { cwd: REPO_ROOT, encoding: "utf8", input });
  return JSON.parse(result) as string[];
}

test("W1-T19438 criterion 1: every tracked Python file closes what it opens and says why an error is ignored", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "*.py"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split("\0").filter(Boolean);
  assert.ok(files.includes("deploy/mac/preserve-retire.py"), "the scan reaches the deploy scripts");
  assert.ok(files.includes("scripts/lib/evidence-fd-snapshot.py"), "the scan also reaches Python outside deploy");
  assert.deepEqual(check(files), []);
});

test("W1-T19438 criterion 2: the check names an unclosed file and a silent except, and accepts the repaired forms", () => {
  const path = "deploy/mac/preserve-retire.py";
  const source = readFileSync(join(REPO_ROOT, path), "utf8");
  const args = ["--source", path];
  assert.deepEqual(check(args, source), []);

  const lines = source.split("\n");
  const configOpen = lines.indexOf('        with open(path) as stream:');
  const missingConfig = lines.findIndex((line, index) =>
    line === "    except FileNotFoundError:" && lines[index - 1] === "        st = os.lstat(path)");
  const missingConfigReturn = lines.indexOf("        return None", missingConfig + 1);
  assert.ok(configOpen >= 0 && missingConfig >= 0 && missingConfigReturn > missingConfig + 1,
    "locate the repaired config read and missing-config handler");

  const unmanaged = [...lines];
  unmanaged.splice(configOpen, 2, "        raw = json.load(open(path))");
  assert.deepEqual(check(args, unmanaged.join("\n")), [
    `${path}:${configOpen + 1}: unclosed file: use with or ExitStack`,
  ]);

  const unexplained = [...lines];
  unexplained.splice(missingConfig + 1, missingConfigReturn - missingConfig - 1);
  assert.deepEqual(check(args, unexplained.join("\n")), [
    `${path}:${missingConfig + 1}: silent except: explain why the error can be ignored`,
  ]);
});

test("the Python check handles descriptor ownership, ExitStack and suppression directives", () => {
  assert.deepEqual(check(["--source", "bad.py"], `file = open("manifest.json")
fd = os.open("directory", os.O_RDONLY)
try:
    file.read()
except OSError as error:
    # noqa: this directive supplies no reason
    pass
`), [
    "bad.py:1: unclosed file: use with or ExitStack",
    "bad.py:2: unclosed file descriptor",
    "bad.py:5: silent except: explain why the error can be ignored",
  ]);
  assert.deepEqual(check(["--source", "repaired.py"], `with open("manifest.json") as file:
    try:
        file.read()
    except OSError:
        # The manifest is optional and an unreadable one cannot establish an age.
        pass
fd = os.open("directory", os.O_RDONLY)
try:
    os.fstat(fd)
finally:
    os.close(fd)
with ExitStack() as stack:
    stack.enter_context(path.open("rb"))
`), []);
});
