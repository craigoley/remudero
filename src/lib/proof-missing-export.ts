import { observeProofFileInside, type ProofFileObservation } from "./proof-file-read.js";
import { dirname, isAbsolute, join, relative } from "node:path";
import { realpathSync } from "node:fs";

/** One ESM link failure a base-side proof run printed: `importer` names `name` from `specifier`, which lacks it. */
export interface MissingExportGap {
  importer: string;
  specifier: string;
  name: string;
}

/** The ESM missing-export failures in a proof run's output, or `undefined` when the output carries none, or carries
 *  ANY other load error alongside them — only a run that failed for this one reason is a candidate. */
export function missingExportGaps(output: string): MissingExportGap[] | undefined {
  const missingExportRe = /The requested module '([^']+)' does not provide an export named '([^']+)'/;
  const errorHeadlineRe = /^#?\s*([A-Za-z]*Error)(?:\s*\[[A-Z_]+\])?:\s/;
  const importerLineRe = /^#?\s*(\/\S+?):\d+\s*$/;
  if (/Cannot find (?:package|module)|ERR_MODULE_NOT_FOUND/i.test(output)) return undefined;
  const gaps: MissingExportGap[] = [];
  let importer: string | undefined;
  for (const line of output.split("\n")) {
    const at = importerLineRe.exec(line);
    if (at) importer = at[1];
    if (!errorHeadlineRe.test(line)) continue;
    const m = missingExportRe.exec(line);
    if (!m || importer === undefined) return undefined;
    // Node's TAP reporter escapes a leading hash; do not reinterpret other escapes.
    gaps.push({ importer, specifier: m[1]!.replace(/^\\#/, "#"), name: m[2]! });
  }
  return gaps.length > 0 ? gaps : undefined;
}

/** The modules a proof run's output says node could not find, each with its importer, or `undefined` when the output
 *  carries none, or carries ANY other error alongside them. A missing package names no path and never matches. */
function missingModules(output: string): { importer: string; module: string }[] | undefined {
  const found: { importer: string; module: string }[] = [];
  for (const line of output.split("\n")) {
    if (!/^#?\s*[A-Za-z]*Error(?:\s*\[[A-Z_]+\])?:\s/.test(line)) continue;
    const m = /Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '(\/[^']+)' imported from (\/\S+)\s*$/.exec(line);
    if (!m) return undefined;
    found.push({ module: m[1]!, importer: m[2]! });
  }
  return found.length > 0 ? found : undefined;
}

/** Whether no spelling of `repoPath` exists under `root`. An unreadable or escaped path is unknown, never absent. */
async function moduleAbsent(root: string, repoPath: string): Promise<boolean> {
  for (const candidate of sourceCandidates(repoPath)) {
    if ((await readConfinedFile(root, candidate)).state !== "absent") return false;
  }
  return true;
}

/** W1-T18404: the note for a base run whose every load error is a module this diff ADDS: absent at the base, present at
 *  the head, and both it and its importer inside the base checkout. Anything else stays unproven. */
async function baseLacksPrAddedModules(output: string, canonicalBase: string, baseCwd: string, headCwd: string): Promise<string | undefined> {
  const missing = missingModules(output);
  if (missing === undefined) return undefined;
  const named = new Set<string>();
  for (const { importer, module } of missing) {
    const [importerRel, moduleRel] = [relative(canonicalBase, importer), relative(canonicalBase, module)];
    if ([importerRel, moduleRel].some(path => path.startsWith("..") || isAbsolute(path) || path.split("/").includes("node_modules"))) return undefined;
    if (!await moduleAbsent(baseCwd, moduleRel)) return undefined;
    const head = await readModule(headCwd, moduleRel);
    if (head === undefined) return undefined;
    named.add(head.path);
  }
  return `base lacks module(s) ${[...named].join(", ")} that the PR adds — the test cannot link there, a genuine miss`;
}

function sourceCandidates(path: string): string[] {
  if (path.endsWith(".js")) return [path.slice(0, -3) + ".ts", path.slice(0, -3) + ".tsx", path];
  if (path.endsWith(".mjs")) return [path.slice(0, -4) + ".mts", path];
  return [path];
}

async function readConfinedFile(root: string, repoPath: string, maxBytes?: number): Promise<ProofFileObservation> {
  const observed = await observeProofFileInside(root, repoPath);
  return observed.state === "read" && maxBytes !== undefined && Buffer.byteLength(observed.text) > maxBytes
    ? { state: "unavailable", reason: "package metadata exceeds its read bound" } : observed;
}

async function readModule(root: string, repoPath: string): Promise<{ path: string; text: string } | undefined> {
  for (const candidate of sourceCandidates(repoPath)) {
    const observed = await readConfinedFile(root, candidate);
    if (observed.state === "absent") continue;
    return observed.state === "read" ? { path: candidate, text: observed.text } : undefined;
  }
  return undefined;
}

/** Only one unconditional, local mapping in the nearest package scope is attestable here.
 * Conditional/ambiguous/changed maps remain UNKNOWN rather than guessing Node's resolution. */
async function subpathModule(root: string, importerRel: string, specifier: string): Promise<{ path: string; binding: string } | undefined> {
  if (!specifier.startsWith("#") || /[\\%?\0]/.test(specifier) || specifier.split("/").includes("..")) return undefined;
  for (let scope = dirname(importerRel);; scope = dirname(scope)) {
    const observed = await readConfinedFile(root, join(scope, "package.json"), 65536);
    if (observed.state === "unavailable") return undefined;
    if (observed.state === "read") {
      const packageText = observed.text;
      const imports: unknown = JSON.parse(packageText).imports;
      if (typeof imports !== "object" || imports === null || Array.isArray(imports)) return undefined;
      const matches = Object.entries(imports).flatMap<{ key: string; target: unknown; middle: string | undefined }>(([key, target]) => {
        const pieces = key.split("*");
        if (pieces.length === 1) return key === specifier ? [{ key, target, middle: undefined }] : [];
        if (pieces.length !== 2 || !specifier.startsWith(pieces[0]!) || !specifier.endsWith(pieces[1]!) ||
            specifier.length < pieces[0]!.length + pieces[1]!.length) return [];
        return [{ key, target, middle: specifier.slice(pieces[0]!.length, specifier.length - pieces[1]!.length) }];
      });
      if (matches.length !== 1) return undefined;
      const { key, target, middle } = matches[0]!;
      if (typeof target !== "string" || !target.startsWith("./") || /[\\%?#\0]/.test(target) ||
          target.split("/").includes("..") || target.split("*").length > (middle === undefined ? 1 : 2)) return undefined;
      const mapped = middle === undefined ? target : target.replaceAll("*", middle);
      if (mapped.includes("*")) return undefined;
      const path = join(scope, mapped);
      if (path.startsWith("..") || isAbsolute(path)) return undefined;
      return { path, binding: JSON.stringify([scope, key, target]) };
    }
    if (scope === ".") return undefined;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function declaresExport(text: string, name: string): boolean {
  const n = escapeRegExp(name);
  const declared = new RegExp(
    `export\\s+(?:declare\\s+)?(?:default\\s+)?(?:async\\s+)?(?:abstract\\s+)?` +
      `(?:function\\*?|const|let|var|class|enum|interface|type)\\s+${n}\\b`,
  );
  const listed = new RegExp(`export\\s*(?:type\\s*)?\\{[^}]*\\b${n}\\b[^}]*\\}`);
  return declared.test(text) || listed.test(text);
}

/** The reason a base-side proof run that could not LOAD is nonetheless a genuine miss, or `undefined`. True only when
 *  every failure is a module the diff adds ({@link baseLacksPrAddedModules}) or a missing named export whose module exists at the base WITHOUT that export (and with no
 *  `export *` that could supply it) and exports it at the head: the base simply lacks code this diff adds. Anything
 *  unproven — a missing package, an escaped path, unreadable module, wildcard re-export, or anything other than an unchanged
 *  unconditional local subpath binding in the nearest package scope — stays undefined, so
 *  the caller keeps its fail-closed base_unknown. */
export async function baseLacksPrAddedExports(output: string, baseCwd: string, headCwd: string): Promise<string | undefined> {
  try {
  // Node prints canonical importer paths even when the trusted checkout root is an alias.
  const canonicalBase = realpathSync(baseCwd);
  const gaps = missingExportGaps(output);
  if (gaps === undefined) return await baseLacksPrAddedModules(output, canonicalBase, baseCwd, headCwd);
  const named: string[] = [];
  for (const gap of gaps) {
    if (!isAbsolute(gap.importer)) return undefined;
    const importerRel = relative(canonicalBase, gap.importer);
    if (importerRel.startsWith("..") || isAbsolute(importerRel)) return undefined;
    const baseMapping = gap.specifier.startsWith("#") ? await subpathModule(baseCwd, importerRel, gap.specifier) : undefined;
    const headMapping = gap.specifier.startsWith("#") ? await subpathModule(headCwd, importerRel, gap.specifier) : undefined;
    if (gap.specifier.startsWith("#") && (baseMapping === undefined || headMapping === undefined ||
        baseMapping.binding !== headMapping.binding || baseMapping.path !== headMapping.path)) return undefined;
    if (!gap.specifier.startsWith(".") && baseMapping === undefined) return undefined;
    const moduleRel = baseMapping?.path ?? join(dirname(importerRel), gap.specifier);
    if (moduleRel.startsWith("..")) return undefined;
    const base = await readModule(baseCwd, moduleRel);
    const head = await readModule(headCwd, moduleRel);
    if (base === undefined || head === undefined) return undefined;
    if (/export\s*\*\s*from/.test(base.text) || declaresExport(base.text, gap.name)) return undefined;
    if (!declaresExport(head.text, gap.name)) return undefined;
    named.push(`${gap.name} (${base.path})`);
  }
  return `base lacks export(s) ${named.join(", ")} that the PR adds — the test cannot link there, a genuine miss`;
  } catch {
    // Unreadable/invalid package or source bytes are not absence or a measured export gap.
    return undefined;
  }
}
