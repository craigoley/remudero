#!/usr/bin/env bash
# leak-grep — CI tripwire for plaintext secrets committed to the tree
# (MASTER-PLAN §5 TIER 1). Push protection is the hard backstop; this is
# the cheap grep-based check that runs on EVERY PR, not just once at
# spike time. Deliberately a plain grep over a short list of high-signal
# regexes rather than a third-party secret-scanning action — smaller
# supply-chain surface for a check this simple to write and audit.
#
# Scans TRACKED files only (git grep reads from the index, so .gitignore'd
# / untracked paths are already out of scope) at the current commit.
set -euo pipefail

# This file, resolved before the `cd` below: each pattern's label is read back from it.
self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

if repo_root=$(git rev-parse --show-toplevel 2>/dev/null); then
  if ! cd "$repo_root"; then
    echo "leak-grep: ERROR — cannot enter Git worktree; scan incomplete." >&2
    exit 2
  fi
else
  status=$?
  echo "leak-grep: ERROR — git rev-parse failed (exit ${status}); scan incomplete." >&2
  exit 2
fi

# Each pattern targets a real secret FORMAT (fixed prefix / structure), not
# a generic "looks like a password" heuristic — keeps false positives low
# enough that a hit is worth stopping the PR for.
PATTERNS=(
  'AKIA[0-9A-Z]{16}'                                   # AWS access key ID
  '-----BEGIN[[:space:]](RSA|EC|OPENSSH|DSA|PGP)?[[:space:]]?PRIVATE KEY-----' # private key material
  'gh[pousr]_[A-Za-z0-9]{36,255}'                       # GitHub tokens (PAT/OAuth/app/refresh)
  'xox[baprs]-[0-9A-Za-z-]{10,}'                        # Slack tokens
  'AIza[0-9A-Za-z_-]{35}'                               # Google API key
  'sk_live_[0-9A-Za-z]{24,}'                            # Stripe live secret key
  'npm_[A-Za-z0-9]{36}'                                 # npm access token
  'sk-(ant-[0-9A-Za-z_-]{12}|proj-[0-9A-Za-z_-]{11})[0-9A-Za-z_-]*' # Claude or OpenAI key, as short as the risk judge's rule
)

# The trailing comment on a pattern's PATTERNS entry.
label_of() {
  local row
  while IFS= read -r row; do
    if [[ "$row" == "  '$1'"*'# '* ]]; then
      printf '%s' "${row##*# }"
      return
    fi
  done <"$self"
  printf 'unlabelled pattern'
}

# This output lands in CI logs, so it says WHERE a match is and never prints the line or the match
# beyond its first 4 characters. Reads git grep's NUL-separated `-z -n -o` records, so a path holding
# `:` is not mistaken for a field boundary.
report_hits() {
  local pattern=$1 path number match header=0
  while IFS= read -r -d '' path && IFS= read -r -d '' number && IFS= read -r match; do
    if [ "$header" -eq 0 ]; then
      echo "leak-grep: possible secret matching /${pattern}/ ($(label_of "$pattern")):"
      header=1
    fi
    printf '%s:%s: starts "%s" (rest withheld)\n' "$path" "$number" "${match:0:4}"
  done
  if [ "$header" -ne 0 ]; then echo; fi
}

hits=0
for pattern in "${PATTERNS[@]}"; do
  if git grep -IznoE --no-color --no-column -e "$pattern" -- . ':!.github/scripts/leak-grep.sh' 2>/dev/null |
    report_hits "$pattern"; then
    hits=1
  else
    status=${PIPESTATUS[0]}
    # Only 1 means no matches; an invalid pattern or failed Git is not a clean scan.
    if [ "$status" -ne 1 ]; then
      echo "leak-grep: ERROR — git grep failed (exit ${status}); scan incomplete." >&2
      exit 2
    fi
  fi
done

if [ "$hits" -ne 0 ]; then
  echo "leak-grep: FAILED — plaintext secret pattern(s) found above." >&2
  echo "A real secret on a pushed branch is already exposed:" >&2
  echo "rotate it at the provider. Rewording or deleting it does not un-leak it." >&2
  echo "If a match is a genuine false positive, reword it so the pattern no" >&2
  echo "longer matches (a static allowlist would defeat the tripwire)." >&2
  exit 1
fi

echo "leak-grep: clean — no plaintext secret patterns found."
