import { createHash } from "node:crypto";
import { glob, readFile, realpath } from "node:fs/promises";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { isMap, isScalar, LineCounter, parseDocument } from "yaml";
import { fixedClock } from "./clock.js";
import { feedbackCaptured, stageFeedbackCaptureAsync } from "./feedback.js";
import { writeAtomicAsync } from "./fs-race-safe.js";
import { appendLedgerWhole } from "./ledger.js";
import type { DependabotAlert, DependabotAlertsRead } from "./ops.js";

type Ecosystem = "npm" | "pip";
type RangeMap = Map<string, string[]>;
type RegistryRead = (url: string) => Promise<unknown>;
type Capture = Pick<Parameters<typeof stageFeedbackCaptureAsync>[2], "id" | "origin" | "raw">;
type Predicate = (version: Version) => boolean;
interface Version {
  parts: number[];
  pre: string[];
}
interface Release {
  version: string;
  order: Version;
  publishedAt?: string;
}
interface Pin {
  key: string;
  name: string;
  version: string;
  line?: number;
  hash?: string;
}
interface Edge {
  from: Pin;
  to: Pin;
  ranges: string[];
}
interface Graph {
  pins: Pin[];
  parents: Map<string, Edge[]>;
  manifest: string;
  lock: string;
  markerValues?: ReadonlyMap<string, string>;
}
interface Finding {
  alert: DependabotAlert;
  ecosystem: Ecosystem;
  graph: Graph;
  installed: string;
  blocker: Pin;
  lockedRanges: string;
  newest: Release;
  newestRanges: string;
  admitting?: { release: Release; ranges: string; moves: Map<Pin, string> };
}
interface State {
  alerts: Record<string, { fingerprint: string; feedbackId?: string }>;
  requirements: Record<string, string[]>;
}

const STEPS = {
  stillBlocked: "dependabot_blocked.still_blocked",
  unblocked: "dependabot_blocked.unblocked",
  unresolved: "dependabot_blocked.unresolved",
} as const;

interface CheckOptions {
  owner: string;
  repo: string;
  alerts: DependabotAlertsRead | Promise<DependabotAlertsRead> | undefined;
  root: string;
  statePath: string;
  ledgerPath: string;
  runId: string;
  registry?: RegistryRead;
  capture?: (proposal: Capture) => void | Promise<void>;
  now?: Date;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`invalid ${label}`);
  return value as Record<string, unknown>;
}

function pythonName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

function parseVersion(text: string, ecosystem: Ecosystem): Version {
  const match = ecosystem === "npm"
    ? /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(text)
    : /^v?(\d+(?:\.\d+)*)(?:(a|b|rc)(\d+))?(?:\+[a-z0-9]+(?:[._-][a-z0-9]+)*)?$/i.exec(text);
  if (!match) throw new Error(`unparseable ${ecosystem} version ${JSON.stringify(text)}`);
  return ecosystem === "npm"
    ? { parts: match.slice(1, 4).map(Number), pre: match[4]?.split(".") ?? [] }
    : { parts: match[1].split(".").map(Number), pre: match[2] ? [match[2].toLowerCase(), match[3]] : [] };
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
    const componentDelta = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    if (componentDelta) return componentDelta;
  }
  if (a.pre.length === 0 || b.pre.length === 0) return Number(b.pre.length > 0) - Number(a.pre.length > 0);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const left = a.pre[i];
    const right = b.pre[i];
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const prereleaseDelta = Number(left) - Number(right);
      if (prereleaseDelta) return prereleaseDelta;
    } else {
      return Number(rightNumeric) - Number(leftNumeric) || (left < right ? -1 : 1);
    }
  }
  return a.pre.length - b.pre.length;
}

function comparison(op: string, bound: Version): Predicate {
  switch (op) {
    case ">": return (v) => compare(v, bound) > 0;
    case ">=": return (v) => compare(v, bound) >= 0;
    case "<": return (v) => compare(v, bound) < 0;
    case "<=": return (v) => compare(v, bound) <= 0;
    case "!=": return (v) => compare(v, bound) !== 0;
    case "=":
    case "==": return (v) => compare(v, bound) === 0;
    default: throw new Error(`unsupported comparison ${op}`);
  }
}

function nextPrefix(parts: number[], index: number, pre: string[] = []): Version {
  return { parts: [...parts.slice(0, index), (parts[index] ?? 0) + 1], pre };
}

