/**
 * lib/deployment-control.ts — Serve's half of the operator-approved image recycle (W1-T2867).
 *
 * INVARIANT: Serve reads shared state and writes one signed request. It starts no process and needs no Docker
 * socket, Azure credential or GitHub token. deploy/deployment-supervisor.sh, on the host, is the only consumer.
 * Readiness that is missing, malformed or stale is `unknown`, and `unknown` never enables the action.
 * FALSIFIER: test/deployment-control.test.ts.
 */
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixedClock, systemClock } from "./clock.js";
import type { FleetRuntimeHealth } from "./fleet-runtime-health.js";
import { sendJson } from "./panel-actions.js";
import { verifiedConfirmAction, type Route } from "./service.js";

export const DEPLOYMENT_REQUEST_PATH = "/v1/deployment/request";
/** Names the capability key file serve-container.sh mounts read-only into Serve, and into no other container. */
export const DEPLOYMENT_KEY_FILE_ENV = "RMD_DEPLOY_CAPABILITY_KEY_FILE";
/** How long a confirmed request may wait for the supervisor, whose timer fires every minute. */
export const DEPLOYMENT_REQUEST_TTL_MS = 10 * 60_000;
/** The supervisor touches its heartbeat each tick and every 30 s while deploying; ten missed minutes is dead. */
export const DEPLOYMENT_SUPERVISOR_STALE_MS = 10 * 60_000;
const FUTURE_SKEW_MS = 5 * 60_000;
const MAX_FILE_BYTES = 8 * 1024;
const MIN_KEY_CHARS = 32;

export type DeploymentState = "current" | "build_pending" | "ready" | "deploying" | "succeeded" | "failed" | "unknown";
const STATES: ReadonlySet<string> = new Set<DeploymentState>(["current", "build_pending", "ready", "deploying", "succeeded", "failed", "unknown"]);

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SLUG = /^[a-z][a-z0-9-]{0,63}$/;

/** The supervisor's bounded terminal answer to one request: reason codes only, never arguments, paths or output. */
export interface DeploymentReceipt {
  outcome: "succeeded" | "failed" | "refused";
  finishedAt: string;
  sha?: string;
  digest?: string;
  reason?: string;
}

export interface DeploymentReadiness {
  state: DeploymentState;
  /** True only when the supervisor verified this exact artifact in the registry and it may be requested. */
  actionable: boolean;
  reason?: string;
  sha?: string;
  digest?: string;
  observedAt?: string;
  nextCheckAt?: string;
  receipt?: DeploymentReceipt;
}

export function deploymentPaths(root: string) {
  const dir = join(root, "state", "deployment");
  return {
    dir,
    readiness: join(dir, "readiness.json"),
    beat: join(dir, "supervisor.beat"),
    request: join(dir, "request.json"),
    claimed: join(dir, "request.claimed"),
    receipt: join(dir, "receipt.json"),
  };
}

type FileRead = { kind: "ok"; value: Record<string, unknown> } | { kind: "missing" | "unreadable" | "malformed" };

