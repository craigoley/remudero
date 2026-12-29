#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import { isMainModule } from "./lib/argv.mjs";

const CONTRACT = "openapi/daemon.yaml";
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function document(text, source) {
  const spec = parseYaml(text);
  if (!isRecord(spec?.paths)) throw new Error(`${source} has no OpenAPI paths mapping`);
  return spec;
}

function resolve(spec, node, refs = new Set()) {
  while (node?.$ref) {
    const ref = node.$ref;
    if (!ref.startsWith("#/") || refs.has(ref)) throw new Error(`cannot resolve OpenAPI reference ${ref}`);
    refs.add(ref);
    node = ref.slice(2).split("/").reduce((value, part) => {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      return value && Object.hasOwn(value, key) ? value[key] : undefined;
    }, spec);
    if (!isRecord(node)) throw new Error(`unresolved OpenAPI reference ${ref}`);
  }
  return node;
}

// The daemon composes object envelopes with allOf. Visit each branch so added
// envelope properties do not hide losses in the schema it wraps.
function schemaShape(spec, node, refs = new Set()) {
  const schema = resolve(spec, node, refs);
  if (!schema.allOf) return schema;
  const { allOf, ...shape } = schema;
  for (const branch of allOf) {
    const member = schemaShape(spec, branch, new Set(refs));
    const required = [...new Set([...(shape.required ?? []), ...(member.required ?? [])])];
    const properties = { ...shape.properties };
    for (const [name, property] of Object.entries(member.properties ?? {})) {
      properties[name] = Object.hasOwn(properties, name) ? { allOf: [properties[name], property] } : property;
    }
    Object.assign(shape, member, { properties, required });
  }
  return shape;
}

function types(schema) {
  const types = schema.type === undefined ? [] : [schema.type].flat();
  if (schema.nullable === true) types.push("null");
  return types;
}

function finiteValues(schema) {
  return Object.hasOwn(schema, "const") ? [schema.const] : schema.enum;
}

function schemaLosses(before, after, where, request, report, specs, seen = new Map()) {
  const oldNode = resolve(specs[0], before);
  const newNode = resolve(specs[1], after);
  if (seen.get(oldNode)?.has(newNode)) return;
  const pairs = seen.get(oldNode) ?? new Set();
  seen.set(oldNode, pairs);
  pairs.add(newNode);
  try {
    compareShapes(schemaShape(specs[0], oldNode), schemaShape(specs[1], newNode), where, request, report, specs, seen);
  } finally {
    pairs.delete(newNode);
  }
}