function npmTerm(op: string, value: string): { test: Predicate; pre?: Version } {
  const partial = /^v?((?:0|[1-9]\d*|[xX*])(?:\.(?:0|[1-9]\d*|[xX*])){0,2})$/.exec(value);
  const parts = partial?.[1].split(".") ?? [];
  const wildcard = parts.findIndex((part) => /[xX*]/.test(part));
  if (wildcard >= 0 && parts.slice(wildcard).some((part) => !/[xX*]/.test(part))) {
    throw new Error(`invalid npm wildcard ${value}`);
  }
  const prefix = parts.slice(0, wildcard < 0 ? parts.length : wildcard).map(Number);
  if (partial && prefix.length === 0) return { test: () => op !== "<" && op !== ">" };
  const bound = partial ? { parts: prefix, pre: [] } : parseVersion(value, "npm");
  const precision = partial ? prefix.length : 3;
  const next = nextPrefix(bound.parts, precision - 1, ["0"]);
  const start = comparison(">=", bound);
  if (op === "~" || op === "^") {
    const firstNonZero = bound.parts.findIndex((part) => part !== 0);
    const index = op === "~" ? Math.min(precision - 1, 1) : firstNonZero < 0 ? precision - 1 : firstNonZero;
    const end = comparison("<", nextPrefix(bound.parts, index, ["0"]));
    return { test: (v) => start(v) && end(v), pre: bound };
  }
  if (precision === 3) return { test: comparison(op || "=", bound), pre: bound };
  if (op === ">") return { test: comparison(">=", { ...next, pre: [] }) };
  if (op === ">=") return { test: start };
  if (op === "<") return { test: comparison("<", { ...bound, pre: ["0"] }) };
  if (op === "<=") return { test: comparison("<", next) };
  return { test: (v) => start(v) && compare(v, next) < 0 };
}

function range(text: string, ecosystem: Ecosystem): Predicate {
  try {
    if (ecosystem === "npm") {
      const groups = text.split("||").map((group) => {
        const normalized = group.trim().replace(/(<=|>=|[<>=~^])\s+/g, "$1");
        if (!normalized && text.trim()) throw new Error("empty comparator set");
        return (normalized || "*").split(/(?:\s*,\s*|\s+)/).map((term) => {
          const match = /^(<=|>=|[<>=~^])?(.+)$/.exec(term);
          if (!match) throw new Error("empty comparator");
          return npmTerm(match[1] ?? "", match[2]);
        });
      });
      return (v) => groups.some((group) => group.every((term) => term.test(v)) &&
        (v.pre.length === 0 || group.some(({ pre }) => pre?.pre.length && compare({ ...pre, pre: [] }, { ...v, pre: [] }) === 0)));
    }
    const normalized = text.trim().replace(/^\((.*)\)$/, "$1");
    const checks = normalized ? normalized.split(",").map((term) => {
      const match = /^(==|~=|>=|<=|<|>|!=)\s*(\S+)$/.exec(term.trim());
      if (!match) throw new Error("unsupported PEP 440 operator");
      const [, op, target] = match;
      if (/^\d+(?:\.\d+)*\.\*$/.test(target) && (op === "==" || op === "!=")) {
        const prefix = target.slice(0, -2).split(".").map(Number);
        return (v: Version) => prefix.every((part, i) => part === (v.parts[i] ?? 0)) === (op === "==");
      }
      const bound = parseVersion(target, "pip");
      if (op !== "~=") return comparison(op, bound);
      if (bound.parts.length < 2) throw new Error("compatible release needs at least two components");
      return (v: Version) => compare(v, bound) >= 0 && compare(v, nextPrefix(bound.parts, bound.parts.length - 2, ["a", "0"])) < 0;
    }) : [];
    return (v) => checks.every((check) => check(v));
  } catch (error) {
    throw new Error(`unparseable ${ecosystem} range ${JSON.stringify(text)}: ${message(error)}`);
  }
}

function admits(ranges: string[], version: Version, ecosystem: Ecosystem): boolean {
  return ranges.map((declared) => range(declared, ecosystem)).every((test) => test(version));
}

