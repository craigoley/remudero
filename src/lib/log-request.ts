/**
 * W1-T18063 — the log request form: a project thread asks one of a few fixed questions about an instance's ledger, and
 * gets counts and numbers back, never rows.
 *
 * This module is the form itself: what a request may say, the streamed fold that answers it, and the page it renders.
 * It reads no file and calls nothing. `log-request-answers.ts` moves requests and answers through the private ops
 * repository, and `src/log-request-child.ts` runs one fold over the ledger.
 *
 * INVARIANT no-free-text: a request names steps, fields and exact values. It holds no code, pattern, path or shell. An
 * answer holds text only from {@link LOG_REQUEST_TEXT_FIELDS}, from {@link LOG_REQUEST_WORD_FIELDS} when the value is one word,
 * and `reason`, `error` and `stand_down_reason` only as a counted class, a rare one cut to the words that this public repository's code holds. The `fields` form prints names, never values. The names
 * that `loop_blockers`, `main_thread_cpu` and `serve_heap` print pass {@link frameName} and {@link framePlace} first, and those of
 * `container_cpu` {@link printable}.
 */
import { createHash } from "node:crypto";
import { automationRedactionViolation } from "./automation-action.js";
import { fixedClock } from "./clock.js";
import { CONTAINER_CPU_LINES, CONTAINER_CPU_STEP, ENDED_CHILDREN } from "./container-cpu-census.js";
import { RmdError } from "./errors.js";
import { reasonClass } from "./flow-remedy-gardener.js";
import { framePlace } from "./frame-place.js";
import { loggedDeliveries } from "./github-delivery-log.js";
import { RUNTIME_LOOP_STALL_PROFILE_STEP } from "./incident-invariants.js";
import { stepEndsIn } from "./ledger-union.js";
import { DAEMON_LOOP_STALL_STEPS, LOOP_STALL_TOP_FRAMES, THREAD_USE_FRAMES } from "./loop-stall-profiler.js";
import { OPEN_PR_COLUMNS, OPEN_PR_FLEET_TIME_MS, OPEN_PR_STEPS, openPrAnswer } from "./log-request-open-prs.js";
import { RUN_CHILD_CPU_FRAMES, RUN_CHILD_CPU_STEP } from "./run-child-cpu.js";
import { routedStarts } from "./spawn-helper.js";
import { SERVE_HEAP_PROFILE_FAILED_STEP, SERVE_HEAP_PROFILE_STEP } from "./serve-heap-profile.js";

type Row = Record<string, unknown>;

export const LOG_REQUEST_FORMS = ["count", "count_by", "numbers", "first_last", "timeline", "next", "repeats", "loop_blockers", "main_thread_cpu", "container_cpu", "run_child_cpu", "serve_heap", "open_prs", "rows", "fields", "sizes"] as const;
export type LogRequestForm = (typeof LOG_REQUEST_FORMS)[number];

/** Each text field a request may name, and the row keys that carry it. `reason`, `error` and `stand_down_reason` answer as classes only. */
export const LOG_REQUEST_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  step: ["step"], run_id: ["run_id"], task_id: ["task_id"], repo: ["repo"], pr_number: ["pr_number", "pr", "pr_url"],
  head_sha: ["head_sha", "headSha"], lane: ["lane"], model: ["model"], provider: ["provider"], effort: ["effort"],
  outcome: ["outcome"], state: ["state"], status: ["status"], kind: ["kind"], signal: ["signal"],
  exit_code: ["exit_code", "exitCode"], pid: ["pid"], actor_pid: ["actor_pid"], code_sha: ["code_sha"],
  asked_by: ["asked_by"],
  reason: ["reason"], error: ["error"], stand_down_reason: ["stand_down_reason"],
});
/** W1-T20487: `stand_down_reason` says why a pass left a pull request alone. It is a sentence, so as a word it printed nothing. */
const CLASS_FIELDS = new Set(["reason", "error", "stand_down_reason"]);
/**
 * W1-T19735: more text fields an answer may print, by the last part of their name, and only when the value is one word
 * ({@link WORD}): each holds a name from the code's own short lists, so a sentence under one of them is an accident and stays
 * out. Not on it: a field whose writers put in a person (decided_by: "operator:" and a login), an owner (repository, instance) or
 * whatever a caller names (name, trigger, store, hosted_ref).
 * MEASURED 2026-12-28: 1,019 of a week's 7,805 answers named a text field that no answer printed.
 */
