// Offline source census. For a pinned run, extract only src/ and test/ from the
// named commit into a fresh directory, then pass that directory as --root.
import { parseSync } from "@swc/core";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, TextDecoder } from "node:util";
import { parse } from "yaml";
import { z } from "zod";

const roots = ["src", "test"];
const classes = ["external", "internal", "unresolved"];
const families = ["github_rest", "graphql", "gh_cli_json", "model_provider"];
const code = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const forms = ["??", "||", "&&", "??=", "||=", "&&=", "Boolean", "!!"];
const limitations = [
  "Direct member operands only: dot, optional chain, and string/number literal brackets on identifier or this paths.",
  "No alias, destructuring, computed-key, interprocedural, or implicit truthiness analysis. Boolean is matched by spelling and may be shadowed.",
  "Test fixtures and non-code files are inventoried as bytes. Candidates in tests are separate from the production denominator.",
  "Classifications require exact reviewed labels. Unlabelled syntax remains unresolved regardless of names.",
];
const positiveInteger = z.number().int().positive();
const count = z.number().int().nonnegative();
const text = z.string().trim().min(1);
const evidence = z.object({
  site: text.regex(/^(?:src|test)\/[^:]+:\d+:\d+$/u),
  field: text,
  form: z.enum(forms),
  classification: z.enum(["external", "internal"]),
  evidence: text,
  positive_control: z.boolean().optional(),
});
const labelsSchema = z.array(evidence).refine(
  (labels) => new Set(labels.map((label) => label.site)).size === labels.length &&
    labels.filter((label) => label.positive_control && label.classification === "external").length === 1 &&
    labels.filter((label) => label.positive_control).length === 1,
  "Provide unique labels and exactly one external positive control",
);
const limitsSchema = z.object({ files: positiveInteger, bytes: positiveInteger });
const defaultLimits = { files: 12000, bytes: 192 * 1024 * 1024 };
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Measure the descriptor and bound allocations before reading. A shrinking or
// growing file invalidates the snapshot even if its prefix parses.
function readBounded(path, remaining, onOpen = () => {}, onBytes = () => {}) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    onOpen();
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error("expected a regular file");
    if (before.size > remaining) return undefined;
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const length = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (length === 0) throw new Error("file truncated during read");
      onBytes(length);
      offset += length;
    }
    const after = fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new Error("file changed during read");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function unwrap(node) {
  while (node && ["OptionalChainingExpression", "ParenthesisExpression", "TsAsExpression",
    "TsNonNullExpression", "TsTypeAssertion", "TsSatisfiesExpression"].includes(node.type)) {
    node = node.base ?? node.expression;
  }
  return node;
}

function fieldPath(node) {
  node = unwrap(node);
  if (node?.type === "Identifier") return node.value;
  if (node?.type === "ThisExpression") return "this";
  if (node?.type !== "MemberExpression") return undefined;
  const base = fieldPath(node.object);
  if (base === undefined) return undefined;
  const property = node.property;
  if (property.type === "Identifier") return `${base}.${property.value}`;
  if (["StringLiteral", "NumericLiteral"].includes(property.expression?.type)) {
    return `${base}[${JSON.stringify(property.expression.value)}]`;
  }
  return undefined;
}

function operand(node) {
  if (["BinaryExpression", "AssignmentExpression"].includes(node.type) && forms.includes(node.operator)) {
    return [node.operator, node.left, node.right];
  }
  if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.value === "Boolean" &&
      node.arguments.length === 1 && !node.arguments[0].spread) {
    return ["Boolean", node.arguments[0].expression];
  }
  const inner = node.type === "UnaryExpression" && node.operator === "!" && unwrap(node.argument);
  if (inner?.type === "UnaryExpression" && inner.operator === "!") return ["!!", inner.argument];
  return [];
}

function fallbackKind(node) {
  node = unwrap(node);
  if (node.type === "BooleanLiteral") return String(node.value);
  if (node.type === "NullLiteral") return "null";
  if (node.type === "Identifier" && node.value === "undefined") return "undefined";
  if (node.type === "StringLiteral" && node.value === "") return "empty_string";
  if (node.type === "ArrayExpression" && node.elements.length === 0) return "empty_array";
  if (node.type === "ObjectExpression" && node.properties.length === 0) return "empty_object";
  return "other";
}

