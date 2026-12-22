#!/usr/bin/env bash
# codex-history-bound — bound the fleet's Codex thread history in the recycle's stopped window (W1-T14397).
#
# WHY. The Codex home (shared by every instance) keeps a row per thread in state_<n>.sqlite and every
# item of that thread in thread_history_<n>.sqlite. The host's age sweep (deploy/host-update.sh,
# W1-T12409) removes a thread's rollout file after 14 days, but the rows stay: the databases grow
# without bound on the state disk, and their compaction reports `live-rows` forever.
#
# RETENTION SETTING FIRST. The pinned CLI (@openai/codex 0.172.0, deploy/package.json) has no
# retention setting for these databases. Its only history bound, `[history] max_bytes` (with
# `persistence`), caps the message history file history.jsonl, not state_*.sqlite or
# thread_history_*.sqlite. So this step deletes rows itself, and only the rows Codex can no longer use.
#
# WHAT IT DELETES. With PRAGMA foreign_keys=ON and busy_timeout=0, in short transactions of
# CODEX_HISTORY_BATCH threads: each `threads` row not updated in RMD_CODEX_HISTORY_MAX_AGE_DAYS (14)
# whose rollout file is gone, and that thread's rows in thread_items, thread_turns,
# thread_realtime_items and thread_history_projection_state. The history rows go first, so a run
# stopped between the two still finds the thread next time. A thread whose rollout file still
# exists is kept at any age. A rollout path is container-side (/home/node/.codex/...): it counts as
# present at that path, under the Codex home, or under any Codex sessions directory on the data disk
# (this instance's codex-sessions.ready, and RMD_CODEX_SESSIONS_DIR); a path that cannot be read is
# present. A ready file naming a missing directory refuses the whole step.
#
# WHEN. Only when no process holds the files: no running container mounts the Codex home (docker ps +
# inspect), and no database has a -journal file or a non-empty -wal. Otherwise it deletes nothing
# and names the holder (INVARIANT codex-history-pruned-only-when-unheld, for this step);
# deploy/recycle-container.sh section 6.5 is the one caller. On a host where a sibling instance always
# mounts the home this never runs, so the nightly deploy/codex-history-live.mjs prunes by the same rule
# under SQLite's own write lock.
#
# COMPACTION. A database this run deleted rows from, or whose free pages are a quarter of it, is
# VACUUMed only when its filesystem has at least twice its size free; otherwise the skip is reported.
#
# NEVER. It opens only state_*.sqlite and thread_history_*.sqlite. auth.json, config.toml and every
# *.toml, installation_id and .credentials.json are never opened, removed or rewritten (INVARIANT
# codex-login-untouched, the W1-T12409 rule).
#
# REPORT. One line per outcome, "agent history reclaim — <tree>: ...": the threads pruned and the
# bytes freed, or what it could not reach and why. It always returns 0: it never fails a recycle.
#
# USAGE  . codex-history-bound.sh; codex_history_bound <codex-dir> <state-dir>
# SEAMS  RMD_CODEX_HISTORY_DOCKER (docker), RMD_CODEX_HISTORY_DF (df), RMD_CODEX_HISTORY_MAX_AGE_DAYS
#        (14), RMD_CODEX_HISTORY_BUDGET_S (300: deletion stops there, the rest waits for the next
#        window), RMD_CODEX_HISTORY_TIMEOUT_S (900, the hard bound), RMD_CODEX_SESSIONS_DIR.
# Falsifier: test/deploy/the-codex-history-is-bounded-in-the-stopped-window.test.ts.

CODEX_HISTORY_MOUNT_DEST="/home/node/.codex"
CODEX_HISTORY_BATCH=50

codex_history_say() { printf 'recycle-container: agent history reclaim — %s: %s\n' "$1" "$2"; }