async function repositoryFile(root: string, path: string): Promise<string> {
  const candidate = await realpath(resolve(root, path));
  const fromRoot = relative(await realpath(root), candidate);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`)) throw new Error(`file escapes the checkout: ${path}`);
  return readFile(candidate, "utf8");
}

function npmDependencies(entry: Record<string, unknown>): RangeMap {
  const dependencies = new Map<string, string[]>();
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]) {
    if (entry[field] === undefined) continue;
    for (const [name, declared] of Object.entries(record(entry[field], field))) {
      if (typeof declared !== "string") throw new Error(`invalid npm range for ${name}`);
      const prior = dependencies.get(name) ?? [];
      dependencies.set(name, field === "optionalDependencies" ? [declared] : [...new Set([...prior, declared])]);
    }
  }
  return dependencies;
}

function npmParent(key: string): string {
  const nested = /^(?:(.*)\/)?node_modules\/(?:@[^/]+\/)?[^/]+$/.exec(key);
  return nested ? nested[1] ?? "" : key ? posix.dirname(key).replace(/^\.$/, "") : "";
}

function npmResolution(pins: Map<string, Pin>, from: string, name: string): Pin | undefined {
  for (let parent = from; ; parent = npmParent(parent)) {
    const pin = pins.get(posix.join(parent, "node_modules", name));
    if (pin || parent === npmParent(parent)) return pin;
  }
}

function addEdge(parents: Map<string, Edge[]>, from: Pin, to: Pin, ranges: string[]): void {
  const edges = parents.get(to.key) ?? [];
  edges.push({ from, to, ranges });
  parents.set(to.key, edges);
}

async function npmGraph(root: string, path: string): Promise<Graph> {
  if (!["package.json", "package-lock.json"].includes(posix.basename(path))) throw new Error(`unsupported npm manifest ${path}`);
  const lock = posix.join(posix.dirname(path), "package-lock.json");
  const manifest = posix.join(posix.dirname(path), "package.json");
  const entries = record(record(JSON.parse(await repositoryFile(root, lock)), lock).packages, `${lock} packages`);
  const pins = new Map<string, Pin>();
  const parents = new Map<string, Edge[]>();
  for (const [key, value] of Object.entries(entries)) {
    const entry = record(value, `lock entry ${key}`);
    if (typeof entry.version !== "string") continue;
    const name = typeof entry.name === "string" ? entry.name : /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(key)?.[1] ?? key;
    pins.set(key, { key, name, version: entry.version });
  }
  const own = pins.get("") ?? { key: "", name: manifest, version: "" };
  for (const [key, value] of Object.entries(entries)) {
    const from = key === "" ? own : pins.get(key);
    if (!from) continue;
    const entry = record(value, `lock entry ${key}`);
    const { peerDependencies, devDependencies, ...runtime } = entry;
    for (const [name, ranges] of npmDependencies(key === "" ? { ...runtime, devDependencies } : runtime)) {
      const to = npmResolution(pins, key, name);
      if (to) addEdge(parents, from, to, ranges);
    }
    for (const [name, ranges] of npmDependencies({ peerDependencies })) {
      const to = npmResolution(pins, npmParent(key), name);
      if (to) addEdge(parents, from, to, ranges);
    }
  }
  return { pins: [...pins.values()].filter((pin) => pin.key), parents, lock, manifest };
}

async function registryJson(url: string): Promise<unknown> {
  // Wall-clock bound for a single registry request; the release population determines the number of requests.
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

class Registry {
  private readonly documents = new Map<string, Promise<Record<string, unknown>>>();

  constructor(private readonly read: RegistryRead, private readonly requirements: State["requirements"]) {}

  private json(url: string): Promise<Record<string, unknown>> {
    let pending = this.documents.get(url);
    if (!pending) {
      pending = (async () => {
        try {
          return record(await this.read(url), "registry document");
        } catch (error) {
          throw new Error(`registry unreadable at ${url}: ${message(error)}`);
        }
      })();
      this.documents.set(url, pending);
    }
    return pending;
  }

  private npm(name: string) {
    return this.json(`https://registry.npmjs.org/${encodeURIComponent(name)}`);
  }

  async pypiRequirements(name: string, version: string): Promise<string[]> {
    const key = `${name}@${version.split("+")[0]}`;
    if (Array.isArray(this.requirements[key]) && this.requirements[key].every((row) => typeof row === "string")) return this.requirements[key];
    const payload = await this.json(`https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version.split("+")[0])}/json`);
    const requires = record(payload.info, `PyPI metadata for ${key}`).requires_dist;
    if (requires !== null && (!Array.isArray(requires) || !requires.every((row) => typeof row === "string"))) {
      throw new Error(`unreadable Requires-Dist for ${key}`);
    }
    return this.requirements[key] = requires ?? [];
  }

  async releases(ecosystem: Ecosystem, name: string, since: Version, includeLocked = false): Promise<Release[]> {
    const payload = ecosystem === "npm" ? await this.npm(name) : await this.json(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
    const versions = record(payload[ecosystem === "npm" ? "versions" : "releases"], `registry releases for ${name}`);
    const time = ecosystem === "npm" ? record(payload.time, `publish times for ${name}`) : {};
    const releases: Release[] = [];
    for (const [version, files] of Object.entries(versions)) {
      let order: Version;
      try {
        order = parseVersion(version, ecosystem);
      } catch (error) {
        // Old PyPI histories can include post/dev releases; compare their public base before refusing a newer one.
        const base = ecosystem === "pip" && /^(\d+(?:\.\d+)*)(?:\.(?:post|dev)\d+)$/.exec(version)?.[1];
        if (base && compare(parseVersion(base, ecosystem), since) < 0) continue;
        throw error;
      }
      const lockedVersionOrder = compare(order, since);
      if (lockedVersionOrder < 0 || (!includeLocked && lockedVersionOrder === 0)) continue;
      let publishedAt = time[version];
      if (ecosystem === "pip") {
        if (!Array.isArray(files)) throw new Error(`invalid PyPI artifact list for ${name} ${version}`);
        const times = files.flatMap((file) => {
          const artifact = record(file, `PyPI artifact for ${name} ${version}`);
          return artifact.yanked !== true && typeof artifact.upload_time_iso_8601 === "string" ? [artifact.upload_time_iso_8601] : [];
        });
        if (times.length === 0) continue;
        publishedAt = times.sort()[0];
      }
      releases.push({ version, order, ...(typeof publishedAt === "string" ? { publishedAt } : {}) });
    }
    return releases.sort((a, b) => compare(a.order, b.order) || a.version.localeCompare(b.version));
  }

  async dependencies(ecosystem: Ecosystem, name: string, version: string, graph: Graph): Promise<RangeMap> {
    if (ecosystem === "pip") return pipDependencies(await this.pypiRequirements(name, version), graph);
    const versions = record((await this.npm(name)).versions, `npm releases for ${name}`);
    const { devDependencies: _dev, ...entry } = record(versions[version], `npm metadata for ${name} ${version}`);
    return npmDependencies(entry);
  }
}

