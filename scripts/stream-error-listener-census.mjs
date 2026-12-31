// scripts/stream-error-listener-census.mjs — W1-T20369
//
// Names every socket, child process, worker and stream in src/ that no `error` listener is seen on. Node throws an
// `error` event that nothing listens to, and in the daemon that ends the process (2026-12-31, W1-T20357).
//
// It reads the syntax, not the types. A place is settled when the object, by the name it is bound to, gets an `error`
// listener in the same function or one around it, or goes straight to something that listens: `pipeline`, `once`,
// `for await`, or a function in the same file that adds the listener to that parameter. A function that hands the object
// to its caller makes the caller the place. Everything else is a finding. A listener that this can't see is written
// down in test/ci/gates/every-stream-in-src-has-an-error-listener.test.ts, with the place that holds it.
//
// It does not follow the order of statements, except for a socket that a server hands over, and it does not follow an
// object into another file, except from the functions in HANDS_ON.

import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSync } from "@swc/core";

/** What each module makes that emits `error`. `execFile` and `exec` listen themselves when they get a callback. */
const MAKERS = {
  child_process: ["spawn", "fork"],
  net: ["connect", "createConnection", "Socket"],
  tls: ["connect"],
  http: ["request", "get"],
  https: ["request", "get"],
  fs: ["createReadStream", "createWriteStream", "watch"],
  zlib: ["createGzip", "createGunzip", "createInflate", "createDeflate", "createBrotliCompress", "createBrotliDecompress"],
  worker_threads: ["Worker"],
  cluster: ["fork"],
};
/** Functions of src/ that give their caller what they make. Their importers are places too. */
const HANDS_ON = { "child-entry-argv.js": ["startWorker"], "tick-read-worker.js": ["startTickReadWorker"] };
/** Events that hand a bare socket to their listener, with the position it comes in. Node's http server drops its own
 *  `error` listener before `connect` and `upgrade`. */
const SOCKET_EVENTS = { connection: 0, secureConnection: 0, connect: 1, upgrade: 1 };
const LISTEN = new Set(["on", "once", "addListener", "prependListener"]);

const isNode = (value) => value !== null && typeof value === "object" && typeof value.type === "string";
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ClassMethod", "MethodProperty", "Constructor"]);
const WRAPPERS = new Set(["TsAsExpression", "TsNonNullExpression", "ParenthesisExpression", "TsSatisfiesExpression", "TsConstAssertion", "OptionalChainingExpression"]);

/** Strip casts, parentheses and `?.` from an expression. */
function bare(node) {
  while (isNode(node) && WRAPPERS.has(node.type)) node = node.expression ?? node.base;
  return node;
}

/** `child.stdin` for the expression that reads it, or undefined for one with no stable name. */
function nameOf(expression) {
  const node = bare(expression);
  if (!isNode(node)) return undefined;
  if (node.type === "Identifier") return node.value;
  if (node.type === "ThisExpression") return "this";
  if (node.type !== "MemberExpression") return undefined;
  const object = nameOf(node.object);
  const property = node.property.type === "Computed" ? undefined : node.property.value;
  return object === undefined || property === undefined ? undefined : `${object}.${property}`;
}

function childrenOf(node) {
  const found = [];
  const add = (value) => {
    if (Array.isArray(value)) value.forEach(add);
    else if (isNode(value)) found.push(value);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(add);
  };
  for (const [key, value] of Object.entries(node)) if (key !== "span") add(value);
  return found;
}

const paramNames = (fn) => (fn.params ?? fn.function?.params ?? []).map((param) => nameOf(param.pat ?? param));
const bodyOf = (fn) => fn.body ?? fn.function?.body;
const argsOf = (call) => (call.arguments ?? []).map((argument) => argument.expression ?? argument);