function readRecord(path: string): FileRead {
  let raw: string;
  try {
    raw = readBoundedFile(path, MAX_FILE_BYTES);
  } catch (error) {
    // A producer that never wrote is distinct from a file this process cannot read.
    return { kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { kind: "malformed" };
    return { kind: "ok", value: value as Record<string, unknown> };
  } catch (error) {
    // A torn or foreign file; the parser's message can echo its content, so only the class is carried.
    return { kind: error instanceof SyntaxError ? "malformed" : "unreadable" };
  }
}

function readBoundedFile(path: string, limit: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("expected a regular file");
    const buffer = Buffer.alloc(limit + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > limit) throw new Error("file exceeds size limit");
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

const matching = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === "string" && pattern.test(value) ? value : undefined;
const instant = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : undefined;

function readReceipt(path: string): DeploymentReceipt | undefined {
  const read = readRecord(path);
  if (read.kind !== "ok" || read.value.version !== 1) return undefined;
  const { outcome } = read.value;
  const finishedAt = instant(read.value.finished_at);
  if ((outcome !== "succeeded" && outcome !== "failed" && outcome !== "refused") || !finishedAt) return undefined;
  const sha = matching(read.value.sha, SHA);
  const digest = matching(read.value.digest, DIGEST);
  const reason = matching(read.value.reason, SLUG);
  return { outcome, finishedAt, ...(sha ? { sha } : {}), ...(digest ? { digest } : {}), ...(reason ? { reason } : {}) };
}

/** Read and judge the supervisor's snapshot. Total: every failure is an `unknown` value with a reason. */
export function readDeploymentReadiness(root: string, nowMs: number): DeploymentReadiness {
  const paths = deploymentPaths(root);
  const receipt = readReceipt(paths.receipt);
  const last = receipt ? { receipt } : {};
  const unknown = (reason: string): DeploymentReadiness => ({ state: "unknown", actionable: false, reason, ...last });

  const read = readRecord(paths.readiness);
  if (read.kind !== "ok") return unknown(read.kind === "missing" ? "no-snapshot" : read.kind);
  const body = read.value;
  if (body.version !== 1 || typeof body.state !== "string" || !STATES.has(body.state) || typeof body.actionable !== "boolean") {
    return unknown("malformed");
  }
  let beatMs: number;
  try {
    const beat = lstatSync(paths.beat);
    if (!beat.isFile()) return unknown("malformed");
    beatMs = beat.mtimeMs;
  } catch (error) {
    // No heartbeat is a supervisor that never ran; any other failure is named apart, and neither is ready.
    return unknown((error as NodeJS.ErrnoException).code === "ENOENT" ? "supervisor-never-ran" : "unreadable");
  }
  if (nowMs - beatMs > DEPLOYMENT_SUPERVISOR_STALE_MS) return unknown("supervisor-stale");
  if (beatMs - nowMs > FUTURE_SKEW_MS) return unknown("clock-skew");

  const sha = matching(body.sha, SHA);
  const digest = matching(body.digest, DIGEST);
  if (body.actionable && (!sha || !digest || (body.state !== "ready" && body.state !== "failed"))) {
    return unknown("malformed");
  }
  const reason = matching(body.reason, SLUG);
  const observedAt = instant(body.observed_at);
  const nextCheckAt = instant(body.next_check_at);
  return {
    state: body.state as DeploymentState,
    actionable: body.actionable,
    ...(reason ? { reason } : {}),
    ...(sha ? { sha } : {}),
    ...(digest ? { digest } : {}),
    ...(observedAt ? { observedAt } : {}),
    ...(nextCheckAt ? { nextCheckAt } : {}),
    ...last,
  };
}

export type CapabilityKey = { ok: true; key: string } | { ok: false; reason: string };

export function readCapabilityKey(env: NodeJS.ProcessEnv = process.env): CapabilityKey {
  const file = env[DEPLOYMENT_KEY_FILE_ENV];
  if (!file) return { ok: false, reason: "capability-key-not-mounted" };
  try {
    const key = readBoundedFile(file, 1024).trim();
    return key.length >= MIN_KEY_CHARS ? { ok: true, key } : { ok: false, reason: "capability-key-invalid" };
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "capability-key-not-mounted" : "capability-key-unreadable" };
  }
}

export interface DeploymentTarget {
  sha: string;
  digest: string;
}

/** The supervisor owns removal, including expired requests. */
function requestPending(paths: ReturnType<typeof deploymentPaths>): boolean {
  try {
    return [paths.request, paths.claimed].some(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return true;
  }
}

/** Write the one signed request, all or nothing. The supervisor recomputes this message byte for byte. */
export function writeDeploymentRequest(
  root: string,
  target: DeploymentTarget,
  key: string,
  nowMs: number,
): { ok: true; expiresAtMs: number } | { ok: false; reason: "request-pending" } {
  const paths = deploymentPaths(root);
  if (requestPending(paths)) return { ok: false, reason: "request-pending" };
  const nonce = randomBytes(16).toString("hex");
  const expiresAtMs = nowMs + DEPLOYMENT_REQUEST_TTL_MS;
  const message = ["rmd-deploy-request-v1", target.sha, target.digest, nonce, nowMs, expiresAtMs].join("\n");
  const body = {
    version: 1,
    sha: target.sha,
    digest: target.digest,
    nonce,
    issued_at_ms: nowMs,
    expires_at_ms: expiresAtMs,
    signature: createHmac("sha256", key).update(message).digest("hex"),
  };
  const staged = `${paths.request}.${nonce}.tmp`;
  const fd = openSync(staged, "wx", 0o644);
  try {
    writeFileSync(fd, `${JSON.stringify(body)}\n`);
    linkSync(staged, paths.request);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return { ok: false, reason: "request-pending" };
  } finally {
    closeSync(fd);
    unlinkSync(staged);
  }
  return { ok: true, expiresAtMs };
}

export interface DeploymentCard {
  title: string;
  state: DeploymentState;
  reason?: string;
  sha?: string;
  digest?: string;
  observedAt?: string;
  nextCheckAt?: string;
  /** Present only when the runtime-contract verdict is `drift`; the verdict itself is `/v1/status`'s `fleetRuntimeHealth`. */
  runtimeAlert?: FleetRuntimeHealth["alert"];
  action: {
    enabled: boolean;
    method: "POST";
    path: string;
    /** The exact body POST /v1/confirm must name, then the request must send. Present only when enabled. */
    payload?: string;
    confirm?: string;
    disabledReason?: string;
  };
  lastReceipt?: DeploymentReceipt;
}

function disabledReason(readiness: DeploymentReadiness, capability: CapabilityKey, pending: boolean): string | undefined {
  const why = readiness.reason ? ` (${readiness.reason})` : "";
  if (readiness.state === "unknown") return `Readiness is unknown${why}: the host supervisor has published nothing current.`;
  if (!readiness.actionable) {
    if (readiness.state === "build_pending") return `The image for this commit is not published yet${why}.`;
    if (readiness.state === "deploying") return "A deployment is in progress.";
    if (readiness.state === "failed") return `Deployment failed${why}. No verified artifact is available for retry.`;
    return `The daemon already runs this image${why}.`;
  }
  if (!capability.ok) return `This console holds no usable deployment capability key (${capability.reason}).`;
  if (pending) return "A confirmed request is already waiting for the host supervisor.";
  return undefined;
}

/** The console's deployment card: the supervisor's snapshot beside the runtime-contract verdict. */
export function deploymentCard(
  root: string,
  readiness: DeploymentReadiness,
  runtime: FleetRuntimeHealth,
  env: NodeJS.ProcessEnv = process.env,
): DeploymentCard {
  const disabled = disabledReason(readiness, readCapabilityKey(env), requestPending(deploymentPaths(root)));
  const { sha, digest } = readiness;
  return {
    title: "Daemon image deployment",
    state: readiness.state,
    ...(readiness.reason ? { reason: readiness.reason } : {}),
    ...(sha ? { sha } : {}),
    ...(digest ? { digest } : {}),
    ...(readiness.observedAt ? { observedAt: readiness.observedAt } : {}),
    ...(readiness.nextCheckAt ? { nextCheckAt: readiness.nextCheckAt } : {}),
    ...(runtime.alert ? { runtimeAlert: runtime.alert } : {}),
    action: {
      enabled: disabled === undefined,
      method: "POST",
      path: DEPLOYMENT_REQUEST_PATH,
      ...(disabled === undefined && sha && digest
        ? { payload: JSON.stringify({ sha, digest }), confirm: `Recycle the daemon onto commit ${sha}, image ${digest}.` }
        : { disabledReason: disabled }),
    },
    ...(readiness.receipt ? { lastReceipt: readiness.receipt } : {}),
  };
}

function parseTarget(payload: string): DeploymentTarget | undefined {
  try {
    const body: unknown = JSON.parse(payload);
    if (typeof body !== "object" || body === null || Object.keys(body).sort().join() !== "digest,sha") return undefined;
    const { sha, digest } = body as Record<string, unknown>;
    return matching(sha, SHA) && matching(digest, DIGEST) ? { sha: sha as string, digest: digest as string } : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined; // not JSON: the caller answers 400
  }
}

/**
 * `POST /v1/deployment/request`: HIGH tier, so dispatch has spent a nonce bound to this exact SHA and digest.
 * It records the signed request and does nothing else; the host supervisor decides whether to act.
 */
export function buildDeploymentRequestRoute(root: string): Route {
  return {
    method: "POST",
    path: DEPLOYMENT_REQUEST_PATH,
    scope: "write",
    tier: "high",
    maxBodyBytes: 512,
    handler: (req, res) => {
      const action = verifiedConfirmAction(req);
      if (action?.method !== "POST" || action.path !== DEPLOYMENT_REQUEST_PATH) {
        sendJson(res, 403, { error: "verified_step_up_confirmation_required" });
        return;
      }
      const target = parseTarget(action.payload);
      if (!target) {
        sendJson(res, 400, { error: "invalid_request", detail: "body must be exactly {sha, digest}" });
        return;
      }
      const nowMs = systemClock.now();
      const readiness = readDeploymentReadiness(root, nowMs);
      if (readiness.state === "unknown" || !readiness.actionable || readiness.sha !== target.sha || readiness.digest !== target.digest) {
        sendJson(res, 409, { error: "deployment_not_ready", state: readiness.state, reason: readiness.reason ?? null });
        return;
      }
      const capability = readCapabilityKey();
      if (!capability.ok) {
        sendJson(res, 503, { error: "deployment_capability_unavailable", reason: capability.reason });
        return;
      }
      const written = writeDeploymentRequest(root, target, capability.key, nowMs);
      if (!written.ok) {
        sendJson(res, 409, { error: "deployment_request_pending" });
        return;
      }
      sendJson(res, 202, { ok: true, requested: target, expiresAt: fixedClock(written.expiresAtMs).iso() });
    },
  };
}