const SEMGREP_LOCK = ".github/semgrep/requirements.txt";
const SEMGREP_WORKFLOW = ".github/workflows/semgrep-runtime-compatibility.yml";
const AUDITOR = ".github/semgrep/runtime-compatibility-audit.py";

function pipMarker(marker: string, graph: Graph): boolean {
  return marker.split(/\s+or\s+/).map((group) => group.split(/\s+and\s+/).map((term) => {
    const match = /^(\w+)\s*(==|!=|<=|>=|<|>|not in|in)\s*(['"])(.*?)\3$/.exec(term.trim());
    if (!match) throw new Error(`unparseable Requires-Dist marker ${JSON.stringify(marker)}`);
    const [, key, op, , target] = match;
    const value = key === "extra" ? "" : graph.markerValues?.get(key);
    if (value === undefined) throw new Error(`unknown Requires-Dist marker variable ${key}`);
    if (op === "in" || op === "not in") return target.includes(value) === (op === "in");
    if (key.includes("version")) return range(`${op}${target}`, "pip")(parseVersion(value, "pip"));
    if (op === "==" || op === "!=") return (value === target) === (op === "==");
    throw new Error(`unparseable Requires-Dist marker ${JSON.stringify(marker)}`);
  }).every(Boolean)).some(Boolean);
}

function pipDependencies(requirements: string[], graph: Graph): RangeMap {
  const dependencies = new Map<string, string[]>();
  const names = new Set(graph.pins.map((pin) => pin.name));
  for (const requirement of requirements) {
    const match = /^([\w.-]+)(?:\[[\w., -]+\])?\s*([^;]*?)(?:\s*;\s*(.*))?$/.exec(requirement.trim());
    if (!match) throw new Error(`unparseable Requires-Dist ${JSON.stringify(requirement)}`);
    const name = pythonName(match[1]);
    if (!names.has(name) || (match[3] && !pipMarker(match[3], graph))) continue;
    const ranges = dependencies.get(name) ?? [];
    dependencies.set(name, [...ranges, match[2]]);
  }
  return dependencies;
}

async function pipGraph(root: string, path: string): Promise<Graph> {
  const lines = (await repositoryFile(root, path)).split(/\r?\n/);
  const graph: Graph = { pins: [], parents: new Map(), manifest: path, lock: path };
  // The hash lock's header identifies the runtime for conditional Requires-Dist entries.
  const runtime = lines.map((line) => /^# Complete runtime closure: CPython (\d+\.\d+\.\d+), Ubuntu [\d.]+, Linux (\w+)\.$/.exec(line)).find(Boolean);
  if (runtime) {
    const [, python, machine] = runtime;
    graph.markerValues = new Map(Object.entries({
      python_version: python.split(".").slice(0, 2).join("."), python_full_version: python, implementation_version: python,
      sys_platform: "linux", platform_system: "Linux", os_name: "posix", platform_machine: machine,
      platform_python_implementation: "CPython", implementation_name: "cpython",
    }));
  }
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const match = /^\s*([\w.-]+)==([^\s\\]+)(?:\s+--hash=sha256:([a-f0-9]{64}))?\s*(?:#.*)?$/.exec(line);
    if (!match) throw new Error(`unparseable pin at ${path}:${index + 1}`);
    const name = pythonName(match[1]);
    if (graph.pins.some((pin) => pin.name === name)) throw new Error(`ambiguous pin for ${name} in ${path}`);
    graph.pins.push({ key: name, name, version: match[2], line: index + 1, hash: match[3] });
  }
  return graph;
}

function blockingChain(graph: Graph, targets: Pin[]): { blocker: Pin; children: Map<Pin, Set<Pin>> } {
  const children = new Map<Pin, Set<Pin>>();
  const roots = new Set<Pin>();
  const visited = new Set<Pin>();
  function visit(pin: Pin, chain: Set<Pin>): void {
    if (chain.has(pin)) throw new Error(`dependency cycle through ${pin.name}`);
    if (visited.has(pin)) return;
    const parents = (graph.parents.get(pin.key) ?? []).filter((edge) => edge.from.key !== "");
    if (!parents.length) roots.add(pin);
    for (const { from } of parents) {
      const direct = children.get(from) ?? new Set<Pin>();
      direct.add(pin);
      children.set(from, direct);
      visit(from, new Set([...chain, pin]));
    }
    visited.add(pin);
  }
  for (const pin of targets) visit(pin, new Set());
  const [blocker] = roots;
  if (roots.size !== 1 || !blocker || targets.includes(blocker)) {
    throw new Error(`cannot resolve a single upstream blocker: ${[...roots].map((pin) => pin.name).join(", ")}`);
  }
  const blockerParents = graph.parents.get(blocker.key) ?? [];
  if (graph.lock !== graph.manifest && !blockerParents.some(({ from }) => from.key === "")) {
    throw new Error(`cannot resolve ${blocker.name} to this repository's manifest`);
  }
  return { blocker, children };
}

function describeRanges(names: Iterable<Pin>, declared: RangeMap): string {
  return [...new Set([...names].map((pin) => pin.name))].map((name) => {
    const ranges = declared.get(name);
    return `${name} ${ranges?.map((value) => value || "*").join(" and ") ?? "(no declared range)"}`;
  }).join("; ");
}

async function solveChain(
  registry: Registry, ecosystem: Ecosystem, graph: Graph, children: Map<Pin, Set<Pin>>,
  targets: Pin[], patched: string, blocker: Pin, release: Release,
): Promise<Map<Pin, string> | undefined> {
  type Requirement = { pin: Pin; ranges: string[] };
  const patch = parseVersion(patched, ecosystem);
  const selected = new Map<Pin, Release>([[blocker, release]]);
  const chainPins = new Set([...children.values()].flatMap((pins) => [...pins]));
  const npmPins = new Map(graph.pins.map((pin) => [pin.key, pin]));
  const requiredBy = async (pin: Pin, candidate: Release): Promise<Requirement[] | undefined> => {
    if (targets.includes(pin)) return [];
    const declared = await registry.dependencies(ecosystem, pin.name, candidate.version, graph);
    const requirements: Requirement[] = [];
    for (const child of chainPins) {
      if (child === pin) continue;
      const ranges = declared.get(child.name);
      const required = children.get(pin)?.has(child);
      if (required && !ranges) return undefined;
      if (ranges && (required || ecosystem === "pip" || npmResolution(npmPins, pin.key, child.name) === child)) {
        requirements.push({ pin: child, ranges });
      }
    }
    return requirements;
  };
  async function search(pending: Requirement[]): Promise<boolean> {
    if (!pending.length) return true;
    const [{ pin, ranges }, ...rest] = pending;
    const previous = selected.get(pin);
    if (previous) return admits(ranges, previous.order, ecosystem) && await search(rest);
    const candidates = targets.includes(pin)
      ? [{ version: patched, order: patch }]
      : await registry.releases(ecosystem, pin.name, parseVersion(pin.version, ecosystem), true);
    for (const candidate of candidates) {
      if (!admits(ranges, candidate.order, ecosystem)) continue;
      const more = await requiredBy(pin, candidate);
      if (!more) continue;
      selected.set(pin, candidate);
      if (await search([...more, ...rest])) return true;
      selected.delete(pin);
    }
    return false;
  }
  const pending = await requiredBy(blocker, release);
  if (!pending || !await search(pending)) return undefined;
  return new Map([...selected].map(([pin, candidate]) => [pin, candidate.version]));
}

async function inspect(
  alert: DependabotAlert, root: string, registry: Registry, graphs: Map<string, Promise<Graph>>,
): Promise<Finding | undefined> {
  const { ecosystem, packageName, manifestPath, firstPatchedVersion, vulnerableRange, installedVersion } = alert;
  if (ecosystem !== "npm" && ecosystem !== "pip") throw new Error(`unsupported ecosystem ${ecosystem ?? "(missing)"}`);
  if (!packageName || !manifestPath || !firstPatchedVersion || !vulnerableRange ||
      posix.isAbsolute(manifestPath) || manifestPath.includes("\\") || manifestPath.split("/").includes("..")) {
    throw new Error("alert has no usable package, manifest, vulnerable range or first patched version");
  }
  const path = posix.normalize(manifestPath);
  const name = ecosystem === "pip" ? pythonName(packageName) : packageName;
  const vulnerable = range(vulnerableRange, ecosystem);
  const patch = parseVersion(firstPatchedVersion, ecosystem);
  const key = `${ecosystem}:${path}`;
  let pending = graphs.get(key);
  if (!pending) {
    pending = ecosystem === "npm" ? npmGraph(root, path) : pipGraph(root, path);
    graphs.set(key, pending);
  }
  const graph = await pending;
  const instances = graph.pins.filter((pin) => pin.name === name);
  if (!instances.length) throw new Error(`cannot resolve installed ${name} in ${graph.lock}`);
  const targets = instances.filter((pin) => vulnerable(parseVersion(pin.version, ecosystem)) &&
    (!installedVersion || compare(parseVersion(pin.version, ecosystem), parseVersion(installedVersion, ecosystem)) === 0));
  if (!targets.length) return undefined;
  if (ecosystem === "pip" && !graph.parents.size) {
    const pins = new Map(graph.pins.map((pin) => [pin.name, pin]));
    const parents = new Map<string, Edge[]>();
    for (const from of graph.pins) {
      const dependencies = await registry.dependencies("pip", from.name, from.version, graph);
      for (const [child, ranges] of dependencies) addEdge(parents, from, pins.get(child)!, ranges);
    }
    graph.parents = parents;
  }
  const direct = targets.flatMap((pin) => graph.parents.get(pin.key) ?? []);
  if (targets.some((pin) => !graph.parents.has(pin.key))) throw new Error(`cannot resolve a dependent of ${name} in ${graph.lock}`);
  if (direct.every(({ from }) => from.key === "")) return undefined;
  if (direct.map(({ ranges }) => admits(ranges, patch, ecosystem)).some(Boolean)) return undefined;
  if (direct.some(({ from }) => from.key === "")) throw new Error(`the repository manifest also excludes the patch for ${name}`);

  const { blocker, children } = blockingChain(graph, targets);
  const locked = parseVersion(blocker.version, ecosystem);
  const published = await registry.releases(ecosystem, blocker.name, locked, true);
  const newest = published.at(-1) ?? { version: blocker.version, order: locked };
  const releases = published.filter((release) => compare(release.order, locked) > 0);
  const installed = [...new Set(targets.map((pin) => pin.version))].join(", ");
  const lockedRanges = [...new Set(direct.map(({ from, ranges }) => `${from.name} ${from.version} declares ${ranges.join(" and ")}`))].join("; ");
  const next = new Set([...children.get(blocker) ?? [], ...targets]);
  const newestDeclared = await registry.dependencies(ecosystem, blocker.name, newest.version, graph);
  const describe = (declared: RangeMap) => describeRanges([...next].filter((pin) => declared.has(pin.name) || children.get(blocker)?.has(pin)), declared);
  const newestRanges = describe(newestDeclared);
  for (const release of releases) {
    const moves = await solveChain(registry, ecosystem, graph, children, targets, firstPatchedVersion, blocker, release);
    if (moves) {
      const ranges = describe(await registry.dependencies(ecosystem, blocker.name, release.version, graph));
      return { alert, ecosystem, graph, installed, blocker, lockedRanges, newest, newestRanges, admitting: { release, ranges, moves } };
    }
  }
  return { alert, ecosystem, graph, installed, blocker, lockedRanges, newest, newestRanges };
}

function literalLines(text: string, predicate: (line: string) => boolean): number[] {
  return text.split(/\r?\n/).flatMap((line, index) => predicate(line) ? [index + 1] : []);
}

async function npmProposal(root: string, { blocker, graph, admitting }: Finding): Promise<string[]> {
  const text = await repositoryFile(root, graph.manifest);
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { lineCounter, schema: "json" });
  if (document.errors.length) throw new Error(`unreadable JSON manifest ${graph.manifest}: ${document.errors[0].message}`);
  const lines = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"].flatMap((section) => {
    const dependencies = document.get(section, true);
    if (!isMap(dependencies)) return [];
    return dependencies.items.flatMap(({ key }) =>
      isScalar(key) && key.value === blocker.name && key.range ? [lineCounter.linePos(key.range[0]).line] : []);
  });
  if (!lines.length) throw new Error(`cannot find ${blocker.name} in ${graph.manifest}`);
  const release = admitting!.release;
  const major = parseVersion(blocker.version, "npm").parts[0] !== release.order.parts[0];
  return [`Bump ${blocker.name} to ${release.version} at ${lines.map((line) => `${graph.manifest}:${line}`).join(", ")} and regenerate ${graph.lock}.`,
    ...(major ? [`Qualify the major upgrade to ${release.order.parts[0]}.`] : [])];
}