# <state-dir>: true when a test process or a temporary state dir would reach a Codex home it did not
# name. A tree from HOME is never walked by a test (the host-update.sh and scratch-mounts.sh rule).
codex_history_refused_home() {
  [ -z "${RMD_CODEX_DIR:-}" ] || return 1
  [ -z "${NODE_TEST_CONTEXT:-}" ] || return 0
  local state_dir="${1%/}" temp_root
  for temp_root in /tmp /var/tmp /private/tmp /var/folders /private/var/folders "${TMPDIR:-}"; do
    [ -n "${temp_root}" ] || continue
    temp_root="${temp_root%/}"
    case "${state_dir}" in "${temp_root}"|"${temp_root}/"*) return 0 ;; esac
  done
  return 1
}

# <codex-dir> <db>...: print the first holder seen, or nothing. A docker that cannot be read holds.
codex_history_holder() {
  local codex="$1" phys names name mounts src db docker_bin="${RMD_CODEX_HISTORY_DOCKER:-docker}"
  shift
  phys="$(cd "${codex}" 2>/dev/null && pwd -P)" || phys="${codex}"
  if ! names="$("${docker_bin}" ps --format '{{.Names}}' 2>/dev/null)"; then
    printf 'docker could not be read, so no container was proved stopped'; return 0
  fi
  for name in ${names}; do
    if ! mounts="$("${docker_bin}" inspect --format '{{range .Mounts}}{{.Source}};{{end}}' "${name}" 2>/dev/null)"; then
      printf 'running container %s could not be inspected' "${name}"; return 0
    fi
    # The Codex home itself, a directory inside it, or a directory that contains it.
    while IFS= read -r -d ';' src; do
      [ -n "${src}" ] || continue
      case "${src%/}/" in "${codex}/"*|"${phys}/"*) ;; *)
        case "${codex}/" in "${src%/}/"*) ;; *)
          case "${phys}/" in "${src%/}/"*) ;; *) continue ;; esac ;;
        esac ;;
      esac
      printf 'running container %s mounts %s' "${name}" "${src}"; return 0
    done <<<"${mounts}"
  done
  for db in "$@"; do
    if [ -e "${db}-journal" ]; then printf '%s-journal exists: a writer holds it or did not finish' "${db}"; return 0; fi
    if [ -s "${db}-wal" ]; then printf '%s-wal is not empty: a writer holds it or did not close' "${db}"; return 0; fi
  done
}

