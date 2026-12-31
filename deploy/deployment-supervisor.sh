#!/usr/bin/env bash
# deployment-supervisor — the host side of an operator-approved image recycle (W1-T2867). One bounded tick:
#   1. publish whether the image for the newest baked-path commit is current, build_pending, ready or unknown,
#      from ACR metadata for that exact SHA tag. Nothing is pulled and GitHub is never queried;
#   2. only if Serve left a signed request: claim it, verify it, run deploy/recycle-container.sh --tag <sha>
#      once, verify the image and the provider mounts, and write a terminal receipt.
# INVARIANT the-operator-is-the-lifecycle-authority: this script never creates a request and never retries one.
# Host-private state (nonces, check cadence, logs) is kept outside the daemon's mounts; everything read from the
# shared state directory is treated as written by the daemon. FALSIFIER: test/deployment-supervisor.test.ts.
# Manual deploy/recycle-container.sh and deploy/verify-image.sh use is unchanged.
#
# USAGE: deploy/deployment-supervisor.sh [--instance <name>]
# ENV:   RMD_STATE_DIR RMD_DAEMON_CONTAINER REGISTRY IMAGE RMD_DEPLOY_CHECKOUT RMD_DEPLOY_HOST_DIR
#        RMD_DEPLOY_CAPABILITY_KEY_PATH RMD_DEPLOY_NODE; test seams RMD_DEPLOY_NOW_S,
#        RMD_DEPLOY_RECYCLE, RMD_DEPLOY_VERIFY.
set -uo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTANCE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --instance) INSTANCE="${2:?--instance needs a value}"; shift 2 ;;
    -h|--help) sed -n '1,16p' "$0"; exit 0 ;;
    *) echo "deployment-supervisor: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done
case "${INSTANCE}" in *[!a-zA-Z0-9_-]*) echo "deployment-supervisor: invalid instance name." >&2; exit 2 ;; esac

die() { echo "deployment-supervisor: $1" >&2; exit 2; }
NODE="${RMD_DEPLOY_NODE:-node}"
STATE_DIR="${RMD_STATE_DIR:-${HOME:-/root}/rmd-state}"
CONTAINER="${RMD_DAEMON_CONTAINER:-remudero-daemon}"
REGISTRY="${REGISTRY:-synthwatcholey0620}"
IMAGE="${IMAGE:-remudero}"

