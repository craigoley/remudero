#!/usr/bin/env node
/**
 * scripts/contract-compat-check.mjs: a change to openapi/daemon.yaml may add to a published call, never take from it.
 *
 * WHY: other repositories call core by this contract, and core's own suites only prove that the contract says what core
 * serves. A route renamed in both the code and the contract was therefore green here and broke its callers after the
 * merge. This gate compares the contract with the one on the base ref and refuses each difference that can break a call
 * that works today:
 *   - a method, or a method that every instance serves (`x-instance-calls`), is gone;
 *   - a query or header parameter is gone, is newly required, or lost an allowed value;
 *   - a request body has a new required field, lost a field, or lost an allowed value;
 *   - a success answer is no longer JSON, or lost a field it had, or a field it always sent became optional.
 *
 * A call that is retired on purpose is named in the contract itself, with the reason:
 *   x-retired:
 *     "GET /v1/example: removed": the reason
 * An entry may leave the file once it is on the base ref.
 *
 *   node scripts/contract-compat-check.mjs [--base origin/main]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { isMainModule, parseArgv } from "./lib/argv.mjs";
import { git } from "./lib/git.mjs";

export const CONTRACT_PATH = "openapi/daemon.yaml";
const METHODS = ["get", "post", "put", "patch", "delete"];
// PRIMARY CONTROL: how deep a body is compared. The contract's deepest answers nest fewer levels than this.
const MAX_DEPTH = 24;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

function resolve(spec, node) {
  let current = node;
  for (let hops = 0; typeof current?.$ref === "string" && hops < 20; hops += 1) {
    current = current.$ref.slice(2).split("/").reduce((at, part) => at?.[part.replace(/~1/g, "/").replace(/~0/g, "~")], spec);
  }
  return isObject(current) ? current : {};
}

/** Every declared call: `GET /v1/x` with its operation and the parameters its path shares. */
export function contractCalls(spec) {
  const calls = new Map();
  for (const [path, item] of Object.entries(spec?.paths ?? {})) {
    for (const method of METHODS) {
      if (isObject(item?.[method])) calls.set(`${method.toUpperCase()} ${path}`, { operation: item[method], shared: item.parameters ?? [] });
    }
  }
  return calls;
}

function parametersOf(spec, { operation, shared }) {
  const out = new Map();
  for (const raw of [...shared, ...(operation.parameters ?? [])]) {
    const parameter = resolve(spec, raw);
    if (parameter.in === "query" || parameter.in === "header") out.set(`${parameter.in} ${parameter.name}`, parameter);
  }
  return out;
}

const isJson = (spec, node) => resolve(spec, node).content?.["application/json"] !== undefined;

function lostValues(spec, before, after) {
  const was = resolve(spec.base, before).enum;
  const now = resolve(spec.head, after);
  const allowed = now.enum ?? (now.const === undefined ? undefined : [now.const]);
  return Array.isArray(was) && Array.isArray(allowed) ? was.filter((value) => value !== null && !allowed.includes(value)) : [];
}

/** The fields one object schema names, through allOf. A oneOf/anyOf answer is compared only when both sides have one shape. */
function fieldsOf(spec, node) {
  const schema = resolve(spec, node);
  const properties = { ...(schema.properties ?? {}) };
  const required = new Set(schema.required ?? []);
  for (const part of schema.allOf ?? []) {
    const inner = fieldsOf(spec, part);
    Object.assign(properties, inner.properties);
    for (const name of inner.required) required.add(name);
  }
  return { properties, required, open: schema.additionalProperties !== false && schema.additionalProperties !== undefined };
}

/** What a caller loses between two versions of one body. `sent` is a request body: there, a new required field breaks. */
function bodyLosses(spec, before, after, sent, at = "", depth = 0, seen = new Set()) {
  const was = resolve(spec.base, before);
  const now = resolve(spec.head, after);
  const pair = `${before?.$ref ?? at}|${after?.$ref ?? at}`;
  if (depth > MAX_DEPTH || seen.has(pair)) return [];
  const visited = new Set(seen).add(pair);
  const losses = sent ? lostValues(spec, before, after).map((value) => `${at || "body"} no longer accepts ${JSON.stringify(value)}`) : [];
  if (was.items && now.items) losses.push(...bodyLosses(spec, was.items, now.items, sent, `${at}[]`, depth + 1, visited));
  const old = fieldsOf(spec.base, was);
  const next = fieldsOf(spec.head, now);
  if (Object.keys(old.properties).length === 0) return losses;
  // An answer that moved to alternatives (oneOf/anyOf) is a new shape no field list describes; it is left to the reader.
  if (Object.keys(next.properties).length === 0 && (now.oneOf || now.anyOf)) return losses;
  for (const [name, schema] of Object.entries(old.properties)) {
    const field = at ? `${at}.${name}` : name;
    if (!(name in next.properties)) {
      if (!next.open) losses.push(`${field} is gone`);
      continue;
    }
    if (!sent && old.required.has(name) && !next.required.has(name)) losses.push(`${field} is no longer always sent`);
    losses.push(...bodyLosses(spec, schema, next.properties[name], sent, field, depth + 1, visited));
  }
  if (sent) for (const name of next.required) if (!old.required.has(name)) losses.push(`${at ? `${at}.${name}` : name} is newly required`);
  return losses;
}