# The pruning and compaction, in node:sqlite. argv: tree maxAgeDays budgetS freeBytes|'' sessionsDir...
# Prints the report lines itself; exits 1 with one reason line on a failure.
CODEX_HISTORY_BOUND_JS='
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const [tree, maxAgeArg, budgetArg, freeArg, ...sessionsDirs] = process.argv.slice(1);
const MOUNT = process.env.CODEX_HISTORY_MOUNT_DEST;
const BATCH = Number(process.env.CODEX_HISTORY_BATCH);
const HISTORY_TABLES = ["thread_items", "thread_turns", "thread_realtime_items", "thread_history_projection_state"];
const say = (s) => console.log(`recycle-container: agent history reclaim — ${tree}: ${s}`);
const human = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : `${(b / 1024).toFixed(1)}KB`);
const sizeOf = (f) => [f, `${f}-wal`].reduce((n, p) => { try { return n + fs.statSync(p).size; } catch { return n; } }, 0);
const dbs = (re) => fs.readdirSync(tree).filter((n) => re.test(n)).sort().map((n) => path.join(tree, n));
const open = (f) => { const db = new DatabaseSync(f); db.exec("PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON"); return db; };
// One short transaction; a failure rolls back only what is still open, and is rethrown.
function tx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; }
}
const tables = (db) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = ?").all("table").map((r) => r.name));
// A path that cannot be stat-ed for any reason but absence is present: a doubt keeps the thread.
function present(p) {
  try { fs.statSync(p); return true; } catch (e) { return !(e && (e.code === "ENOENT" || e.code === "ENOTDIR")); }
}
// A relative or empty path names no file this step can prove gone: it is kept.
function rolloutExists(p) {
  if (!path.isAbsolute(p)) return true;
  const at = [p];
  if (p.startsWith(`${MOUNT}/`)) {
    const rel = p.slice(MOUNT.length + 1);
    at.push(path.join(tree, rel));
    if (rel.startsWith("sessions/")) for (const d of sessionsDirs) at.push(path.join(d, rel.slice("sessions/".length)));
  }
  return at.some(present);
}
function main() {
const stateDbs = dbs(/^state_\d+\.sqlite$/);
const historyDbs = dbs(/^thread_history_\d+\.sqlite$/);
if (stateDbs.length === 0) { say("deleted nothing — no Codex state database (state_*.sqlite) in this tree"); return; }
const before = new Map([...stateDbs, ...historyDbs].map((f) => [f, sizeOf(f)]));
const cutoff = Math.floor(Date.now() / 1000) - Number(maxAgeArg) * 86400;
const touched = new Set();
const deadline = Date.now() + Number(budgetArg) * 1000;
let pruned = 0, kept = 0, threadRows = 0, historyRows = 0, left = 0;
const history = historyDbs.map((f) => { const db = open(f); const have = tables(db); return { f, db, have: HISTORY_TABLES.filter((t) => have.has(t)) }; });
for (const f of stateDbs) {
  const db = open(f);
  if (!tables(db).has("threads")) { db.close(); continue; }
  const gone = [];
  for (const row of db.prepare("SELECT id, rollout_path FROM threads WHERE updated_at < ?").all(cutoff)) {
    if (rolloutExists(String(row.rollout_path))) kept++; else gone.push(String(row.id));
  }
  for (let i = 0; i < gone.length; i += BATCH) {
    const ids = gone.slice(i, i + BATCH);
    const marks = ids.map(() => "?").join(",");
    if (Date.now() >= deadline) { left += gone.length - i; break; }
    for (const h of history) {
      if (h.have.length === 0) continue;
      historyRows += tx(h.db, () => h.have.reduce((n, t) => n + Number(h.db.prepare(`DELETE FROM ${t} WHERE thread_id IN (${marks})`).run(...ids).changes), 0));
      touched.add(h.f);
    }
    const n = tx(db, () => Number(db.prepare(`DELETE FROM threads WHERE id IN (${marks})`).run(...ids).changes));
    threadRows += n; pruned += n;
    touched.add(f);
  }
  db.close();
}
for (const h of history) h.db.close();
const free = freeArg === "" ? NaN : Number(freeArg);
const skipped = [];
for (const f of left > 0 ? [] : [...stateDbs, ...historyDbs]) {
  const size = sizeOf(f);
  const ro = new DatabaseSync(f, { readOnly: true });
  const freePages = Number(ro.prepare("PRAGMA page_size").get().page_size) * Number(ro.prepare("PRAGMA freelist_count").get().freelist_count);
  ro.close();
  if (!touched.has(f) && freePages * 4 < size) continue;
  if (!(free >= 2 * size)) {
    skipped.push(`${path.basename(f)} needs ${2 * size} bytes free, ${Number.isNaN(free) ? "unreadable" : `${free} available`}`);
    continue;
  }
  const db = open(f);
  db.exec("VACUUM");
  db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  db.close();
}
let freed = 0;
for (const [f, b] of before) freed += Math.max(0, b - sizeOf(f));
say(`pruned ${pruned} thread(s) older than ${maxAgeArg}d whose rollout file is gone (${threadRows} thread row(s), ${historyRows} history row(s)); kept ${kept} older thread(s) whose rollout file exists; freed ${freed} bytes (${human(freed)})`);
if (left > 0) say(`could not reach ${left} thread(s) — reason: time-budget (${budgetArg}s spent); they stay for the next stopped window, and compaction waits for it`);
if (skipped.length > 0) say(`could not reach the free pages — reason: insufficient-free-space; compaction skipped (${skipped.join("; ")})`);
}
try { main(); } catch (e) { console.error(`error: ${String((e && e.message) || e).split("\n")[0]}`); process.exit(1); }
'