async function semgrepReferences(root: string, moves: Map<Pin, Set<string>>): Promise<string[]> {
  const auditor = await repositoryFile(root, AUDITOR);
  const digest = createHash("sha256").update(auditor).digest("hex");
  const needles = [...moves].map(([pin]) => pin);
  const locations = new Set<string>();
  for await (const path of glob([".github/semgrep/**/*", ".github/workflows/**/*", "test/**/*"], {
    cwd: root,
    withFileTypes: true,
    exclude: ["**/node_modules", "**/.git"],
  })) {
    if (!path.isFile() || !/\.(?:json|lock|py|sh|ts|txt|ya?ml)$/.test(path.name)) continue;
    const file = relative(root, join(path.parentPath, path.name)).split(sep).join("/");
    const policy = /^\.github\/semgrep\/source-build-policy(?:-[^/]+)?\.json$/.test(file);
    const text = file === AUDITOR ? auditor : await repositoryFile(root, file);
    for (const line of literalLines(text, (row) => {
      const unescaped = row.replaceAll("\\.", ".");
      return row.includes(digest) ||
        (file === SEMGREP_WORKFLOW && /^\s+(?:AUDITOR|SOURCE_POLICY)_SHA256:\s+[a-f0-9]{64}\s*$/.test(row)) ||
        needles.some((pin) => (pin.hash && row.includes(pin.hash)) ||
          (unescaped.includes(pin.name) && unescaped.includes(pin.version.split("+")[0]))) ||
        (policy && needles.some((pin) => pin.name === "semgrep") && /"(?:sha256|schema)":/.test(row));
    })) locations.add(`${file}:${line}`);
  }
  return [...locations].sort();
}