function compareShapes(before, after, where, request, report, specs, seen) {
  const oldAlternatives = before.oneOf ?? before.anyOf;
  const newAlternatives = after.oneOf ?? after.anyOf;
  if (oldAlternatives || newAlternatives) {
    if (request) {
      for (const [index, old] of (oldAlternatives ?? [before]).entries()) {
        const alternatives = (newAlternatives ?? [after]).map((next) => {
          const losses = [];
          schemaLosses(old, next, where, true, (loss) => losses.push(loss), specs, seen);
          return losses;
        });
        if (alternatives.length === 1) alternatives[0].forEach(report);
        else if (alternatives.every((losses) => losses.length > 0)) report(`${where}: no longer accepts alternative ${index + 1}`);
      }
    }
    return;
  }

  const oldTypes = types(before);
  const newTypes = types(after);
  if (newTypes.length > 0) {
    if (request && oldTypes.length === 0) report(`${where}: now needs type ${newTypes.join(" or ")}`);
    for (const type of oldTypes) {
      if (!newTypes.includes(type) && !(type === "integer" && newTypes.includes("number"))) {
        report(`${where}: lost type ${type}`);
      }
    }
  }

  const oldValues = finiteValues(before);
  const newValues = finiteValues(after);
  if (newValues) {
    if (request && !oldValues) report(`${where}: now requires one of ${JSON.stringify(newValues)}`);
    for (const value of oldValues ?? []) {
      if (!newValues.some((next) => isDeepStrictEqual(value, next))) {
        report(`${where}: lost ${request ? "accepted" : "answer"} value ${JSON.stringify(value)}`);
      }
    }
  }

  if (request) {
    for (const keyword of ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"]) {
      if (after[keyword] > (before[keyword] ?? -Infinity)) report(`${where}: now needs ${keyword} ${after[keyword]}`);
    }
    for (const keyword of ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"]) {
      if (after[keyword] < (before[keyword] ?? Infinity)) report(`${where}: now needs ${keyword} ${after[keyword]}`);
    }
    if (after.pattern && after.pattern !== before.pattern) report(`${where}: now needs pattern ${after.pattern}`);
    if (after.additionalProperties === false && before.additionalProperties !== false) report(`${where}: no longer accepts extra fields`);
  }

  const oldRequired = new Set(before.required ?? []);
  const newRequired = new Set(after.required ?? []);
  if (request) {
    for (const name of newRequired) if (!oldRequired.has(name)) report(`${where}.${name}: newly required`);
  } else {
    for (const name of oldRequired) {
      if (!newRequired.has(name) && Object.hasOwn(after.properties ?? {}, name)) report(`${where}.${name}: answer field no longer required`);
    }
  }
  for (const [name, property] of Object.entries(before.properties ?? {})) {
    const next = after.properties?.[name];
    const field = `${where}.${name}`;
    if (!Object.hasOwn(after.properties ?? {}, name)) report(`${field}: removed ${request ? "request" : "answer"} field`);
    else schemaLosses(property, next, field, request, report, specs, seen);
  }
  if (before.items && after.items) schemaLosses(before.items, after.items, `${where}[]`, request, report, specs, seen);
  if (request && !before.items && after.items) schemaLosses({}, after.items, `${where}[]`, true, report, specs, seen);
  if (!request && before.items && !after.items) report(`${where}[]: removed answer item schema`);
  if (isRecord(after.additionalProperties)) {
    const previous = before.additionalProperties;
    if (isRecord(previous) || (request && previous !== false)) {
      schemaLosses(isRecord(previous) ? previous : {}, after.additionalProperties, `${where}.*`, request, report, specs, seen);
    }
  } else if (!request && isRecord(before.additionalProperties)) {
    report(`${where}.*: removed answer value schema`);
  }
}

function parameters(spec, path, operation) {
  const entries = [...(path.parameters ?? []), ...(operation.parameters ?? [])].map((entry) => resolve(spec, entry));
  return new Map(entries.map((parameter) => [
    `${parameter.in} ${parameter.in === "header" ? parameter.name.toLowerCase() : parameter.name}`, parameter,
  ]));
}

function contentLosses(before, after, where, request, report, specs) {
  for (const [media, entry] of Object.entries(before.content ?? {})) {
    const next = after.content?.[media];
    if (!next) report(`${where} ${media}: removed media type`);
    else if (!request && entry.schema && !next.schema) report(`${where} ${media}: removed answer schema`);
    else schemaLosses(entry.schema ?? {}, next.schema ?? {}, `${where} ${media}`, request, report, specs);
  }
}