export const LOG_REQUEST_WORD_FIELDS: ReadonlySet<string> = new Set([
  "action", "admission_rung", "ahead_worker_class", "amendment_outcome", "amendment_state", "arm", "arm_failure_class", "arm_outcome", "backstop_basis", "basis",
  "billing_mode", "binding", "blocker", "blocker_owner", "catalog", "cause", "cause_class", "channel", "check_name", "class", "cold", "container", "continued_by",
  "decision", "delivered_state", "discrimination_result", "disposition", "effective_review_mode", "end_step", "engine_sha", "entry", "entry_kind", "entry_reason",
  "error_class", "event", "exit", "exit_class", "file", "fix_outcome", "fold", "former_state", "gate", "gate_mode", "guard", "hold_class", "hold_task", "hosted_outcome", "hosted_result",
  "input_digest", "instance_mode", "judge", "light_pass_scope", "main_sha", "mergeable_state", "merge_state", "method", "mode", "no_pr_shape", "old_sha",
  "origin_main", "outcome_class", "own_files_cause", "own_files_held_by", "part", "pass_scope", "phase", "pressure_binding", "previous_cause", "previous_rule",
  "prior_head_sha", "prior_round_hold", "proof_correction", "proof_status", "provider_class", "push_gate", "rank_as", "red_class", "refusal", "refusal_class", "remedy",
  "requested_model", "result", "retry_outcome", "reuse_lost", "review_mode", "review_source", "reviewer_code_freshness", "reviewer_code_sha", "reviewer_model",
  "reviewer_outcome", "reviewer_provider", "route", "routedModel", "routed_model", "rule", "run_kind", "served_model", "servedModel", "shadow_model",
  "shadow_provider", "short_resource", "side", "site", "skipped_reason", "source", "stage", "stopped_by", "strike", "subtype",
  "suite_selection", "surface", "task", "terminal_class", "test_file", "tier", "type", "unit", "update_reason", "verb", "verdict", "via", "view", "views_source",
  "wait_source", "waiting_on", "worker_class", "worker_exit", "worker_subtype",
]);
/** One word: no space, so no sentence, and short. */
const WORD = /^[\w.:/#+=<>~$()[\]-]{1,100}$/;
/** A word that names who acted, or a path in someone's home folder. No listed field holds one today; one that comes to stays out. */
const NAMES_A_PERSON = /(?:^|[^a-z])(?:operator|user|actor|login|member|person|author):|\/(?:home|users)\//i;
/** How a class that is too rare to print reads (W1-T19737): its words that also stand in the code of this public repository, else "other". */
export type RareLabel = (cls: string) => string;
const RARE = "other";
/** Who acted, a mention, a home folder and this repository's owner, as a reason can hold them (W1-T19737). Each is masked before a reason
 *  becomes a class, because a reason seen often prints as it is, and the public code holds the owner's name as well. */
const PRIVATE_IN_REASON: ReadonlyArray<readonly [RegExp, string]> = [
  [/((?:operator|user|actor|login|member|person|author):)(?=[^\s:])[^\s,;)]+/gi, "$1<who>"],
  [/\b((?:operator|user|actor|login|member|person|author) )(['"`])[^'"`]*\2/gi, "$1<who>"],
  [/(^|[\s(,;'"`])@[a-z\d][a-z\d-]*(?!\/)/gi, "$1<who>"],
  [/\/(?:home|users)\/[^\s/'"`]+/gi, "<home>"],
  [/\bcraigoley\b/gi, "<owner>"],
];
/** The words of a list that an answer prints; the others are counted. */
const LIST_WORDS = 5;
const MATCH_FIELDS = ["run_id", "task_id", "pr_number", "head_sha"] as const;

/** A word that marks a field as naming a person, an account or a credential. A maximum prints one real value, so a
 *  number under such a name stays out too. */
const IDENTIFYING_WORDS = new Set(["id", "ids", "account", "accounts", "phone", "email", "mail", "key", "keys", "user", "login",
  "uid", "gid", "ip", "ips", "address", "card", "installation", "secret", "password", "credential", "credentials", "auth", "ssn",
  "passwd", "pwd", "passphrase", "otp", "cvv", "iban"]);
/** The same words run together with another, as in APIKEY, userid or hostip. Refusing too much only costs a question. */
const IDENTIFYING_RUN = /^(?:account|address|o?auth|credential|e?mail|key|login|pass(?:word|wd|phrase)|phone|secret|user)|(?:account|address|auth|card|credential|key|login|mail|pass(?:word|wd|phrase)|phone|secret|ssn|user)s?$|^(?:client|dst|host|local|peer|private|public|remote|server|source|src)ips?$/;
/** Ordinary words that only look like one of those, or like a name ending in "id". */
const ORDINARY_WORDS = new Set(["accounting", "android", "authenticated", "authoritative", "authority", "authorize",
  "authorized", "keyword", "keywords", "monkey", "monkeys", "said", "scorecard", "scorecards", "discard", "discards", "wildcard", "wildcards", "avoid", "bid", "did", "grid", "hybrid", "invalid", "mid", "paid", "pid", "pids",
  "ppid", "rapid", "solid", "unpaid", "valid", "void"]);
/** Splits a field name into lower-case words at underscores, dots, digits and capitals, an acronym counting as one word. */
const fieldWords = (name: string): string[] => name.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
  .toLowerCase().split(/[_.0-9]+/).filter((w) => w !== "");
const identifies = (word: string): boolean => IDENTIFYING_WORDS.has(word) || (!ORDINARY_WORDS.has(word) && (IDENTIFYING_RUN.test(word) || /ids?$/.test(word)));
/** A class seen fewer times than this reads "other", because a rare text is close to a quotation. */
export const LOG_REQUEST_RARE_CLASS_ROWS = 3;
/** …unless it holds one of these error phrases: a rare crash is what a reader most needs to see. */
const KNOWN_ERROR = /\b(?:maxBuffer|E(?:NOBUFS|NOENT|ACCES|PIPE|CONNRESET|TIMEDOUT|MFILE|NOSPC|PERM|EXIST)|SIG(?:KILL|TERM|ABRT|SEGV)|time[- ]?d? ?out|out of memory|heap limit|HTTP \d{3}|rate limit)\b/i;
/** Every known error phrase a text holds, each once. */
const knownErrors = (text: string): string[] => [...new Set([...text.matchAll(new RegExp(KNOWN_ERROR, "gi"))].map((m) => detached(m[0])))];
/** Whether a class with `n` rows is folded into "other". The two markers are this file's own words, not a row's. */
const foldsAway = (cls: string, n: number): boolean =>
  n < LOG_REQUEST_RARE_CLASS_ROWS && cls !== "(none)" && cls !== "(withheld)" && !KNOWN_ERROR.test(cls);
const CLASS_CHARS = 120;

/**
 * PRIMARY CONTROL (W1-T18568): the steps that end a paid attempt, and how often one task or pull request may end the same way without
 * success in one UTC day before it counts as a repeated fault. MEASURED over eight daemons, 2026-12-05 to 12-24: 8 causes
 * reached these limits and all were real; at 4 a sandbox test joined them. A hold's row is written only when its answer
 * changes, so two refusals already are a repeat.
 */
export const REPEAT_LIMITS: Readonly<Record<string, number>> = Object.freeze({ verdict: 5, "fix.done": 5, "dispatch_hold.release": 2 });
/**
 * W1-T19001: the last word of a step that is written only when something went wrong. A step that ends in "refused", "skipped"
 * or "deferred" is left out: that is what a healthy gate or wait says.
 */
export const REPEAT_ERROR_ENDS: readonly string[] = Object.freeze(["error", "errors", "failed", "failure", "unreadable", "unavailable", "unhealthy", "not_filed"]);
/** PRIMARY CONTROL (W1-T19001): how many rows such a step may land in one UTC day, and in how many of its hours, before it counts as a
 *  repeated fault. Both must be reached: an outage fills one hour, and a fault without progress comes back in every hour. */
export const REPEAT_ERROR_LIMIT = Object.freeze({ rows: 50, hours: 4 });
/** The verdicts of an attempt that got its result: the ones `SUCCESS_VERDICTS` in repo-dashboard-route.ts names, which is too large to load here. */
export const REPEAT_SUCCESS_VERDICTS: ReadonlySet<string> = new Set(["merged", "already_satisfied", "awaiting_merge"]);
/** The columns of the `repeats` table; `scout-repeats.ts` reads them back. */
export const REPEAT_COLUMNS = ["step", "ending", "rows", "subjects", "most", "subject"] as const;
/** Rows of one table an answer prints; the answer always names how many it left out. */
export const LOG_REQUEST_TABLE_ROWS = 200;
/** Rows the `rows`, `fields`, `sizes` and `timeline` forms print: their readers want each line, not only the top of a ranking. */
export const LOG_REQUEST_LONG_TABLE_ROWS = 500;
/** PRIMARY CONTROL (W1-T19735): how long a request that names no step may look. It parses every row of its window, about 17 MB an hour on core. */
export const LOG_REQUEST_ALL_STEPS_MS = 6 * 60 * 60_000;
/** An object with more names than this under it is keyed by data, such as file names, so its names are left out. */
const FIELD_NAMES_PER_OBJECT = 40;
/** Rows of each ranking of the forms from `loop_blockers` on. */
const LOOP_BLOCKER_TABLE_ROWS = 25;
/** BACKSTOP: the different frames one ranking holds in memory. Later ones share one line, so their time is still counted. */
export const LOOP_BLOCKER_FRAMES = 5_000;
/** PRIMARY CONTROL: a request file is a few hundred bytes; anything larger is not one. */
export const LOG_REQUEST_MAX_BYTES = 8_192;

export interface LogRequestSelection {
  steps: string[];
  where: Record<string, string[]>;
}
export interface LogRequest extends LogRequestSelection {
  instance: string;
  form: LogRequestForm;
  sinceMs: number;
  untilMs?: number;
  per?: "hour" | "day";
  by: string[];
  field?: string;
  /** The list field whose elements are counted instead of the rows (W1-T19735). */
  each?: string;
  fields: string[];
  order: "oldest" | "newest";
  limit: number;
  runs: string[];
  tasks: string[];
  then?: LogRequestSelection & { match: (typeof MATCH_FIELDS)[number]; withinMs: number; by?: string };
}
export type ParsedLogRequest = { ok: true; request: LogRequest } | { ok: false; instance?: string; why: string };

class Refused extends RmdError {
  constructor(why: string) {
    super("usage", 1, why);
  }
}
const refuse = (why: string): never => { throw new Refused(why); };
const isObject = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);

function onlyKeys(value: Row, allowed: readonly string[], where: string): void {
  const extra = Object.keys(value).find((k) => !allowed.includes(k));
  if (extra !== undefined) refuse(`${where} has no field "${extra.slice(0, 40)}"; it takes ${allowed.join(", ")}`);
}

function strings(value: unknown, name: string, max: number): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  if (list.length > max) refuse(`${name} takes at most ${max} values`);
  return list.map((v) => {
    const text = typeof v === "number" || typeof v === "boolean" ? String(v) : v;
    return typeof text === "string" && text !== "" && text.length <= 200 ? text : refuse(`${name} takes plain text values of 1 to 200 characters`);
  });
}

function instant(value: unknown, name: string): number {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : refuse(`${name} must be a date and time such as 2026-12-22T00:00:00Z`);
}

/** Why a number or true/false field may not be asked for, or undefined when it may. */
export function fieldNameRefusal(name: string): string | undefined {
  if (name.length > 120 || !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,2}$/.test(name)) {
    return `"${name.slice(0, 40)}" is not a field name (a nested field is written outer.inner)`;
  }
  // An acronym with a plural or a digit in it (userIDs, API2KEY) splits in the wrong place, so such a part is read whole as well.
  const words = [...fieldWords(name), ...name.split(/[_.]/).filter((part) => /[A-Z]{2}/.test(part)).map((part) => part.toLowerCase().replace(/[0-9]+/g, ""))];
  return words.some(identifies) ? `field "${name}" can identify a person, an account or a key, so it is never answered` : undefined;
}

function groupField(value: string): string {
  if (Object.hasOwn(LOG_REQUEST_TEXT_FIELDS, value)) return value;
  const why = fieldNameRefusal(value);
  return why === undefined ? value : refuse(why);
}

function selection(value: Row, name: string, fixedSteps?: readonly string[], stepsOptional = false): LogRequestSelection {
  if (value.where !== undefined && !isObject(value.where)) refuse(`${name}where must be an object of field: value`);
  const where: Record<string, string[]> = {};
  for (const [field, wanted] of Object.entries((value.where ?? {}) as Row)) {
    if (CLASS_FIELDS.has(field)) refuse(`${name}where cannot search ${field}`);
    if (!Object.hasOwn(LOG_REQUEST_TEXT_FIELDS, field)) {
      const why = fieldNameRefusal(field);
      if (why !== undefined) refuse(why);
      const plain = (Array.isArray(wanted) ? wanted : [wanted]).every((v) => typeof v === "number" || typeof v === "boolean" || v === "true" || v === "false");
      if (!plain && !isWordField(field)) refuse(`${name}where takes only numbers, true or false, and the text fields that the guide lists; "${field.slice(0, 40)}" is not one of them`);
    }
    where[field] = strings(wanted, `${name}where.${field}`, 20);
  }
  if (fixedSteps !== undefined) return { steps: [...fixedSteps], where };
  const steps = strings(value.steps, `${name}steps`, 20);
  if (steps.length === 0 && !stepsOptional) refuse(`${name}steps must name at least one ledger step`);
  return { steps, where };
}

const KEYS_BY_FORM: Record<LogRequestForm, readonly string[]> = {
  count: ["per"], count_by: ["by", "per", "each"], numbers: ["field", "by", "per", "each"], first_last: [], timeline: ["runs", "tasks"], next: ["then"], repeats: [], loop_blockers: ["where"], main_thread_cpu: [], container_cpu: [], run_child_cpu: ["where"], serve_heap: [],
  open_prs: [], rows: ["fields", "order", "limit", "each"], fields: [], sizes: [],
};
/** The forms that may name no step and then read them all, for a short window. */
const ALL_STEPS_FORMS: readonly LogRequestForm[] = ["rows", "sizes"];
/** The forms that always read the same steps, so a request names none. */
const FIXED_STEPS: Partial<Record<LogRequestForm, readonly string[]>> = {
  repeats: Object.keys(REPEAT_LIMITS), loop_blockers: [DAEMON_LOOP_STALL_STEPS.profile, RUNTIME_LOOP_STALL_PROFILE_STEP],
  main_thread_cpu: [DAEMON_LOOP_STALL_STEPS.cpu!], container_cpu: [CONTAINER_CPU_STEP], run_child_cpu: [RUN_CHILD_CPU_STEP],
  serve_heap: [SERVE_HEAP_PROFILE_STEP, SERVE_HEAP_PROFILE_FAILED_STEP], open_prs: Object.values(OPEN_PR_STEPS),
};

/** Reads one request file. Anything the form does not name is refused with the reason, never ignored. */
export function parseLogRequest(text: string): ParsedLogRequest {
  let instance: string | undefined;
  try {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { ok: false, why: "the request is not valid JSON" };
    }
    if (!isObject(raw)) return { ok: false, why: "the request must be one JSON object" };
    if (typeof raw.instance !== "string" || !/^[a-z0-9-]{1,60}$/.test(raw.instance)) refuse("instance must name the daemon to ask, such as core");
    instance = raw.instance as string;
    const form = LOG_REQUEST_FORMS.find((f) => f === raw.form) ?? refuse(`form must be one of ${LOG_REQUEST_FORMS.join(", ")}`);
    onlyKeys(raw, ["instance", "form", "since", "until", ...(FIXED_STEPS[form] === undefined ? ["steps", "where"] : []), ...KEYS_BY_FORM[form]], `the ${form} form`);
    const request: LogRequest = {
      instance, form, ...selection(raw, "", FIXED_STEPS[form], ALL_STEPS_FORMS.includes(form)), sinceMs: instant(raw.since, "since") - (form === "open_prs" ? OPEN_PRS_MERGE_REACH_MS : 0),
      ...(raw.until === undefined ? {} : { untilMs: instant(raw.until, "until") }),
      by: strings(raw.by, "by", 3).map(groupField), fields: strings(raw.fields, "fields", 10).map(groupField), order: "newest", limit: LOG_REQUEST_LONG_TABLE_ROWS, runs: strings(raw.runs, "runs", 20), tasks: strings(raw.tasks, "tasks", 20),
    };
    if (request.untilMs !== undefined && request.untilMs <= request.sinceMs) refuse("until must be later than since");
    if (form === "count") request.per = raw.per === "hour" || raw.per === "day" ? raw.per : refuse("per must be hour or day");
    if (raw.per !== undefined && form !== "count") request.per = raw.per === "hour" || raw.per === "day" ? raw.per : refuse("per must be hour or day");
    if (raw.each !== undefined) request.each = groupField(typeof raw.each === "string" ? raw.each : refuse("each must name one list field"));
    if (raw.order !== undefined) request.order = raw.order === "oldest" || raw.order === "newest" ? raw.order : refuse("order must be oldest or newest");
    if (raw.limit !== undefined) {
      if (!Number.isSafeInteger(raw.limit) || Number(raw.limit) < 1 || Number(raw.limit) > LOG_REQUEST_LONG_TABLE_ROWS) refuse(`limit must be a whole number from 1 to ${LOG_REQUEST_LONG_TABLE_ROWS}`);
      request.limit = Number(raw.limit);
    }
    if (request.steps.length === 0 && (request.untilMs === undefined || request.untilMs - request.sinceMs > LOG_REQUEST_ALL_STEPS_MS)) {
      refuse(`a request with no steps reads every row, so it needs an until at most ${LOG_REQUEST_ALL_STEPS_MS / 3_600_000} hours after since`);
    }
    if (form === "count_by" && request.by.length === 0) refuse("by must name one to three fields");
    if (form === "timeline" && request.runs.length + request.tasks.length === 0) refuse("timeline needs runs or tasks, up to 20 of each");
    if (form === "numbers") {
      const field = typeof raw.field === "string" ? raw.field : refuse("field must name one number field");
      const why = fieldNameRefusal(field);
      if (why !== undefined) refuse(why);
      request.field = field;
    }
    if (form === "next") {
      const then = isObject(raw.then) ? raw.then : refuse("then must be an object naming the later steps");
      onlyKeys(then, ["steps", "where", "match", "within_minutes", "by"], "then");
      const minutes = then.within_minutes;
      if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) refuse("then.within_minutes must be a number above 0");
      const by = strings(then.by, "then.by", 1).map(groupField)[0];
      request.then = { ...selection(then, "then."), withinMs: (minutes as number) * 60_000, ...(by === undefined ? {} : { by }),
        match: MATCH_FIELDS.find((f) => f === then.match) ?? refuse(`then.match must be one of ${MATCH_FIELDS.join(", ")}`) };
    }
    return { ok: true, request };
  } catch (e) {
    // deliberate: a refusal is the requester's answer; any other error is a defect here and must surface.
    if (e instanceof Refused) return { ok: false, ...(instance === undefined ? {} : { instance }), why: e.message };
    throw e;
  }
}

/** The steps the ledger read must yield for `request`. */
export const logRequestSteps = (request: LogRequest): string[] => [...new Set([...request.steps, ...(request.then?.steps ?? [])])];

/** A copy that shares no memory with the string it was cut from, so a kept value never holds its whole row alive. */
const detached = (text: string): string => Buffer.from(text, "utf8").toString("utf8");

const SAFE_VALUE = /^[\w .:/#+,()[\]<>-]{1,120}$/;
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
/** A listed text value as an answer may print it. */
function printable(value: string): string {
  return SAFE_VALUE.test(value) && automationRedactionViolation(value) === undefined ? detached(value) : "(withheld)";
}

/** A free-text reason as its class: ids, shas and numbers collapse, the detail drops, and what is left is cut. An
 *  error phrase that went with the dropped part is put back in square brackets, so it is never folded away. */
export function logRequestClass(text: string): string {
  const cls = reasonClass(PRIVATE_IN_REASON.reduce((said, [found, mask]) => said.replace(found, mask), text)).replace(/\s+/g, " ").slice(0, CLASS_CHARS);
  const shown = cls === "" || EMAIL.test(cls) || automationRedactionViolation(cls) !== undefined ? "(withheld)" : detached(cls);
  const kept = knownErrors(shown);
  const lost = knownErrors(text).filter((e) => !kept.includes(e));
  return lost.length === 0 ? shown : `${shown} [${lost.join(", ")}]`;
}

function rawField(row: Row, field: string): unknown {
  let at: unknown = row;
  for (const part of field.split(".")) {
    if (!isObject(at) || !Object.hasOwn(at, part)) return undefined;
    at = at[part];
  }
  return at;
}

/** One listed text field of one row, unprinted; undefined when the row does not carry it. */
function textField(row: Row, field: string): string | undefined {
  for (const key of LOG_REQUEST_TEXT_FIELDS[field] ?? []) {
    const value = Object.hasOwn(row, key) ? row[key] : undefined;
    if (field === "pr_number" && typeof value === "string") {
      const n = /(?:^|\/pull\/)([1-9][0-9]*)$/.exec(value)?.[1];
      if (n !== undefined) return n;
      continue;
    }
    if (typeof value === "string" && value !== "") return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

/** One group value: a listed text field, a reason class, or a true/false field asked for by name. */
function groupValue(row: Row, field: string): string {
  if (Object.hasOwn(LOG_REQUEST_TEXT_FIELDS, field)) {
    const text = textField(row, field);
    if (text === undefined) return "(none)";
    return CLASS_FIELDS.has(field) ? logRequestClass(text) : printable(text);
  }
  const value = rawField(row, field);
  if (value === undefined || value === null) return "(none)";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return Number.isFinite(value) ? round(value) : "(not a number)";
  if (typeof value === "string" && isClassField(field)) return logRequestClass(value);
  if (!isWordField(field) && !isClassField(field) && !LIST_FIELDS.has(lastPart(field))) return "(a text field that is not on the list)";
  if (typeof value === "string") return wordOf(value);
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) return "(not one word)";
  const words = [...new Set(value as string[])].sort().map(wordOf);
  return words.length === 0 ? "(empty)" : [...words.slice(0, LIST_WORDS), ...(words.length > LIST_WORDS ? [`${words.length - LIST_WORDS} more`] : [])].join(" + ");
}
/** The lists of words an answer may print. */
const LIST_FIELDS: ReadonlySet<string> = new Set(["reasons", "busy_reasons", "blockers", "red_checks", "signals", "tiers", "worker_classes", "main_changed_own_files"]);
const wordOf = (value: string): string => (!WORD.test(value) ? "(not one word)" : NAMES_A_PERSON.test(value) ? "(withheld)" : printable(value));
const lastPart = (field: string): string => field.slice(field.lastIndexOf(".") + 1);
/** Whether a field holds free text, which is answered as a class. */
const isClassField = (field: string): boolean => CLASS_FIELDS.has(lastPart(field));
const isWordField = (field: string): boolean => LOG_REQUEST_WORD_FIELDS.has(lastPart(field));
/** A listed field as `where` compares it: exactly, and never printed. */
const comparable = (row: Row, field: string): string => {
  if (Object.hasOwn(LOG_REQUEST_TEXT_FIELDS, field)) return textField(row, field) ?? "";
  const value = rawField(row, field);
  return typeof value === "number" || typeof value === "boolean" || (typeof value === "string" && isWordField(field)) ? String(value) : "";
};

const matches = (row: Row, want: LogRequestSelection & { form?: LogRequestForm }): boolean => typeof row.step === "string" &&
  (want.steps.length === 0 || want.steps.includes(row.step) || (want.form === "repeats" && stepEndsIn(row.step, REPEAT_ERROR_ENDS))) &&
  Object.entries(want.where).every(([field, values]) => values.includes(comparable(row, field)));

export interface LogRequestTable { title: string; columns: string[]; rows: string[][]; leftOut: number }
export interface LogRequestResult { facts: string[]; tables: LogRequestTable[] }

const round = (n: number): string => String(Number(n.toPrecision(8)));
const table = (title: string, columns: string[], rows: string[][], most = LOG_REQUEST_TABLE_ROWS): LogRequestTable =>
  ({ title, columns, rows: rows.slice(0, most), leftOut: Math.max(0, rows.length - most) });

/** A table with reason or error classes in `classAt`. An error phrase only on rows past the table's end is counted in a fact. */
function classTable(title: string, columns: string[], rows: string[][], classAt: readonly number[], countAt: number): { table: LogRequestTable; facts: string[] } {
  const lost = new Map<string, number>();
  for (const r of rows.slice(LOG_REQUEST_TABLE_ROWS)) for (const e of new Set(classAt.flatMap((i) => knownErrors(r[i]!)))) lost.set(e, (lost.get(e) ?? 0) + Number(r[countAt]));
  return { table: table(title, columns, rows),
    facts: lost.size === 0 ? [] : [`Known errors in table rows that are not printed: ${[...lost].map(([e, n]) => `${e} (${n})`).join(", ")}`] };
}

/** The nearest-rank percentile of an ascending list. */
const rank = (sorted: Float64Array, p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
const SPREAD_COLUMNS = ["rows", "sum", "min", "p5", "median", "p90", "max"];
function spread(values: readonly number[]): string[] {
  const sorted = Float64Array.from(values).sort();
  return [String(sorted.length), round(sorted.reduce((a, b) => a + b, 0)), round(sorted[0]!), round(rank(sorted, 0.05)), round(rank(sorted, 0.5)), round(rank(sorted, 0.9)), round(sorted.at(-1)!)];
}

/** Counts of value tuples. A rare class folds into "other" when the counts are read, never while they grow. */
class GroupCounts {
  readonly #counts = new Map<string, number>();
  /** With `per`, the first value of every tuple is the row's hour or day. */
  constructor(fields: readonly string[], readonly label: RareLabel, readonly per?: string) { this.fields = per === undefined ? fields : [per, ...fields]; }
  readonly fields: readonly string[];
  add(row: Row, period?: string): void {
    const own = period === undefined ? this.fields : this.fields.slice(1);
    const key = JSON.stringify([...(period === undefined ? [] : [period]), ...own.map((f) => groupValue(row, f))]);
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
  }
  /** Tuples with their counts, most rows first, plus how many rows had a rare class. */
  read(): { rows: string[][]; other: number } {
    const entries = [...this.#counts].map(([key, n]) => ({ values: JSON.parse(key) as string[], n }));
    let other = 0;
    const folded = new Map<string, number>();
    const totals = this.fields.map((f, i) => {
      const seen = new Map<string, number>();
      if (isClassField(f)) for (const e of entries) seen.set(e.values[i]!, (seen.get(e.values[i]!) ?? 0) + e.n);
      return seen;
    });
    for (const { values, n } of entries) {
      let rare = false;
      const shown = values.map((v, i) => {
        if (!isClassField(this.fields[i]!) || !foldsAway(v, totals[i]!.get(v) ?? 0)) return v;
        const text = this.label(v);
        rare ||= text === RARE;
        return text;
      });
      if (rare) other += n;
      const key = JSON.stringify(shown);
      folded.set(key, (folded.get(key) ?? 0) + n);
    }
    const rows = [...folded].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, n]) => [...(JSON.parse(key) as string[]), String(n)]);
    if (this.per !== undefined) rows.sort((a, b) => a[0]!.localeCompare(b[0]!));
    return { rows, other };
  }
  table(title: string): { table: LogRequestTable; facts: string[] } {
    const { rows, other } = this.read();
    const facts = this.fields.some(isClassField) ? [`Rows whose reason or error class was too rare to print ("other"): ${other}`] : [];
    const classAt = this.fields.flatMap((f, i) => (isClassField(f) ? [i] : []));
    const made = classTable(title, [...this.fields, "rows"], rows, classAt, this.fields.length);
    return { table: made.table, facts: [...facts, ...made.facts] };
  }
}

interface Fold { add(row: Row, ms: number, line: string): void; result(): LogRequestResult }

function countFold(request: LogRequest): Fold {
  const perPeriod = new Map<string, number>();
  const width = request.per === "hour" ? 13 : 10;
  return {
    add(_row, ms) {
      const period = fixedClock(ms).iso().slice(0, width);
      perPeriod.set(period, (perPeriod.get(period) ?? 0) + 1);
    },
    result: () => ({ facts: [], tables: [table(`Rows per ${request.per} (UTC)`, [String(request.per), "rows"],
      [...perPeriod].sort((a, b) => a[0].localeCompare(b[0])).map(([p, n]) => [detached(p), String(n)]))] }),
  };
}

/** The hour or day of `ms`, as the first group of a form that was asked for one. */
const periodOf = (request: LogRequest, ms: number): string => fixedClock(ms).iso().slice(0, request.per === "hour" ? 13 : 10);
/** Groups in time order when they start with a period, else most rows first. */
const inOrder = (request: LogRequest, rows: string[][], countAt: number): string[][] =>
  request.per === undefined ? rows : rows.sort((a, b) => a[0]!.localeCompare(b[0]!) || Number(b[countAt]) - Number(a[countAt]));

function countByFold(request: LogRequest, label: RareLabel): Fold {
  const groups = new GroupCounts(request.by, label, request.per);
  return {
    add: (row, ms) => groups.add(row, request.per === undefined ? undefined : periodOf(request, ms)),
    result: () => { const t = groups.table(`Rows by ${[...(request.per === undefined ? [] : [request.per]), ...request.by].join(", ")}`); return { facts: t.facts, tables: [t.table] }; },
  };
}

function numbersFold(request: LogRequest, label: RareLabel): Fold {
  const by = request.by;
  const groups = new Map<string, number[]>();
  let absent = 0;
  return {
    add(row, ms) {
      const value = rawField(row, request.field!);
      const n = typeof value === "boolean" ? Number(value) : value;
      if (typeof n !== "number" || !Number.isFinite(n)) { absent++; return; }
      const group = JSON.stringify([...(request.per === undefined ? [] : [periodOf(request, ms)]), ...by.map((f) => groupValue(row, f))]);
      const list = groups.get(group);
      if (list === undefined) groups.set(group, [n]); else list.push(n);
    },
    result() {
      const lead = request.per === undefined ? 0 : 1;
      const classAt = by.flatMap((f, i) => (isClassField(f) ? [i + lead] : []));
      const seen = new Map<string, number>();
      const read = [...groups].map(([key, values]) => ({ cells: JSON.parse(key) as string[], values }));
      for (const { cells, values } of read) for (const i of classAt) seen.set(`${i} ${cells[i]!}`, (seen.get(`${i} ${cells[i]!}`) ?? 0) + values.length);
      const kept = new Map<string, number[]>();
      let other = 0;
      for (const { cells, values } of read) {
        let rare = false;
        const shown = cells.map((v, i) => {
          if (!classAt.includes(i) || !foldsAway(v, seen.get(`${i} ${v}`)!)) return v;
          const text = label(v);
          rare ||= text === RARE;
          return text;
        });
        if (rare) other += values.length;
        const key = JSON.stringify(shown);
        kept.set(key, [...(kept.get(key) ?? []), ...values]);
      }
      const columns = [...(request.per === undefined ? [] : [request.per]), ...by];
      const rows = [...kept].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
        .map(([key, values]) => [...(columns.length === 0 ? ["all"] : JSON.parse(key) as string[]), ...spread(values)]);
      const width = Math.max(1, columns.length);
      const made = classTable(`${request.field} (true counts as 1)`, [...(columns.length === 0 ? ["group"] : columns), ...SPREAD_COLUMNS], inOrder(request, rows, width), classAt, width);
      return { facts: [`Rows where ${request.field} is not a number or true/false: ${absent}`,
        ...(classAt.length > 0 ? [`Rows whose reason or error class was too rare to print ("other"): ${other}`] : []), ...made.facts],
        tables: [made.table] };
    },
  };
}

function firstLastFold(): Fold {
  const seen = new Map<string, { first: number; last: number; rows: number }>();
  return {
    add(row, ms) {
      const step = row.step as string;
      const at = seen.get(step) ?? { first: ms, last: ms, rows: 0 };
      seen.set(step, { first: Math.min(at.first, ms), last: Math.max(at.last, ms), rows: at.rows + 1 });
    },
    result: () => ({ facts: [], tables: [table("First and last seen (UTC)", ["step", "rows", "first", "last"], [...seen]
      .sort((a, b) => a[0].localeCompare(b[0])).map(([step, s]) => [printable(step), String(s.rows), fixedClock(s.first).iso(), fixedClock(s.last).iso()]))] }),
  };
}

const TIMELINE_FIELDS = Object.keys(LOG_REQUEST_TEXT_FIELDS).filter((f) => !CLASS_FIELDS.has(f) && f !== "repo");
function timelineFold(request: LogRequest): Fold {
  const kept: Array<{ ms: number; cells: string[] }> = [];
  return {
    add(row, ms) {
      if (!request.runs.includes(textField(row, "run_id") ?? "") && !request.tasks.includes(textField(row, "task_id") ?? "")) return;
      kept.push({ ms, cells: TIMELINE_FIELDS.map((f) => groupValue(row, f)) });
    },
    result() {
      kept.sort((a, b) => a.ms - b.ms);
      const used = TIMELINE_FIELDS.map((_, i) => kept.some((k) => k.cells[i] !== "(none)"));
      return { facts: [], tables: [table("The named runs and tasks in time order (UTC)", ["time", ...TIMELINE_FIELDS.filter((_, i) => used[i])],
        kept.map((k) => [fixedClock(k.ms).iso(), ...k.cells.filter((_, i) => used[i])]), LOG_REQUEST_LONG_TABLE_ROWS)] };
    },
  };
}

/** TUNED: how long before its `since` an `open_prs` request starts to read, only to see merges. A sweep pass that began before the merge writes its look
 *  after it: 25 minutes later for core 25901 (2026-12-31). A window that began between the two listed the merged pull request as open. */
export const OPEN_PRS_MERGE_REACH_MS = 2 * 60 * 60_000;

/** W1-T20392: who moves each open pull request next, so a session leaves alone what the fleet still repairs. */
function openPrsFold(request: LogRequest): Fold {
  const answer = openPrAnswer({ prOf: (row) => textField(row, "pr_number"), word: groupValue, iso: (ms) => fixedClock(ms).iso() });
  const askedFromMs = request.sinceMs + OPEN_PRS_MERGE_REACH_MS;
  const mergedBefore = new Set<string>();
  return {
    add(row, ms) {
      if (ms >= askedFromMs) answer.add(row, ms);
      else if (row.step === OPEN_PR_STEPS.closed && row.state === "merged") mergedBefore.add(textField(row, "pr_number") ?? "");
    },
    result() {
      const rows = answer.rows().filter(([pr]) => !mergedBefore.has(pr!));
      return { facts: [`Pull requests that ended in the window and are not listed: ${answer.closed()}`,
        `"leave it" holds for ${OPEN_PR_FLEET_TIME_MS / 3_600_000} hours after a repair became due: a push or a task record edit by hand before that repeats work that the fleet has under way`],
        tables: [table("Open pull requests, the newest first (UTC)", [...OPEN_PR_COLUMNS], rows)] };
    },
  };
}

/** W1-T19735: the matching rows themselves, as their times and the asked fields. A rare class reads "other" as everywhere. */
function rowsFold(request: LogRequest, label: RareLabel): Fold {
  const columns = ["step", ...(request.fields.length === 0 ? TIMELINE_FIELDS : request.fields).filter((f) => f !== "step")];
  const classes = columns.map((f) => (isClassField(f) ? new Map<string, number>() : undefined));
  const first = request.order === "oldest" ? 1 : -1;
  let kept: Array<{ ms: number; n: number; cells: string[] }> = [];
  let n = 0;
  const cut = (): void => { kept = kept.sort((a, b) => first * (a.ms - b.ms || a.n - b.n)).slice(0, request.limit); };
  return {
    add(row, ms) {
      const cells = columns.map((f) => groupValue(row, f));
      classes.forEach((seen, i) => seen?.set(cells[i]!, (seen.get(cells[i]!) ?? 0) + 1));
      kept.push({ ms, n: n++, cells });
      if (kept.length >= request.limit * 4) cut();
    },
    result() {
      cut();
      let other = 0;
      const rows = kept.map((k) => k.cells.map((v, i) => {
        if (classes[i] === undefined || !foldsAway(v, classes[i].get(v)!)) return v;
        const text = label(v);
        if (text === RARE) other++;
        return text;
      }));
      const used = columns.map((_, i) => request.fields.length > 0 || rows.some((cells) => cells[i] !== "(none)"));
      const made = table(`The ${request.order} rows (UTC)`, ["time", ...columns.filter((_, i) => used[i])],
        rows.map((cells, at) => [fixedClock(kept[at]!.ms).iso(), ...cells.filter((_, i) => used[i])]), LOG_REQUEST_LONG_TABLE_ROWS);
      return { facts: [...(n > kept.length ? [`Rows that match but are not listed: ${n - kept.length}. For more, ask again with ${request.order === "oldest" ? "since" : "until"} at the last time listed`] : []),
        ...(classes.some((seen) => seen !== undefined) ? [`Reasons or errors in the list that were too rare to print ("other"): ${other}`] : [])], tables: [made] };
    },
  };
}

/** W1-T19735: what a step's rows carry, by name. A value never prints, and neither does a name that is data or could point at a person. */
function fieldsFold(): Fold {
  interface Seen { rows: number; bytes: number; kinds: Set<string> }
  const steps = new Map<string, { rows: number; bytes: number; names: Map<string, Seen> }>();
  const walk = (value: Row, path: string, names: Map<string, Seen>, depth: number): void => {
    for (const [key, v] of Object.entries(value)) {
      if (v === undefined || v === null) continue;
      const name = `${path}${detached(key)}`;
      const seen = names.get(name) ?? { rows: 0, bytes: 0, kinds: new Set<string>() };
      seen.rows++;
      seen.bytes += Buffer.byteLength(JSON.stringify(v));
      seen.kinds.add(Array.isArray(v) ? (v.some(isObject) ? "list, ask with each" : "list") : typeof v);
      // A map keyed by data would grow one name for each value it ever held; past the limit its new names are not kept.
      if (names.has(name) || [...names.keys()].filter((k) => k.startsWith(path) && !k.slice(path.length).includes(".")).length <= FIELD_NAMES_PER_OBJECT || path === "") names.set(name, seen);
      if (depth < 3 && isObject(v)) walk(v, `${name}.`, names, depth + 1);
      if (depth === 1 && Array.isArray(v)) for (const element of v.filter(isObject).slice(0, 1)) walk(element, `${name}[].`, names, 3);
    }
  };
  return {
    add(row, _ms, line) {
      const step = row.step as string;
      const at = steps.get(step) ?? { rows: 0, bytes: 0, names: new Map<string, Seen>() };
      steps.set(detached(step), at);
      at.rows++;
      at.bytes += Buffer.byteLength(line);
      walk(row, "", at.names, 1);
    },
    result() {
      let hidden = 0;
      const rows: string[][] = [];
      for (const [step, { names, rows: all }] of [...steps].sort((a, b) => a[0].localeCompare(b[0]))) {
        const under = new Map<string, number>();
        const parent = (name: string): string => name.slice(0, Math.max(0, name.lastIndexOf(".") + 1));
        for (const name of names.keys()) under.set(parent(name), (under.get(parent(name)) ?? 0) + 1);
        for (const [name, seen] of [...names].sort((a, b) => b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]))) {
          const plain = name.replaceAll("[]", "");
          const byData = [...under].some(([path, n]) => path !== "" && n > FIELD_NAMES_PER_OBJECT && name.startsWith(path));
          if (byData || (fieldNameRefusal(plain) !== undefined && !Object.hasOwn(LOG_REQUEST_TEXT_FIELDS, plain))) { hidden++; continue; }
          rows.push([printable(step), name, [...seen.kinds].sort().join(" or "), answerKind(plain, seen.kinds), String(seen.rows), `${seen.rows === all ? "every row" : `${Math.round((100 * seen.rows) / all)}%`}`, String(seen.bytes)]);
        }
      }
      return { facts: [`Names left out, because they are data or can identify a person, an account or a key: ${hidden}`],
        tables: [table("The fields of each step, the largest first", ["step", "field", "holds", "answers as", "rows", "of its rows", "bytes"], rows, LOG_REQUEST_LONG_TABLE_ROWS)] };
    },
  };
}

/** How an answer would print a field, so a reader knows what to ask for. */
function answerKind(name: string, kinds: ReadonlySet<string>): string {
  if (isClassField(name)) return "a counted class";
  if (Object.hasOwn(LOG_REQUEST_TEXT_FIELDS, name)) return "its value";
  if ([...kinds].every((k) => k === "number" || k === "boolean")) return "its value";
  if (kinds.has("string")) return isWordField(name) ? "its value when that is one word" : "nothing: a text";
  return kinds.has("list") && LIST_FIELDS.has(lastPart(name)) ? "its words" : "nothing itself";
}

/** W1-T19735: how many rows and bytes each step wrote. */
function sizesFold(): Fold {
  const steps = new Map<string, { rows: number; bytes: number; most: number }>();
  return {
    add(row, _ms, line) {
      const bytes = Buffer.byteLength(line) + 1;
      const step = row.step as string;
      const at = steps.get(step);
      if (at === undefined) { steps.set(detached(step), { rows: 1, bytes, most: bytes }); return; }
      at.rows++;
      at.bytes += bytes;
      at.most = Math.max(at.most, bytes);
    },
    result() {
      const all = [...steps.values()].reduce((sum, s) => ({ rows: sum.rows + s.rows, bytes: sum.bytes + s.bytes }), { rows: 0, bytes: 0 });
      return { facts: [`All steps together: ${all.rows} rows, ${all.bytes} bytes`],
        tables: [table("Rows and bytes by step, the largest first", ["step", "rows", "bytes", "share of bytes", "bytes per row", "largest row"], [...steps]
          .sort((a, b) => b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]))
          .map(([step, s]) => [printable(step), String(s.rows), String(s.bytes), `${((100 * s.bytes) / all.bytes).toFixed(1)}%`, String(Math.round(s.bytes / s.rows)), String(s.most)]), LOG_REQUEST_LONG_TABLE_ROWS)] };
    },
  };
}

function nextFold(request: LogRequest, label: RareLabel): Fold {
  const then = request.then!;
  const firsts: Array<{ key: string; ms: number; n: number }> = [];
  const later = new Map<string, Array<{ ms: number; n: number; value: string }>>();
  let unkeyed = 0;
  let n = 0;
  return {
    add(row, ms) {
      n++;
      const key = textField(row, then.match);
      const isFirst = matches(row, request) && ms < (request.untilMs ?? Infinity);
      if (key === undefined) { if (isFirst) unkeyed++; return; }
      const held = detached(key);
      if (isFirst) firsts.push({ key: held, ms, n });
      if (!matches(row, then)) return;
      const entry = { ms, n, value: then.by === undefined ? "" : groupValue(row, then.by) };
      const list = later.get(held);
      if (list === undefined) later.set(held, [entry]); else list.push(entry);
    },
    result() {
      for (const list of later.values()) list.sort((a, b) => a.ms - b.ms || a.n - b.n);
      const gaps: number[] = [];
      const values = new Map<string, number>();
      for (const first of firsts) {
        const next = later.get(first.key)?.find((l) => l.ms >= first.ms && l.n !== first.n);
        if (next === undefined || next.ms - first.ms > then.withinMs) continue;
        gaps.push((next.ms - first.ms) / 1_000);
        values.set(next.value, (values.get(next.value) ?? 0) + 1);
      }
      const facts = [`First rows: ${firsts.length + unkeyed}`, `First rows with no ${then.match}: ${unkeyed}`,
        `First rows followed within ${round(then.withinMs / 60_000)} minutes: ${gaps.length}`];
      const tables = gaps.length === 0 ? [] : [table("Seconds from the first row to the next one", SPREAD_COLUMNS, [spread(gaps)])];
      if (then.by !== undefined) {
        const rareClass = (v: string, c: number) => isClassField(then.by!) && foldsAway(v, c);
        const shown = new Map<string, number>();
        for (const [v, c] of values) { const text = rareClass(v, c) ? label(v) : v; shown.set(text, (shown.get(text) ?? 0) + c); }
        if (isClassField(then.by)) facts.push(`Rows whose reason or error class was too rare to print ("other"): ${shown.get("other") ?? 0}`);
        const made = classTable(`The next row by ${then.by}`, [then.by, "rows"],
          [...shown].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([v, c]) => [v, String(c)]), isClassField(then.by) ? [0] : [], 1);
        facts.push(...made.facts);
        tables.push(made.table);
      }
      return { facts, tables };
    },
  };
}