async function pipProposal(root: string, registry: Registry, findings: Finding[]): Promise<string[]> {
  const { graph } = findings[0];
  const moves = new Map<Pin, Set<string>>();
  const note = (pin: Pin, requirement: string): void => {
    const ranges = moves.get(pin) ?? new Set<string>();
    ranges.add(requirement);
    moves.set(pin, ranges);
  };
  for (const { alert, admitting } of findings) {
    for (const [pin, version] of admitting!.moves) {
      if (pin.version !== version) note(pin, version);
      if (pin.name === pythonName(alert.packageName!)) continue;
      const declared = await registry.dependencies("pip", pin.name, version, graph);
      for (const target of graph.pins) {
        const ranges = declared.get(target.name);
        if (ranges && !admits(ranges, parseVersion(target.version, "pip"), "pip")) note(target, ranges.join(" and "));
      }
    }
  }
  const lines = [...moves].sort(([a], [b]) => a.line! - b.line!).map(([pin, ranges]) =>
    `- ${graph.lock}:${pin.line}: ${pin.name} ${pin.version} → ${[...ranges].join("; ")}. Recompute its sha256 from the reviewed artifact.`);
  if (graph.lock !== SEMGREP_LOCK) return lines;
  return [
    ...lines,
    "Update the version/hash bindings and rederive the auditor and source-policy digests at:",
    ...(await semgrepReferences(root, moves)).map((location) => `- ${location}`),
    `This proposal asks the operator to edit ${SEMGREP_WORKFLOW}, including AUDITOR_SHA256 and SOURCE_POLICY_SHA256.`,
    "The Dependabot check only stages this proposal; it does not edit the workflow or dependency files.",
    "This supersedes W1-T12492's refusal for the moved members only.",
  ];
}