function scan(path, bytes) {
  const ast = parseSync(decoder.decode(bytes), path.match(/\.[cm]?tsx?$/u)
    ? { syntax: "typescript", tsx: path.endsWith(".tsx"), decorators: true }
    : { syntax: "ecmascript", jsx: path.endsWith(".jsx"), decorators: true });
  const starts = [0];
  for (let offset = 0; offset < bytes.length; offset++) {
    if (bytes[offset] === 10) starts.push(offset + 1);
  }
  const candidates = [];
  function visit(node) {
    if (!node || typeof node !== "object") return;
    const [form, read, fallback] = operand(node);
    if (form && unwrap(read)?.type === "MemberExpression") {
      const field = fieldPath(read);
      if (field !== undefined) {
        const offset = node.span.start - 1;
        let low = 0;
        let high = starts.length;
        while (low + 1 < high) {
          const middle = Math.floor((low + high) / 2);
          if (starts[middle] <= offset) low = middle;
          else high = middle;
        }
        const column = bytes.subarray(starts[low], offset).toString("utf8").length + 1;
        candidates.push({
          site: `${path}:${low + 1}:${column}`, field, form,
          ...(fallback && { fallback: fallbackKind(fallback) }),
        });
      }
    }
    for (const value of Object.values(node)) visit(value);
  }
  visit(ast);
  return candidates;
}

function emptyCounts(keys) {
  return Object.fromEntries(keys.map((name) => [name, 0]));
}

export function observeExternalPayloads(root, rawLabels, rawLimits = defaultLimits, { readFile = readBounded } = {}) {
  const limits = limitsSchema.parse(rawLimits);
  const labels = new Map(labelsSchema.parse(rawLabels).map((label) => [label.site, label]));
  const opened = [];
  const issues = [];
  const inventory = [];
  const candidates = [];
  const counts = Object.fromEntries(roots.map((area) => [area, {
    files: 0, bytes: 0, parsed: 0, opaque: 0, candidates: 0, by_form: emptyCounts(forms), by_class: emptyCounts(classes),
  }]));
  const rootEntries = emptyCounts(roots);
  let totalBytes = 0;
  let entries = 0;
  let exceeded = false;
  let positiveControl;
  const issue = (path, kind, error) => issues.push({ path, kind, detail: String(error) });
  const bound = (path, detail) => {
    exceeded = true;
    issue(path, "bound", detail);
  };

  function walk(area, path) {
    try {
      const full = join(root, path);
      if (!lstatSync(full).isDirectory()) throw new Error("expected a directory, with no symlink");
      const dir = opendirSync(full);
      try {
        for (let entry; !exceeded && (entry = dir.readSync()); ) {
          const child = `${path}/${entry.name}`;
          if (++entries > 2 * limits.files) bound(child, "directory entry limit exceeded");
          else if (entry.isDirectory()) walk(area, child);
          else if (!entry.isFile()) issue(child, "unreadable", "expected a regular file, with no symlink");
          else if (rootEntries.src + rootEntries.test === limits.files) bound(child, "file limit exceeded");
          else {
            rootEntries[area]++;
            inspect(area, child);
          }
        }
      } finally {
        dir.closeSync();
      }
    } catch (error) {
      issue(path, "unreadable", error);
    }
  }

  function inspect(area, path) {
    const tally = counts[area];
    let bytes;
    try {
      bytes = readFile(join(root, path), limits.bytes - totalBytes, () => opened.push(path), (length) => {
        totalBytes += length;
        tally.bytes += length;
      });
    } catch (error) {
      issue(path, "unreadable", error);
      return;
    }
    if (bytes === undefined) {
      bound(path, "byte limit exceeded");
      return;
    }
    tally.files++;
    inventory.push([path, bytes.length, digest(bytes)]);
    if (!code.test(path) || path.startsWith("test/fixtures/")) {
      tally.opaque++;
      return;
    }
    let matches;
    try {
      matches = scan(path, bytes);
    } catch (error) {
      issue(path, "malformed", error);
      return;
    }
    tally.parsed++;
    for (const match of matches) {
      const label = labels.get(match.site);
      const agrees = label && label.form === match.form && label.field === match.field;
      const candidate = {
        ...match,
        classification: agrees ? label.classification : "unresolved",
        ...(agrees && { evidence: label.evidence }),
      };
      if (agrees) labels.delete(match.site);
      if (agrees && label.positive_control) {
        positiveControl = candidate;
        continue;
      }
      candidates.push(candidate);
      tally.candidates++;
      tally.by_form[match.form]++;
      tally.by_class[candidate.classification]++;
    }
  }

  for (const area of roots) {
    if (!exceeded) walk(area, area);
  }
  for (const site of labels.keys()) issue(site, "label", "reviewed candidate did not match");
  if (!positiveControl) issue("src/test", "control", "external positive control did not match");
  const compare = (a, b) => a < b ? -1 : Number(a > b);
  inventory.sort((a, b) => compare(a[0], b[0]));
  return {
    census: {
      status: issues.length ? "incomplete" : "complete",
      limits, counts, bytes_read: totalBytes,
      inventory_sha256: digest(JSON.stringify(inventory)),
      supported_forms: forms,
      limitations,
      positive_control: positiveControl ?? null,
      issues,
      bound_exceeded: exceeded,
    },
    opened: opened.sort(compare),
    inventory,
    candidates: candidates.sort((a, b) => compare(a.site, b.site)),
  };
}

