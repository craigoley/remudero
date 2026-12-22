/**
 * W1-T17880: which declarations of `src/` a set of entry points can reach, read from the source with SWC. It follows value
 * imports, re-exports and literal dynamic imports, one top-level declaration at a time. A module-level import closure is
 * too wide to answer this: run-task.ts imports nearly every module. Types are erased, so they reach nothing.
 */
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parseSync } from "@swc/core";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Node = Record<string, unknown> & { type?: string };
interface Unit { file: string; names: string[]; refs: Set<string>; dynamic: string[] }
interface ModuleUnits { units: Unit[]; byName: Map<string, Unit[]>; imports: Map<string, [file: string, name: string]>; stars: string[] }

/** TypeScript nodes that still hold run-time expressions. Every other `Ts*` node is erased. */
const RUNTIME_TS_NODES = new Set(["TsAsExpression", "TsNonNullExpression", "TsSatisfiesExpression", "TsConstAssertion",
  "TsTypeAssertion", "TsInstantiation", "TsEnumDeclaration", "TsEnumMember", "TsParameterProperty", "TsExportAssignment"]);

const readRepoFile = (file: string): string => readFileSync(join(REPO_ROOT, file), "utf8");

function sourceOf(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".") || specifier.endsWith(".json")) return undefined;
  return posix.join(posix.dirname(file), specifier).replace(/\.js$/, ".ts");
}

function readUnit(file: string, statement: Node): Unit {
  const unit: Unit = { file, names: [], refs: new Set(), dynamic: [] };
  const bind = (pattern: Node | null | undefined): void => {
    if (!pattern) return;
    if (pattern.type === "Identifier") unit.names.push(pattern.value as string);
    for (const part of [...(pattern.properties as Node[] ?? []), ...(pattern.elements as Node[] ?? [])]) {
      bind((part?.value as Node | undefined)?.type ? part.value as Node : part?.key as Node ?? part);
    }
  };
  if (statement.type === "VariableDeclaration") for (const one of statement.declarations as Node[]) bind(one.id as Node);
  else bind((statement.identifier ?? statement.id) as Node | undefined);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value === null || typeof value !== "object") return;
    const node = value as Node;
    if (node.type?.startsWith("Ts") && !RUNTIME_TS_NODES.has(node.type)) return;
    if (node.type === "Identifier") unit.refs.add(node.value as string);
    if (node.type === "CallExpression" && (node.callee as Node).type === "Import") {
      const target = (node.arguments as Array<{ expression: Node }>)[0]?.expression;
      const source = target?.type === "StringLiteral" ? sourceOf(file, target.value as string) : undefined;
      if (source !== undefined) unit.dynamic.push(source);
    }
    for (const [key, child] of Object.entries(node)) {
      const named = (child as Node | null)?.type === "Identifier" &&
        ((node.type === "MemberExpression" && key === "property") || (node.type === "KeyValueProperty" && key === "key"));
      if (!named) visit(child);
    }
  };
  visit(statement);
  return unit;
}

function readModule(file: string, text: string): ModuleUnits {
  const found: ModuleUnits = { units: [], byName: new Map(), imports: new Map(), stars: [] };
  const body = parseSync(text, { syntax: "typescript", target: "esnext" }).body as unknown as Node[];
  for (const item of body) {
    const from = item.source ? sourceOf(file, (item.source as Node).value as string) : undefined;
    if (item.type === "ImportDeclaration" || (item.source && item.type?.startsWith("Export"))) {
      if (from === undefined || item.typeOnly === true) continue;
      if (item.type === "ExportAllDeclaration") found.stars.push(from);
      for (const one of (item.specifiers ?? []) as Node[]) {
        if (one.isTypeOnly === true) continue;
        const local = ((one.exported ?? one.local ?? one.orig ?? one.name) as Node).value as string;
        const name = one.type === "ImportNamespaceSpecifier" || one.type === "ExportNamespaceSpecifier" ? "*"
          : one.type === "ImportDefaultSpecifier" ? "default" : ((one.orig ?? one.imported ?? one.local) as Node).value as string;
        found.imports.set(local, [from, name]);
      }
      continue;
    }
    const statement = (item.type === "ExportDeclaration" ? item.declaration : item) as Node;
    if (statement.type === "TsInterfaceDeclaration" || statement.type === "TsTypeAliasDeclaration") continue;
    const unit = readUnit(file, statement);
    found.units.push(unit);
    for (const name of unit.names) found.byName.set(name, [...(found.byName.get(name) ?? []), unit]);
  }
  return found;
}

/** Every reached declaration as `file#name`. A name its module does not declare is reported as reached there too, so a
 *  reader gap shows up as reach and never hides it. */
export function reachedUnits(roots: ReadonlyArray<readonly [file: string, name: string]>,
  read: (file: string) => string = readRepoFile): Set<string> {
  const modules = new Map<string, ModuleUnits>();
  const load = (file: string): ModuleUnits => {
    const known = modules.get(file) ?? readModule(file, read(file));
    modules.set(file, known);
    return known;
  };
  const seen = new Set<Unit>();
  const queue: Unit[] = [];
  const missing = new Set<string>();
  const put = (unit: Unit): void => { if (!seen.has(unit)) { seen.add(unit); queue.push(unit); } };
  const resolve = (file: string, name: string, trail: ReadonlySet<string> = new Set()): boolean => {
    const at = `${file}#${name}`;
    if (trail.has(at)) return false;
    const module = load(file);
    const next = new Set([...trail, at]);
    if (name === "*") {
      module.units.forEach(put);
      module.stars.forEach((star) => resolve(star, "*", next));
      return true;
    }
    const units = module.byName.get(name);
    if (units) { units.forEach(put); return true; }
    const imported = module.imports.get(name);
    if (imported) return follow(...imported, next);
    return module.stars.some((star) => resolve(star, name, next));
  };
  const follow = (file: string, name: string, trail?: ReadonlySet<string>): boolean => {
    if (!resolve(file, name, trail)) missing.add(`${file}#${name}`);
    return true;
  };
  for (const [file, name] of roots) follow(file, name);
  for (let unit = queue.pop(); unit !== undefined; unit = queue.pop()) {
    const module = load(unit.file);
    for (const name of unit.refs) {
      module.byName.get(name)?.forEach(put);
      const imported = module.byName.has(name) ? undefined : module.imports.get(name);
      if (imported) follow(...imported);
    }
    for (const file of unit.dynamic) follow(file, "*");
  }
  return new Set([...missing, ...[...seen].map((unit) => `${unit.file}#${unit.names[0] ?? "(statement)"}`)]);
}