# --instance takes its target from the same registry row recycle-container.sh reads.
if [ -n "${INSTANCE}" ]; then
  registry_file="${RMD_INSTANCE_REGISTRY:-${SCRIPT_DIR%/deploy}/.remudero/daemon-instances.yaml}"
  [ -r "${registry_file}" ] || die "instance registry is not readable."
  instance_field() {
    awk -v want="${INSTANCE}" -v field="$1:" '
      { sub(/[[:space:]]+#.*/, "") }
      /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { name = $1; sub(/:$/, "", name); next }
      name == want && /^    [A-Za-z_]+:/ && $1 == field { sub(/^    [A-Za-z_]+:[[:space:]]*/, ""); gsub(/^"|"$/, ""); print; exit }
    ' "${registry_file}"
  }
  STATE_DIR="$(instance_field state_dir)"
  CONTAINER="$(instance_field container_name)"
  image_ref="$(instance_field image)"
  case "${image_ref}" in */*:*) : ;; *) die "instance '${INSTANCE}' declares no registry/name:tag image." ;; esac
  image_ref="${image_ref%:*}"
  REGISTRY="${image_ref%%/*}"
  REGISTRY="${REGISTRY%.azurecr.io}"
  IMAGE="${image_ref#*/}"
  [ -n "${STATE_DIR}" ] && [ -n "${CONTAINER}" ] || die "instance '${INSTANCE}' is missing state_dir or container_name."
fi

[ -d "${STATE_DIR}/state" ] || die "state directory has no state/ -- set RMD_STATE_DIR."
KEY_PATH="${RMD_DEPLOY_CAPABILITY_KEY_PATH:-${HOME:-/root}/.config/remudero/deployment-capability-${INSTANCE:-core}.key}"
HOST_DIR="${RMD_DEPLOY_HOST_DIR:-${HOME:-/root}/.local/state/remudero/deployment-supervisor${INSTANCE:+-${INSTANCE}}}"
SHARED="${STATE_DIR}/state/deployment"
RECYCLE="${RMD_DEPLOY_RECYCLE:-${SCRIPT_DIR}/recycle-container.sh}"
VERIFY="${RMD_DEPLOY_VERIFY:-${SCRIPT_DIR}/verify-image.sh}"

now_s() { printf '%s' "${RMD_DEPLOY_NOW_S:-$(date -u +%s)}"; }

# The daemon can write the shared directory, so a link planted there must not redirect a host write.
[ ! -L "${STATE_DIR}/state" ] && [ ! -L "${SHARED}" ] || die "shared deployment directory is a symlink."
STATE_DIR="$(realpath -e -- "${STATE_DIR}")" || die "state directory could not be resolved."
SHARED="${STATE_DIR}/state/deployment"
mkdir -p "${SHARED}" "${HOST_DIR}/nonces" || die "cannot create the deployment directories."
chmod 700 "${HOST_DIR}" || die "cannot protect the host state directory."
command -v flock >/dev/null 2>&1 || die "flock is required."
exec 9>"${HOST_DIR}/lock"
flock -n 9 || exit 0 # another tick is running
exec 8<"${SHARED}"
[ "$(readlink "/proc/$$/fd/8")" = "${SHARED}" ] || die "shared deployment directory moved."
SHARED="/proc/$$/fd/8"
BEAT="${SHARED}/supervisor.beat"

# Every JSON read and write, and the signature check. The key is read from its file, never passed in argv.
DEPLOY_JS='
const fs = require("node:fs"), crypto = require("node:crypto");
const [command, ...args] = process.argv.slice(1);
const iso = (seconds) => new Date(Number(seconds) * 1000).toISOString();
const atomic = (file, body) => {
  const staged = file + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
  fs.writeFileSync(staged, JSON.stringify(body) + "\n", { flag: "wx", mode: 0o644 });
  try { fs.renameSync(staged, file); } finally {
    fs.rmSync(staged, { force: true });
  }
};
const boundedJson = (file) => {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(4097);
    if (!fs.fstatSync(fd).isFile()) throw new Error("not regular");
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (size === buffer.length) throw new Error("too large");
    return JSON.parse(buffer.toString("utf8", 0, size));
  } finally { fs.closeSync(fd); }
};
const present = (entries) => Object.fromEntries(entries.filter(([, v]) => v !== "" && v !== "-"));
if (command === "digest") {
  const found = JSON.parse(fs.readFileSync(0, "utf8"))?.Descriptor?.digest;
  if (!/^sha256:[0-9a-f]{64}$/.test(found ?? "")) process.exit(1);
  process.stdout.write(found);
} else if (command === "snapshot") {
  const [file, state, reason, sha, digest, actionable, now, next] = args;
  const body = { version: 1, state, actionable: actionable === "true",
    ...present([["reason", reason], ["sha", sha], ["digest", digest], ["next_check_at", Number(next) > 0 ? iso(next) : ""]]) };
  const comparable = (v) => JSON.stringify(Object.entries(v).filter(([k]) => k !== "observed_at").sort());
  let previous;
  try { previous = comparable(boundedJson(file)); } catch (error) { previous = String(error.code); }
  if (previous !== comparable(body)) atomic(file, { ...body, observed_at: iso(now) });
} else if (command === "beat") {
  atomic(args[0], {});
} else if (command === "desired") {
  const { execFileSync } = require("node:child_process");
  const [checkout] = args;
  const git = (...words) => execFileSync("git", [
    "--no-pager", "--no-replace-objects", "-c", "safe.directory=" + checkout,
    "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-c", "protocol.allow=never", "-C", checkout, ...words,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 8000,
    maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } }).trim();
  const fixed = ["deploy/Dockerfile", "deploy/entrypoint.sh", ".dockerignore", "deploy/package.json",
    "deploy/package-lock.json", "deploy/codex-requirements.toml"];
  const list = "src/lib/baked-runtime-inputs.ts";
  const baked = (ref) => [...git("show", ref + ":" + list).matchAll(/"(src\/[^"]+)"/g)].map(match => match[1]);
  const head = git("rev-parse", "--verify", "origin/main^{commit}");
  const paths = [...fixed, ...baked(head), "package-lock.json", "package.json", "packages/**/package.json"];
  const builtSha = (bakedSha) => {
    if (bakedSha === head) return bakedSha;
    // A push can contain the baked change and end at a later commit. The build workflow
    // marks that tip with an annotated image/ tag. Use only locally available main-line tags.
    const tags = git("for-each-ref", "--count=10", "--sort=-creatordate",
      "--format=%(refname:short) %(*objectname)", "refs/tags/image/");
    if (!tags) return bakedSha;
    const published = new Set(tags.split("\n").flatMap(row => {
      const match = /^image\/\d{8}-([0-9a-f]{7}) ([0-9a-f]{40})$/.exec(row);
      return match && match[2].startsWith(match[1]) ? [match[2]] : [];
    }));
    const newer = git("rev-list", "--first-parent", "--max-count=128", bakedSha + ".." + head);
    return newer.split("\n").find(sha => published.has(sha)) ?? bakedSha;
  };
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  const fingerprint = (ref) => {
    try {
      const read = path => JSON.parse(git("show", ref + ":" + path));
      const lock = read("package-lock.json");
      if (!object(lock) || ![2, 3].includes(lock.lockfileVersion) || !object(lock.packages) || !object(lock.packages[""])) return;
      const manifests = new Set(["package.json"]);
      for (const [path, entry] of Object.entries(lock.packages)) {
        if (!object(entry) || (path && entry.link !== true && typeof entry.version !== "string")) return;
        if (entry.link !== true) continue;
        const target = entry.resolved;
        if (typeof target !== "string" || !/^[\w@./-]+$/.test(target) || target.startsWith("/") ||
            target.split("/").includes("..") || !object(lock.packages[target])) return;
        manifests.add(target + "/package.json");
      }
      const inputs = { "package-lock.json": lock };
      for (const path of manifests) {
        inputs[path] = read(path);
        if (!object(inputs[path])) return;
      }
      return JSON.stringify(canonical(inputs));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return undefined;
    }
  };
  // Walk one candidate at a time so a recent build never waits for a scan of older history.
  let ref = head;
  for (let checked = 0; ref && checked < 128; checked++) {
    const sha = git("log", "--first-parent", "-1", "--format=%H", ref, "--", ...paths);
    if (!sha) break;
    const [, parent] = git("rev-list", "--parents", "-n", "1", sha).split(/\s+/);
    ref = parent;
    const changed = parent ? git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only",
      parent, sha, "--", ...paths).split("\n") : [];
    const committedBaked = baked(sha);
    if (!parent || committedBaked.length === 0 || changed.some(path => fixed.includes(path) || committedBaked.includes(path))) {
      process.stdout.write(builtSha(sha));
      break;
    }
    if (!changed.some(path => /^(package(-lock)?\.json|packages\/.+\/package\.json)$/.test(path))) continue;
    const before = fingerprint(parent);
    const after = fingerprint(sha);
    if (before === undefined || after === undefined || before !== after) {
      process.stdout.write(builtSha(sha));
      break;
    }
  }
} else if (command === "receipt") {
  const [file, outcome, sha, digest, reason, now] = args;
  atomic(file, { version: 1, outcome, finished_at: iso(now), ...present([["sha", sha], ["digest", digest], ["reason", reason]]) });
} else if (command === "verify") {
  const [file, keyFile, now] = args;
  const say = (...lines) => { process.stdout.write(lines.join("\n") + "\n"); process.exit(0); };
  let key, body;
  try { key = fs.readFileSync(keyFile, "utf8").trim(); } catch (error) { say("key-unavailable", "-", "-", "-"); }
  if (key.length < 32) say("key-unavailable", "-", "-", "-");
  try { body = boundedJson(file); } catch (error) { say("malformed", "-", "-", "-"); }
  const valid = (text, pattern) => typeof text === "string" && pattern.test(text);
  const sha = valid(body?.sha, /^[0-9a-f]{40}$/) ? body.sha : "-";
  const digest = valid(body?.digest, /^sha256:[0-9a-f]{64}$/) ? body.digest : "-";
  if (body?.version !== 1 || sha === "-" || digest === "-" || !valid(body.nonce, /^[0-9a-f]{32}$/) ||
      !Number.isSafeInteger(body.issued_at_ms) || !Number.isSafeInteger(body.expires_at_ms)) say("malformed", sha, digest, "-");
  if (typeof body.signature !== "string" || body.signature === "") say("unsigned", sha, digest, "-");
  const message = ["rmd-deploy-request-v1", sha, digest, body.nonce, body.issued_at_ms, body.expires_at_ms].join("\n");
  const expected = Buffer.from(crypto.createHmac("sha256", key).update(message).digest("hex"));
  const given = Buffer.from(body.signature);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) say("bad-signature", sha, digest, "-");
  const at = Number(now) * 1000;
  if (at >= body.expires_at_ms || body.issued_at_ms > at + 60000 ||
      body.expires_at_ms <= body.issued_at_ms || body.expires_at_ms - body.issued_at_ms > 600000) {
    say("stale", sha, digest, "-");
  }
  say("ok", sha, digest, body.nonce, body.expires_at_ms);
}
'
js() { "${NODE}" -e "${DEPLOY_JS}" -- "$@"; }