async function readState(path: string): Promise<{ state: State; recovery?: string }> {
  try {
    const state = record(JSON.parse(await readFile(path, "utf8")), "Dependabot state");
    const alerts = record(state.alerts, "Dependabot observations");
    if (Object.values(alerts).some((value) => typeof record(value, "Dependabot observation").fingerprint !== "string")) {
      throw new Error("invalid Dependabot fingerprint");
    }
    return {
      state: {
        alerts: { ...alerts } as State["alerts"],
        requirements: { ...record(state.requirements, "cached Python requirements") } as State["requirements"],
      },
    };
  } catch (error) {
    // A filesystem or JSON error leaves no usable observations; the next pass reports them again.
    return { state: { alerts: {}, requirements: {} }, recovery: message(error) };
  }
}

function emptyCounts() {
  return { [STEPS.unblocked]: 0, [STEPS.stillBlocked]: 0, [STEPS.unresolved]: 0, proposals: 0 };
}

export async function checkBlockedDependabotAlerts(options: CheckOptions) {
  const counts = emptyCounts();
  try {
    if (options.alerts) await reconcileAlerts(options, await options.alerts, counts);
  } catch (error) {
    const { ledgerPath, runId, owner, repo } = options;
    try {
      appendLedgerWhole(ledgerPath, {
        run_id: runId, task_id: "INTAKE", step: STEPS.unresolved, owner, repo, alert: null,
        reason: `Dependabot check failed: ${message(error)}`,
      });
    } catch (ledgerError) {
      console.error(`Dependabot check failed: ${message(error)}. Could not record the failure: ${message(ledgerError)}`);
    }
    counts[STEPS.unresolved]++;
  }
  return counts;
}