const tests = z.array(z.object({
  path: text,
  provenance: z.enum(["recorded", "author_written"]),
}));
const reviewedSite = z.object({
  id: text,
  family: z.enum(families),
  transport: text,
  reader: text,
  caller: text,
  field: text,
  location: text,
  contract: z.enum(["required", "optional", "conditionally_absent", "unknown"]),
  contract_evidence: text,
  outcomes: z.object({ absent: text, null: text, false: text, empty: text, wrong_type: text }),
  tests,
  missing_signal: z.object({ signal: text, consumer: text }).nullable(),
  evidence_gaps: z.array(text),
  disposition: z.enum(["safe_uncertainty", "valid_omission", "hazard", "evidence_gap"]),
}).superRefine((site, ctx) => {
  if ((site.contract === "unknown" || !site.tests.some((test) => test.provenance === "recorded")) &&
      site.evidence_gaps.length === 0) {
    ctx.addIssue({ code: "custom", message: "Unknown or unrecorded contracts require an evidence gap" });
  }
  if (site.disposition === "hazard" && site.contract !== "required") {
    ctx.addIssue({ code: "custom", message: "An omission hazard needs evidence of a required field" });
  }
});

const tallySchema = z.object({
  files: count, bytes: count, parsed: count, opaque: count, candidates: count,
  by_form: z.record(z.enum(forms), count),
  by_class: z.record(z.enum(classes), count),
});
const candidateSchema = evidence.omit({ positive_control: true }).extend({ fallback: text.optional() });
const censusSchema = z.object({
  status: z.literal("complete"),
  limits: limitsSchema,
  counts: z.object({ src: tallySchema, test: tallySchema }),
  bytes_read: count,
  inventory_sha256: text.regex(/^[a-f0-9]{64}$/u),
  supported_forms: z.array(z.enum(forms)),
  limitations: z.array(text).min(1),
  positive_control: candidateSchema.refine((candidate) => candidate.classification === "external"),
  issues: z.tuple([]),
  bound_exceeded: z.literal(false),
});
const fixtureSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recorded"), path: text, provenance: text, redaction: text, replay_reader: text, scope: text }),
  z.object({ status: z.literal("unavailable"), gap: text }),
]);
const recommendation = z.object({ action: text, files: z.array(text), dependencies: z.array(text) });