function operationLosses(oldPath, newPath, before, after, report, specs) {
  const oldParameters = parameters(specs[0], oldPath, before);
  const newParameters = parameters(specs[1], newPath, after);
  for (const [name, parameter] of oldParameters) {
    const next = newParameters.get(name);
    if (!next) report(`parameter ${name}: removed`);
    else {
      schemaLosses(parameter.schema ?? {}, next.schema ?? {}, `parameter ${name}`, true, report, specs);
      contentLosses(parameter, next, `parameter ${name}`, true, report, specs);
    }
  }
  for (const [name, next] of newParameters) {
    if (next.required && !oldParameters.get(name)?.required) report(`parameter ${name}: newly required`);
  }

  const oldBody = resolve(specs[0], before.requestBody) ?? {};
  const newBody = resolve(specs[1], after.requestBody) ?? {};
  if (newBody.required && !oldBody.required) report("request body: newly required");
  contentLosses(oldBody, newBody, "request body", true, report, specs);

  const oldSecurity = before.security ?? specs[0].security ?? [];
  const newSecurity = after.security ?? specs[1].security ?? [];
  for (const old of oldSecurity.length > 0 ? oldSecurity : [{}]) {
    if (newSecurity.length > 0 && !newSecurity.some((next) => Object.entries(next).every(([scheme, scopes]) =>
      Object.hasOwn(old, scheme) && scopes.every((scope) => old[scheme].includes(scope))))) {
      report(`security: no longer accepts ${Object.keys(old).join(" + ") || "an unauthenticated call"}`);
    }
  }

  for (const [status, response] of Object.entries(before.responses ?? {})) {
    const next = after.responses?.[status];
    if (!next) report(`answer ${status}: removed status`);
    else contentLosses(resolve(specs[0], response), resolve(specs[1], next), `answer ${status}`, false, report, specs);
  }
}

export function contractLosses(before, after) {
  const losses = [];
  const retired = after["x-retired"] ?? {};
  if (!isRecord(retired)) throw new Error("x-retired must map calls to losses and reasons");
  for (const [call, reasons] of Object.entries(retired)) {
    if (!isRecord(reasons) || Object.keys(reasons).length === 0 ||
      Object.values(reasons).some((reason) => typeof reason !== "string" || !reason.trim())) {
      throw new Error(`x-retired ${call} must name each retired loss with a reason`);
    }
  }
  const report = (call, loss) => {
    if (!Object.hasOwn(retired[call] ?? {}, loss)) losses.push(`${call}: ${loss}`);
  };
  const instanceCalls = new Set(after["x-instance-calls"] ?? []);
  for (const call of before["x-instance-calls"] ?? []) {
    if (!instanceCalls.has(call)) report(call.replace(" /v1/", " /v1/i/{instance}/"), "removed instance call");
  }
  for (const [path, item] of Object.entries(before.paths)) {
    const next = after.paths[path];
    for (const method of METHODS) {
      if (!item[method]) continue;
      const call = `${method.toUpperCase()} ${path}`;
      if (!next?.[method]) report(call, "removed operation");
      else operationLosses(item, next, item[method], next[method], (loss) => report(call, loss), [before, after]);
    }
  }
  return losses;
}

function revisions(env) {
  // actions/checkout uses GitHub's synthetic PR merge, whose first parent is
  // already on main. Use the source PR head to find the branch's actual fork.
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    const pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).pull_request;
    if (!pr?.base?.sha || !pr?.head?.sha) throw new Error("GitHub pull_request payload is missing base.sha or head.sha");
    return [pr.base.sha, pr.head.sha];
  }
  if (env.GITHUB_EVENT_NAME === "merge_group" && !env.GATE_BASE) throw new Error("merge_group is missing GATE_BASE");
  return [env.GATE_BASE || "origin/main", "HEAD"];
}

function main() {
  const git = (...args) => execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let source = "the merge base";
  try {
    const base = git("merge-base", "--", ...revisions(process.env)).trim();
    source = `${base}:${CONTRACT}`;
    const before = document(git("show", source), source);
    source = CONTRACT;
    const after = document(readFileSync(CONTRACT, "utf8"), source);
    const losses = contractLosses(before, after);
    if (losses.length > 0) {
      for (const loss of losses) console.error(`contract-compat-check: ${loss}`);
      console.error("Restore the published contract or name the intentional loss and its reason under x-retired.");
      process.exitCode = 1;
    } else {
      console.log(`contract-compat-check: OK against ${base}`);
    }
  } catch (error) {
    console.error(`contract-compat-check: cannot verify ${source}: ${error.message}`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) main();