# <codex-dir> <state-dir>: bound the Codex history in this tree. Always returns 0.
codex_history_bound() {
  local codex="${1%/}" state_dir="$2" ready src holder free_kb free_b="" max_age budget_s rc=0 out timeout_s
  local -a dbs=() sessions=() runner=()
  max_age="${RMD_CODEX_HISTORY_MAX_AGE_DAYS:-14}"
  budget_s="${RMD_CODEX_HISTORY_BUDGET_S:-300}"
  timeout_s="${RMD_CODEX_HISTORY_TIMEOUT_S:-900}"
  case "${max_age}" in ''|*[!0-9]*) max_age=14 ;; esac
  case "${budget_s}" in ''|*[!0-9]*) budget_s=300 ;; esac
  if codex_history_refused_home "${state_dir}"; then
    codex_history_say "${codex}" "skipped — a test process never walks the agent history under HOME; set RMD_CODEX_DIR"; return 0
  fi
  if [ ! -d "${codex}" ]; then codex_history_say "${codex}" "no such directory, skipping"; return 0; fi
  for src in "${codex}"/state_*.sqlite "${codex}"/thread_history_*.sqlite; do
    if [ -f "${src}" ]; then dbs+=("${src}"); fi
  done
  # No state database, nothing to bound: no docker or node is asked.
  if [ ! -f "${dbs[0]-}" ] || [ "${dbs[0]#"${codex}"/state_}" = "${dbs[0]}" ]; then
    codex_history_say "${codex}" "deleted nothing — no Codex state database (state_*.sqlite) in this tree"; return 0
  fi
  holder="$(codex_history_holder "${codex}" "${dbs[@]+"${dbs[@]}"}")"
  if [ -n "${holder}" ]; then
    codex_history_say "${codex}" "deleted nothing — reason: held (${holder})"; return 0
  fi
  ready="${state_dir}/codex-sessions.ready"
  if [ -r "${ready}" ]; then
    src="$(head -n 1 "${ready}")"
    if [ ! -d "${src}" ]; then
      codex_history_say "${codex}" "deleted nothing — reason: sessions-unreachable (${ready} names ${src:-nothing}, which is not a directory, so no rollout was proved gone)"
      return 0
    fi
    sessions+=("${src}")
  fi
  src="${RMD_CODEX_SESSIONS_DIR:-/mnt/rmd/codex-sessions}"
  [ ! -d "${src}" ] || sessions+=("${src}")
  if ! node --no-warnings -e "require('node:sqlite')" >/dev/null 2>&1; then
    codex_history_say "${codex}" "deleted nothing — reason: no-sqlite-engine (no node with node:sqlite on this host)"; return 0
  fi
  free_kb="$("${RMD_CODEX_HISTORY_DF:-df}" -Pk "${codex}" 2>/dev/null | awk 'NR == 2 { print $4 }')" || free_kb=""
  case "${free_kb}" in ''|*[!0-9]*) ;; *) free_b=$((free_kb * 1024)) ;; esac
  if command -v timeout >/dev/null 2>&1; then runner=(timeout "${timeout_s}"); fi
  out="$(CODEX_HISTORY_MOUNT_DEST="${CODEX_HISTORY_MOUNT_DEST}" CODEX_HISTORY_BATCH="${CODEX_HISTORY_BATCH}" SQLITE_TMPDIR="${codex}" \
    "${runner[@]+"${runner[@]}"}" node --no-warnings -e "${CODEX_HISTORY_BOUND_JS}" "${codex}" "${max_age}" "${budget_s}" "${free_b}" \
    "${sessions[@]+"${sessions[@]}"}" 2>&1 </dev/null)" || rc=$?
  [ -z "${out}" ] || printf '%s\n' "${out}" | grep '^recycle-container: agent history reclaim' || true
  if [ "${rc}" -ne 0 ]; then
    codex_history_say "${codex}" "could not finish — reason: prune-failed (exit ${rc}: $(printf '%s\n' "${out}" | grep -v '^recycle-container:' | grep -v '^[[:space:]]*$' | head -n 1)); each committed batch stays"
  fi
  return 0
}
