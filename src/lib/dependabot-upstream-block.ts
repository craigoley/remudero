import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative } from "node:path";
import { fixedClock } from "./clock.js";
import { feedbackCaptured, stageFeedbackCaptureAsync, type CaptureFeedbackOptions } from "./feedback.js";
import { writeAtomicAsync } from "./fs-race-safe.js";
import { acquireInflightLock, InflightLockError } from "./inflight-lock.js";
import { appendLedgerWhole } from "./ledger.js";
import type { DependabotAlert, DependabotAlertsRead } from "./ops.js";

type Ecosystem = "npm" | "pip";
type Version = { parts: number[]; pre: (number | string)[] };
const npmVersion = /^v?(\d+(?:\.\d+){0,2})(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z.-]+)?$/i;
const pipVersion = /^(\d+(?:\.\d+)*)(?:(a|b|rc)(\d+))?(?:\+[\da-z.-]+)?$/i;

function versionOf(ecosystem: Ecosystem, text: string): Version {
  const match = text.match(ecosystem === "npm" ? npmVersion : pipVersion);
  if (!match) throw new Error(`unparseable ${ecosystem} version: ${text}`);
  const parts = match[1].split(".").map(Number);
  const pre = !match[2] ? [] : ecosystem === "pip" ? [match[2].toLowerCase(), Number(match[3])]
    : match[2].split(".").map((part) => /^\d+$/.test(part) ? Number(part) : part);
  return { parts, pre };
}