async function reconcileAlerts(options: CheckOptions, alerts: DependabotAlertsRead, counts: ReturnType<typeof emptyCounts>): Promise<void> {
  const { owner, repo, root, statePath, runId, ledgerPath } = options;
  const { state: prior, recovery } = await readState(statePath);
  const state: State = { alerts: { ...prior.alerts }, requirements: { ...prior.requirements } };
  const registry = new Registry(options.registry ?? registryJson, state.requirements);
  const scope = `${owner.toLowerCase()}/${repo.toLowerCase()}#`;
  const listKey = `${scope}list`;
  const clock = options.now && fixedClock(options.now.getTime());
  const write = (key: string, step: typeof STEPS[keyof typeof STEPS], reason: string,
    details: Record<string, unknown>, observation: unknown = reason, feedbackId?: string): void => {
    const fingerprint = JSON.stringify([step, observation]);
    if (state.alerts[key]?.fingerprint === fingerprint) return;
    if (appendLedgerWhole(ledgerPath, {
      run_id: runId, task_id: "INTAKE", step, owner, repo, reason, ...details,
      ...(recovery ? { state_read_error: recovery } : {}),
    }, { clock })) {
      state.alerts[key] = { fingerprint, ...(feedbackId ? { feedbackId } : {}) };
      counts[step]++;
    }
  };

  if (!alerts.ok) {
    write(listKey, STEPS.unresolved, `alert list unreadable: ${alerts.error}`, { alert: null });
  } else {
    const open = new Set(alerts.alerts.filter((alert) => alert.state === "open").map((alert) => `${scope}${alert.number}`));
    for (const key of Object.keys(state.alerts)) {
      if (key.startsWith(scope) && !open.has(key)) delete state.alerts[key];
    }
    const graphs = new Map<string, Promise<Graph>>();
    const groups = new Map<string, Finding[]>();
    for (const alert of alerts.alerts) {
      if (alert.state !== "open") continue;
      const key = `${scope}${alert.number}`;
      try {
        const result = await inspect(alert, root, registry, graphs);
        if (!result) {
          delete state.alerts[key];
        } else if (!result.admitting) {
          const { newest, newestRanges } = result;
          const reason = `No published upgrade admits ${alert.firstPatchedVersion} through the blocking chain; ${result.blocker.name} ${newest.version} declares ${newestRanges}.`;
          write(key, STEPS.stillBlocked, reason, evidence(result), [alert, result.blocker, newest.version, reason]);
        } else {
          const group = JSON.stringify([result.ecosystem, result.graph.lock, result.blocker.key, result.admitting.release.version]);
          const findings = groups.get(group) ?? [];
          findings.push(result);
          groups.set(group, findings);
        }
      } catch (error) {
        const reason = message(error);
        write(key, STEPS.unresolved, reason, { alert: alert.number, ghsa_id: alert.ghsaId, package: alert.packageName });
      }
    }
    for (const [group, findings] of groups) {
      const ordered = findings.sort((a, b) => a.alert.number - b.alert.number);
      const first = ordered[0];
      const numbers = ordered.map(({ alert }) => alert.number);
      const id = `fb-dependabot-upstream-${createHash("sha256").update(JSON.stringify([scope, numbers, group])).digest("hex").slice(0, 24)}`;
      try {
        const recorded = ordered.some(({ alert }) => state.alerts[`${scope}${alert.number}`]?.feedbackId === id);
        const stateRoot = dirname(dirname(statePath));
        if (!recorded && !feedbackCaptured(root, id, stateRoot)) {
          const changes = first.ecosystem === "npm" ? await npmProposal(root, first) : await pipProposal(root, registry, ordered);
          const alerts = ordered.map(({ alert, installed, lockedRanges, admitting }) =>
            `Dependabot alert #${alert.number} (${alert.ghsaId ?? "GHSA unknown"}): ${alert.packageName} ${installed}, first patched ${alert.firstPatchedVersion}. Locked ${lockedRanges}. Lowest admitting release ${first.blocker.name} ${admitting!.release.version} declares ${admitting!.ranges}.`);
          const proposal: Capture = {
            id,
            origin: `alert#dependabot-${numbers[0]}`,
            raw: [`Upstream unblock for ${owner}/${repo}. Blocker: ${first.blocker.name} ${first.blocker.version}.`, ...alerts, "", ...changes].join("\n"),
          };
          if (options.capture) {
            await options.capture(proposal);
          } else {
            const staged = await stageFeedbackCaptureAsync(root, stateRoot, proposal);
            if (staged.error) throw new Error(staged.error);
          }
          counts.proposals++;
        }
        for (const finding of ordered) {
          const { alert, blocker, newest, admitting } = finding;
          const reason = `${blocker.name} ${admitting!.release.version} admits ${alert.firstPatchedVersion} through the blocking chain.`;
          write(`${scope}${alert.number}`, STEPS.unblocked, reason, {
            ...evidence(finding), release: admitting!.release.version, range: admitting!.ranges, feedback_id: id,
          }, [alert, blocker, newest.version, reason, id], id);
        }
      } catch (error) {
        const reason = message(error);
        for (const { alert } of ordered) {
          write(`${scope}${alert.number}`, STEPS.unresolved, reason, { alert: alert.number, ghsa_id: alert.ghsaId, package: alert.packageName });
        }
      }
    }
  }
  const serialized = JSON.stringify(state);
  if (serialized !== JSON.stringify(prior)) await writeAtomicAsync(statePath, `${serialized}\n`);
}

function evidence({ alert, installed, blocker, lockedRanges, newest, newestRanges }: Finding): Record<string, unknown> {
  return {
    alert: alert.number,
    ghsa_id: alert.ghsaId,
    package: alert.packageName,
    manifest: alert.manifestPath,
    installed_version: installed,
    first_patched_version: alert.firstPatchedVersion,
    blocker: blocker.name,
    locked_version: blocker.version,
    declared_range: lockedRanges,
    newest_release: newest.version,
    published_at: newest.publishedAt,
    newest_range: newestRanges,
  };
}