const word = (row: Row, field: string): string | undefined => typeof row[field] === "string" && row[field] !== "" ? printable(row[field]) : undefined;

/** How the attempt that `row` ends came out, and for which task or pull request; undefined when it succeeded or names none. */
function endingWithoutSuccess(row: Row): { ending: string; subject: string } | undefined {
  const made = (ending: string | undefined, subject: string | undefined) => ending === undefined || subject === undefined ? undefined : { ending, subject: printable(subject) };
  if (row.step === "fix.done") {
    const subtype = word(row, "subtype");
    if (subtype !== undefined && subtype !== "success") return made(subtype, textField(row, "pr_number"));
    const outcome = word(row, "fix_outcome");
    return outcome === "FIXED" || outcome === "FLAKE" ? undefined : made(outcome, textField(row, "pr_number"));
  }
  if (row.step === "dispatch_hold.release") return row.outcome === "refused" ? made("refused", word(row, "hold_task")) : undefined;
  const verdict = word(row, "verdict");
  if (verdict !== undefined && REPEAT_SUCCESS_VERDICTS.has(verdict)) return undefined;
  const reason = textField(row, "reason") ?? textField(row, "error");
  // What follows a bracket names one proof or one byte count, so it would split one cause into many.
  const cls = reason === undefined ? undefined : logRequestClass(reason.replace(/\b[A-Z][A-Z0-9]*-T\d+\b/g, "<task>")).split(/ ?[([]/)[0]!;
  return made(verdict === undefined ? undefined : cls === undefined || cls === "" ? verdict : `${verdict}: ${cls}`, textField(row, "task_id"));
}

const commonest = (counts: ReadonlyMap<string, number>): [string, number] => [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]!;

/** W1-T18568: how often one task or pull request ended the same way without success. */
function repeatsFold(): Fold {
  const ends = new Map<string, number>();
  const endings = new Map<string, Map<string, number>>();
  const errors = new Map<string, { hours: Map<string, number>; classes: Map<string, number> }>();
  return {
    add(row, ms) {
      const step = row.step as string;
      if (REPEAT_LIMITS[step] === undefined) {
        const seen = errors.get(step) ?? { hours: new Map<string, number>(), classes: new Map<string, number>() };
        const hour = fixedClock(ms).iso().slice(0, 13);
        const reason = textField(row, "reason") ?? textField(row, "error");
        const cls = reason === undefined ? "(none)" : logRequestClass(reason);
        seen.hours.set(hour, (seen.hours.get(hour) ?? 0) + 1);
        seen.classes.set(cls, (seen.classes.get(cls) ?? 0) + 1);
        errors.set(step, seen);
        return;
      }
      ends.set(step, (ends.get(step) ?? 0) + 1);
      const end = endingWithoutSuccess(row);
      if (end === undefined) return;
      const key = JSON.stringify([step, end.ending]);
      const subjects = endings.get(key) ?? new Map<string, number>();
      subjects.set(end.subject, (subjects.get(end.subject) ?? 0) + 1);
      endings.set(key, subjects);
    },
    result() {
      let other = 0;
      const rows = [...endings].flatMap(([key, subjects]) => {
        const [step, ending] = JSON.parse(key) as [string, string];
        const total = [...subjects.values()].reduce((a, b) => a + b, 0);
        if (ending.includes(": ") && foldsAway(ending, total)) { other += total; return []; }
        const [subject, most] = commonest(subjects);
        return [[step, ending, String(total), String(subjects.size), String(most), subject]];
      }).sort((a, b) => Number(b[4]) - Number(a[4]) || a[1]!.localeCompare(b[1]!));
      // One row per step, not one per reason: a task repairs the code that writes the step. Below the limit nothing is printed.
      for (const [step, { hours, classes }] of [...errors].sort((a, b) => a[0].localeCompare(b[0]))) {
        const total = [...hours.values()].reduce((a, b) => a + b, 0);
        if (total < REPEAT_ERROR_LIMIT.rows || hours.size < REPEAT_ERROR_LIMIT.hours) continue;
        const [cls, n] = commonest(classes);
        // The newest hour, not the fullest: it tells the scout whether the fault still goes on.
        const [hour, last] = [...hours].sort((a, b) => b[0].localeCompare(a[0]))[0]!;
        ends.set(step, total);
        rows.push([printable(step), foldsAway(cls, n) ? "other" : cls, String(total), String(hours.size), String(last), hour]);
      }
      return { facts: [...[...new Set([...Object.keys(REPEAT_LIMITS), ...ends.keys()])].map((step) => `Ends of ${step}: ${ends.get(step) ?? 0}`), `Rows whose reason class was too rare to print: ${other}`],
        tables: [table("Endings without success", [...REPEAT_COLUMNS], rows)] };
    },
  };
}

const OTHER_CODE = "(other code)";
const REPO_FILE_PLACE = /^(?:src|scripts|packages)\//;
/** The callers of one heap line that an answer prints. */
const HEAP_CALLERS_SHOWN = 4;
const FRAME_NAME = /^(?:(?:async|static|get|set) )*#?[A-Za-z_$][\w$]*(?:\.#?[\w$]+)*$/;

/** A profiled function's name when it has the shape of one, so nothing else that a row holds there is printed. */
function frameName(value: unknown): string {
  if (value === "(anonymous)") return value;
  return typeof value === "string" && value.length <= 80 && FRAME_NAME.test(value) && automationRedactionViolation(value) === undefined ? value : "(unnamed)";
}

const seconds = (ms: number): string => (ms / 1_000).toFixed(1);
type StallMs = (value: unknown) => number;
const RANKING_COLUMNS = ["step", "function", "file", "stalls", "seconds", "share of blocked time", "longest in one stall"];
const CPU_COLUMNS = ["step", "function", "file", "rows", "seconds", "share of busy time", "longest in one row"];

/** The frames in one list of the stall rows, ranked by the time they held each loop. */
class FrameRanking {
  readonly #held = new Map<string, { stalls: number; ms: number; longest: number }>();
  /** `nested` frames call each other, so of two with one name in one stall only the longer counts. */
  constructor(readonly list: string, readonly time: "self_ms" | "total_ms", readonly nested = false) {}
  /** Adds one row; false when it names no frame here. */
  add(row: Row, stallMs: StallMs): boolean {
    const frames = Array.isArray(row[this.list]) ? row[this.list] as unknown[] : [];
    const inRow = new Map<string, number>();
    for (const value of frames) {
      const frame = isObject(value) ? value : {};
      const place = framePlace(frame);
      const named = JSON.stringify([row.step, ...(place === undefined ? [OTHER_CODE, "-"] : [frameName(frame.function), place])]);
      if (this.#held.size < LOOP_BLOCKER_FRAMES && !this.#held.has(named)) this.#held.set(detached(named), { stalls: 0, ms: 0, longest: 0 });
      const key = this.#held.has(named) ? named : JSON.stringify([row.step, `(frames after the first ${LOOP_BLOCKER_FRAMES})`, "-"]);
      const ms = stallMs(frame[this.time]);
      const before = inRow.get(key) ?? 0;
      inRow.set(key, this.nested ? Math.max(before, ms) : before + ms);
    }
    for (const [key, ms] of inRow) {
      const held = this.#held.get(key) ?? { stalls: 0, ms: 0, longest: 0 };
      this.#held.set(key, { stalls: held.stalls + 1, ms: held.ms + ms, longest: Math.max(held.longest, ms) });
    }
    return frames.length > 0;
  }
  tables(title: string, blockedMs: (step: string) => number, columns: string[] = RANKING_COLUMNS): LogRequestTable[] {
    const rows = [...this.#held].sort((a, b) => b[1].ms - a[1].ms || a[0].localeCompare(b[0])).map(([key, { stalls, ms, longest }]) => {
      const [step, name, place] = JSON.parse(key) as [string, string, string];
      const blocked = blockedMs(step);
      return [step, name, place, String(stalls), seconds(ms), blocked === 0 ? "-" : `${(100 * ms / blocked).toFixed(1)}%`, seconds(longest)];
    });
    return rows.length === 0 ? [] : [table(title, columns, rows, LOOP_BLOCKER_TABLE_ROWS)];
  }
}

/** The times of one stall row that its loop's line adds up, by column. */
const STALL_TIMES = { blocked: "lag_ms", profiled: "profiled_ms", "in sync children": "sync_spawn_ms", unattributed: "unattributed_ms", "before the profile": "unprofiled_ms" } as const;

/** A time a profile row holds. A day is longer than any of them, so one broken number cannot swamp the sums. */
const usableMs = (value: unknown): number | undefined => (typeof value === "number" && value >= 0 && value <= 86_400_000 ? value : undefined);

/** The times of one CPU row that add up, by column. */
const CPU_TIMES = { profiled: "profiled_ms", busy: "busy_ms", "collecting garbage": "gc_ms", "native code": "native_ms", unread: "unread_ms" } as const;

/** W1-T19097: what a main thread spends its CPU on, stalls and all, from the rows its profiler writes. */
function mainThreadCpuFold({ empty, frames }: { empty: string; frames: number }): Fold {
  const callers = new FrameRanking("top_callers", "self_ms");
  const inclusive = new FrameRanking("top_inclusive", "total_ms", true);
  const garbage = new FrameRanking("gc_callers", "self_ms");
  const totals = Object.values(CPU_TIMES).map(() => 0);
  let rows = 0;
  let unusable = 0;
  const cpuMs: StallMs = (value) => {
    const ms = usableMs(value);
    if (ms === undefined) unusable++;
    return ms ?? 0;
  };
  return {
    add(row) {
      rows++;
      Object.values(CPU_TIMES).forEach((field, i) => { totals[i]! += cpuMs(row[field]); });
      for (const ranking of [callers, inclusive, garbage]) ranking.add(row, cpuMs);
    },
    result() {
      if (rows === 0) return { facts: [empty], tables: [] };
      const busyMs = (): number => totals[1]!;
      return {
        facts: [`Each row keeps only its ${frames} costliest functions, so every time in a ranking is a lower bound`,
          `Times that were missing or unusable, counted as 0: ${unusable}`,
          "Garbage collection is booked to the code that ran just before it, which over many samples is the code that makes the garbage",
          "Time in sync children counts as busy, though the thread only waits for them", `Code outside this repository, its packages and Node reads "${OTHER_CODE}"`],
        tables: [table("Time of the main thread, in seconds", ["rows", ...Object.keys(CPU_TIMES)], [[String(rows), ...totals.map(seconds)]]),
          ...callers.tables("Functions by CPU, with the builtins they called", busyMs, CPU_COLUMNS),
          ...inclusive.tables("Functions with everything they called", busyMs, CPU_COLUMNS),
          ...garbage.tables("Functions that ran when garbage was collected", busyMs, CPU_COLUMNS)],
      };
    },
  };
}

const daemonThreadCpuFold = (): Fold => mainThreadCpuFold({ frames: THREAD_USE_FRAMES,
  empty: "No CPU row is recorded in this window. The first one comes about half an hour after a boot." });

/** What run children spent their CPU on: each kind's totals, then the rankings of their main threads. */
function runChildCpuFold(): Fold {
  const kinds = new Map<string, number[]>();
  const thread = mainThreadCpuFold({ empty: "No run child has written a CPU row in this window. One child in eight writes one, as it ends.", frames: RUN_CHILD_CPU_FRAMES });
  return {
    add(row, ms, line) {
      const kind = word(row, "kind") ?? "(none)";
      const sums = kinds.get(kind) ?? [0, 0, 0, 0];
      sums[0]!++;
      ["wall_ms", "cpu_ms", "children_cpu_ms"].forEach((field, i) => { sums[i + 1]! += usableMs(row[field]) ?? 0; });
      kinds.set(kind, sums);
      thread.add(row, ms, line);
    },
    result() {
      const { facts, tables } = thread.result();
      const rows = [...kinds].sort((a, b) => b[1][2]! + b[1][3]! - a[1][2]! - a[1][3]!).map(([kind, [n, ...times]]) => [kind, String(n), ...times.map(seconds)]);
      return { facts, tables: rows.length === 0 ? tables : [table("Run children by kind, in seconds", ["kind", "children", "wall", "own CPU", "CPU of programs they waited for"], rows, LOOP_BLOCKER_TABLE_ROWS), ...tables] };
    },
  };
}

/** What the processes of the daemon's container used its CPU for, from the census rows. */
function containerCpuFold(): Fold {
  const rankings = { "Work": new Map<string, number>(), "Programs": new Map<string, number>(), "Programs of each work": new Map<string, number>() };
  const columns = { "Work": ["work"], "Programs": ["program"], "Programs of each work": ["work", "program"] };
  const totals = [0, 0, 0, 0];
  let rows = 0;
  let unusable = 0;
  const ms = (value: unknown): number => {
    // A container's cores add up, so a long window can hold more than a day of CPU; only a number is asked of it here.
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
    unusable++;
    return 0;
  };
  const name = (value: unknown): string => (typeof value === "string" ? printable(value) : "(withheld)");
  return {
    add(row) {
      rows++;
      [row.window_ms, row.container_ms, row.attributed_ms, row.omitted_ms].forEach((value, i) => { totals[i]! += ms(value); });
      for (const value of Array.isArray(row.lines) ? row.lines as unknown[] : []) {
        const line = isObject(value) ? value : {};
        const [work, program, used] = [name(line.work), name(line.program), ms(line.cpu_ms)];
        for (const [title, names] of [["Work", [work]], ["Programs", [program]], ["Programs of each work", [work, program]]] as const) {
          const held = rankings[title];
          let key = JSON.stringify(names);
          if (!held.has(key) && held.size >= LOOP_BLOCKER_FRAMES) key = JSON.stringify(names.map(() => "(other)"));
          held.set(detached(key), (held.get(key) ?? 0) + used);
        }
      }
    },
    result() {
      if (rows === 0) return { facts: ["No CPU census row is recorded in this window. The first one comes about half an hour after a boot."], tables: [] };
      const [windowMs, containerMs, attributedMs, omittedMs] = totals as [number, number, number, number];
      const share = (used: number): string => (attributedMs === 0 ? "-" : `${(100 * used / attributedMs).toFixed(1)}%`);
      const cores = (used: number): string => (windowMs === 0 ? "-" : (used / windowMs).toFixed(2));
      return {
        facts: [`Each row keeps only its ${CONTAINER_CPU_LINES} costliest lines, so every time in a ranking is a lower bound`,
          `"${ENDED_CHILDREN}" is the time of a program's children that no listing saw, or saw only before their last seconds`,
          `Times that were missing or unusable, counted as 0: ${unusable}`],
        tables: [table("CPU of the container, in seconds", ["rows", "window", "container", "attributed", "not in a ranking", "cores in use"],
          [[String(rows), ...[windowMs, containerMs, attributedMs, omittedMs].map(seconds), cores(containerMs)]]),
        ...Object.entries(rankings).map(([title, held]) => table(title, [...columns[title as keyof typeof columns], "seconds", "share of attributed", "cores"],
          [...held].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, used]) => [...JSON.parse(key) as string[], seconds(used), share(used), cores(used)]),
          LOOP_BLOCKER_TABLE_ROWS))],
      };
    },
  };
}