export function validateObservationReport(report) {
  const value = z.object({
    schema_version: z.literal(1),
    source_sha: text.regex(/^[a-f0-9]{40}$/u),
    reproduction: text,
    labels: labelsSchema,
    census: censusSchema,
    cohort: z.object({
      selection: text,
      limits: z.object({ total: z.literal(24), per_family: z.literal(6) }),
      denominator: z.object({
        reviewed_sites: positiveInteger,
        production_candidates: count,
        test_candidates: count,
        screen_sample: z.object({ reviewed: count, external: count, internal: count, unresolved: count }),
        interpretation: text,
      }),
      exclusions: z.array(text).min(1),
      uncovered_families: z.array(text), sites: z.array(reviewedSite).min(1).max(24),
    }),
    fixtures: z.record(z.enum(families), z.array(fixtureSchema).min(1)),
    follow_up_recommendations: z.record(z.enum(["recorded_payload_pilots", "refresh_ownership",
      "field_semantics", "caller_signals", "census_precision"]), recommendation),
  }).parse(report);
  const { census, cohort, labels } = value;
  const population = Object.values(census.counts);
  const sum = (numbers) => numbers.reduce((total, number) => total + number, 0);
  const control = labels.find((label) => label.positive_control);
  const { positive_control: seen } = census;
  if (["site", "field", "form", "classification", "evidence"].some((key) => control[key] !== seen[key]) ||
      new Set(census.supported_forms).size !== forms.length ||
      sum(population.map((row) => row.files)) > census.limits.files ||
      sum(population.map((row) => row.bytes)) !== census.bytes_read ||
      census.bytes_read > census.limits.bytes ||
      population.some((row) => row.files !== row.parsed + row.opaque ||
        row.candidates !== sum(Object.values(row.by_class)) || row.candidates !== sum(Object.values(row.by_form))) ||
      roots.some((area) => classes.slice(0, 2).some((classification) => census.counts[area].by_class[classification] !==
        labels.filter((label) => !label.positive_control && label.classification === classification &&
          label.site.startsWith(`${area}/`)).length))) {
    throw new Error("Census completeness is unsupported by the inventory, labels, or positive control");
  }
  if (new Set(cohort.sites.map((site) => site.id)).size !== cohort.sites.length ||
      families.some((family) => cohort.sites.filter((site) => site.family === family).length > cohort.limits.per_family)) {
    throw new Error("Cohort exceeds family limits or repeats a site ID");
  }
  const { denominator } = cohort;
  const sample = denominator.screen_sample;
  if (denominator.reviewed_sites !== cohort.sites.length ||
      denominator.production_candidates !== census.counts.src.candidates ||
      denominator.test_candidates !== census.counts.test.candidates ||
      sample.reviewed !== sample.external + sample.internal + sample.unresolved ||
      sample.reviewed > denominator.production_candidates ||
      classes.some((classification) => sample[classification] > census.counts.src.by_class[classification])) {
    throw new Error("Cohort denominators disagree with the reviewed sites or candidate counts");
  }
  return value;
}

export function main(args, { log = console.log } = {}) {
  try {
    const { values } = parseArgs({ args, options: {
      root: { type: "string" },
      labels: { type: "string" },
      "max-files": { type: "string", default: String(defaultLimits.files) },
      "max-bytes": { type: "string", default: String(defaultLimits.bytes) },
    } });
    if (!values.root || !values.labels) {
      throw new Error("Usage: external-payload-observation.mjs --root DIR --labels YAML [--max-files N] [--max-bytes N]");
    }
    const input = readBounded(values.labels, 1024 * 1024);
    if (input === undefined) throw new Error("label input exceeds byte limit");
    const document = parse(decoder.decode(input));
    const result = observeExternalPayloads(values.root, document?.labels,
      { files: Number(values["max-files"]), bytes: Number(values["max-bytes"]) });
    if (document.census && document.census.inventory_sha256 !== result.census.inventory_sha256) {
      result.census.status = "incomplete";
      result.census.issues.push({ path: values.root, kind: "inventory", detail: "snapshot differs from the reported inventory" });
    }
    log(JSON.stringify(result));
    return result.census.status === "complete" ? 0 : 2;
  } catch (error) {
    log(JSON.stringify({ census: { status: "incomplete", issues: [{ kind: "input", detail: String(error) }] } }));
    return 2;
  }
}

// diff-cov: process-boundary — direct execution sets the process exit code from main's tested return value.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