publish() { # <state> <reason|-> <sha|-> <digest|-> <actionable> <next_check_s>
  js snapshot "${SHARED}/readiness.json" "$1" "$2" "$3" "$4" "$5" "$(now_s)" "$6"
}
receipt() { # <outcome> <sha|-> <digest|-> <reason|->
  js receipt "${SHARED}/receipt.json" "$1" "$2" "$3" "$4" "$(now_s)"
}

# ── The desired commit: the newest origin/main commit touching a path acr-build.yml builds on ─────────────
if [ -n "${RMD_DEPLOY_CHECKOUT:-}" ]; then
  CHECKOUT="${RMD_DEPLOY_CHECKOUT}"
else
  . "${SCRIPT_DIR}/scratch-mounts.sh"
  CHECKOUT="$(
    docker() { timeout --kill-after=2s 8s docker "$@"; }
    scratch_live_checkout "${STATE_DIR}" "${CONTAINER}"
  )"
fi
# The daemon writes this checkout, so no setting of its own may make a host git read run a program.
checkout_git() {
  GIT_NO_LAZY_FETCH=1 timeout --kill-after=2s 12s git --no-pager --no-replace-objects \
    -c safe.directory="${CHECKOUT}" -c core.fsmonitor=false -c core.hooksPath=/dev/null \
    -c log.showSignature=false -c protocol.allow=never -C "${CHECKOUT}" "$@"
}
desired_sha() { timeout --kill-after=2s 25s "${NODE}" -e "${DEPLOY_JS}" -- desired "${CHECKOUT}" 2>/dev/null; }