/** @returns {Array<{ file: string, place: string, makes: string }>} */
export function unheardStreams(source, file) {
  const program = parseSync(source, { syntax: "typescript", target: "es2024" });
  const parent = new Map();
  const nodes = [];
  const index = (node) => { nodes.push(node); for (const child of childrenOf(node)) { parent.set(child, node); index(child); } };
  index(program);

  const around = (node, holds) => { let at = node; while (at && !holds(at)) at = parent.get(at); return at; };
  const functionsAround = (node) => {
    const found = [];
    for (let at = parent.get(node); at; at = parent.get(at)) if (FUNCTIONS.has(at.type)) found.push(at);
    return found;
  };
  const functionName = (fn) => {
    const own = fn.identifier?.value ?? fn.key?.value;
    if (own) return own;
    const holder = parent.get(fn);
    if (holder?.type === "VariableDeclarator") return nameOf(holder.id);
    return holder?.type === "KeyValueProperty" ? holder.key.value : undefined;
  };
  const placeOf = (node) => functionsAround(node).map(functionName).filter(Boolean).reverse().join(" > ") || "<file>";

  /** Local name -> what it makes, and namespace names -> their module's makers. */
  const makers = new Map();
  const socketServers = new Set();
  const namespaces = new Map();
  for (const node of nodes) {
    if (node.type !== "ImportDeclaration" || node.typeOnly) continue;
    const module = node.source.value.replace(/^node:/, "");
    const made = MAKERS[module] ?? HANDS_ON[module.split("/").at(-1)];
    if (made === undefined) continue;
    if (module === "net" || module === "tls") for (const specifier of node.specifiers) {
      if ((specifier.imported ?? specifier.local).value === "createServer") socketServers.add(specifier.local.value);
    }
    for (const specifier of node.specifiers) {
      if (specifier.type !== "ImportSpecifier") namespaces.set(specifier.local.value, new Set(made));
      else if (made.includes((specifier.imported ?? specifier.local).value)) makers.set(specifier.local.value, `${module}.${(specifier.imported ?? specifier.local).value}`);
    }
  }
  const functionsNamed = new Map();
  for (const node of nodes) if (FUNCTIONS.has(node.type) && functionName(node)) functionsNamed.set(functionName(node), node);

  /** The names one function declares itself: its parameters and variables, not those of a function inside it. */
  const declared = new Map();
  const declares = (scope, name) => {
    if (!declared.has(scope)) {
      const names = new Set();
      const bind = (pattern) => {
        if (pattern?.type === "Identifier") names.add(pattern.value);
        else if (isNode(pattern)) childrenOf(pattern).forEach(bind);
      };
      if (FUNCTIONS.has(scope.type)) for (const param of scope.params ?? scope.function?.params ?? []) bind(param.pat ?? param);
      const look = (node) => {
        if (node.type === "VariableDeclarator") bind(node.id);
        if (FUNCTIONS.has(node.type)) { if (node.type === "FunctionDeclaration") bind(node.identifier); } else childrenOf(node).forEach(look);
      };
      childrenOf(FUNCTIONS.has(scope.type) ? bodyOf(scope) ?? scope : scope).forEach(look);
      declared.set(scope, names);
    }
    return declared.get(scope).has(name.split(".")[0]);
  };
  /** Where a name used at `node` is declared: the nearest function around it that declares it, or the file. */
  const homeOf = (node, name) => functionsAround(node).find((fn) => declares(fn, name)) ?? program;
  const heardAt = (node, name) => { const home = homeOf(node, name); return listensIn(home === program ? program : bodyOf(home), name); };

  const listensIn = (scope, name) => {
    let heard = false;
    const look = (node) => {
      if (heard || (FUNCTIONS.has(node.type) && declares(node, name))) return;
      if (node.type === "CallExpression") {
        const callee = bare(node.callee);
        const args = argsOf(node);
        if (callee?.type === "MemberExpression" && nameOf(callee.object) === name &&
            (callee.property.value === "toArray" || (LISTEN.has(callee.property.value) && args[0]?.value === "error"))) heard = true;
        else if (args.some((argument, at) => nameOf(argument) === name && takesOver(node, at))) heard = true;
      }
      if (node.type === "ForOfStatement" && node.await && nameOf(node.right) === name) heard = true;
      if (!heard) childrenOf(node).forEach(look);
    };
    look(scope);
    return heard;
  };
  /** The name where a function returns it, or undefined. */
  const returnOf = (fn, name) => {
    let found;
    const look = (node) => {
      if (found || (FUNCTIONS.has(node.type) && node !== fn)) return;
      if (node.type === "ReturnStatement" && nameOf(node.argument) === name) found = node.argument;
      childrenOf(node).forEach(look);
    };
    look(fn);
    return found;
  };
  const judging = new Set();
  /** Whether this call listens to its argument number `at`. */
  function takesOver(call, at) {
    const callee = nameOf(call.callee);
    if (callee === "pipeline" || (callee === "once" && at === 0)) return true;
    const fn = functionsNamed.get(callee);
    const name = fn && paramNames(fn)[at];
    if (!name || judging.has(fn)) return false;
    judging.add(fn);
    try { return listensIn(bodyOf(fn), name); } finally { judging.delete(fn); }
  }

  /** Whether the listener is there before anything can leave the function. */
  const listensFirst = (fn, name) => {
    const body = bodyOf(fn);
    if (body?.stmts === undefined) return listensIn(body, name);
    for (const statement of body.stmts) {
      if (statement.type !== "VariableDeclaration" && listensIn(statement, name)) return true;
      if (leaves(statement)) return false;
    }
    return false;
  };
  const leaves = (node) => node.type === "ReturnStatement" || (!FUNCTIONS.has(node.type) && childrenOf(node).some(leaves));
  /** Whether every client of this server gets a listener when it connects, which it keeps through later events. */
  const heardFromConnection = (server) => nodes.some((node) => {
    const callee = node.type === "CallExpression" ? bare(node.callee) : undefined;
    const args = node.type === "CallExpression" ? argsOf(node) : [];
    if (callee?.type !== "MemberExpression" || args[0]?.value !== "connection" || nameOf(callee.object) !== server) return false;
    const fn = FUNCTIONS.has(args[1]?.type) ? args[1] : functionsNamed.get(nameOf(args[1]));
    return fn !== undefined && listensFirst(fn, paramNames(fn)[0]);
  });

  const findings = [];
  /** Local functions that give their caller what they make, each with the function it is declared in. */
  const handedOn = new Map();
  const passedOn = new Set(HANDS_ON[file.split("/").at(-1).replace(/\.ts$/, ".js")]);
  const judge = (made, makes) => {
    let node = made;
    for (;;) {
      const up = parent.get(node);
      if (WRAPPERS.has(up.type) || up.type === "AwaitExpression" || (up.type === "ConditionalExpression" && up.test !== node) ||
          (up.type === "BinaryExpression" && ["??", "||"].includes(up.operator))) { node = up; continue; }
      if (up.type === "ForOfStatement" && up.await) return;
      if (up.type === "CallExpression" && up.callee !== node) {
        const at = argsOf(up).indexOf(node);
        if (takesOver(up, at)) return;
        // `a.pipe(b)` is b, and `track(socket)` gives the socket back.
        node = up; continue;
      }
      if (up.type === "MemberExpression" && up.object === node) {
        const call = parent.get(up);
        if (call?.type === "CallExpression" && LISTEN.has(up.property.value) && argsOf(call)[0]?.value === "error") return;
        if (call?.type === "CallExpression" && up.property.value === "toArray") return;
        // A chained call, as in `connect(path).unref()`, gives the same object.
        if (call?.type === "CallExpression" && ["on", "once", "unref", "ref", "setEncoding"].includes(up.property.value)) { node = call; continue; }
      }
      const returned = up.type === "ReturnStatement" || (up.type === "ArrowFunctionExpression" && up.body === node);
      if (returned) {
        const fn = up.type === "ArrowFunctionExpression" ? up : functionsAround(up)[0];
        let holder = parent.get(fn);
        // `const spawn = deps.spawn ?? ((...) => spawnChild(...))`: the variable is what hands it on.
        while (holder && (WRAPPERS.has(holder.type) || holder.type === "BinaryExpression")) holder = parent.get(holder);
        // `atPriority(() => spawn(...))`: the call around the arrow gives the child.
        if (holder?.type === "CallExpression" && holder.callee !== fn) { node = holder; continue; }
        // A property is called by whoever holds the object, which this can't follow.
        if (holder?.type === "KeyValueProperty" || fn?.type === "MethodProperty") break;
        const name = holder?.type === "VariableDeclarator" ? nameOf(holder.id) : fn && functionName(fn);
        if (name === undefined) break;
        const home = homeOf(fn, name);
        if (!handedOn.has(name)) handedOn.set(name, new Map());
        if (!handedOn.get(name).has(home)) { handedOn.get(name).set(home, makes); again = true; }
        const exported = functionsAround(fn).length === 0 && around(fn, (at) => at.type === "ExportDeclaration") !== undefined;
        if (!exported || passedOn.has(name)) return;
        break;
      }
      const name = up.type === "VariableDeclarator" ? nameOf(up.id) : up.type === "AssignmentExpression" ? nameOf(up.left) : undefined;
      if (name && heardAt(made, name)) return;
      const handedBack = name && functionsAround(made)[0] && returnOf(functionsAround(made)[0], name);
      if (handedBack) { node = handedBack; continue; }
      if (up.type === "AssignmentExpression") { node = up; continue; }
      break;
    }
    findings.push({ file, place: placeOf(made), makes });
  };
  const makesOf = (callee, at) => {
    const node = bare(callee);
    if (node?.type === "BinaryExpression") return makesOf(node.right, at) ?? makesOf(node.left, at);
    const name = nameOf(node);
    if (name === undefined) return undefined;
    const home = homeOf(at, name);
    if (handedOn.get(name)?.has(home)) return handedOn.get(name).get(home);
    // A parameter or variable of the same name as an import is something else.
    if (home !== program) return undefined;
    const [object, property, ...rest] = name.split(".");
    if (property !== undefined && rest.length === 0 && namespaces.get(object)?.has(property)) return name;
    return makers.get(name);
  };

  let again = true;
  const judged = new Set();
  while (again) {
    again = false;
    for (const node of nodes) {
      if (judged.has(node) || (node.type !== "CallExpression" && node.type !== "NewExpression")) continue;
      const makes = makesOf(node.callee, node);
      if (makes === undefined) continue;
      judged.add(node);
      judge(node, makes);
    }
  }
  for (const node of nodes) {
    if (node.type !== "CallExpression") continue;
    const callee = bare(node.callee);
    const args = argsOf(node);
    // A write to a child's input fails with EPIPE once the child is gone.
    if (callee?.type === "MemberExpression" && ["write", "end"].includes(callee.property.value)) {
      const input = nameOf(callee.object);
      if (input?.endsWith(".stdin") && input !== "process.stdin" && !heardAt(node, input)) {
        findings.push({ file, place: placeOf(node), makes: "stdin" });
      }
    }
    const server = socketServers.has(nameOf(callee)) ? args.find((argument) => FUNCTIONS.has(argument.type)) : undefined;
    if (server && paramNames(server)[0] && !listensFirst(server, paramNames(server)[0])) findings.push({ file, place: placeOf(node), makes: "connection socket" });
    const event = callee?.type === "MemberExpression" && LISTEN.has(callee.property.value) ? args[0]?.value : undefined;
    const position = nameOf(callee) !== undefined && Object.hasOwn(SOCKET_EVENTS, event ?? "") ? SOCKET_EVENTS[event] : undefined;
    const listener = args[1] && (FUNCTIONS.has(args[1].type) ? args[1] : functionsNamed.get(nameOf(args[1])));
    if (position !== undefined && listener) {
      const socket = paramNames(listener)[position];
      if (position === 1 && heardFromConnection(nameOf(callee.object))) continue;
      if (socket && !listensFirst(listener, socket)) findings.push({ file, place: placeOf(node), makes: `${event} socket` });
    }
  }
  return findings;
}

function sourcesUnder(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts"))
    .map((entry) => join(entry.parentPath, entry.name)).sort();
}

/** A file without one of these words makes nothing that counts here, so it isn't parsed. */
const MENTIONS = new RegExp([
  "node:(?:child_process|net|tls|worker_threads|cluster|zlib|https?)", "createReadStream|createWriteStream|\\bwatch\\b",
  "\\bstdin\\b", "[\"'](?:upgrade|secureConnection)[\"']", ...Object.values(HANDS_ON).flat(),
].join("|"));

/** Every finding under `src/` of the repository at `root`, and how many files were read and parsed for it. */
export function streamErrorListenerCensus(root) {
  let parsed = 0;
  const files = sourcesUnder(join(root, "src"));
  const findings = files.flatMap((path) => {
    const text = readFileSync(path, "utf8");
    if (!MENTIONS.test(text)) return [];
    parsed += 1;
    return unheardStreams(text, relative(root, path));
  });
  return { read: files.length, parsed, findings };
}