/** The live heap of serve's main thread, from the newest reading: a heap is held, not spent, so readings never add up. */
function serveHeapFold(): Fold {
  let newest: { row: Row; ms: number } | undefined;
  let readings = 0;
  let failed = 0;
  const bytes = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
  const mib = (value: number): string => (value / 1_048_576).toFixed(1);
  const place = (value: unknown): { name: string; file: string } => {
    const frame = isObject(value) ? value : {};
    if (frame.url === undefined && frame.module === undefined) return { name: frameName(frame.function), file: "(native)" };
    const file = framePlace(frame);
    return file === undefined ? { name: OTHER_CODE, file: "-" } : { name: frameName(frame.function), file };
  };
  return {
    add(row, ms) {
      if (row.step === SERVE_HEAP_PROFILE_FAILED_STEP) { failed++; return; }
      readings++;
      if (newest === undefined || ms > newest.ms) newest = { row, ms };
    },
    result() {
      const facts = [`Readings that failed: ${failed}`];
      if (newest === undefined) return { facts: ["No heap reading of serve is recorded in this window. A server writes one half an hour after it starts.", ...facts], tables: [] };
      const { row, ms } = newest;
      const sampled = bytes(row.sampled_live_bytes);
      const share = (held: number): string => (sampled === 0 ? "-" : `${(100 * held / sampled).toFixed(1)}%`);
      const files = new Map<string, number>();
      const chains = (Array.isArray(row.top) ? row.top as unknown[] : []).map((value) => {
        const frame = isObject(value) ? value : {};
        const held = bytes(frame.live_bytes);
        const path = [frame, ...(Array.isArray(frame.callers) ? frame.callers as unknown[] : [])].map(place);
        // A builtin or a package allocates for whoever called it, so the bytes go to the nearest file of this repository.
        const owner = path.find(({ file }) => REPO_FILE_PLACE.test(file))?.file ?? path[0]!.file;
        files.set(owner, (files.get(owner) ?? 0) + held);
        return [path[0]!.name, path[0]!.file, mib(held), share(held), path.slice(1, 1 + HEAP_CALLERS_SHOWN).map(({ name, file }) => `${name} ${file}`).join(" < ")];
      });
      return {
        facts: [`The newest of ${readings} readings, written ${fixedClock(ms).iso()}`, ...facts,
          `Heap in use at the reading: ${mib(bytes(row.heap_used_bytes))} MiB; held by sampled objects: ${mib(sampled)} MiB; pause: ${bytes(row.read_ms)} ms`,
          "The functions cover nine tenths of the sampled heap; each stands for what it allocated and something still holds"],
        tables: [table("Files by the heap that their calls allocated, in MiB", ["file", "held", "share"],
          [...files].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([file, held]) => [file, mib(held), share(held)]), LOOP_BLOCKER_TABLE_ROWS),
        table("Functions by the heap they allocated, in MiB", ["function", "file", "held", "share", "called by, nearest first"], chains, LOOP_BLOCKER_TABLE_ROWS)],
      };
    },
  };
}