# ── ACR metadata for one exact tag. Prints the digest; 1 = not published, 2 = unreadable. Never pulls. ─────
acr_digest() {
  local ref="${REGISTRY}.azurecr.io/${IMAGE}:$1" out found
  command -v docker >/dev/null 2>&1 || return 2
  if ! out="$(timeout --kill-after=2s 12s docker manifest inspect --verbose "${ref}" 2>&1)"; then
    if printf '%s' "${out}" | grep -qiE 'unauthorized|authentication required|authentication failed|access.*denied|status: 401'; then
      # The registry token expires under a live Azure session: sign in again and read the same tag once.
      . "${SCRIPT_DIR}/acr-login.sh"
      (export -f rmd_acr_login rmd_acr_failure_reason; timeout --kill-after=2s 38s bash -c 'rmd_acr_login "$1"' -- "${REGISTRY}") >/dev/null 2>&1 || return 2
      out="$(timeout --kill-after=2s 12s docker manifest inspect --verbose "${ref}" 2>&1)" || { missing_tag "${out}"; return $?; }
    else
      missing_tag "${out}"
      return $?
    fi
  fi
  found="$(printf '%s' "${out}" | js digest 2>/dev/null)" || return 2
  printf '%s' "${found}"
}
missing_tag() {
  printf '%s' "$1" | grep -qiE 'no such manifest|manifest unknown|manifest_unknown' && return 1
  return 2
}