function compareParts(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

function compare(a: Version, b: Version): number {
  const release = compareParts(a.parts, b.parts);
  if (release || !a.pre.length || !b.pre.length) return release || Number(!a.pre.length) - Number(!b.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const [left, right] = [a.pre[i], b.pre[i]];
    if (left === right) continue;
    if (typeof left !== typeof right) return typeof left === "number" ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

function belowNext(version: Version, base: Version, index: number): boolean {
  const limit = base.parts.slice(0, index + 1);
  limit[index] += 1;
  return compareParts(version.parts, limit) < 0;
}

function comparator(op: string, diff: number): boolean {
  switch (op) {
    case ">": return diff > 0;
    case ">=": return diff >= 0;
    case "<": return diff < 0;
    case "<=": return diff <= 0;
    case "!=": return diff !== 0;
    default: return diff === 0;
  }
}

function admits(ecosystem: Ecosystem, range: string, text: string): boolean {
  const version = versionOf(ecosystem, text);
  if (ecosystem === "pip") {
    const specifiers = range.trim().replace(/^\((.*)\)$/, "$1").trim();
    if (!specifiers) return version.pre.length === 0;
    const clauses = specifiers.split(",").map((clause) => {
      const match = clause.trim().match(/^(==|~=|>=|<=|<|>|!=)\s*(\S+)$/);
      if (!match) throw new Error(`unparseable pip range: ${range}`);
      const [, op, bound] = match;
      if ((op === "==" || op === "!=") && /^\d+(?:\.\d+)*\.\*$/.test(bound)) {
        const prefix = bound.slice(0, -2).split(".").map(Number);
        return { base: undefined, accepts: comparator(op, compareParts(version.parts.slice(0, prefix.length), prefix)) };
      }
      const base = versionOf("pip", bound);
      const diff = compare(version, base);
      if (op === "~=" && base.parts.length < 2) throw new Error(`unparseable pip range: ${range}`);
      const sameRelease = compareParts(version.parts, base.parts) === 0;
      const accepts = op === "~=" ? diff >= 0 && belowNext(version, base, base.parts.length - 2)
        : op === "<" && sameRelease && !base.pre.length ? false : comparator(op, diff);
      return { base, accepts };
    });
    return (!version.pre.length || clauses.some(({ base }) => base?.pre.length)) && clauses.every(({ accepts }) => accepts);
  }
  const sets = range.split("||").map((set) => {
    const tokens = set.trim().replace(/(>=|<=|[><=~^])\s+/g, "$1").split(/[\s,]+/);
    const clauses = tokens.map((token) => {
      const [, op, bound] = token.match(/^(>=|<=|[><=~^])?(.*)$/)!;
      const wildcard = bound.match(/^(?:v?(\d+(?:\.\d+)?)(?:\.[xX*])(?:\.[xX*])?|[xX*])$/);
      if (!bound || wildcard && !wildcard[1]) {
        if (op && op !== "=") throw new Error(`unparseable npm range: ${range}`);
        return { base: undefined, accepts: true };
      }
      const base = versionOf("npm", wildcard ? wildcard[1] : bound);
      const diff = compare(version, base);
      const last = base.parts.length - 1;
      if (op === "^" || op === "~") {
        const nonzero = base.parts.findIndex((part) => part > 0);
        const index = op === "~" ? Math.min(last, 1) : nonzero < 0 ? last : nonzero;
        return { base, accepts: diff >= 0 && belowNext(version, base, index) };
      }
      if (last < 2 && !base.pre.length && !bound.includes("+")) {
        const below = belowNext(version, base, last);
        const accepts = op === ">" ? !below : op === "<=" ? below
          : !op || op === "=" ? diff >= 0 && below : comparator(op, diff);
        return { base, accepts };
      }
      return { base, accepts: comparator(op, diff) };
    });
    return (!version.pre.length || clauses.some(({ base }) => base?.pre.length && compareParts(base.parts, version.parts) === 0)) &&
      clauses.every(({ accepts }) => accepts);
  });
  return sets.some(Boolean);
}

type Json = Record<string, unknown>;
function object(value: unknown, label: string): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`invalid ${label}`);
  return value as Json;
}

const pipName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");
const publicVersion = (version: string): string => version.split("+", 1)[0];

interface Requirement { name: string; range: string; marker?: string; extras?: string[] }
interface Pin {
  key: string;
  name: string;
  version: string;
  declarations: Requirement[];
  line?: number;
  hash?: string;
}

function npmRequirements(entry: Json, manifest = false): Requirement[] {
  const ranges = new Map<string, string>();
  for (const field of [...(manifest ? ["devDependencies"] : []), "peerDependencies", "dependencies", "optionalDependencies"]) {
    if (entry[field] === undefined) continue;
    for (const [name, range] of Object.entries(object(entry[field], field))) {
      if (typeof range !== "string") throw new Error(`invalid npm range for ${name}`);
      ranges.set(name, range);
    }
  }
  return [...ranges].map(([name, range]) => ({ name, range }));
}

function pipRequirements(value: unknown): Requirement[] {
  if (value === null) return [];
  if (!Array.isArray(value)) throw new Error("invalid PyPI requires_dist");
  return value.map((raw: unknown) => {
    if (typeof raw !== "string") throw new Error("invalid PyPI requirement");
    const [declaration, ...marker] = raw.split(";");
    const match = declaration.match(/^\s*([\w.-]+)(?:\[([\w., -]+)\])?\s*(.*?)\s*$/);
    if (!match) throw new Error(`unparseable PyPI requirement: ${raw}`);
    return { name: pipName(match[1]), range: match[3], marker: marker.join(";").trim(),
      extras: match[2]?.split(",").map((extra) => pipName(extra.trim())) };
  });
}

type RegistryReader = (url: string) => Promise<unknown>;
/** Public registry GET. The socket timeout bounds an unavailable registry on the daemon loop. */
const readRegistry: RegistryReader = async (url) => {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

interface Release { version: string; publishedAt?: string; requirements?: Requirement[] }
type PipCache = Record<string, Requirement[]>;

function registryReads(read: RegistryReader, pip: PipCache) {
  const documents = new Map<string, Promise<Json>>();
  async function get(url: string): Promise<Json> {
    let pending = documents.get(url);
    if (!pending) {
      pending = read(url).then((data) => object(data, "registry response")).catch((error: unknown) => {
        throw new Error(`registry unreadable (${url}): ${errorMessage(error)}`);
      });
      documents.set(url, pending);
    }
    return pending;
  }
  const pypi = (name: string) => `https://pypi.org/pypi/${encodeURIComponent(name)}`;
  return {
    async pipMetadata(name: string, version: string): Promise<Requirement[]> {
      const published = publicVersion(version);
      const key = `${name}@${published}`;
      if (!Object.hasOwn(pip, key)) {
        const doc = await get(`${pypi(name)}/${encodeURIComponent(published)}/json`);
        pip[key] = pipRequirements(object(doc.info, "PyPI info").requires_dist);
      }
      return pip[key];
    },
    async releases(ecosystem: Ecosystem, pin: Pin): Promise<Release[]> {
      const { name, version } = pin;
      const doc = await get(ecosystem === "npm" ? `https://registry.npmjs.org/${encodeURIComponent(name)}` : `${pypi(name)}/json`);
      const versions = object(ecosystem === "npm" ? doc.versions : doc.releases, "registry releases");
      if (!Object.keys(versions).length) throw new Error(`registry has no releases for ${name}`);
      const times = doc.time === undefined ? {} : object(doc.time, "npm publish times");
      const locked = versionOf(ecosystem, version);
      return Object.entries(versions).flatMap(([candidate, data]) => {
        if (ecosystem === "pip" && Array.isArray(data) && !data.some((file) => file.yanked !== true)) return [];
        const parsed = versionOf(ecosystem, candidate);
        if (compare(parsed, locked) < 0) return [];
        const date = ecosystem === "npm" ? times[candidate] : (data as { upload_time_iso_8601?: string }[])[0]?.upload_time_iso_8601;
        return [{ version: candidate, parsed, publishedAt: typeof date === "string" ? date : undefined,
          requirements: ecosystem === "npm" ? npmRequirements(object(data, "npm release")) : undefined }];
      }).sort((a, b) => compare(a.parsed, b.parsed)).map(({ parsed, ...release }) => release);
    },
  };
}

type Registry = ReturnType<typeof registryReads>;

function npmTarget(key: string, name: string, pins: Map<string, Pin>): Pin | undefined {
  // Walk outward like Node's node_modules lookup, including the root of a workspace lock.
  for (let directory = key; ; directory = posix.dirname(directory)) {
    if (posix.basename(directory) !== "node_modules") {
      const found = pins.get(posix.join(directory, "node_modules", name));
      if (found) return found;
    }
    if (directory === "." || directory === "") return undefined;
  }
}

interface Lock {
  pins: Map<string, Pin>;
  resolve(parent: Pin, name: string): Pin | undefined;
  active(parent: Pin, declaration: Requirement): boolean;
  loadDeclarations?(): Promise<void>;
  manifest: string;
  file: string;
}

function relativeManifest(path: string): string {
  if (!path || isAbsolute(path) || path.includes("\\") || path.split("/").includes("..")) {
    throw new Error(`unresolvable manifest: ${path}`);
  }
  return posix.normalize(path);
}

async function readNpmLock(root: string, manifest: string): Promise<Lock> {
  if (!["package.json", "package-lock.json"].includes(basename(manifest))) throw new Error(`unsupported npm manifest: ${manifest}`);
  const file = posix.join(posix.dirname(manifest), "package-lock.json");
  const data = object(JSON.parse(await readFile(join(root, file), "utf8")), file);
  const pins = new Map<string, Pin>();
  for (const [key, raw] of Object.entries(object(data.packages, `${file} packages`))) {
    const entry = object(raw, `${file} entry ${key}`);
    if (entry.link === true) continue;
    const name = typeof entry.name === "string" ? entry.name : key.split("/node_modules/").at(-1)!.replace(/^node_modules\//, "");
    const version = typeof entry.version === "string" ? entry.version : "";
    pins.set(key, { key, name, version, declarations: npmRequirements(entry, !key || !key.includes("node_modules/")) });
  }
  return { pins, manifest: posix.join(posix.dirname(file), "package.json"), file,
    resolve: (parent, name) => npmTarget(parent.key, name, pins), active: () => true };
}

function pipMarker(marker: string, extras: ReadonlySet<string>, environment: Record<string, string>): boolean {
  // Optional extras are activated by declarations in the lock. The Semgrep lock records its runtime in its header.
  const terms = marker.replace(/[()]/g, "").split(/\s+(and|or)\s+/);
  if (/[()]/.test(marker) && terms.includes("or") && terms.includes("and")) throw new Error(`unparseable PyPI marker: ${marker}`);
  let alternatives = false;
  let conjunction = true;
  for (let i = 0; i < terms.length; i += 2) {
    const match = terms[i].match(/^(\w+)\s*(==|!=|>=|<=|>|<)\s*(['"])(.*?)\3$/);
    if (!match) throw new Error(`unparseable PyPI marker: ${marker}`);
    const [, name, op, , bound] = match;
    const value = environment[name];
    const applies = name === "extra"
      ? op === "==" ? extras.has(pipName(bound)) : op === "!=" && !extras.has(pipName(bound))
      : value === undefined ? undefined
        : comparator(op, name.startsWith("python_") ? compare(versionOf("pip", value), versionOf("pip", bound)) : value.localeCompare(bound));
    if (applies === undefined && conjunction) throw new Error(`unresolved PyPI marker: ${marker}`);
    conjunction &&= Boolean(applies);
    if (terms[i + 1] === "or" || i + 1 === terms.length) {
      alternatives ||= conjunction;
      conjunction = true;
    }
  }
  return alternatives;
}

async function readPipLock(root: string, file: string, registry: Registry): Promise<Lock> {
  const text = await readFile(join(root, file), "utf8");
  const pins = new Map<string, Pin>();
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([\w.-]+)==([^\s]+)(?:\s+--hash=sha256:([0-9a-f]{64}))?(?:\s+#.*)?$/);
    if (!match) throw new Error(`unresolvable pip pin at ${file}:${index + 1}`);
    const [, label, version, hash] = match;
    const name = pipName(label);
    if (pins.has(name)) throw new Error(`ambiguous pip pin for ${name}`);
    pins.set(name, { key: name, name, version, hash, line: index + 1, declarations: [] });
  }
  const runtime = text.match(/^# .*CPython (\d+\.\d+\.\d+), Ubuntu [\d.]+, Linux x86_64\./m);
  const environment: Record<string, string> = runtime ? { python_full_version: runtime[1], python_version: runtime[1].split(".").slice(0, 2).join("."),
    sys_platform: "linux", os_name: "posix", platform_system: "Linux", platform_machine: "x86_64",
    implementation_name: "cpython", platform_python_implementation: "CPython" } : {};
  const extras = new Map<string, Set<string>>();
  const active = (parent: Pin, declaration: Requirement): boolean => !declaration.marker ||
    pipMarker(declaration.marker, extras.get(parent.name) ?? new Set(), environment);
  async function loadDeclarations(): Promise<void> {
    for (const pin of pins.values()) pin.declarations = await registry.pipMetadata(pin.name, pin.version);
    let addedExtras: boolean;
    do {
      addedExtras = false;
      for (const parent of pins.values()) {
        for (const declaration of parent.declarations) {
          const requested = declaration.extras;
          if (requested === undefined || requested.length === 0 || !pins.has(declaration.name) || !active(parent, declaration)) continue;
          const enabled = extras.get(declaration.name) ?? new Set<string>();
          for (const extra of requested) {
            if (!enabled.has(extra)) addedExtras = true;
            enabled.add(extra);
          }
          extras.set(declaration.name, enabled);
        }
      }
    } while (addedExtras);
  }
  let declarations: Promise<void> | undefined;
  return { pins, resolve: (_parent, name) => pins.get(name), active, manifest: file, file,
    loadDeclarations: () => declarations ??= loadDeclarations() };
}

interface Edge { parent: Pin; range: string }

function incoming(lock: Lock, child: Pin): Edge[] {
  return [...lock.pins.values()].flatMap((parent) => parent.declarations.flatMap((declaration) =>
    declaration.name === child.name && lock.resolve(parent, declaration.name) === child && lock.active(parent, declaration)
      ? [{ parent, range: declaration.range }] : []));
}

function isManifest(pin: Pin): boolean {
  return pin.key === "" || pin.key !== pin.name && !pin.key.includes("node_modules/");
}

function blockerChain(lock: Lock, direct: Edge[]): Pin[] {
  const ordered = new Set<Pin>();
  const trail = new Set<Pin>();
  const tops = new Set<Pin>();
  function visit(pin: Pin): void {
    if (trail.has(pin)) throw new Error(`cyclic blocker chain at ${pin.name}`);
    if (ordered.has(pin)) return;
    trail.add(pin);
    const parents = incoming(lock, pin).filter(({ parent }) => !isManifest(parent));
    if (!parents.length) tops.add(pin);
    for (const { parent } of parents) visit(parent);
    trail.delete(pin);
    ordered.add(pin);
  }
  for (const { parent } of direct) visit(parent);
  if (tops.size !== 1) throw new Error(`multiple upstream blockers: ${[...tops].map(({ name }) => name).sort().join(", ")}`);
  return [...ordered];
}

type Selected = Map<Pin, { version: string; declarations: Requirement[] }>;

function candidateRanges(lock: Lock, target: Pin, selected: Selected): Edge[] {
  return [...lock.pins.values()].flatMap((parent) => (selected.get(parent)?.declarations ?? parent.declarations)
    .flatMap((declaration) => declaration.name === target.name && lock.resolve(parent, target.name) === target &&
      lock.active(parent, declaration) ? [{ parent, range: declaration.range }] : []));
}

async function releaseDeclarations(registry: Registry, ecosystem: Ecosystem, pin: Pin, release: Release): Promise<Requirement[]> {
  return ecosystem === "npm" ? release.requirements! : registry.pipMetadata(pin.name, release.version);
}

function allAdmit(ecosystem: Ecosystem, edges: Edge[], version: string): boolean {
  return edges.map(({ range }) => admits(ecosystem, range, version)).every(Boolean);
}

async function solveChain(registry: Registry, ecosystem: Ecosystem, lock: Lock, chain: Pin[], target: Pin,
  patched: string, selected: Selected, index = 1): Promise<boolean> {
  if (index === chain.length) return allAdmit(ecosystem, candidateRanges(lock, target, selected), patched);
  const pin = chain[index];
  const constraints = candidateRanges(lock, pin, selected);
  // Only already chosen ancestors and unchanged parents constrain this pin. A peer cycle is unresolved upstream.
  if (allAdmit(ecosystem, constraints, pin.version) &&
      await solveChain(registry, ecosystem, lock, chain, target, patched, selected, index + 1)) return true;
  for (const release of await registry.releases(ecosystem, pin)) {
    if (compare(versionOf(ecosystem, release.version), versionOf(ecosystem, pin.version)) <= 0) continue;
    if (!allAdmit(ecosystem, constraints, release.version)) continue;
    selected.set(pin, { version: release.version, declarations: await releaseDeclarations(registry, ecosystem, pin, release) });
    if (await solveChain(registry, ecosystem, lock, chain, target, patched, selected, index + 1)) return true;
    selected.delete(pin);
  }
  return false;
}

function departureRanges(lock: Lock, blocker: Pin, next: Pin[], declarations: Requirement[]): string {
  return declarations.flatMap((declaration) => next.some((pin) => lock.resolve(blocker, declaration.name) === pin) &&
    lock.active(blocker, declaration) ? [`${declaration.name} ${declaration.range || "*"}`] : []).join(", ") || "(dependency removed)";
}

interface Finding {
  alert: DependabotAlert;
  ecosystem: Ecosystem;
  lock: Lock;
  installed: Pin;
  blocker: Pin;
  lockedRange: string;
  newest: Release;
  latestRange: string;
  move?: { release: Release; range: string; selected: Selected };
}

async function inspect(alert: DependabotAlert, ecosystem: Ecosystem, lock: Lock, registry: Registry): Promise<Finding | undefined> {
  const { vulnerableRange, firstPatchedVersion: patched } = alert;
  if (!alert.package || !vulnerableRange || !patched) throw new Error("alert is missing package, vulnerable range or first patched version");
  const name = ecosystem === "pip" ? pipName(alert.package) : alert.package;
  const candidates = [...lock.pins.values()].filter((pin) => !isManifest(pin) && pin.name === name);
  if (!candidates.length) throw new Error(`no locked instance of ${name} in ${lock.file}`);
  const targets = candidates.filter((pin) => admits(ecosystem, vulnerableRange, pin.version));
  if (!targets.length) return undefined; // The checkout's lock already moved off the vulnerable instance.
  if (targets.length !== 1) throw new Error(`ambiguous vulnerable instances of ${name} in ${lock.file}`);
  const [installed] = targets;
  await lock.loadDeclarations?.();
  const direct = incoming(lock, installed);
  if (!direct.length) throw new Error(`no locked dependent resolves to ${installed.key}`);
  if (direct.every(({ parent }) => isManifest(parent))) return undefined;
  const blocked = direct.filter(({ range }) => !admits(ecosystem, range, patched));
  if (!blocked.length) return undefined;
  if (blocked.some(({ parent }) => isManifest(parent))) throw new Error(`a repository range also excludes ${name} ${patched}`);
  const chain = blockerChain(lock, blocked);
  const [blocker] = chain;
  const next = [...chain.slice(1), installed];
  const lockedRange = departureRanges(lock, blocker, next, blocker.declarations);
  const releases = await registry.releases(ecosystem, blocker);
  const newest = releases.at(-1) ?? { version: publicVersion(blocker.version), requirements: blocker.declarations };
  const latestRange = departureRanges(lock, blocker, next, await releaseDeclarations(registry, ecosystem, blocker, newest));
  const finding = { alert, ecosystem, lock, installed, blocker, lockedRange, newest, latestRange };
  for (const release of releases) {
    if (compare(versionOf(ecosystem, release.version), versionOf(ecosystem, blocker.version)) <= 0) continue;
    const declarations = await releaseDeclarations(registry, ecosystem, blocker, release);
    const selected: Selected = new Map([[blocker, { version: release.version, declarations }]]);
    if (await solveChain(registry, ecosystem, lock, chain, installed, patched, selected)) {
      return { ...finding, move: { release, range: departureRanges(lock, blocker, next, declarations), selected } };
    }
  }
  return finding;
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 350);
}

function digest(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function pipReferences(root: string, pins: readonly Pin[], lockFile: string): Promise<string[]> {
  const fileRefs = new Set<string>();
  const hashes = new Set(pins.flatMap(({ hash }) => hash ? [hash] : []));
  const semgrep = pins.find(({ name }) => name === "semgrep");
  const semgrepArtifact = semgrep && `semgrep-${publicVersion(semgrep.version)}`;
  const directories = [".github/semgrep", ".github/workflows", "test"];
  const inputs: string[] = [];
  for (const directory of directories) {
    let files;
    try {
      files = await readdir(join(root, directory), { recursive: true, withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const entry of files) {
      if (!entry.isFile() || !/\.(?:py|txt|ya?ml|json|[cm]?[jt]s)$/.test(entry.name)) continue;
      const file = relative(root, join(entry.parentPath, entry.name));
      if (file === lockFile) continue;
      inputs.push(file);
      if (file === ".github/semgrep/runtime-compatibility-audit.py") hashes.add(digest(await readFile(join(root, file))));
      if (semgrepArtifact && /^\.github\/semgrep\/source-build-policy(?:-.*)?\.json$/.test(file)) {
        const bytes = await readFile(join(root, file));
        if (file.endsWith("/source-build-policy.json") || bytes.includes(semgrepArtifact)) {
          hashes.add(digest(bytes));
          fileRefs.add(`${file}:1`);
        }
      }
    }
  }
  const expectedHashes = [...hashes];
  for (const file of inputs) {
    const text = await readFile(join(root, file), "utf8");
    for (const [index, line] of text.split("\n").entries()) {
      if (expectedHashes.some((hash) => line.includes(hash)) ||
          semgrepArtifact && line.replaceAll("\\.", ".").includes(semgrepArtifact)) {
        fileRefs.add(`${file}:${index + 1}`);
      }
    }
  }
  return [...fileRefs].sort();
}

async function renderProposal(root: string, findings: Finding[]): Promise<string> {
  const { ecosystem, blocker, lock, move } = findings[0];
  const release = move!.release.version;
  const lines = [
    `Bump ${blocker.name} from ${blocker.version} to ${release} for ${findings.map(({ alert }) => `Dependabot #${alert.number}`).join(", ")}.`,
    ...findings.map(({ alert, installed, lockedRange, move }) =>
      `Dependabot #${alert.number} (${alert.ghsa ?? "GHSA unavailable"}): ${installed.name} ${installed.version}, first patched ${alert.firstPatchedVersion}. ` +
      `Locked blocker ${blocker.name}@${blocker.version} declares ${lockedRange}. Lowest admitting release ${release} declares ${move!.range}.`),
  ];
  if (ecosystem === "npm") {
    const manifest = await readFile(join(root, lock.manifest), "utf8");
    const line = manifest.split("\n").findIndex((text) => text.includes(JSON.stringify(blocker.name))) + 1;
    if (!line) throw new Error(`cannot find ${blocker.name} in ${lock.manifest}`);
    lines.push(`Bump ${blocker.name} in ${lock.manifest}:${line} and regenerate ${lock.file}.`);
    if (versionOf("npm", blocker.version).parts[0] !== versionOf("npm", release).parts[0]) {
      lines.push(`Qualify the major upgrade ${blocker.version} → ${release}.`);
    }
    return lines.join("\n");
  }

  const family = new Map<Pin, Set<string>>();
  const include = (pin: Pin, change: string): void => {
    const changes = family.get(pin) ?? new Set();
    changes.add(change);
    family.set(pin, changes);
  };
  for (const finding of findings) {
    include(finding.installed, `first patched ${finding.alert.firstPatchedVersion}`);
    for (const [pin, selected] of finding.move!.selected) {
      include(pin, `use ${selected.version}`);
      for (const declaration of selected.declarations) {
        const member = lock.resolve(pin, declaration.name);
        if (member && lock.active(pin, declaration) && !admits("pip", declaration.range, member.version)) {
          include(member, `${pin.name}@${selected.version} requires ${declaration.range}`);
        }
      }
    }
  }
  lines.push("Update the pinned family together. Recompute each member's sha256 from its reviewed artifact.");
  for (const [pin, changes] of [...family].sort(([a], [b]) => a.line! - b.line!)) {
    lines.push(`- ${lock.file}:${pin.line} ${pin.name}==${pin.version}: ${[...changes].join(", ")}`);
  }
  const references = await pipReferences(root, [...family.keys()], lock.file);
  lines.push("Update the version, artifact hash and auditor digest references at these locations:",
    ...references.map((file) => `- ${file}`));
  if (lock.file.startsWith(".github/semgrep/")) {
    lines.push("Operator build because this task edits .github/workflows/semgrep-runtime-compatibility.yml.",
      "Supersedes W1-T12492's refusal for the moved members only.");
  }
  return lines.join("\n");
}

type BlockStep = "dependabot_blocked.unblocked" | "dependabot_blocked.still_blocked" | "dependabot_blocked.unresolved";
interface BlockRow extends Record<string, unknown> {
  step: BlockStep;
  alert: number | null;
  reason: string;
}

interface CheckOptions {
  alerts: DependabotAlertsRead;
  root: string;
  owner: string;
  repo: string;
  statePath: string;
  ledgerPath: string;
  runId: string;
  registry?: RegistryReader;
  capture?: (options: CaptureFeedbackOptions) => unknown | Promise<unknown>;
  now: Date;
}

interface SavedOutcome { step: BlockStep; reason: string; fingerprint?: string; blocker?: string; newest?: string; feedbackId?: string }
interface SavedState {
  outcomes: Record<string, SavedOutcome>;
  pip: PipCache;
}

async function readState(path: string): Promise<SavedState> {
  try {
    const raw = object(JSON.parse(await readFile(path, "utf8")), "Dependabot blocker state");
    return { outcomes: object(raw.outcomes, "saved outcomes") as SavedState["outcomes"],
      pip: object(raw.pip, "saved PyPI metadata") as PipCache };
  } catch (error) {
    // With no usable checkpoint, observe each alert again. Feedback has its own durable idempotence.
    return { outcomes: {}, pip: {} };
  }
}

function unresolved(alert: DependabotAlert | null, reason: string): BlockRow {
  return { step: "dependabot_blocked.unresolved", alert: alert?.number ?? null, ghsa: alert?.ghsa, package: alert?.package, reason };
}

function findingRow(finding: Finding, feedbackId?: string): BlockRow {
  const { alert, installed, blocker, newest, latestRange, lockedRange, move } = finding;
  return {
    step: move ? "dependabot_blocked.unblocked" : "dependabot_blocked.still_blocked",
    alert: alert.number, ghsa: alert.ghsa, package: installed.name, installed_version: installed.version,
    first_patched_version: alert.firstPatchedVersion, manifest: finding.lock.manifest,
    blocker: blocker.name, locked_version: blocker.version, locked_range: lockedRange,
    newest_release: newest.version, newest_release_published_at: newest.publishedAt ?? null, newest_range: latestRange,
    ...(move && { release: move.release.version, range: move.range, feedback_id: feedbackId }),
    reason: move ? `${blocker.name}@${move.release.version} admits ${installed.name} ${alert.firstPatchedVersion} through its dependency ranges`
      : `${blocker.name}@${newest.version} (${latestRange}) has no compatible dependency chain to ${installed.name} ${alert.firstPatchedVersion}`,
  };
}

export function recordDependabotBlockFailure(options: Pick<CheckOptions, "ledgerPath" | "runId" | "now" | "owner" | "repo">, error: unknown): BlockRow {
  const row = unresolved(null, `Dependabot blocker check failed: ${errorMessage(error)}`);
  try {
    appendRow(options, row);
  } catch (ledgerError) {
    console.error(`[dependabot] ${row.reason}; ledger append failed: ${errorMessage(ledgerError)}`);
  }
  return row;
}

function appendRow(options: Pick<CheckOptions, "ledgerPath" | "runId" | "now" | "owner" | "repo">, row: BlockRow): void {
  if (!appendLedgerWhole(options.ledgerPath, {
    run_id: options.runId, task_id: "INTAKE", lane: "intake", rung: "codeqlQuality", repo: `${options.owner}/${options.repo}`, ...row,
  }, { clock: fixedClock(options.now.getTime()) })) throw new Error("Dependabot blocker ledger row was not written whole");
}

/** Recheck only from the daily intake; the state path is owned by the daemon's config root. */
export async function checkBlockedDependabotAlerts(options: CheckOptions): Promise<CheckResult> {
  let lock;
  try {
    lock = acquireInflightLock(join(dirname(options.statePath), "intake-locks"), basename(options.statePath), { run_id: options.runId });
  } catch (error) {
    if (error instanceof InflightLockError) return { rows: [], feedbackCreated: 0 };
    throw error;
  }
  try {
    return await checkAlerts(options);
  } finally {
    lock.release();
  }
}

interface CheckResult { rows: BlockRow[]; feedbackCreated: number }

async function checkAlerts(options: CheckOptions): Promise<CheckResult> {
  const state = await readState(options.statePath);
  const before = JSON.stringify(state);
  const registry = registryReads(options.registry ?? readRegistry, state.pip);
  const rows: BlockRow[] = [];
  let feedbackCreated = 0;
  const record = (row: BlockRow, alert?: DependabotAlert): void => {
    const key = String(row.alert ?? "list");
    const previous = state.outcomes[key];
    const outcome: SavedOutcome = { step: row.step, reason: row.reason };
    if (alert && row.step !== "dependabot_blocked.unresolved") {
      outcome.fingerprint = JSON.stringify([alert.state, alert.updatedAt, alert.vulnerableRange, alert.firstPatchedVersion]);
      outcome.blocker = JSON.stringify([row.blocker, row.locked_version, row.locked_range]);
      outcome.newest = String(row.newest_release);
      if (typeof row.feedback_id === "string") outcome.feedbackId = row.feedback_id;
    }
    if (JSON.stringify(previous) === JSON.stringify(outcome)) return;
    appendRow(options, row);
    state.outcomes[key] = outcome;
    rows.push(row);
  };

  try {
    if (!options.alerts.ok) {
      record(unresolved(null, `alerts unreadable (${options.alerts.failureReason}): ${errorMessage(options.alerts.error)}`));
      return { rows, feedbackCreated };
    }
    delete state.outcomes.list;
    const locks = new Map<string, Promise<Lock>>();
    const groups = new Map<string, Finding[]>();
    const present = new Set(options.alerts.alerts.map(({ number }) => String(number)));
    for (const key of Object.keys(state.outcomes)) {
      if (!present.has(key)) delete state.outcomes[key];
    }
    for (const alert of options.alerts.alerts) {
      if (alert.state !== "open") {
        if (state.outcomes[alert.number]) record(unresolved(alert, `alert state changed to ${alert.state}`));
        continue;
      }
      let finding: Finding | undefined;
      try {
        const ecosystem = alert.ecosystem;
        if (ecosystem !== "npm" && ecosystem !== "pip") throw new Error(`unsupported ecosystem: ${ecosystem ?? "missing"}`);
        const manifest = relativeManifest(alert.manifestPath ?? "");
        const key = `${ecosystem}:${manifest}`;
        let lock = locks.get(key);
        if (!lock) {
          lock = ecosystem === "npm" ? readNpmLock(options.root, manifest) : readPipLock(options.root, manifest, registry);
          locks.set(key, lock);
        }
        finding = await inspect(alert, ecosystem, await lock, registry);
      } catch (error) {
        const reason = errorMessage(error);
        record(unresolved(alert, reason));
        continue;
      }
      if (!finding) {
        delete state.outcomes[alert.number];
      } else if (!finding.move) {
        record(findingRow(finding), alert);
      } else {
        const key = JSON.stringify([finding.lock.file, finding.blocker.key, finding.move.release.version]);
        const group = groups.get(key) ?? [];
        group.push(finding);
        groups.set(key, group);
      }
    }

    const landingRoot = dirname(dirname(options.statePath));
    for (const [move, group] of groups) {
      const findings = group.sort((a, b) => a.alert.number - b.alert.number);
      const numbers = findings.map(({ alert }) => alert.number);
      const id = `fb-dependabot-block-${digest(JSON.stringify([options.owner, options.repo, numbers, move])).slice(0, 24)}`;
      try {
        const alreadyRecorded = findings.every(({ alert }) => state.outcomes[alert.number]?.feedbackId === id);
        if (!alreadyRecorded && !feedbackCaptured(options.root, id, landingRoot)) {
          const raw = await renderProposal(options.root, findings);
          const proposal = { id, raw, origin: `alert#dependabot-${numbers[0]}` as const };
          if (options.capture) {
            await options.capture(proposal);
            feedbackCreated++;
          } else {
            const staged = await stageFeedbackCaptureAsync(options.root, landingRoot, { ...proposal, upstream: {
              // A downstream home pointer must leave publication to the local feedback landing sweep.
              gh: () => { throw new Error("upstream GitHub publication is outside Dependabot intake"); },
            } });
            if (staged.queued) feedbackCreated++;
          }
        }
      } catch (error) {
        const reason = `feedback staging failed: ${errorMessage(error)}`;
        for (const { alert } of findings) record(unresolved(alert, reason));
        continue;
      }
      for (const finding of findings) {
        record(findingRow(finding, id), finding.alert);
      }
    }
    return { rows, feedbackCreated };
  } finally {
    const after = JSON.stringify(state);
    if (after !== before) await writeAtomicAsync(options.statePath, `${after}\n`);
  }
}
