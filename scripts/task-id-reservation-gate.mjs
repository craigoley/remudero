#!/usr/bin/env node
import { isAbsolute, resolve } from "node:path";
import { isMainModule } from "./lib/argv.mjs";
import { git, gitOrThrow } from "./lib/git.mjs";
import { isPlanOnlyDiff } from "./worker-branch-shape.mjs";
import { planTextTaskIds } from "../src/lib/plan-text-scan.ts";
import { MOVED_FROM_VALUE, parseTasksFromYaml, withoutOneMovedFromLine } from "../src/lib/plan.ts";
import { adjudicateReservationChain, parseReservationHolderFields, parseReservationHolderLine } from "../src/lib/reservation-chain.mjs";
import { readReservationAnchors, taskIdReservationRef } from "../src/lib/task-id-reservation.ts";

const PLAN_RECORD = /^(?:plan\/tasks\.yaml|plan\/tasks\.d\/[^/]+\.ya?ml)$/;
const OBJECT_ID = /^(?!0+$)(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const gitOptions = { env: { GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" } };

function isPublicMove(id, path, text, codeRoot) {
  const original = withoutOneMovedFromLine(text);
  if (original === undefined) return false;
  const task = parseTasksFromYaml(text, path, undefined, {}, "preserve-external").find((entry) => entry.id === id);
  const commit = MOVED_FROM_VALUE.exec(task?.moved_from ?? "")?.[1];
  if (!commit) return false;
  const options = { cwd: codeRoot, env: { ...gitOptions.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } };
  const ancestry = git(["merge-base", "--is-ancestor", commit, "refs/remotes/origin/main"], options);
  if (ancestry.status !== 0) return false;
  const publicBlob = git(["cat-file", "blob", `${commit}:${path}`], options);
  return publicBlob.status === 0 && publicBlob.stdout === original;
}

function introducedIds(head, baseRef, codeRoot) {
  const base = gitOrThrow(["merge-base", baseRef, head], gitOptions);
  const fields = gitOrThrow(["diff", "--name-status", "-z", "--no-renames", "--no-ext-diff", base, head, "--"], gitOptions).split("\0");
  const changes = [];
  for (let i = 0; i < fields.length - 1; i += 2) changes.push({ status: fields[i], path: fields[i + 1] });
  if (!isPlanOnlyDiff(changes.map(({ path }) => path))) return [];
  const records = changes.filter(({ path }) => PLAN_RECORD.test(path));
  if (records.every(({ status }) => status === "D")) return [];

  const priorIds = new Set();
  const candidates = [];
  for (const { status, path } of records) {
    if (status !== "A") {
      const prior = gitOrThrow(["cat-file", "blob", `${base}:${path}`], gitOptions);
      for (const id of planTextTaskIds(prior, path)) priorIds.add(id);
    }
    if (status !== "D") {
      const text = git(["cat-file", "blob", `${head}:${path}`], gitOptions);
      if (text.status !== 0) throw new Error(`could not read pushed plan record ${path}`);
      for (const id of planTextTaskIds(text.stdout, path)) candidates.push({ id, path, text: text.stdout });
    }
  }
  return [...new Set(candidates.filter(({ id, path, text }) =>
    !priorIds.has(id) && !isPublicMove(id, path, text, codeRoot)).map(({ id }) => id))];
}

function listAnchors(remote, refs, run) {
  // The same advertisement must include HEAD before an omitted reservation can be called absent.
  const result = run(["ls-remote", "--", remote, "HEAD", ...refs], gitOptions);
  if (result.status !== 0) throw new Error("could not list the durable reservation refs");
  const listed = new Map();
  for (const row of (result.stdout ?? "").split("\n").filter(Boolean)) {
    const [sha, ref, ...extra] = row.split("\t");
    if (!OBJECT_ID.test(sha) || !ref || extra.length || listed.has(ref)) {
      throw new Error("malformed or contradictory reservation listing");
    }
    listed.set(ref, sha);
  }
  if (!listed.has("HEAD")) throw new Error("reservation listing did not include its HEAD control");
  return listed;
}

function holderFrom(id, chain) {
  const links = chain.map((message) => {
    const lines = message.split(/\r?\n/).filter((line) => line.startsWith("rmd-id holder "));
    const fields = lines[0]?.slice("rmd-id holder ".length).trim().split(/[ \t]+/).map((token) => token.split("=", 1)[0]) ?? [];
    if (lines.length > 1 || new Set(fields).size !== fields.length) throw new Error(`${id} has contradictory reservation holder fields`);
    return { holder: parseReservationHolderLine(message), fields: parseReservationHolderFields(message) };
  });
  for (const [index, { fields }] of links.entries()) {
    if (fields?.startedAt !== undefined && !Number.isFinite(Date.parse(fields.startedAt))) {
      throw new Error(`${id} has an unreadable reservation start time`);
    }
    if (fields?.source !== "reclaimed") continue;
    const parent = links[index + 1];
    if (!parent || fields.takenOverFrom !== (parent.fields?.branch || "unknown")) {
      throw new Error(`${id} has contradictory reservation takeover history`);
    }
  }
  return adjudicateReservationChain(links).holder;
}

/**
 * @param {string[]} ids
 * @param {string} remote
 * @param {string} branch
 * @param {(args: string[], options: typeof gitOptions) => { status: number | null, stdout?: string, stderr?: string, error?: Error }} [run]
 */
export function checkOwners(ids, remote, branch, run = git) {
  if (ids.length === 0) return;
  const refs = ids.map(taskIdReservationRef);
  const listed = listAnchors(remote, refs, run);
  const reads = readReservationAnchors(ids, ([verb, ...args]) => {
    if (verb === "ls-remote") {
      return { status: 0, stdout: refs.filter((ref) => listed.has(ref)).map((ref) => `${listed.get(ref)}\t${ref}`).join("\n"), stderr: "" };
    }
    if (verb === "log" && run(["cat-file", "-t", args.at(-1)], gitOptions).stdout?.trim() !== "commit") {
      return { status: 1, stdout: "", stderr: "advertised reservation object is not a readable commit" };
    }
    const command = verb === "fetch"
      ? ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--refmap=", "--", remote, args.at(-1)]
      : [verb, ...args];
    const result = run(command, gitOptions);
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? String(result.error ?? "") };
  });
  for (const [id, read] of reads) {
    if (read.status === "absent") throw new Error(`${id} reservation is unknown (no durable ref advertised)`);
    if (read.status === "unknown") throw new Error(`${id} reservation is unknown (${read.reason.split("\n", 1)[0]})`);
    const holder = holderFrom(id, read.chain ?? [read.message]);
    if (holder.status !== "known") throw new Error(`${id} reservation has no readable holder`);
    if (holder.branch !== branch) {
      const quoted = /^[\w./-]+$/.test(branch) ? branch : `'${branch.replaceAll("'", "'\\''")}'`;
      const recovery = id.startsWith("W1-")
        ? `Reserve a fresh ID with \`rmd next-task-id --branch ${quoted}\` or contact the reservation owner.`
        : "Contact the reservation owner to recover the filing in the destination repository.";
      throw new Error(`${id} is held by ${JSON.stringify(holder.branch)}. ${recovery}`);
    }
  }
  // A fetch reads a ref by name but the shared reader parses the advertised SHA. Detect a ref
  // that moved during the reads even when its old object was already in this clone.
  const confirmed = listAnchors(remote, refs, run);
  for (const ref of refs) {
    if (listed.get(ref) !== confirmed.get(ref)) throw new Error(`${ref} changed during the reservation read`);
  }
}

function main([head, ref, remote, codeRoot]) {
  try {
    if (!OBJECT_ID.test(head) || !ref?.startsWith("refs/heads/") || !remote || !codeRoot) throw new Error("missing pushed commit, destination branch or repository");
    const base = git(["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/main`], gitOptions).status === 0
      ? `refs/remotes/${remote}/main` : "refs/remotes/origin/main";
    const ids = introducedIds(head, base, codeRoot);
    if (ids.length === 0) return;

    const branch = ref.slice("refs/heads/".length);
    const coreIds = ids.filter((id) => id.startsWith("W1-"));
    if (coreIds.length) {
      // The W1 mint writes to the public code origin, including filings into the ops catalog.
      const origin = gitOrThrow(["remote", "get-url", "origin"], { ...gitOptions, cwd: codeRoot });
      const coreRemote = origin.includes(":") || isAbsolute(origin) ? origin : resolve(codeRoot, origin);
      checkOwners(coreIds, coreRemote, branch);
    }
    checkOwners(ids.filter((id) => !id.startsWith("W1-")), remote, branch);
    console.log(`task-id-reservation-gate: OK — ${ids.join(", ")} held by ${branch}`);
  } catch (error) {
    console.error(`task-id-reservation-gate: REFUSED — ${ref}: ${error.message}`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