# The RUNNING daemon image: its build commit and repository digests.
read_running_image() {
  local id
  RUNNING_ID=""
  RUNNING_SHA=""
  RUNNING_DIGESTS=""
  id="$(timeout --kill-after=2s 8s docker inspect --format '{{if .State.Running}}{{.Image}}{{end}}' "${CONTAINER}" 2>/dev/null)" || return 0
  [[ "${id}" =~ ^sha256:[0-9a-f]{64}$ ]] || return 0
  RUNNING_ID="${id}"
  RUNNING_SHA="$(timeout --kill-after=2s 8s docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "${id}" 2>/dev/null || true)"
  RUNNING_DIGESTS="$(timeout --kill-after=2s 8s docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "${id}" 2>/dev/null || true)"
}
running_digest_is() { printf '%s\n' "${RUNNING_DIGESTS}" | grep -qxF "${REGISTRY}.azurecr.io/${IMAGE}@$1"; }
running_is_newer() {
  [ "${RUNNING_SHA}" != "$1" ] && [[ "${RUNNING_SHA}" =~ ^[0-9a-f]{40}$ ]] &&
    checkout_git merge-base --is-ancestor "$1" "${RUNNING_SHA}" 2>/dev/null
}

# Unbuilt or unreadable tags: 5 minutes, 5 minutes again, then doubling to an hour. Persisted, so a restart
# keeps the cadence; a new commit starts over; a found digest is kept, since the tag is immutable.
save_check() {
  printf '%s %s %s %s %s\n' "$1" "$2" "$3" "$4" "$5" > "${HOST_DIR}/check.next" &&
    mv -T "${HOST_DIR}/check.next" "${HOST_DIR}/check"
}

observe() {
  local sha result="-" digest="-" attempts=0 next=0 delay rc found current=0 last_sha="-" last_outcome="-" last_reason="-"
  if ! sha="$(desired_sha)" || ! [[ "${sha}" =~ ^[0-9a-f]{40}$ ]]; then
    publish unknown desired-sha-unreadable - - false 0
    return $?
  fi
  if [ -r "${HOST_DIR}/check" ]; then
    if ! read -r found result digest attempts next < "${HOST_DIR}/check" ||
       [ "${found}" != "${sha}" ] || ! [[ "${attempts}" =~ ^[0-9]+$ && "${next}" =~ ^[0-9]+$ ]]; then
      result="-"; digest="-"; attempts=0; next=0
    fi
  fi
  if [ "${digest}" = "-" ] && [ "$(now_s)" -ge "${next}" ]; then
    found="$(acr_digest "${sha}")"
    rc=$?
    if [ "${rc}" -eq 0 ]; then
      result=found; digest="${found}"; attempts=0; next=0
    else
      if [ "${rc}" -eq 1 ]; then result=missing; else result=unreadable; fi
      attempts=$((attempts + 1))
      delay=300
      if [ "${attempts}" -gt 2 ]; then
        delay=$((300 << (attempts > 7 ? 5 : attempts - 2)))
        [ "${delay}" -le 3600 ] || delay=3600
      fi
      next=$(($(now_s) + delay))
    fi
    save_check "${sha}" "${result}" "${digest}" "${attempts}" "${next}" || return 1
  fi
  read_running_image
  if [ "${digest}" != "-" ] && [ "${RUNNING_SHA}" = "${sha}" ] && running_digest_is "${digest}"; then
    current=1
  elif running_is_newer "${sha}"; then
    current=1
  fi
  [ ! -r "${HOST_DIR}/outcome" ] || read -r last_sha last_outcome last_reason < "${HOST_DIR}/outcome"
  if [ "${last_sha}" = "${sha}" ] && [ "${last_outcome}" = failed ] && [ "${digest}" != "-" ] &&
     { [ "${current}" -eq 0 ] || [ "${RUNNING_SHA}" = "${sha}" ]; }; then
    publish failed "${last_reason}" "${sha}" "${digest}" true 0
  elif [ "${current}" -eq 1 ]; then
    if [ "${last_sha}" = "${sha}" ] && [ "${last_outcome}" = succeeded ]; then
      publish succeeded - "${sha}" "${digest}" false "${next}"
    else
      publish current - "${sha}" "${digest}" false "${next}"
    fi
  elif [ "${digest}" != "-" ]; then
    publish ready - "${sha}" "${digest}" true 0
  elif [ "${result}" = missing ]; then
    publish build_pending tag-not-published "${sha}" - false "${next}"
  else
    publish unknown registry-unreadable "${sha}" - false "${next}"
  fi
}