function callLosses(spec, before, after) {
  const losses = [];
  const was = parametersOf(spec.base, before);
  const now = parametersOf(spec.head, after);
  for (const [name, parameter] of was) {
    const next = now.get(name);
    if (!next) losses.push(`${name} is gone`);
    else for (const value of lostValues(spec, parameter.schema, next.schema)) losses.push(`${name} no longer accepts ${JSON.stringify(value)}`);
  }
  for (const [name, parameter] of now) if (parameter.required && !was.get(name)?.required) losses.push(`${name} is newly required`);
  const { requestBody: sentBefore } = before.operation;
  const { requestBody: sentAfter } = after.operation;
  if (sentAfter) {
    if (resolve(spec.head, sentAfter).required && !(sentBefore && resolve(spec.base, sentBefore).required)) losses.push("a body is newly required");
    if (sentBefore) losses.push(...bodyLosses(spec, jsonSchema(spec.base, sentBefore), jsonSchema(spec.head, sentAfter), true).map((loss) => `body: ${loss}`));
  }
  for (const [status, response] of Object.entries(before.operation.responses ?? {})) {
    if (!/^2/.test(status) || !isJson(spec.base, response)) continue;
    const next = after.operation.responses?.[status];
    if (!next) losses.push(`answer ${status} is gone`);
    else if (!isJson(spec.head, next)) losses.push(`answer ${status} is no longer JSON`);
    else losses.push(...bodyLosses(spec, jsonSchema(spec.base, response), jsonSchema(spec.head, next), false).map((loss) => `answer ${status}: ${loss}`));
  }
  return losses;
}

function jsonSchema(spec, node) {
  return resolve(spec, node).content?.["application/json"]?.schema ?? {};
}

/** Every difference that can break a call which works on the base contract, as `METHOD /path: what`. */
export function contractLosses(base, head) {
  const spec = { base, head };
  const losses = [];
  const after = contractCalls(head);
  for (const [call, was] of contractCalls(base)) {
    const now = after.get(call);
    losses.push(...(now ? [...new Set(callLosses(spec, was, now))] : ["removed"]).map((loss) => `${call}: ${loss}`));
  }
  const perInstance = new Set(head?.["x-instance-calls"] ?? []);
  for (const call of base?.["x-instance-calls"] ?? []) if (!perInstance.has(call)) losses.push(`${call}: no longer served for every instance`);
  return losses;
}

/** The losses the head contract does not name as retired, and the retirements it gives no reason for. */
export function unexplainedLosses(base, head) {
  const retired = isObject(head?.["x-retired"]) ? head["x-retired"] : {};
  return contractLosses(base, head).filter((loss) => typeof retired[loss] !== "string" || retired[loss].trim() === "");
}

/** The ref this change lands on: the queue's base, a pull request's merge parent, or origin/main in a checkout. */
export function contractBase(env = process.env) {
  if (env.GATE_BASE) return env.GATE_BASE;
  return env.GITHUB_EVENT_NAME === "pull_request" ? "HEAD^1" : "origin/main";
}

/** Compares `root`'s contract with the one where it left `base`, prints what a caller loses, and returns the exit code. */
export function runContractCompatCheck({ base = contractBase(), root = process.cwd(), log = console.log } = {}) {
  const read = (args) => {
    const result = git(args, { cwd: root });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(result.stderr).trim() || "failed"}`);
    return result.stdout;
  };
  let before;
  try {
    before = read(["show", `${read(["merge-base", base, "HEAD"]).trim()}:${CONTRACT_PATH}`]);
  } catch (error) {
    log(`contract-compat: REFUSED, the contract on ${base} cannot be read, so nothing was compared: ${error.message}`);
    return 1;
  }
  const after = readFileSync(join(root, CONTRACT_PATH), "utf8");
  if (before === after) {
    log(`contract-compat: ${CONTRACT_PATH} is unchanged`);
    return 0;
  }
  const parse = (text) => parseYaml(text, { maxAliasCount: -1 });
  const losses = unexplainedLosses(parse(before), parse(after));
  if (losses.length === 0) {
    log("contract-compat: OK, every call of the base contract still works");
    return 0;
  }
  log(`contract-compat: ${losses.length} change(s) can break a caller in another repository:`);
  for (const loss of losses) log(`  - ${loss}`);
  log("Keep the old call working beside the new one: take the new field as optional, or serve both routes until no caller uses the old one.");
  log(`To retire a call on purpose, name it under x-retired in ${CONTRACT_PATH} with the reason: ${JSON.stringify(losses[0])}: "why no caller needs it"`);
  return 1;
}

if (isMainModule(import.meta.url)) {
  const { values } = parseArgv(process.argv.slice(2), { base: { type: "string" } });
  process.exitCode = runContractCompatCheck(values.base === undefined ? {} : { base: values.base });
}