/** Where each loop's thread was during its stalls. A row from before the profiler read this adds nothing, so its silence is never a zero. */
class StalledThreadTime {
  readonly #loops = new Map<string, { stalls: number; queued: number; faults: number; ms: number[] }>();

  add(row: Row): void {
    const [blocked, ran] = [usableMs(row.lag_ms), usableMs(row.cpu_ms)];
    if (blocked === undefined || ran === undefined) return;
    const queued = usableMs(row.run_queue_ms);
    const children = usableMs(row.sync_spawn_ms) ?? 0;
    const step = row.step as string;
    const loop = this.#loops.get(step) ?? { stalls: 0, queued: 0, faults: 0, ms: [0, 0, 0, 0, 0, 0] };
    // Without the kernel's queue time, a wait for a CPU cannot be told from any other wait, so it is named as neither.
    const rest = Math.max(0, blocked - ran - (queued ?? 0) - children);
    const times = [blocked, ran, queued ?? 0, children, ...(queued === undefined ? [0, rest] : [rest, 0])];
    this.#loops.set(step, { stalls: loop.stalls + 1, queued: loop.queued + (queued === undefined ? 0 : 1),
      faults: loop.faults + (usableMs(row.process_major_faults) ?? 0), ms: loop.ms.map((ms, i) => ms + times[i]!) });
  }

  tables(): LogRequestTable[] {
    if (this.#loops.size === 0) return [];
    return [table("Where the loop's thread was in those stalls, in seconds",
      ["step", "stalls that say", "blocked", "running", "waiting for a CPU", "in sync children", "waiting for something else", "waiting, the kernel does not say for what", "pages read from disk by the process"],
      [...this.#loops].sort((a, b) => a[0].localeCompare(b[0])).map(([step, { stalls, queued, faults, ms: [blocked, ran, wait, children, rest, unsaid] }]) => {
        const known = (ms: number): string => queued === 0 ? "not known" : seconds(ms);
        return [step, String(stalls), seconds(blocked!), seconds(ran!), known(wait!), seconds(children!), known(rest!), seconds(unsaid!), String(faults)];
      }))];
  }
}