# ── A claimed, verified request ─────────────────────────────────────────────────────────────────────────
BEAT_PID=""
beat_start() {
  (
    trap 'kill "${sleeper:-}" 2>/dev/null; exit 0' TERM
    while :; do
      js beat "${BEAT}"
      sleep 30 & sleeper=$!
      wait "${sleeper}"
    done
  ) >/dev/null 2>&1 9>&- &
  BEAT_PID=$!
}
beat_stop() {
  [ -n "${BEAT_PID}" ] || return 0
  kill "${BEAT_PID}" 2>/dev/null
  wait "${BEAT_PID}" 2>/dev/null
  BEAT_PID=""
}
trap beat_stop EXIT

# Sets FAILURE to a reason code, or leaves it empty on success. Output stays in host-private logs.
deploy() {
  local sha="$1" digest="$2" expires="$3" rc image_id identity revision pinned_id
  local ref="${REGISTRY}.azurecr.io/${IMAGE}@$2"

  FAILURE=""
  if ! timeout --kill-after=10s 15m docker pull "${ref}" > "${HOST_DIR}/pull.log" 2>&1; then
    FAILURE=image-pull-failed
    return 0
  fi
  identity="$(timeout --kill-after=2s 8s docker image inspect \
    --format '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "${ref}" 2>/dev/null)" || identity=""
  read -r pinned_id revision <<< "${identity}"
  if ! [[ "${pinned_id}" =~ ^sha256:[0-9a-f]{64}$ ]] || [ "${revision}" != "${sha}" ]; then
    FAILURE=pulled-image-mismatch
    return 0
  fi
  if [ "$(($(now_s) * 1000))" -ge "${expires}" ]; then
    FAILURE=approval-expired-before-recycle
    return 0
  fi
  # The recycler's local-image mode keeps this immutable ID through drain, with no tag re-pull.
  local -a target=(--tag "${sha}" --local-image "${pinned_id}")
  [ -z "${INSTANCE}" ] || target+=(--instance "${INSTANCE}")
  RMD_STATE_DIR="${STATE_DIR}" RMD_DAEMON_CONTAINER="${CONTAINER}" REGISTRY="${REGISTRY}" IMAGE="${IMAGE}" \
    "${RECYCLE}" "${target[@]}" > "${HOST_DIR}/recycle.log" 2>&1 8<&- 9>&-
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    if grep -q 'FAILED RUNTIME CONTRACT' "${HOST_DIR}/recycle.log"; then FAILURE=runtime-contract-drift; else FAILURE="recycle-exit-${rc}"; fi
    return 0
  fi
  # The recycler checks its exact launch-selected mounts and exits nonzero on drift.
  if ! grep -q '^recycle-container: runtime contract healthy — {"status":"healthy",' "${HOST_DIR}/recycle.log"; then
    FAILURE=runtime-contract-unreadable
    return 0
  fi
  read_running_image
  if [ "${RUNNING_ID}" != "${pinned_id}" ] || [ "${RUNNING_SHA}" != "${sha}" ] || ! running_digest_is "${digest}"; then
    FAILURE=running-image-mismatch
    return 0
  fi
  # Bind every toolchain probe to the running image ID already matched to the approved digest.
  image_id="${RUNNING_ID}"
  if ! timeout --kill-after=10s 15m "${VERIFY}" --local-image-id "${image_id}" > "${HOST_DIR}/verify.log" 2>&1 8<&- 9>&-; then
    FAILURE=image-verify-failed
    return 0
  fi
  read_running_image
  if [ "${RUNNING_ID}" != "${image_id}" ] || [ "${RUNNING_SHA}" != "${sha}" ] || ! running_digest_is "${digest}"; then
    FAILURE=running-image-mismatch
    return 0
  fi
}

refuse() { # <reason> <sha|-> <digest|->
  echo "deployment-supervisor: request refused ($1); nothing was paused, pulled, stopped or run." >&2
  receipt refused "$2" "$3" "$1"
}

