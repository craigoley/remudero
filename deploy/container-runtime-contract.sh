#!/usr/bin/env bash
# Verify the bind-mount runtime contract of one running Remudero container.
#
# This is deliberately host-side, read-only, and independent of Node, jq, GitHub and provider
# endpoints. It prints exactly one bounded JSON verdict. Expected source paths are used only for
# comparison and are never printed: they can identify credential homes even when their contents
# remain secret.
#
# Usage:
#   container-runtime-contract.sh --container <name> \
#     --expect <host-source> <container-destination> rw|ro [--expect ...]
#
# Exit 0 = healthy, 1 = drift, 2 = Docker inspection unreadable, 64 = invalid invocation. An invalid
# verdict names the rule it broke in "reason": missing-container, unknown-argument, bad-mode,
# unsafe-argument or no-expectation.
#
# W1-T16732: there is no cap on the number of --expect arguments. A fixed MAX_EXPECTATIONS=16 refused
# every recycle once the scratch plan grew past it (2026-12-06), and the reason-less verdict hid why.
# Input stays bounded per argument: safe_argument refuses an over-long or control-character value.

set -u -o pipefail

CONTAINER=""
EXPECT_SOURCES=()
EXPECT_DESTINATIONS=()
EXPECT_MODES=()

json_escape() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '%s' "${value}"
}

safe_argument() {
  local value="$1"
  local max_bytes="$2"
  [ "${#value}" -le "${max_bytes}" ] || return 1
  ! printf '%s' "${value}" | LC_ALL=C grep -q '[[:cntrl:]]'
}

usage_error() {
  printf '{"status":"invalid","container":"","checked":0,"drift":[],"reason":"%s"}\n' "$1"
  exit 64
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --container)
      [ "$#" -ge 2 ] || usage_error missing-container
      CONTAINER="$2"
      shift 2
      ;;
    --expect)
      [ "$#" -ge 4 ] || usage_error unknown-argument
      case "$4" in rw|ro) : ;; *) usage_error bad-mode ;; esac
      safe_argument "$2" 4096 || usage_error unsafe-argument
      safe_argument "$3" 512 || usage_error unsafe-argument
      EXPECT_SOURCES+=("$2")
      EXPECT_DESTINATIONS+=("$3")
      EXPECT_MODES+=("$4")
      shift 4
      ;;
    -h|--help)
      sed -n '1,14p' "$0"
      exit 0
      ;;
    *) usage_error unknown-argument ;;
  esac
done

[ -n "${CONTAINER}" ] || usage_error missing-container
safe_argument "${CONTAINER}" 128 || usage_error unsafe-argument
[ "${#EXPECT_SOURCES[@]}" -gt 0 ] || usage_error no-expectation

MOUNTS_OUTPUT=""
if ! MOUNTS_OUTPUT="$(docker inspect --format '{{range .Mounts}}{{printf "%s\t%s\t%t\n" .Source .Destination .RW}}{{end}}' "${CONTAINER}" 2>/dev/null)"; then
  printf '{"status":"unreadable","container":"%s","checked":%s,"drift":[]}\n' \
    "$(json_escape "${CONTAINER}")" "${#EXPECT_SOURCES[@]}"
  exit 2
fi

DRIFT_JSON=""
DRIFT_COUNT=0
index=0
while [ "${index}" -lt "${#EXPECT_SOURCES[@]}" ]; do
  expected_source="${EXPECT_SOURCES[${index}]}"
  expected_destination="${EXPECT_DESTINATIONS[${index}]}"
  expected_rw=true
  [ "${EXPECT_MODES[${index}]}" = "rw" ] || expected_rw=false
  found_destination=0
  found_source=0
  found_exact=0

  while IFS=$'\t' read -r actual_source actual_destination actual_rw; do
    [ "${actual_destination:-}" = "${expected_destination}" ] || continue
    found_destination=1
    [ "${actual_source:-}" = "${expected_source}" ] || continue
    found_source=1
    if [ "${actual_rw:-}" = "${expected_rw}" ]; then
      found_exact=1
      break
    fi
  done <<EOF_MOUNTS
${MOUNTS_OUTPUT}
EOF_MOUNTS

  if [ "${found_exact}" -ne 1 ]; then
    if [ "${found_destination}" -ne 1 ]; then
      reason="missing"
    elif [ "${found_source}" -ne 1 ]; then
      reason="wrong_source"
    else
      if [ "$expected_rw" = "true" ]; then reason="read_only"; else reason="read_write"; fi
    fi
    if [ "${DRIFT_COUNT}" -gt 0 ]; then DRIFT_JSON="${DRIFT_JSON},"; fi
    DRIFT_JSON="${DRIFT_JSON}{\"destination\":\"$(json_escape "${expected_destination}")\",\"reason\":\"${reason}\"}"
    DRIFT_COUNT=$((DRIFT_COUNT + 1))
  fi
  index=$((index + 1))
done

if [ "${DRIFT_COUNT}" -gt 0 ]; then
  printf '{"status":"drift","container":"%s","checked":%s,"drift":[%s]}\n' \
    "$(json_escape "${CONTAINER}")" "${#EXPECT_SOURCES[@]}" "${DRIFT_JSON}"
  exit 1
fi

printf '{"status":"healthy","container":"%s","checked":%s,"drift":[]}\n' \
  "$(json_escape "${CONTAINER}")" "${#EXPECT_SOURCES[@]}"