/** What blocked the event loops of the daemon and of serve, from the profile that each stall leaves. */
function loopBlockersFold(): Fold {
  const loops = new Map<string, { stalls: number; longest: number; ms: number[] }>();
  const callers = new FrameRanking("top_callers", "self_ms");
  const inclusive = new FrameRanking("top_inclusive", "total_ms", true);
  const spawns = new FrameRanking("sync_spawn_callers", "self_ms");
  const thread = new StalledThreadTime();
  let unusable = 0;
  let unnamed = 0;
  const stallMs: StallMs = (value) => {
    const ms = usableMs(value);
    if (ms === undefined) unusable++;
    return ms ?? 0;
  };
  return {
    add(row) {
      const step = row.step as string;
      const loop = loops.get(step) ?? { stalls: 0, longest: 0, ms: Object.keys(STALL_TIMES).map(() => 0) };
      const times = Object.values(STALL_TIMES).map((field) => stallMs(row[field]));
      loops.set(step, { stalls: loop.stalls + 1, longest: Math.max(loop.longest, times[0]!), ms: loop.ms.map((ms, i) => ms + times[i]!) });
      if (!callers.add(row, stallMs)) unnamed++;
      inclusive.add(row, stallMs);
      spawns.add(row, stallMs);
      thread.add(row);
    },
    result() {
      if (loops.size === 0) return { facts: ["No loop stall is recorded in this window. A profiler that failed records none until the next restart."], tables: [] };
      const blockedMs = (step: string): number => loops.get(step)!.ms[0]!;
      return {
        facts: [`Each row keeps only its ${LOOP_STALL_TOP_FRAMES} longest callers and frames, so every time in a ranking is a lower bound`,
          `Stalls whose row names no caller: ${unnamed}`, `Times that were missing or unusable, counted as 0: ${unusable}`,
          "The profile also covers synchronous children, so the times of a loop overlap; unattributed is what neither one covers",
          `Code outside this repository, its packages and Node reads "${OTHER_CODE}"`],
        tables: [table("Stalls of each loop, in seconds", ["step", "stalls", "longest", ...Object.keys(STALL_TIMES)], [...loops]
          .sort((a, b) => a[0].localeCompare(b[0])).map(([step, l]) => [step, String(l.stalls), seconds(l.longest), ...l.ms.map(seconds)])),
        ...thread.tables(),
        ...callers.tables("Functions that held the loop, with the builtins they called", blockedMs),
        ...inclusive.tables("Functions with everything they called", blockedMs),
        ...spawns.tables("Functions that waited for a synchronous child process", blockedMs)],
      };
    },
  };
}