consume_request() {
  local request="${SHARED}/request.json" claimed="${SHARED}/request.claimed" verdict sha digest nonce expires desired fresh rc last_sha last_outcome result reason
  [ -e "${request}" ] || [ -L "${request}" ] || return 0
  ln -P -T "${request}" "${claimed}" 2>/dev/null || return 0 # preserve the pending slot during the claim
  { read -r verdict; read -r sha; read -r digest; read -r nonce; read -r expires; } < <(js verify "${claimed}" "${KEY_PATH}" "$(now_s)" 2>/dev/null)
  [ "${verdict:-}" = ok ] || { refuse "${verdict:-verifier-failed}" "${sha:--}" "${digest:--}"; return $?; }
  find "${HOST_DIR}/nonces" -type f -mmin +1440 -delete 2>/dev/null # far past any request's freshness
  # The claim: created exclusively, before any lifecycle step, so one nonce acts at most once.
  (set -C; : > "${HOST_DIR}/nonces/${nonce}") 2>/dev/null || { refuse replayed "${sha}" "${digest}"; return $?; }
  desired="$(desired_sha)" || desired=""
  [ "${sha}" = "${desired}" ] || { refuse sha-mismatch "${sha}" "${digest}"; return $?; }
  fresh="$(acr_digest "${sha}")"
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    result=unreadable; reason=registry-unreadable
    if [ "${rc}" -eq 1 ]; then result=missing; reason=tag-missing; fi
    refuse "${reason}" "${sha}" "${digest}" || return 1
    # The fresh lookup supersedes the cached digest and starts the persisted retry cadence.
    save_check "${sha}" "${result}" - 1 "$(($(now_s) + 300))" && observe
    return $?
  fi
  if [ "${fresh}" != "${digest}" ]; then
    refuse digest-mismatch "${sha}" "${digest}" || return 1
    save_check "${sha}" found "${fresh}" 0 0 && observe
    return $?
  fi
  read_running_image
  if running_is_newer "${sha}"; then
    refuse already-current "${sha}" "${digest}"
    return $?
  fi
  if [ "${RUNNING_SHA}" = "${sha}" ] && running_digest_is "${digest}"; then
    last_outcome=""
    if [ -f "${HOST_DIR}/outcome" ]; then
      read -r last_sha last_outcome _ < "${HOST_DIR}/outcome"
      [ "${last_sha}" = "${sha}" ] || last_outcome=""
    fi
    [ "${last_outcome}" = failed ] || { refuse already-current "${sha}" "${digest}"; return $?; }
  fi
  [ "$(($(now_s) * 1000))" -lt "${expires}" ] || { refuse stale "${sha}" "${digest}"; return $?; }

  publish deploying - "${sha}" "${digest}" false 0 && js beat "${BEAT}" || return 1
  printf '%s %s\n' "${sha}" "${digest}" > "${HOST_DIR}/active" || return 1
  beat_start
  deploy "${sha}" "${digest}" "${expires}"
  beat_stop
  if [ -z "${FAILURE}" ]; then
    printf '%s succeeded -\n' "${sha}" > "${HOST_DIR}/outcome" &&
      receipt succeeded "${sha}" "${digest}" - || return 1
  else
    printf '%s failed %s\n' "${sha}" "${FAILURE}" > "${HOST_DIR}/outcome" &&
      receipt failed "${sha}" "${digest}" "${FAILURE}" || return 1
    echo "deployment-supervisor: deployment failed (${FAILURE}); see ${HOST_DIR}. A retry needs a new confirmation." >&2
  fi
  rm -f "${HOST_DIR}/active"
  observe
}

clear_claim() {
  local claimed="${SHARED}/request.claimed" request="${SHARED}/request.json" claim_inode
  if claim_inode="$(stat -c '%d:%i' -- "${claimed}" 2>/dev/null)" &&
     [ "$(stat -c '%d:%i' -- "${request}" 2>/dev/null)" = "${claim_inode}" ]; then
    rm -f "${request}" || return 1
  fi
  if [ -d "${claimed}" ] && [ ! -L "${claimed}" ]; then
    rmdir "${claimed}"
  else
    rm -f "${claimed}"
  fi
}

if [ -f "${HOST_DIR}/active" ]; then
  read -r interrupted_sha interrupted_digest < "${HOST_DIR}/active" || die "could not read interrupted deployment."
  printf '%s failed interrupted\n' "${interrupted_sha}" > "${HOST_DIR}/outcome" || die "could not record interrupted deployment."
  receipt failed "${interrupted_sha}" "${interrupted_digest}" interrupted || die "could not write the interrupted receipt."
  rm -f "${HOST_DIR}/active"
fi
clear_claim || die "previous claim could not be cleared."
observe && js beat "${BEAT}" || die "could not publish readiness."
consume_request || die "could not record the deployment."
clear_claim || die "claim could not be cleared."
