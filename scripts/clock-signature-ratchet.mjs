#!/usr/bin/env node
// Record and ratchet the clock-signature census without hand-editing its JSON ledger.
// Use --fix <src path> before pushing to migrate supported ISO conversions onto the Clock port.

import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

export const DEFAULT_BASELINE_RELATIVE_PATH = "scripts/clock-signature-baseline.json";
const LEGACY_CLOCK_SHAPE = /\bnow\??:\s*\(\)\s*=>\s*(?:number|string|Date)\b(?!\s*[.(])/g;
const DATE_NOW = /\bDate\.now\(\)/g;
const NEW_DATE = /\bnew Date\(/g;

function listTsFiles(dir) {
  const out = [];
  const walk = (current) => {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function count(re, text) {
  return text.match(re)?.length ?? 0;
}

function canStartRegex(previousSignificant) {
  return previousSignificant === "" || /^[([{=:;,!&|?+\-*%^~<>]$/.test(previousSignificant);
}

/** Replace comments with whitespace while keeping source-text census tokens in strings/templates. */
function maskComments(source) {
  const chars = [...source];

  function skipQuoted(start, quote) {
    let escaped = false;
    for (let i = start + 1; i < chars.length; i++) {
      const ch = chars[i];
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) return i + 1;
    }
    return chars.length;
  }

  function skipRegex(start) {
    let escaped = false;
    let inClass = false;
    for (let i = start + 1; i < chars.length; i++) {
      const ch = chars[i];
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        i++;
        while (i < chars.length && /[A-Za-z]/.test(chars[i])) i++;
        return i;
      }
    }
    return chars.length;
  }

  function skipTemplate(start) {
    for (let i = start + 1; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === "\\") i++;
      else if (ch === "`") return i + 1;
      else if (ch === "$" && chars[i + 1] === "{") i = scanCode(i + 2, true);
    }
    return chars.length;
  }

  function blankComment(start, end) {
    for (let i = start; i < end; i++) if (chars[i] !== "\n") chars[i] = " ";
  }

  function scanCode(start, stopAtBrace) {
    let previousSignificant = "";
    let braceDepth = 0;
    for (let i = start; i < chars.length; i++) {
      const ch = chars[i];
      const next = chars[i + 1] ?? "";
      if (stopAtBrace && ch === "}" && braceDepth === 0) return i;
      if (ch === "'" || ch === '"') {
        i = skipQuoted(i, ch) - 1;
        previousSignificant = ch;
        continue;
      }
      if (ch === "`") {
        i = skipTemplate(i) - 1;
        previousSignificant = ch;
        continue;
      }
      if (ch === "/" && next === "/") {
        const end = chars.indexOf("\n", i + 2);
        blankComment(i, end === -1 ? chars.length : end);
        i = (end === -1 ? chars.length : end) - 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        const close = source.indexOf("*/", i + 2);
        const end = close === -1 ? chars.length : close + 2;
        blankComment(i, end);
        i = end - 1;
        continue;
      }
      if (ch === "/" && canStartRegex(previousSignificant)) {
        i = skipRegex(i) - 1;
        previousSignificant = "/";
        continue;
      }
      if (ch === "{") braceDepth++;
      if (ch === "}") braceDepth--;
      if (!/\s/.test(ch)) previousSignificant = ch;
    }
    return chars.length;
  }

  scanCode(0, false);
  return chars.join("");
}

export function scanClockSignaturesFromText(text) {
  const code = maskComments(text);
  return {
    legacy: count(LEGACY_CLOCK_SHAPE, code),
    dateNow: count(DATE_NOW, code),
    newDate: count(NEW_DATE, code),
  };
}

export function scanClockSignatures(root) {
  const src = join(root, "src");
  const result = {};
  for (const file of listTsFiles(src)) {
    const text = readFileSync(file, "utf8");
    const row = scanClockSignaturesFromText(text);
    if (row.legacy || row.dateNow || row.newDate) {
      result[relative(root, file).split(sep).join("/")] = row;
    }
  }
  return result;
}

export function readBaseline(text, path = "clock-signature-baseline.json") {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`clock-signature-ratchet: ${path} is not valid JSON: ${String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`clock-signature-ratchet: ${path} must be a JSON object`);
  }
  return parsed;
}

const COUNT_FIELDS = ["legacy", "dateNow", "newDate"];

/** Rows whose count exceeds the baseline row, or that have a nonzero count and no baseline row. Key order never matters. */
export function growthRows(current, baseline) {
  const grown = [];
  for (const key of Object.keys(current).sort()) {
    const row = current[key];
    const old = Object.hasOwn(baseline, key) ? baseline[key] : undefined;
    const exceeds = COUNT_FIELDS.some((field) => (row[field] ?? 0) > (old?.[field] ?? 0));
    if (exceeds) grown.push({ key, row, old });
  }
  return grown;
}

/** Baseline rows the tree no longer matches from above: a count that fell, or a file that left the census. */
export function shrunkRows(current, baseline) {
  const shrunk = [];
  for (const key of Object.keys(baseline).filter((k) => k !== "_comment").sort()) {
    const old = baseline[key];
    const row = current[key];
    if (!row || COUNT_FIELDS.some((field) => (row[field] ?? 0) < (old?.[field] ?? 0))) shrunk.push(key);
  }
  return shrunk;
}

function isGlobalIdentifier(node, name) {
  return node?.type === "Identifier" && node.value === name && node.ctxt === 1;
}

function migrateIsoConversions(root, key, source) {
  const { parseSync } = createRequire(import.meta.url)("@swc/core");
  const ast = parseSync(source, { syntax: "typescript" });
  const clockPath = join(root, "src/lib/clock.js");
  const clockImport = ast.body.find((node) => node.type === "ImportDeclaration" && !node.typeOnly &&
    node.source.value.startsWith(".") && resolve(root, dirname(key), node.source.value) === clockPath);
  const binding = clockImport?.specifiers.find((node) => node.type === "ImportSpecifier" && !node.isTypeOnly &&
    (node.imported?.value ?? node.local.value) === "fixedClock")?.local;
  if (!binding) return source;

  const bytes = Buffer.from(source);
  const edits = [];
  let shadowed = false;
  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (node.type === "Identifier" && node.value === binding.value && node.ctxt && node.ctxt !== binding.ctxt) {
      shadowed = true;
    }
    if (node.type === "CallExpression" && node.arguments.length === 0 && node.callee.type === "MemberExpression") {
      const { object, property } = node.callee;
      const argument = object.arguments?.[0];
      if (property.type === "Identifier" && property.value === "toISOString" && object.type === "NewExpression" &&
          isGlobalIdentifier(object.callee, "Date") && object.arguments.length === 1 && !argument.spread &&
          argument.expression.type === "CallExpression" && isGlobalIdentifier(argument.expression.callee, "Number")) {
        const start = object.span.start - 1;
        const end = object.callee.span.end - 1;
        if (bytes.subarray(start, end + 1).toString() === "new Date(") {
          edits.push({ start, end, replacement: binding.value },
            { start: property.span.start - 1, end: property.span.end - 1, replacement: "iso" });
        }
      }
    }
    for (const value of Object.values(node)) visit(value);
  }
  visit(ast);
  if (shadowed || edits.length === 0) return source;

  const parts = [];
  let cursor = 0;
  for (const { start, end, replacement } of edits.sort((a, b) => a.start - b.start)) {
    parts.push(bytes.subarray(cursor, start), Buffer.from(replacement));
    cursor = end;
  }
  parts.push(bytes.subarray(cursor));
  return Buffer.concat(parts).toString();
}

function replaceSource(path, before, after) {
  const temp = mkdtempSync(join(dirname(path), ".clock-repair-"));
  try {
    const staged = join(temp, "source");
    writeFileSync(staged, after, { encoding: "utf8", mode: statSync(path).mode });
    if (readFileSync(path, "utf8") !== before) throw new Error("the source changed during repair");
    renameSync(staged, path);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function main(argv, deps = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string", default: "." },
      baseline: { type: "string" },
      check: { type: "boolean", default: false },
      "no-record": { type: "boolean", default: false },
      fix: { type: "string" },
    },
  });
  const root = resolve(values.root);
  const baselinePath = resolve(values.baseline ?? join(root, DEFAULT_BASELINE_RELATIVE_PATH));
  const fix = values.fix;
  if (fix !== undefined && (values.check || values["no-record"])) {
    console.error("clock-signature-ratchet: use --fix without --check or --no-record");
    return 2;
  }
  let current;
  let baseline;
  try {
    current = scanClockSignatures(root);
    baseline = readBaseline(readFileSync(baselinePath, "utf8"), baselinePath);
  } catch (error) {
    console.error(`clock-signature-ratchet: measurement failed: ${String(error?.message ?? error)}`);
    return 2;
  }

  if (values.check || values["no-record"] || fix !== undefined) {
    const grown = growthRows(current, baseline);
    if (fix !== undefined && grown.length === 1 && grown[0].key === fix) {
      try {
        const path = join(root, fix);
        const source = readFileSync(path, "utf8");
        const repaired = migrateIsoConversions(root, fix, source);
        if (repaired !== source && growthRows({ [fix]: scanClockSignaturesFromText(repaired) }, baseline).length === 0) {
          replaceSource(path, source, repaired);
          console.log(`clock-signature-ratchet: repaired ${fix}`);
          return 0;
        }
      } catch (error) {
        console.error(`clock-signature-ratchet: could not repair ${fix}: ${String(error?.message ?? error)}`);
        return 2;
      }
    }
    if (grown.length > 0) {
      console.error(`clock-signature-ratchet: CHECK FAILED -- ${grown.length} growth/new row change(s) require recording`);
      for (const item of grown) {
        console.error(`  ${item.key}: ${JSON.stringify(item.old ?? null)} -> ${JSON.stringify(item.row)}`);
      }
      return 1;
    }
    const shrunk = shrunkRows(current, baseline);
    for (const key of shrunk) console.log(`clock-signature-ratchet: ${key} shrank or left the tree -- recordable`);
    console.log("clock-signature-ratchet: OK");
    return 0;
  }

  const next = { ...current };
  try {
    const serialized = `${JSON.stringify(next, null, 2)}\n`;
    if (readFileSync(baselinePath, "utf8") !== serialized) {
      (deps.writeFileSync ?? writeFileSync)(baselinePath, serialized, "utf8");
    }
  } catch (error) {
    const code = typeof error?.code === "string" ? `${error.code}: ` : "";
    console.error(`clock-signature-ratchet: could not write ${baselinePath}: ${code}${String(error?.message ?? error)}`);
    return 2;
  }
  console.log(`clock-signature-ratchet: recorded ${Object.keys(next).length} row(s)`);
  return 0;
}

if (process.argv[1]?.endsWith("clock-signature-ratchet.mjs")) process.exit(main(process.argv.slice(2)));