interface LogRequestWindow { sinceMs: number; untilMs: number }
export interface LogRequestRead { files: number; unread: number; coldArchives: number;
  /** When the first and the last archive that could not be read were cut: which part of the window is missing (W1-T19762). */
  unreadCuts?: readonly [first: string, last: string] }
export interface LogRequestAnswer extends LogRequestResult { read: LogRequestRead & { rows: number; replayed: number; undated: number; newest?: string } }

interface RequestFold {
  /** This form describes the rows of the log themselves, so a summary row is one row. */
  asWritten: boolean;
  wants(row: Row): number | undefined; add(row: Row, ms: number, line: string, replay: boolean): void; answer(read: LogRequestRead): LogRequestAnswer;
}

/**
 * The folds of every request in one read (W1-T18374). `add` takes each parsed row with its raw line: a line already seen is a
 * replay that rotation carried forward, and counts once in each fold. The seen lines are shared, so a second request for the
 * same rows adds no copy of them. Only aggregates, listed values and 12 bytes per line are ever kept.
 */
export function logRequestFolds(requests: readonly LogRequest[], publicWords: (texts: readonly string[]) => Map<string, string> = () => new Map()): { windows: LogRequestWindow[]; add(row: Row, line: string): void; answers(readOf: (request: LogRequest) => LogRequestRead): LogRequestAnswer[] } {
  let labels = new Map<string, string>();
  let unlabelled = new Set<string>();
  const label: RareLabel = (cls) => {
    const text = labels.get(cls);
    if (text === undefined) unlabelled.add(cls);
    return text === undefined ? RARE : `rare: ${text}`;
  };
  const folds = requests.map((request) => requestFold(request, label));
  const lines = new Set<string>();
  return {
    windows: requests.map(requestWindow),
    add(row, line) {
      let replay: boolean | undefined;
      // W1-T19727, W1-T19728: a summary row counts as the starts or the webhook deliveries it stands for, but is one row in the log.
      const starts = routedStarts(row).flatMap(loggedDeliveries);
      for (const fold of folds) for (const one of fold.asWritten ? [row] : starts) {
        const ms = fold.wants(one);
        if (ms === undefined) continue;
        if (replay === undefined) {
          const print = createHash("sha256").update(line).digest().toString("latin1", 0, 12);
          replay = lines.has(print);
          if (!replay) lines.add(print);
        }
        fold.add(one, ms, line, replay);
      }
    },
    answers(readOf) {
      const answer = (): LogRequestAnswer[] => folds.map((fold, i) => fold.answer(readOf(requests[i]!)));
      unlabelled = new Set();
      const first = answer();
      if (unlabelled.size === 0) return first;
      // One look through the code for all rare classes of the read, and only when there is one.
      labels = publicWords([...unlabelled]);
      return labels.size === 0 ? first : answer();
    },
  };
}

/** The times a request takes rows from. A later row may fall after `until`: `next` asks what followed a row inside the window. */
function requestWindow(request: LogRequest): LogRequestWindow {
  return { sinceMs: request.sinceMs, untilMs: request.untilMs === undefined ? Infinity : request.untilMs + (request.then?.withinMs ?? 0) };
}

function requestFold(request: LogRequest, label: RareLabel): RequestFold {
  const fold = { count: countFold, count_by: countByFold, numbers: numbersFold, first_last: firstLastFold, timeline: timelineFold, next: nextFold, repeats: repeatsFold, loop_blockers: loopBlockersFold, main_thread_cpu: daemonThreadCpuFold, container_cpu: containerCpuFold, run_child_cpu: runChildCpuFold, serve_heap: serveHeapFold, open_prs: openPrsFold, rows: rowsFold, fields: fieldsFold, sizes: sizesFold }[request.form](request, label);
  const { untilMs: endMs } = requestWindow(request);
  let rows = 0;
  let replayed = 0;
  let undated = 0;
  let elements = 0;
  let newestMs = -Infinity;
  return {
    asWritten: request.form === "fields" || request.form === "sizes",
    /** The row's time when this request counts it. */
    wants(row) {
      if (!matches(row, request) && !(request.then !== undefined && matches(row, request.then))) return undefined;
      const ms = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
      if (!Number.isFinite(ms)) { undated++; return undefined; }
      return ms < request.sinceMs || ms >= endMs ? undefined : ms;
    },
    add(row, ms, line, replay) {
      if (replay) { replayed++; return; }
      rows++;
      newestMs = Math.max(newestMs, ms);
      if (request.each === undefined) { fold.add(row, ms, line); return; }
      const list = rawField(row, request.each);
      for (const element of Array.isArray(list) ? list : []) {
        if (!isObject(element)) continue;
        elements++;
        fold.add({ ...row, ...element }, ms, line);
      }
    },
    answer: (read) => {
      const { facts, tables } = fold.result();
      return { facts: [...(request.each === undefined ? [] : [`Elements of ${request.each} counted, each as a row with the fields of its row: ${elements}`]), ...facts], tables, read: { ...read, rows, replayed, undated, ...(rows === 0 ? {} : { newest: fixedClock(newestMs).iso() }) } };
    },
  };
}

const cell = (text: string): string => text.replace(/[\\|]/g, "\\$&");

/** The first thing a reader sees when rows are missing: how many files, and which part of the window they hold (W1-T19762). */
function missingRows({ files, unread, unreadCuts, coldArchives }: LogRequestRead): string[] {
  const all = files + unread + coldArchives;
  if (unread + coldArchives === 0) return [];
  const why = [...(unread === 0 ? [] : [`${unread} could not be read${unreadCuts === undefined ? "" : ` (cut from ${unreadCuts[0]} to ${unreadCuts[1]})`}`]),
    ...(coldArchives === 0 ? [] : [`${coldArchives} ${coldArchives === 1 ? "is" : "are"} in cold storage`])];
  return [`**This count is incomplete.** Of ${all} log files in its window, ${why.join(" and ")}. The true counts can be higher. Ask again under a new name.`, ""];
}

/** The answer page. The request is quoted, so a reader needs no second file. */
export function renderLogAnswer(id: string, requestText: string, answer: LogRequestAnswer, at: string): string {
  const { read } = answer;
  const lines = [`# Answer to ${id}`, "", ...missingRows(read), `Answered ${at}.`, "", "```json", requestText.trim(), "```", "",
    `- Ledger files read: ${read.files}`, `- Files that could not be read: ${read.unread}`,
    `- Older archives moved to cold storage and not read: ${read.coldArchives}`,
    `- Rows used: ${read.rows}`, `- Replayed copies skipped: ${read.replayed}`, `- Rows with no time, skipped: ${read.undated}`,
    `- Newest row used: ${read.newest ?? "none"}`, ...answer.facts.map((f) => `- ${f}`)];
  if (read.rows === 0) lines.push("", "No row matched. Check the step names before you read this as zero.");
  for (const t of answer.tables) {
    lines.push("", `## ${t.title}`, "", `| ${t.columns.map(cell).join(" | ")} |`, `|${" --- |".repeat(t.columns.length)}`,
      ...t.rows.map((r) => `| ${r.map(cell).join(" | ")} |`));
    if (t.leftOut > 0) lines.push("", `${t.leftOut} more rows of this table are not printed.`);
  }
  return `${lines.join("\n")}\n`;
}

/** The page for a request that got no count, and why. */
export const renderLogRefusal = (id: string, why: string, at: string): string => `# No answer to ${id}\n\nClosed ${at}.\n\nReason: ${why}\n`;

/** What a request file may be called, for the guide and for the page a file with another name gets. */
export const LOG_REQUEST_NAME_RULE = "A name is 3 to 100 letters, digits, hyphens and underscores, starts with a letter or digit, and ends in .json.";

/** W1-T19739: the form that asks for task ids instead of an answer from the logs, and the most ids one request gets. */
export const TASK_ID_REQUEST_FORM = "reserve_ids";
export const TASK_ID_REQUEST_MOST = 10;
const TASK_ID_GUIDE = `## Get task ids

Commit \`requests/<name>.json\` with only these fields:

\`\`\`json
{"instance": "core", "form": "${TASK_ID_REQUEST_FORM}", "count": 2}
\`\`\`

\`count\` goes up to ${TASK_ID_REQUEST_MOST}, and is 1 when you leave it out. The answer names each \`W1-T\` id and its holder, usually within five minutes.
The core daemon reserves them on origin, so two threads never get the same id. To get more ids, use a new name.
The answer also says how to hold a task that you build yourself, so the fleet does not build it too.
`;

/** The guide kept at the top of the branch, written from this file so it never drifts from what is accepted. */
export function logRequestGuide(): string {
  const text = Object.keys(LOG_REQUEST_TEXT_FIELDS);
  return `# Ask the fleet's ledger a question

Written by the daemon from \`src/lib/log-request.ts\`. Edits here are overwritten.

1. Commit one file to this branch: \`requests/<name>.json\`. ${LOG_REQUEST_NAME_RULE}
2. The daemon you named writes \`seen/<name>.json\` when it picks the request up.
3. The answer lands in \`answers/<name>.md\`. A refused request gets a page there that says why.

A request and its answer are removed a week after the answer. Both stay in the history of this branch.

Waiting requests are answered in up to three shared reads of the logs, by how far back they go: the last two days first, then about
the last week, then older ones. **Ask for a day or less when you can.** A longer window needs more free memory, and it waits or starts
again when the host runs short. To ask again, use a new name.

To get task ids instead of an answer from the logs, see the end of this page.

Every request to the logs has \`instance\` (such as \`core\`, \`console\` or \`site\`; each is answered from its own logs), \`form\`, \`since\`, \`steps\` (up to 20 ledger steps) and, if you like, \`until\` and \`where\`
(exact values of the text fields below but \`reason\` and \`error\`, or of any number or true/false field).

| form | answers | extra fields |
| --- | --- | --- |
| count | rows per period | \`per\`: hour or day |
| rows | the matching rows in time order: each time, and the fields you name. It needs no run or task. The newest ${LOG_REQUEST_LONG_TABLE_ROWS} by default | optional \`fields\` (up to 10), \`order\` (newest or oldest), \`limit\`, \`each\` |
| fields | which fields a step's rows carry, what they hold, how big they are and how an answer prints them. **Ask this first for a step you do not know** | none |
| sizes | rows and bytes of each step | none |
| count_by | rows by up to three fields | \`by\`, optional \`per\` (hour or day) and \`each\` |
| numbers | rows, sum, min, 5th percentile, median, p90 and max of one number | \`field\`, optional \`by\` (up to three), \`per\` and \`each\` |
| first_last | first and last time each step was seen | none |
| timeline | the steps of named runs or tasks in order | \`runs\` or \`tasks\`, up to 20 of each |
| next | what followed each row, and how soon | \`then\`: \`steps\`, \`where\`, \`match\` (${MATCH_FIELDS.join(", ")}), \`within_minutes\`, optional \`by\` |
| repeats | how often one task or pull request ended the same way without success and which error steps came back all day (its steps are fixed, so it takes no \`steps\` or \`where\`) | none |
| loop_blockers | how long the event loops of the daemon and of serve were blocked, which functions held them longest, and whether their threads ran or waited (its steps are fixed, so it takes no \`steps\`; ask for one loop with \`"where": {"step": "${DAEMON_LOOP_STALL_STEPS.profile}"}\`) | none |
| main_thread_cpu | what the daemon's main thread spends its CPU on, and which functions make the garbage it collects (its steps are fixed, so it takes no \`steps\` or \`where\`) | none |
| container_cpu | which work and which programs use the CPU of the daemon's container, from the daemon itself to its reviews, tests and git (its steps are fixed, so it takes no \`steps\` or \`where\`) | none |
| run_child_cpu | what the processes that run builds, fixes, reviews, garden passes and measurements spend their CPU on, by kind and by function; one run in eight reports, and one garden pass or measurement in three (its steps are fixed, so it takes no \`steps\`; ask for one kind with \`"where": {"kind": "measurement"}\`) | none |
| serve_heap | which files and functions allocated what the web server's main heap still holds, from its newest reading (one reading half an hour after each start; its steps are fixed, so it takes no \`steps\` or \`where\`) | none |
| open_prs | for each open pull request: what it waits for, who moves it next, its newest repair and file request, and whether to leave it to the fleet. **Ask this before you push to a fleet pull request or edit its task record**, with \`since\` 6 hours ago (its steps are fixed, so it takes no \`steps\` or \`where\`) | none |

\`rows\` and \`sizes\` may leave \`steps\` out: they then read every step, for at most ${LOG_REQUEST_ALL_STEPS_MS / 3_600_000} hours, and need an \`until\`.
\`each\` names a field that holds a list of objects, such as \`sites\` of \`ledger.rotation_reads\`: every element then counts as a row of its own.

Example:

\`\`\`json
{"instance": "core", "form": "next", "since": "2026-12-22T00:00:00Z", "steps": ["review.posted"],
 "then": {"steps": ["pr.terminal"], "match": "pr_number", "within_minutes": 120, "by": "state"}}
\`\`\`

Text fields you can name: ${text.join(", ")}. \`reason\`, \`error\` and \`stand_down_reason\` come back only as counted classes, and a class seen fewer than ${LOG_REQUEST_RARE_CLASS_ROWS} times reads "other" unless it names a known error or shares words with this repository's code: then it starts with "rare:", those words follow, and "…" stands for the rest.
These text fields can be named too, also as the last part of a nested name, and print when the value is one word: ${[...LOG_REQUEST_WORD_FIELDS].join(", ")}. These lists of words print as well: ${[...LIST_FIELDS].join(", ")}.
Any number or true/false field can be named too, as \`outer.inner\` when it is nested. A name that points at a person, an account or a key is refused.

Use the host desk instead for a fault that needs the rows themselves, or for a fact about the host.

${TASK_ID_GUIDE}`;
}
