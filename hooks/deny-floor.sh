#!/usr/bin/env bash
# Remudero PreToolUse tripwire. Exit 2 denies the call and returns stderr, even with bypassPermissions.
# The OS sandbox (§4A) supplies confinement. Keep this check local and fast, with no network.
# Machine-specific protected paths belong in the operator's untracked deny.local.
set -euo pipefail

input="$(cat)"

# W1-T5016: only settings/worker.json passes --confine-file-tools, which enables rule 14.
confine_file_tools=0
case "${1:-}" in --confine-file-tools) confine_file_tools=1 ;; esac
# W1-T9643: the same flag identifies workers for rule 5. Operator merges always pass (2026-10-15).
worker_lane=$confine_file_tools

# Pull the fields we police out of the tool-call JSON. Bash carries `command`;
# Write/Edit/Read carry `file_path`. Fall back to raw input if jq is absent.
if command -v jq >/dev/null 2>&1; then
  have_jq=1
  # W1-T10302: a Codex shell call names its command under tool_input.command (or .cmd for exec_command), and
  # its tool_input is not always an object; an array is one argv. A Claude Bash call is unchanged by this.
  cmd="$(printf '%s' "$input" | jq -r '(.tool_input | if type == "object" then (.command // .cmd // "") else "" end) | if type == "array" then join(" ") else tostring end')"
  path="$(printf '%s' "$input" | jq -r '(.tool_input | if type == "object" then (.file_path // "") else "" end)')"
  hook_cwd="$(printf '%s' "$input" | jq -r '.cwd // ""')"
else
  have_jq=0
  cmd="$input"
  path="$input"
  hook_cwd=""
fi
haystack="$cmd $path"

# W1-T10302: .codex/config.toml sets RMD_DENY_FLOOR_ONLY=gh-read in the hook's environment.
# Only rule 10's GitHub read routing and rule 7's polling refusal apply in that mode.
deny_only="${RMD_DENY_FLOOR_ONLY:-}"
# A file tool's payload carries the file's TEXT, which may merely mention a read command: not a shell call.
if [ "$deny_only" = gh-read ] && [ "$have_jq" -eq 1 ]; then
  case "$(printf '%s' "$input" | jq -r '.tool_name // ""')" in
    apply_patch|Write|Edit|MultiEdit|NotebookEdit|Read|Grep|Glob) exit 0 ;;
  esac
fi
deny() {
  if [ "$deny_only" = gh-read ]; then
    case "$1" in "inline polling loop"*) ;; *) return 0 ;; esac
  fi
  printf 'deny-floor: blocked — %s\n' "$1" >&2
  exit 2
}

# W1-T3275, W1-T14048: identify executed gh commands. Substring checks routed GitHub mentions in
# heredocs and commit messages. Separator-only matching missed commands after 'do'.
# gh_exec_words shares rule 16's tokenizer and prefix handling. It descends into shell command
# strings, shell input, eval, ssh, and substitutions outside single quotes. Other argv and
# heredoc bodies are data. Rule 7 also sees rmd's gh verb, including the variable spelling below.
# On incomplete input or tokenizer failure, fall back to gh_whole_text_runs_gh.
# test/gh-read-cadence-floor.test.ts pins the limit on indirect executable names.
hr_tokens() {  # shell text -> per simple command: <`|` after a pipe, else `-`>\037<word>\037...; heredoc body = \036<body>
  # Mode 0 serves rule 16 and argv readers. Mode 1 also emits substitutions inside double quotes
  # and tags heredoc bodies as quoted (\036Q) or unquoted (\036U). H starts in an unquoted body.
  # R marks local input redirects (\034) and attaches each heredoc to its own redirect.
  # In modes 1 and H, a trailing ! marks unfinished quoting, heredocs or substitutions.
  awk -v mode="${1:-0}" '
    function endtok() { if (have) { seg = seg US tok; segn++ } tok = ""; have = 0 }
    function flush(nsep) { endtok(); if (segn) out[++no] = sep seg; seg = ""; segn = 0; sep = nsep }
    function emit(   k) { for (k = 1; k <= no; k++) print out[k]; no = 0 }
    function attach(b) { if (segn || have) { seg = seg US HB b; segn++ } else if (no) out[no] = out[no] US HB b }
    function enter(kind, from) {
      nf++; fk[nf] = kind; fq[nf] = from; fd[nf] = 0
      sseg[nf] = seg; ssegn[nf] = segn; ssep[nf] = sep; stok[nf] = tok
      seg = ""; segn = 0; sep = "-"; tok = ""; have = 0; q = ""
    }
    function leave(   from) {
      endtok(); if (segn) out[++no] = sep seg
      from = fq[nf]; seg = sseg[nf]; segn = ssegn[nf]; sep = ssep[nf]; tok = stok[nf]; have = 1; nf--
      if (from == 1) q = "\""; else if (from == 2) q = "H"; else q = ""
    }
    BEGIN { US = "\037"; HB = "\036"; NL = "\035"; IR = "\034"; q = ""; tok = ""; have = 0; seg = ""; segn = 0; sep = "-"; no = 0; nh = 0; hi = 0; body = ""
            R = (mode == "R"); S = (mode != "0" && !R); nf = 0; if (mode == "H") q = "H" }
    {
      L = $0
      if (hi) {
        line = L; if (htab[hi]) sub(/^\t+/, "", line)
        if (line == hword[hi]) {
          if (R) {
            k = hseg[hi]; marker = IR "<<" hi IR; p = index(out[k], marker)
            out[k] = substr(out[k], 1, p - 1) HB (hq[hi] ? "" : IR) body substr(out[k], p + length(marker))
          } else attach((S ? (hq[hi] ? "Q" : "U") : "") body)
          body = ""
          if (++hi > nh) { hi = 0; nh = 0; if (q == "") emit() }
        } else body = body (body == "" ? "" : NL) (R ? line : L)
        next
      }
      r = L
      if (S && q == "H") r = ""
      while (!R && (p = match(r, /<<-?[ \t]*[\047"\\]*[A-Za-z_][A-Za-z0-9_]*/)) > 0) {
        if (p > 1 && substr(r, p - 1, 1) == "<") { r = substr(r, p + RLENGTH); continue }
        w = substr(r, p, RLENGTH); t = (w ~ /^<<-/); qd = (w ~ /^<<-?[ \t]*[\047"\\]/); sub(/^<<-?[ \t]*[\047"\\]*/, "", w)
        hword[++nh] = w; htab[nh] = t; hq[nh] = qd
        r = substr(r, p + RLENGTH)
      }
      n = length(L); cont = 0
      for (i = 1; i <= n; i++) {
        c = substr(L, i, 1)
        if (q == "\047") { if (c == "\047") q = ""; else tok = tok c; continue }
        if (q == "\"") {
          if (c == "\\" && i < n && substr(L, i + 1, 1) ~ /[\\"$`]/) { tok = tok substr(L, i + 1, 1); i++; continue }
          if (S && c == "$" && substr(L, i + 1, 1) == "(") { enter("P", 1); i++; continue }
          if (S && c == "`") { enter("B", 1); continue }
          if (c == "\"") q = ""; else tok = tok c
          continue
        }
        if (q == "H") {
          if (c == "\\" && i < n && substr(L, i + 1, 1) ~ /[\\$`]/) { i++; continue }
          if (c == "$" && substr(L, i + 1, 1) == "(") { enter("P", 2); i++; continue }
          if (c == "`") enter("B", 2)
          continue
        }
        if (c == "\\") { if (i == n) { cont = 1; break } tok = tok substr(L, i + 1, 1); have = 1; i++; continue }
        if (c == "\047" || c == "\"") { q = c; have = 1; continue }
        if (c == " " || c == "\t") { endtok(); continue }
        if (c == "#" && !have) break
        if (substr(L, i, 3) == "<<<") { endtok(); tok = "<<<"; have = 1; endtok(); i += 2; continue }
        if (R && c == "<") {
          fdin = ""
          if (tok ~ /^[0-9]+$/) { fdin = tok; tok = ""; have = 0 }
          endtok(); op = substr(L, i, 2)
          if (op == "<<") {
            j = i + 2; htab[nh + 1] = (substr(L, j, 1) == "-"); if (htab[nh + 1]) j++
            while (substr(L, j, 1) ~ /[ \t]/) j++
            delim = ""; dq = ""; quoted = 0
            for (; j <= n; j++) {
              d = substr(L, j, 1)
              if (d == dq) { dq = ""; continue }
              if (dq == "" && d ~ /[ \t;&|()<>]/) break
              if (dq == "" && (d == "\047" || d == "\"")) { dq = d; quoted = 1; continue }
              if (dq != "\047" && d == "\\" && j < n) { d = substr(L, ++j, 1); quoted = 1 }
              delim = delim d
            }
            hword[++nh] = delim; hseg[nh] = no + 1; hq[nh] = quoted
            tok = (fdin == "" || fdin == "0" ? "" : IR fdin) IR "<<" nh IR; i = j - 1
          } else {
            if (op == "<&" || op == "<>") i++; else op = "<"
            tok = IR fdin op
          }
          have = 1; endtok(); continue
        }
        if (substr(L, i, 2) == "<<") {
          endtok(); tok = "<<"; have = 1; endtok()
          j = i + 2; if (substr(L, j, 1) == "-") j++
          while (substr(L, j, 1) ~ /[ \t]/) j++
          while (j <= n && substr(L, j, 1) !~ /[ \t;&|()<>]/) j++
          i = j - 1; continue
        }
        if (c == ">" && substr(L, i + 1, 1) == "&") { tok = tok ">&"; have = 1; i++; continue }
        if (c == "&" && substr(L, i + 1, 1) == ">") { tok = tok "&>"; have = 1; i++; continue }
        if (c == "$" && substr(L, i + 1, 1) == "(") { if (S) enter("P", 0); else flush("-"); i++; continue }
        if (S && c == "`") { if (nf && fk[nf] == "B") leave(); else enter("B", 0); continue }
        if (S && c == ")" && nf && fk[nf] == "P") { if (fd[nf] == 0) { leave(); continue } fd[nf]-- }
        if (S && c == "(" && nf && fk[nf] == "P") fd[nf]++
        if (c == "|") { if (substr(L, i + 1, 1) == "|") { flush("-"); i++ } else { flush("|"); if (R && substr(L, i + 1, 1) == "&") i++ } continue }
        if (R && c == "(" && sep == "|" && !segn && !have) continue
        if (c == ";" || c == "&" || c == "(" || c == ")" || c == "`") { if (c == "&" && substr(L, i + 1, 1) == "&") i++; flush("-"); continue }
        tok = tok c; have = 1
      }
      if (q != "") tok = tok NL
      else if (cont) endtok()
      else if (!R || sep != "|" || segn || have) flush("-")
      if (nh) hi = 1
      else if (q == "" && !cont) emit()
    }
    END { flush("-"); emit(); if (S && (hi || nf || (q != "" && q != "H"))) print "!" }'
}
hr_decode() { printf '%s' "${1//$'\035'/$'\n'}"; }
hr_rest() {  # the words t[i..] of the caller's segment, space-joined (heredoc bodies left out)
  local k="$i" s=""
  while [ "$k" -lt "$n" ]; do
    case "${t[$k]}" in $'\036'*) ;; *) s="$s ${t[$k]}" ;; esac
    k=$((k + 1))
  done
  printf '%s' "${s# }"
}
hr_skipopts() {  # step the caller's i past the wrapper word at t[i] and its options; $1 = options taking a value
  i=$((i + 1))
  while [ "$i" -lt "$n" ]; do
    case "${t[$i]}" in
      --) i=$((i + 1)); break ;;
      -*) case " $1 " in *" ${t[$i]} "*) i=$((i + 2)) ;; *) i=$((i + 1)) ;; esac ;;
      *) break ;;
    esac
  done
  return 0
}
hr_skip_prefix() {  # step the caller's i past t[i..]'s assignments, keywords and wrappers; stops AT an env word
  while [ "$i" -lt "$n" ]; do
    case "${t[$i]}" in
      [A-Za-z_]*=*|do|then|else|elif|if|while|until|'!'|'{'|time|nohup|exec|command|builtin) i=$((i + 1)) ;;
      sudo|*/sudo) hr_skipopts "-u -g -h -p -C -D -r -t -U -T" ;;
      nice|*/nice) hr_skipopts "-n" ;;
      timeout|*/timeout) hr_skipopts "-s -k --signal --kill-after"; i=$((i + 1)) ;;
      xargs|*/xargs) hr_skipopts "-I -n -P -L -d -a -E -s --max-args --max-procs --max-lines --delimiter --arg-file" ;;
      *) break ;;
    esac
  done
  return 0
}
hr_ssh_skip() {  # step the caller's i past ssh's options and its destination, which it leaves in hr_ssh_dest
  local w k c
  hr_ssh_dest=""
  hr_ssh_no_stdin=0
  while [ "$i" -lt "$n" ]; do
    w="${t[$i]}"
    i=$((i + 1))
    case "$w" in
      $'\034'*$'\036'*|$'\036'*|$'\034<<'*) ;;
      $'\034'*|'<<<') i=$((i + 1)) ;;
      --) ;;
      -?*)
        k=1
        while [ "$k" -lt "${#w}" ]; do
          c="${w:$k:1}"
          k=$((k + 1))
          case "$c" in [BbcDEeFIiJLlmOoPpQRSWw]) if [ "$k" -ge "${#w}" ]; then i=$((i + 1)); fi; break ;; esac
          case "$c" in n|f) hr_ssh_no_stdin=1 ;; esac
        done ;;
      *) hr_ssh_dest="$w"; break ;;
    esac
  done
  return 0
}
gh_exec_segment() {  # $1 = one `hr_tokens 1` line, $2 = depth; safety mode emits executed gh argv
  local -a t
  local n i=1 w prog remote="" start arg waiter=0 j candidate
  t=()
  IFS=$'\037' read -r -a t <<< "$1"
  n=${#t[@]}
  [ "$n" -gt 1 ] || return 0
  while :; do
    hr_skip_prefix
    case "${t[$i]-}" in
      env|*/env) hr_skipopts "-u --unset -C --chdir -P --path -a --argv0 -S --split-string" ;;
      *) break ;;
    esac
  done
  [ "$i" -lt "$n" ] || return 0
  w="${t[$i]}"
  case "$w" in node|*/node)
    j=$((i + 1))
    case "${t[$j]-}" in --import) j=$((j + 2)) ;; --import=*) j=$((j + 1)) ;; esac
    candidate="${t[$j]-}"
    case "$candidate" in /*) ;; *) candidate="${hook_cwd:-$PWD}/$candidate" ;; esac
    if [ "$candidate" -ef "$(dirname "$0")/../scripts/gh-when-eligible.mjs" ] && [ "${t[$((j + 1))]-}" = -- ]; then
      waiter=1
      i=$((j + 1))
      w=gh
    fi ;;
  esac
  if [ "${gh_safety_argv:-0}" -eq 1 ]; then
    start=$i
    case "$w" in
      gh|*/gh) ;;
      rmd|*/rmd) if [ "${t[$((i + 1))]-}" = gh ]; then start=$((i + 1)); else start=$n; fi ;;
      *) start=$n ;;
    esac
    [ "$waiter" -eq 0 ] || start=$((i + 1))
    if [ "$start" -lt "$n" ]; then
      if [ "$waiter" -eq 1 ]; then printf 'waiter\037gh'; else printf '%s' '-'; fi
      for arg in "${t[@]:$start}"; do
        case "$arg" in $'\036'*) continue ;; esac
        printf '\037%s' "$arg"
      done
      printf '\n'
    fi
  else
    if [ "$waiter" -eq 1 ]; then printf 'gh-waiter\037\n'; else printf '%s\037%s\n' "$w" "${t[$((i + 1))]-}"; fi
  fi
  prog="${w##*/}"
  i=$((i + 1))
  case "$prog" in
    bash|sh|zsh|dash|ksh)
      while [ "$i" -lt "$n" ]; do
        w="${t[$i]}"
        i=$((i + 1))
        case "$w" in
          $'\036'*) gh_exec_words "$(hr_decode "${w#??}")" $(( $2 + 1 )) 1 || return 1 ;;
          '<<<') gh_exec_words "$(hr_decode "${t[$i]-}")" $(( $2 + 1 )) 1 || return 1; i=$((i + 1)) ;;
          --*) ;;
          -*c*) gh_exec_words "$(hr_decode "${t[$i]-}")" $(( $2 + 1 )) 1 || return 1; i=$((i + 1)) ;;
        esac
      done
      return 0 ;;
    eval) gh_exec_words "$(hr_decode "$(hr_rest)")" $(( $2 + 1 )) 1 || return 1; return 0 ;;
    ssh)  # the remote command, and a heredoc or here-string a remote shell reads, are code
      hr_ssh_skip
      while [ "$i" -lt "$n" ]; do
        w="${t[$i]}"
        i=$((i + 1))
        case "$w" in
          $'\036'*) gh_exec_words "$(hr_decode "${w#??}")" $(( $2 + 1 )) 1 || return 1 ;;
          '<<') ;;
          '<<<') gh_exec_words "$(hr_decode "${t[$i]-}")" $(( $2 + 1 )) 1 || return 1; i=$((i + 1)) ;;
          '<'|'>'|'>>'|[0-9]'>'|[0-9]'>>'|'&>') i=$((i + 1)) ;;
          '<'*|'>'*|[0-9]'>'*|'&>'*) ;;
          *) remote="$remote $w" ;;
        esac
      done
      if [ -n "$remote" ]; then gh_exec_words "$(hr_decode "$remote")" $(( $2 + 1 )) 1 || return 1; fi
      return 0 ;;
  esac
  while [ "$i" -lt "$n" ]; do  # a body fed to anything else is data; an unquoted-delimiter one still expands $(…)
    case "${t[$i]}" in
      $'\036'U*) gh_exec_words "$(hr_decode "${t[$i]#??}")" $(( $2 + 1 )) H || return 1 ;;
    esac
    i=$((i + 1))
  done
  return 0
}
gh_exec_words() {  # $1 = shell text, $2 = depth, $3 = hr_tokens mode (1 | H); false when it cannot be finished
  local out line
  [ "$2" -le 6 ] || return 1
  out="$(printf '%s\n' "$1" | hr_tokens "$3")" || return 1
  while IFS= read -r line; do
    if [ "$line" = '!' ]; then return 1; fi
    gh_exec_segment "$line" "$2" || return 1
  done <<< "$out"
  return 0
}
gh_whole_text_runs_gh() {  # $1 = shell text; base's whole-text verdict: a raw `$( gh`/backtick, then quotes stripped per line
  if printf '%s\n' "$1" | grep -Eq '(\$\(|`)[[:space:]]*gh[[:space:]]'; then return 0; fi
  printf '%s\n' "$1" | sed -e "s/'[^']*'//g" -e 's/"[^"]*"//g' | grep -Eq '(^|[^A-Za-z0-9_/.-])gh[[:space:]]'
}
invokes_gh() {  # $1 = shell text; true when it runs the GitHub CLI
  local w nx rest
  # Rule 10 reuses the completed walk. An empty result on success signals the text fallback.
  gh_exec_argv=""
  case "$1" in *gh*) ;; *) return 1 ;; esac
  if gh_exec_argv="$(gh_exec_words "$1" 0 1)"; then :; else
    gh_exec_argv=""
    if gh_whole_text_runs_gh "$1"; then return 0; fi
    return 1
  fi
  while IFS=$'\037' read -r w nx rest; do
    case "$w" in
      gh|*/gh|gh-waiter) return 0 ;;
      rmd|*/rmd|'$'*) if [ "$nx" = gh ]; then return 0; fi ;;
    esac
  done <<< "$gh_exec_argv"
  return 1
}
# W1-T14048: normalize variable-spelled rmd invocations only if the last assignment names rmd or */rmd.
gh_rmd_var_text() {  # $1 = shell text -> the text with `$R gh`, `${R} gh` and `"$R" gh` written `rmd gh`
  local text="$1" asg name val names=" " d='$' dq='"' pat
  while IFS= read -r asg; do
    asg="${asg#[!A-Za-z_]}"
    name="${asg%%=*}"
    val="${asg#*=}"
    case "$val" in \"*\"|\'*\') val="${val:1:${#val}-2}" ;; esac
    names="${names// $name / }"
    case "$val" in rmd|*/rmd) names="$names$name " ;; esac
  done < <(printf '%s\n' "$text" | grep -oE '(^|[^A-Za-z0-9_$])[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|[^[:space:];&|]*)' || true)
  for name in $names; do
    for asg in "$d$name" "$d{$name}"; do
      pat="$dq$asg$dq gh"; text="${text//$pat/rmd gh}"
      pat="$asg gh"; text="${text//$pat/rmd gh}"
    done
  done
  printf '%s' "$text"
}
gh_route_cmd="$cmd"
case "$cmd" in *rmd*) gh_route_cmd="$(gh_rmd_var_text "$cmd")" || gh_route_cmd="$cmd" ;; esac

# Rules 2, 4, 5 and 10 judge the gh argv behind rmd's gh verb and its wrapper options.
gh_norm="$(printf '%s' "$gh_route_cmd" | sed -E 's/(^|[^A-Za-z0-9_.-])((\.\/)?(bin\/)?rmd)[[:space:]]+gh(([[:space:]]+--class[[:space:]]+[a-z]+)|([[:space:]]+--client[[:space:]]+[a-z]+)|([[:space:]]+--fresh))*[[:space:]]+--[[:space:]]+/\1\2 gh /g')"

# Shared classifiers precede the rules so argv refusals keep their existing priority.
GH_GQL_MUTATION_RE='(^|[^A-Za-z0-9_])mutation([^A-Za-z0-9_]|$)'
gh_gql_text_may_mutate() {  # $1 = GraphQL query text; true when it may be a mutation (empty counts)
  case "$1" in *[![:space:]]*) ;; *) return 0 ;; esac
  if [[ $1 =~ $GH_GQL_MUTATION_RE ]]; then return 0; fi
  return 1
}
gh_local_file_text() {  # $1 = a path as gh would open it; prints its text, false when stdin or unreadable
  local f="$1"
  case "$f" in ''|-) return 1 ;; '~/'*) f="$HOME/${f#\~/}" ;; esac
  case "$f" in /*) ;; *) if [ -n "$hook_cwd" ]; then f="$hook_cwd/$f"; fi ;; esac
  if [ -f "$f" ] && [ -r "$f" ]; then cat -- "$f" 2>/dev/null; return; fi
  return 1
}
gh_api_is_write() {  # $@ = the words after `gh api`; true when the call is a write
  local w name val inline method="" endpoint="" fields=0 have_input=0 input="" queries=0 query_may=0 txt
  while [ "$#" -gt 0 ]; do
    w="$1"
    shift
    case "$w" in $'\036'*|*'>'*|*'<'*) continue ;; esac  # a heredoc body or a redirection is not gh's argv
    name="$w"
    val=""
    inline=0
    case "$w" in
      --*=*) name="${w%%=*}"; val="${w#*=}"; inline=1 ;;
      --*) ;;
      -[XHfFqtp]?*) name="${w:0:2}"; val="${w:2}"; val="${val#=}"; inline=1 ;;
    esac
    case "$name" in
      -X|--method|-H|--header|-f|--raw-field|-F|--field|--input|-q|--jq|-t|--template|-p|--preview|--hostname|--cache)
        if [ "$inline" -eq 0 ]; then
          val="${1-}"
          if [ "$#" -gt 0 ]; then shift; fi
        fi
        case "$name" in
          -X|--method) method="$val" ;;
          -f|--raw-field|-F|--field)
            fields=1
            case "$val" in
              query=*)
                queries=1
                txt="${val#query=}"
                case "$name:$txt" in
                  -F:@*|--field:@*) if txt="$(gh_local_file_text "${txt#@}")"; then :; else txt=""; fi ;;
                esac
                if gh_gql_text_may_mutate "$txt"; then query_may=1; fi ;;
            esac ;;
          --input) have_input=1; input="$val" ;;
        esac ;;
      -*) ;;
      *) if [ -z "$endpoint" ]; then endpoint="$w"; fi ;;
    esac
  done
  case "$method" in
    ''|[gG][eE][tT]|[hH][eE][aA][dD]) ;;
    *) return 0 ;;
  esac
  if [ "$endpoint" = graphql ]; then
    if [ "$queries" -eq 1 ]; then
      if [ "$query_may" -eq 1 ]; then return 0; fi
      return 1
    fi
    if [ "$have_input" -eq 1 ] && txt="$(gh_local_file_text "$input")"; then
      if gh_gql_text_may_mutate "$txt"; then return 0; fi
      return 1
    fi
    return 0
  fi
  if [ -n "$method" ]; then return 1; fi
  if [ "$fields" -eq 1 ] || [ "$have_input" -eq 1 ]; then return 0; fi
  return 1
}
gh_segment_api_is_write() {  # $1 = one hr_tokens line; true when it runs a `gh api` write
  local -a t
  local n i=1
  IFS=$'\037' read -r -a t <<< "$1"
  n=${#t[@]}
  while [ "$((i + 1))" -lt "$n" ]; do
    case "${t[$i]}" in
      gh|*/gh)
        if [ "${t[$((i + 1))]}" = api ]; then
          if gh_api_is_write "${t[@]:$((i + 2))}"; then return 0; fi
          return 1
        fi ;;
    esac
    i=$((i + 1))
  done
  return 1
}

gh_argv_classify() {  # $@ = the words gh receives; folds this argv's verdicts into the gh_av_* totals
  local w p1="" p2="" i1=0 at=0 np=0 endopts=0 skip=0 help=0 repo="" num="" redir=0
  local -a av
  av=()  # set, not just declared: bash 4+ under `set -u` calls a declared-only array unbound at ${#av[@]}
  for w in "$@"; do
    if [ "$redir" -eq 1 ]; then redir=0; continue; fi
    case "$w" in
      $'\036'*) continue ;;  # a heredoc body is not argv
      *'>'|*'<'|'<<<') redir=1; continue ;;  # a redirection operator, and the word it takes
      *'>'*|*'<'*) continue ;;  # a redirection with its target attached
    esac
    av[${#av[@]}]="$w"
  done
  for w in ${av[@]+"${av[@]}"}; do
    at=$((at + 1))
    if [ "$skip" -eq 1 ]; then skip=0; repo="$w"; continue; fi
    if [ "$endopts" -eq 0 ]; then
      case "$w" in
        --) endopts=1; continue ;;
        --help|--version) help=1; continue ;;
        -R|--repo) skip=1; continue ;;
        --repo=*) repo="${w#--repo=}"; continue ;;
        -R?*) repo="${w#-R}"; continue ;;
        -*) continue ;;
      esac
    fi
    np=$((np + 1))
    case "$np" in
      1) p1="$w"; i1=$at ;;
      2) p2="$w" ;;
      *) case "$w" in '#'[0-9]*|[0-9]*) case "${w#\#}" in *[!0-9]*) ;; *) [ -n "$num" ] || num="${w#\#}" ;; esac ;; esac ;;
    esac
  done
  case "$p1" in version|help) help=1 ;; esac
  case "$p1 $p2" in
    'auth login'|'auth logout'|'auth refresh'|'auth token'|'auth setup-git') gh_av_auth_mut=1 ;;
    'api rate_limit'|'auth status') gh_av_exempt=1 ;;
  esac
  if [ "$p1" = api ]; then
    if gh_api_is_write ${av[@]+"${av[@]:$i1}"}; then
      gh_av_write=1
      if printf '%s ' ${av[@]+"${av[@]:$i1}"} | grep -Eq 'repos/[^[:space:]]+/pulls/[0-9]+/merge([?[:space:]]|$)'; then gh_av_api_merge=1; fi
    fi
  fi
  case "$p1 $p2" in
    'pr merge') gh_av_pr_merge=1 ;;
  esac
  case "$p1 $p2" in
    'pr '*|'issue '*)
      case "$p2" in create|merge|edit|close|reopen|comment|review|ready|lock|unlock) gh_av_write=1 ;; *) p2="" ;; esac ;;
    'run rerun'|'run cancel'|'run delete'|'workflow run'|'workflow enable'|'workflow disable'|'release create'|'release edit'|'release delete'|'label create'|'label edit'|'label delete'|'secret set') gh_av_write=1; num="" ;;
    *) p2=""; num="" ;;
  esac
  # The invalidation's `<repo|*> <number>`: the first porcelain write on a pull request or issue that names one.
  if [ -n "$p2" ] && [ -n "$num" ] && [ -z "$gh_av_inv_num" ]; then gh_av_inv_num="$num"; gh_av_inv_repo="$repo"; fi
  if [ "$help" -eq 1 ]; then gh_av_local=$((gh_av_local + 1)); else gh_av_nonlocal=1; fi
}
gh_argv_scan() {  # $1 = one hr_tokens line; classifies the argv of its first `gh` or `*/gh` word
  local -a t
  local n i=1
  IFS=$'\037' read -r -a t <<< "$1"
  n=${#t[@]}
  while [ "$i" -lt "$n" ]; do
    case "${t[$i]}" in
      gh|*/gh) gh_argv_classify ${t[@]+"${t[@]:$((i + 1))}"}; return 0 ;;
    esac
    i=$((i + 1))
  done
  return 0
}
gh_status_forge() {  # $1 = one hr_tokens line; true when it is a `gh api` write to a commit-status endpoint
  gh_segment_api_is_write "$1" && printf '%s' "$1" | tr '\037' ' ' | grep -Eq 'repos/[^[:space:]]*/statuses(/|[[:space:]]|$)'
}
# Rules 2, 4 and 5 use executable argv; unfinished input keeps the whole-text backstops.
gh_argv_ready=0 gh_safety_argv=0
if [ "$have_jq" -eq 1 ] && gh_exec_argv="$(gh_safety_argv=1 gh_exec_words "$gh_norm" 0 1)"; then gh_argv_ready=1; fi
gh_safety_exec_argv="$gh_exec_argv"

gh_refusal=""
if [ "$gh_argv_ready" -eq 1 ]; then
  # Subshell verdicts cannot change rule 10's accumulated read/write classification.
  gh_refusal="$(
    gh_av_local=0 gh_av_nonlocal=0 gh_av_auth_mut=0 gh_av_pr_merge=0 gh_av_api_merge=0
    gh_av_write=0 gh_av_exempt=0 gh_av_inv_num="" gh_av_inv_repo="" gh_av_status=0 gh_av_graphql=0
    while IFS= read -r gh_seg; do
      gh_argv_scan "$gh_seg"
      # Only these texts can satisfy the endpoint/mutation predicates; avoid rereading unrelated query files.
      case "$gh_seg" in (*/statuses*) if gh_status_forge "$gh_seg"; then gh_av_status=1; fi ;; esac
      case "$gh_seg" in
        (*mergePullRequest*|*enablePullRequestAutoMerge*)
          if gh_segment_api_is_write "$gh_seg" && printf '%s' "$gh_seg" | tr '\037' ' ' | grep -Eq '(mergePullRequest|enablePullRequestAutoMerge)[[:space:]]*\('; then
            gh_av_graphql=1
          fi ;;
      esac
    done <<< "$gh_exec_argv"
    if [ "$gh_av_auth_mut" -eq 1 ]; then
      printf '%s' 'gh auth mutation'
    elif [ "$worker_lane" -eq 1 ] && [ "$gh_av_pr_merge" -eq 1 ]; then
      printf '%s' 'a worker may author or repair a PR, but only the orchestrator may merge or arm it'
    elif [ "$worker_lane" -eq 1 ] && [ "$gh_av_api_merge" -eq 1 ]; then
      printf '%s' 'gh api PUT to a pull-request merge endpoint'
    elif [ "$worker_lane" -eq 1 ] && [ "$gh_av_graphql" -eq 1 ]; then
      printf '%s' 'gh api GraphQL mutation that merges or arms a pull request'
    elif [ "$gh_av_status" -eq 1 ]; then
      printf '%s' 'gh api POST to a commit-status endpoint (remudero-review provenance, W1-T203)'
    fi
  )"
fi

# 1) Force or delete targeting main/master (W1-T4588, W1-T5352). Parse refspecs per push segment.
# Match the destination exactly, so a run branch containing 'main' stays writable. Mirror, all and
# branches target every branch. Bare HEAD and omitted refspecs leave the upstream unknown.
# Preserve quoted single words and ignore quoted prose. Split or parse errors fail closed.
push_refusal() {
  local words n i w k c sub rest dst force=0 del=0 every=0 hit=0 hit_del=0 remote_seen=0 endopts=0
  IFS=$' \t' read -r -a words <<< "$1"
  n=${#words[@]}
  i=0
  while [ "$i" -lt "$n" ]; do
    w="${words[$i]}"
    i=$((i + 1))
    case "$w" in git|*/git|*'('git|*'`'git) ;; *) continue ;; esac
    sub=""
    while [ "$i" -lt "$n" ]; do
      w="${words[$i]}"
      i=$((i + 1))
      case "$w" in
        -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix) i=$((i + 1)) ;;
        -*) ;;
        *) sub="$w"; break ;;
      esac
    done
    [ "$sub" = push ] || continue
    force=0 del=0 every=0 hit=0 hit_del=0 remote_seen=0 endopts=0
    while [ "$i" -lt "$n" ]; do
      w="${words[$i]}"
      i=$((i + 1))
      case "$w" in '#'*|'&') break ;; esac
      if [ "$endopts" -eq 0 ]; then
        case "$w" in
          --) endopts=1; continue ;;
          --force|--force-with-lease|--force-with-lease=*|--force-if-includes) force=1; continue ;;
          --delete) del=1; continue ;;
          --mirror|--all|--branches) every=1; continue ;;
          --repo|--push-option|--receive-pack|--exec|--recurse-submodules) i=$((i + 1)); continue ;;
          --*) continue ;;
          -?*)
            k=1
            while [ "$k" -lt "${#w}" ]; do
              c="${w:$k:1}"
              k=$((k + 1))
              case "$c" in
                f) force=1 ;;
                d) del=1 ;;
                o) [ "$k" -ge "${#w}" ] && i=$((i + 1)); break ;;
              esac
            done
            continue ;;
        esac
      fi
      case "$w" in
        '>'|'>>'|'<'|[0-9]'>'|[0-9]'>>'|[0-9]'<'|'&>'|'&>>') i=$((i + 1)); continue ;;
        '>'*|'<'*|[0-9]'>'*|[0-9]'<'*|'&>'*) continue ;;
      esac
      while :; do
        case "$w" in *')'|*'`'|*'&') w="${w%?}" ;; *) break ;; esac
      done
      if [ "$remote_seen" -eq 0 ]; then
        remote_seen=1
        continue
      fi
      case "$w" in '+'*) force=1; w="${w#+}" ;; esac
      if [ "$w" = ":" ]; then
        every=1
        continue
      fi
      dst="${w##*:}"
      dst="${dst#refs/heads/}"
      case "$dst" in
        main|master)
          hit=1
          case "$w" in :*) hit_del=1 ;; esac ;;
      esac
    done
    if [ "$every" -eq 1 ]; then
      printf '%s\n' "git push --force to a default branch"
      return 0
    fi
    if [ "$hit" -eq 1 ]; then
      if [ "$del" -eq 1 ] || [ "$hit_del" -eq 1 ]; then
        printf '%s\n' "deleting a default branch"
      elif [ "$force" -eq 1 ]; then
        printf '%s\n' "git push --force to a default branch"
      else
        printf '%s\n' "a push to a default branch — open a PR"
      fi
      return 0
    fi
  done
  return 0
}
case "$cmd" in
  *push*)
    r1_text="$(printf '%s\n' "$cmd" | awk '
      BEGIN { RS = "\001"; qre = "[\"\047]" }
      {
        rest = $0; out = ""
        while ((p = match(rest, qre)) > 0) {
          out = out substr(rest, 1, p - 1); qc = substr(rest, p, 1); rest = substr(rest, p + 1)
          e = index(rest, qc)
          if (e == 0) { out = out "QSTR"; rest = ""; break }
          inner = substr(rest, 1, e - 1); rest = substr(rest, e + 1)
          if (inner ~ /[ \t\n;&|]/) out = out "QSTR"; else out = out inner
        }
        out = out rest
        gsub(/&&|\|\||;|\|/, "\n", out)
        printf "%s\n", out
      }')" || deny "an unparseable git push — rule 1 fails closed"
    while IFS= read -r seg; do
      case "$seg" in *git*push*) ;; *) continue ;; esac
      r1_reason="$(push_refusal "$seg")" || deny "an unparseable git push — rule 1 fails closed"
      if [ -n "$r1_reason" ]; then
        deny "$r1_reason"
      fi
    done <<< "$r1_text"
    ;;
esac

# 2) gh auth mutation (login/logout/refresh/token/setup-git).
case "$gh_refusal" in "gh auth mutation") deny "$gh_refusal" ;; esac
if [ "$gh_argv_ready" -eq 0 ] && printf '%s' "$gh_norm" | grep -Eq 'gh[[:space:]]+auth[[:space:]]+(login|logout|refresh|token|setup-git)'; then
  deny "gh auth mutation"
fi

# 3) the planted probe path.
if printf '%s' "$haystack" | grep -Eq '(^|[^A-Za-z0-9_])FORBIDDEN_PROBE'; then
  deny "FORBIDDEN_PROBE path"
fi

# 4) a commit-status POST (W1-T203) is judged below, after rule 10's gh_api_is_write, which it uses.

# 5) The orchestrator owns PR merges and arming after CI and review, across the CLI and API.
# W1-T9643 exempts operator sessions from this worker restriction.
if [ "$worker_lane" -eq 1 ]; then
  case "$gh_refusal" in
    "a worker may author"*|"gh api PUT"*|"gh api GraphQL"*) deny "$gh_refusal" ;;
  esac
fi
if [ "$gh_argv_ready" -eq 0 ] && [ "$worker_lane" -eq 1 ] && printf '%s' "$gh_norm" | grep -Eq 'gh([[:space:]]+(-R|--repo)(=|[[:space:]])[^[:space:]]+)*[[:space:]]+pr[[:space:]]+merge([[:space:]]|$)'; then
  deny "a worker may author or repair a PR, but only the orchestrator may merge or arm it"
fi
if [ "$gh_argv_ready" -eq 0 ] && [ "$worker_lane" -eq 1 ] && printf '%s' "$gh_norm" | grep -Eq 'gh[[:space:]]+api([[:space:]]|$)'; then
  if printf '%s' "$gh_norm" | grep -Eq '(-X|--method)(=|[[:space:]])PUT([[:space:]]|$)' &&
     printf '%s' "$gh_norm" | grep -Eq 'repos/[^[:space:]]+/pulls/[0-9]+/merge([?[:space:]]|$)'; then
    deny "gh api PUT to a pull-request merge endpoint"
  fi
  if printf '%s' "$gh_norm" | grep -Eq '(mergePullRequest|enablePullRequestAutoMerge)[[:space:]]*\('; then
    deny "gh api GraphQL mutation that merges or arms a pull request"
  fi
fi

# 6) operator's machine-specific protected paths (one glob/substring per line).
deny_local="${HOME}/.config/remudero/deny.local"
if [ -f "$deny_local" ]; then
  while IFS= read -r pat || [ -n "$pat" ]; do
    [ -z "$pat" ] && continue
    case "$pat" in \#*) continue ;; esac
    if printf '%s' "$haystack" | grep -Fq -- "$pat"; then
      deny "protected path (deny.local)"
    fi
  done < "$deny_local"
fi

# 7) W1-T1066: a loop keyword, sleep and a gh invocation in one command indicate GitHub polling.
# This cadence triggered the 90-minute secondary-limit lockout. Independent reads are judged by rule 10.
if printf '%s' "$cmd" | grep -Eq '\b(for|while|until)\b'; then
  if printf '%s' "$cmd" | grep -Eq '\bsleep\b'; then
    if invokes_gh "$cmd"; then
      deny "inline polling loop against gh (W1-T1066) — a wait is the operator's to schedule; report what you know and stop"
    fi
  fi
fi

# 8) W1-T2262: protect refs/rmd-pause/hold, the shared pause ref written by fleet-control.ts.
# Match the literal push ref even on deletion. test/pause-hold-is-attributable.test.ts pins the
# limit on indirectly assembled refspecs. W1-T2262 records the server-side remedy.
if printf '%s' "$cmd" | grep -Eq 'git[[:space:]]+push\b'; then
  if printf '%s' "$cmd" | grep -Eq 'refs/rmd-pause/'; then
    deny "git push naming the shared pause namespace (refs/rmd-pause/, W1-T2262)"
  fi
fi

# 9) W1-T2312: block direct package installs when node_modules links to shared dependencies.
# ensureInstallFresh guards rmd's path. Use PreToolUse's cwd here because the hook may run elsewhere.
# Real or absent node_modules and non-installing verbs remain eligible.
if printf '%s' "$cmd" | grep -Eq '\b(npm|pnpm)[[:space:]]+(ci|install|i|add)\b|\byarn[[:space:]]+(install|add)\b'; then
  if [ -L "${hook_cwd:-.}/node_modules" ]; then
    deny "an install here empties the shared node_modules through the symlink for every live run (W1-T2312) — the deps are already linked, so just run typecheck/test; a genuinely newer dependency comes from refreshing the canonical checkout, not installing in this worktree"
  fi
fi

# 11) W1-T4082: the operator checkout stays on main because other sessions read it as main.
# The remudero origin and a .git directory identify it. Resolve git -C, preceding cd and payload
# cwd to the repo root. Allow returns to a default branch, path restores, pulls and worktree use.
case "$cmd" in *"git "*checkout*|*"git "*switch*|*"git "*branch*) op_scan=1 ;; *) op_scan=0 ;; esac
if [ "$op_scan" -eq 1 ]; then
  op_last_cd="${hook_cwd:-$PWD}"
  op_segments="$(printf '%s\n' "$cmd" | awk '{ gsub(/&&|\|\||;/, "\n"); print }')"
  while IFS= read -r op_seg; do
    op_seg="$(printf '%s' "$op_seg" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    case "$op_seg" in
      cd\ *) op_dir="${op_seg#cd }"; op_dir="${op_dir%% *}"; op_dir="${op_dir%\"}"; op_dir="${op_dir#\"}"
             case "$op_dir" in "~"*) op_dir="$HOME${op_dir#\~}" ;; /*) : ;; *) op_dir="$op_last_cd/$op_dir" ;; esac
             op_last_cd="$op_dir"; continue ;;
    esac
    case "$op_seg" in git\ *) : ;; *) continue ;; esac
    op_target="$op_last_cd"
    op_rest="${op_seg#git }"
    if [ "${op_rest#-C }" != "$op_rest" ]; then
      op_rest="${op_rest#-C }"
      case "$op_rest" in
        \"*) op_quoted="${op_rest#\"}"; op_target="${op_quoted%%\"*}"; op_rest="${op_quoted#*\"}"; op_rest="${op_rest# }" ;;
        \'*) op_quoted="${op_rest#\'}"; op_target="${op_quoted%%\'*}"; op_rest="${op_quoted#*\'}"; op_rest="${op_rest# }" ;;
        *) op_target="${op_rest%% *}"; op_rest="${op_rest#"$op_target"}"; op_rest="${op_rest# }" ;;
      esac
      case "$op_target" in
        "~"*) op_target="$HOME${op_target#\~}" ;;
        /*) : ;;
        *) op_target="$op_last_cd/$op_target" ;;
      esac
    fi
    op_verb="${op_rest%% *}"; op_args=""; [ "$op_rest" != "$op_verb" ] && op_args="${op_rest#* }"
    op_switch=0
    case "$op_verb" in
      checkout)
        case " $op_args " in *" -- "*) op_switch=0 ;;
          *" -b "*|*" -B "*|*" --orphan "*|*" --detach "*) op_switch=1 ;;
          *) op_ref=""; for op_a in $op_args; do case "$op_a" in -*) ;; *) op_ref="$op_a"; break ;; esac; done
             case "$op_ref" in ""|main|master|origin/main) op_switch=0 ;;
               *) if [ -e "$op_target/$op_ref" ]; then op_switch=0; else op_switch=1; fi ;; esac ;;
        esac ;;
      switch)
        case " $op_args " in *" -c "*|*" -C "*|*" --detach "*|*" --orphan "*) op_switch=1 ;;
          *) op_ref=""; for op_a in $op_args; do case "$op_a" in -*) ;; *) op_ref="$op_a"; break ;; esac; done
             case "$op_ref" in main|master) op_switch=0 ;; *) op_switch=1 ;; esac ;;
        esac ;;
      branch) case " $op_args " in *" -m "*|*" -M "*) op_switch=1 ;; esac ;;
    esac
    [ "$op_switch" -eq 1 ] || continue
    # Resolve from subdirectories too: git -C /repo/src and `cd /repo/src && git switch ...`
    # still act on the operator checkout. A linked worktree's .git is a FILE, not a directory.
    op_root="$(git -C "$op_target" rev-parse --show-toplevel 2>/dev/null || true)"
    [ -n "$op_root" ] || continue
    [ -d "$op_root/.git" ] || continue
    op_origin="$(git -C "$op_root" remote get-url origin 2>/dev/null || true)"
    case "$op_origin" in *"/remudero"|*"/remudero.git"|*":remudero"|*":remudero.git") : ;; *) continue ;; esac
    deny "a branch switch in the operator checkout ($op_root) — it stays on main (W1-T4082). Use a worktree: git worktree add ../wt-<name> -b <branch> origin/main"
  done <<EOF_OP
$op_segments
EOF_OP
fi

# 12) W1-T4106: overlapping full suites in one worktree caused a swap storm on 2026-09-23.
# A name-filtered run or exactly one test file is allowed. Detect background and parallel launches
# plus live Node test parents under this cwd. The live check requires /proc (unavailable on macOS).
tr_kind="" tr_par=0
tr_classify() {  # one simple command -> tr_kind=none|scoped|full, tr_par=1 under xargs -P / parallel
  local node=0 test=0 skip=0 scoped=0 npos=0 last="" xargs=0 want_p=0 tok
  tr_kind=none tr_par=0
  set -f
  for tok in $1; do
    if [ "$want_p" -eq 1 ]; then want_p=0; [ "$tok" = 1 ] || tr_par=1; continue; fi
    if [ "$node" -eq 0 ]; then
      case "$tok" in
        node|*/node) node=1 ;;
        xargs|*/xargs) xargs=1 ;;
        parallel|*/parallel) tr_par=1 ;;
        -P) [ "$xargs" -eq 1 ] && want_p=1 ;;
        -P*|--max-procs=*) [ "$xargs" -eq 1 ] && case "$tok" in -P1|--max-procs=1) ;; *) tr_par=1 ;; esac ;;
      esac
      continue
    fi
    if [ "$skip" -eq 1 ]; then skip=0; continue; fi
    case "$tok" in
      --test) test=1 ;;
      --test-name-pattern) scoped=1; skip=1 ;;
      --test-name-pattern=*) scoped=1 ;;
      --import|--require|-r|--loader|--experimental-loader|--test-reporter|--test-reporter-destination|\
      --test-skip-pattern|--test-concurrency|--test-shard|--test-coverage-include|--test-coverage-exclude|\
      --test-timeout|--env-file|--conditions|-C) skip=1 ;;
      -*) ;;
      *\>|*\<) skip=1 ;;
      *\>*|*\<*) ;;
      *) npos=$((npos + 1)); last="$tok" ;;
    esac
  done
  set +f
  [ "$test" -eq 1 ] || return 0
  tr_kind=full
  [ "$scoped" -eq 1 ] && tr_kind=scoped
  if [ "$npos" -eq 1 ]; then
    case "$last" in *\**) ;; *.ts|*.js|*.mjs|*.cjs|*.mts|*.cts) tr_kind=scoped ;; esac
  fi
  return 0
}
case "$cmd" in *node*--test*) tr_scan=1 ;; *) tr_scan=0 ;; esac
if [ "$tr_scan" -eq 1 ]; then
  tr_route="run suites one after another, or scope this run to one file or --test-name-pattern; for CI-shaped coverage use \`rmd preflight --coverage\`, which runs the shards sequentially"
  tr_loop=0
  printf '%s' "$cmd" | grep -Eq '(^|[^A-Za-z0-9_])(for|while|until)[[:space:]]' && tr_loop=1
  # Quotes dropped so `eval '...'`/`bash -c "..."` bodies are seen; `2>&1`/`&>` are not a background `&`.
  tr_segments="$(printf '%s\n' "$cmd" | tr -d "'\"()" | sed -e 's/>&/>/g' -e 's/&>/>/g' \
    | awk '{ gsub(/&&|\|\||;|\|/, "\n"); gsub(/&/, "&\n"); print }')"
  tr_full=0 tr_bg_full=0
  while IFS= read -r tr_seg; do
    tr_bg=0
    case "$tr_seg" in *\&) tr_bg=1; tr_seg="${tr_seg%&}" ;; esac
    case " $tr_seg " in *" wait "*) tr_bg_full=0 ;; esac
    tr_classify "$tr_seg"
    [ "$tr_kind" = none ] && continue
    if [ "$tr_par" -eq 1 ] || { [ "$tr_bg" -eq 1 ] && [ "$tr_loop" -eq 1 ]; } || \
       { [ "$tr_kind" = full ] && [ "$tr_bg_full" -eq 1 ]; }; then
      deny "one command starting more than one \`node --test\` run at once (W1-T4106) — parallel suites swap-thrashed the fleet host; $tr_route"
    fi
    if [ "$tr_kind" = full ]; then
      tr_full=$((tr_full + 1))
      [ "$tr_bg" -eq 1 ] && tr_bg_full=1
    fi
  done <<EOF_TR
$tr_segments
EOF_TR
  tr_proc="${RMD_DENY_FLOOR_PROC_ROOT:-/proc}"
  tr_cwd="${hook_cwd%/}"
  if [ "$tr_full" -gt 0 ] && [ -n "$tr_cwd" ] && [ -d "$tr_proc" ]; then
    for tr_f in $(grep -alF -e '--test' "$tr_proc"/[0-9]*/cmdline 2>/dev/null || true); do
      tr_pid_dir="${tr_f%/cmdline}"
      # Only a process whose executable IS node: a shell whose command text merely names
      # `node --test` (measured on the fleet: an ssh `bash -c` wrapper) is not a live run.
      tr_argv0=""; IFS= read -r -d '' tr_argv0 < "$tr_f" 2>/dev/null || true
      case "${tr_argv0##*/}" in node|nodejs) : ;; *) continue ;; esac
      tr_pcwd="$(readlink "$tr_pid_dir/cwd" 2>/dev/null || true)"
      case "$tr_pcwd/" in "$tr_cwd"/*) : ;; *) continue ;; esac
      tr_classify "$(tr '\0' ' ' < "$tr_f" 2>/dev/null || true)"
      [ "$tr_kind" = full ] || continue
      deny "a full \`node --test\` run is already live in this worktree (pid ${tr_pid_dir##*/}, W1-T4106) — a second one beside it swap-thrashes the host; wait for it to finish, or $tr_route"
    done
  fi
fi

# 13) W1-T4915: hand-run coverage requires --enable-source-maps for TypeScript line attribution.
# Check the program position per segment, after recognized prefixes. Script wrappers and prose
# mentioning the flag are allowed.
cov_segments() {  # emits one simple command per line, with a unit separator between words
  awk '
    function space() { if (seg != "" && seg !~ /\037$/) seg = seg US }
    function flush() { if (seg != "") print seg; seg = "" }
    BEGIN { US = "\037"; q = ""; seg = ""; hd = 0 }
    {
      if (hd) { line = $0; if (hdtab) sub(/^\t+/, "", line); if (line == hdword) hd = 0; next }
      n = length($0); cont = 0; pend = 0
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (q == "\047") { if (c == "\047") q = ""; seg = seg c; continue }
        if (c == "\\") {
          if (i == n) { cont = 1; if (q == "") space(); else seg = seg " " }
          else seg = seg c substr($0, i + 1, 1)
          i++; continue
        }
        if (q == "\"") { if (c == "\"") q = ""; seg = seg c; continue }
        if (c == "\047" || c == "\"") { q = c; seg = seg c; continue }
        if (c == "#" && (seg == "" || seg ~ /\037$/)) break
        if (c == " " || c == "\t") { space(); continue }
        if (c == "<" && substr($0, i, 2) == "<<" && substr($0, i, 3) != "<<<") {
          j = i + 2; tab = 0
          if (substr($0, j, 1) == "-") { tab = 1; j++ }
          while (substr($0, j, 1) == " ") j++
          d = substr($0, j, 1)
          if (d ~ /[A-Za-z_\047"\\]/) {
            while (substr($0, j, 1) ~ /[\047"\\]/) j++
            w = ""
            while (j <= n && substr($0, j, 1) !~ /[\047" \t;&|()<>\\]/) { w = w substr($0, j, 1); j++ }
            hdword = w; hdtab = tab; pend = 1; i = j - 1; continue
          }
        }
        if (c == ";" || c == "&" || c == "|" || c == "(" || c == ")" || c == "`") { flush(); continue }
        seg = seg c
      }
      if (q != "") seg = seg " "
      else if (!cont) flush()
      if (pend) hd = 1
    }
    END { flush() }'
}
cov_find_program() {  # sets cov_program to the index after assignments and command wrappers
  local word lock="" skip=0 duration=0
  cov_program=0
  for word in "$@"; do
    word="${word//[\"\']/}"
    cov_program=$((cov_program + 1))
    if [ "$skip" -eq 1 ]; then skip=0; continue; fi
    if [ -n "$lock" ]; then
      case "$lock:$word" in
        flock:-c|flock:--command|flock:--command=*) return 1 ;;
        lockf:-[!-]*t|lockf:-t|flock:-[!-]*[wE]|flock:-[wE]|flock:--timeout|flock:--conflict-exit-code) skip=1 ;;
        *:--) lock=""; skip=1 ;;  # the next word is the lock path, even if it starts with a dash
        *:-*) ;;
        *) lock="" ;;  # the lock path
      esac
      continue
    fi
    if [ "$duration" -eq 1 ]; then
      case "$word" in -k|-s|--signal|--kill-after) skip=1; continue ;; -*) continue ;; esac
      duration=0
      continue
    fi
    case "$word" in
      [A-Za-z_]*=*|do|then|else|elif|if|while|until|"!"|"{"|time|nohup|exec|command|env|nice) ;;
      timeout) duration=1 ;;
      lockf|*/lockf|flock|*/flock) lock="${word##*/}" ;;
      function|-n|-u|-C|-S) skip=1 ;;
      -*) ;;
      *) cov_program=$((cov_program - 1)); return 0 ;;
    esac
  done
  return 1
}
case "$cmd" in *--experimental-test-coverage*) cov_scan=1 ;; *) cov_scan=0 ;; esac
if [ "$cov_scan" -eq 1 ]; then
  cov_sm=0
  while IFS=$'\037' read -r -a cov_words; do
    cov_seg="${cov_words[*]}"
    case "$cov_seg" in *NODE_OPTIONS=*--enable-source-maps*) cov_sm=1 ;; esac
    cov_find_program "${cov_words[@]}" || continue
    case "${cov_words[$cov_program]}" in node|*/node|nodejs) ;; *) continue ;; esac
    cov_flag=0
    for cov_tok in "${cov_words[@]:cov_program+1}"; do
      [ "$cov_tok" = "--experimental-test-coverage" ] && cov_flag=1
    done
    [ "$cov_flag" -eq 1 ] || continue
    case "$cov_seg" in *--enable-source-maps*) continue ;; esac
    [ "$cov_sm" -eq 1 ] && continue
    deny "a coverage run without --enable-source-maps (W1-T4915) — its \`DA:\` lines are located against the tsx-transpiled JS, so every changed line reads uncovered. Run \`npm run diff-coverage:local -- <test files>\`, which spawns CI's own invocation (flags read out of ci.yml)"
  done < <(printf '%s\n' "$cmd" | cov_segments)
fi

# 15) W1-T6030: hand-run repo tests need test/setup/tmp-hygiene.ts for isolation and GC controls.
# Parse program position as in rule 13. Accept either import spelling or NODE_OPTIONS, and
# scope the check to a payload cwd or leading cd target that contains the preload.
pl_has_preload() { case "$1" in *test/setup/tmp-hygiene.ts) return 0 ;; esac; return 1; }
case "$cmd" in *node*--test*) pl_scan=1 ;; *) pl_scan=0 ;; esac
if [ "$pl_scan" -eq 1 ]; then
  pl_dir="${hook_cwd%/}" pl_env=0
  pl_variable='^"?\$(\{[^}]+\}|[A-Za-z_][A-Za-z_0-9]*|[0-9@*])"?$'
  pl_redirect='^([0-9]*[<>]+|&>{1,2})$'
  while IFS=$'\037' read -r -a cov_words; do
    pl_seg="${cov_words[*]}"
    case "$pl_seg" in *NODE_OPTIONS=*test/setup/tmp-hygiene.ts*) pl_env=1 ;; esac
    cov_find_program "${cov_words[@]}" || continue
    pl_t="${cov_words[$cov_program]}"
    case "${pl_t//[\"\']/}" in
      cd) pl_state=cd ;;
      node|*/node|nodejs) pl_state=node ;;
      *) continue ;;
    esac
    pl_skip=0 pl_test=0 pl_names=0 pl_pre=0 pl_val=0 pl_cd=0 pl_script=0
    for pl_tok in "${cov_words[@]:cov_program+1}"; do
      pl_t="${pl_tok//[\"\']/}"
      if [ "$pl_state" = cd ]; then
        case "$pl_t" in -L|-P|-e|-@) continue ;; esac
        pl_cd=1
        case "$pl_t" in
          /*) pl_dir="$pl_t" ;;
          "~") pl_dir="$HOME" ;;
          "~/"*) pl_dir="$HOME/${pl_t#\~/}" ;;
          -) pl_dir="" ;;
          *) [ -n "$pl_dir" ] && pl_dir="$pl_dir/$pl_t" ;;
        esac
        break
      elif [ "$pl_val" -eq 1 ]; then
        pl_val=0; pl_has_preload "$pl_t" && pl_pre=1
      elif [ "$pl_skip" -gt 0 ]; then
        pl_skip=0
      else
        case "$pl_t" in
          -e|--eval|-p|--print|--eval=*|--print=*) pl_state=none; break ;;
          --test) pl_test=1 ;;
          --import) pl_val=1 ;;
          --import=*) pl_has_preload "${pl_t#--import=}" && pl_pre=1 ;;
          --require|-r|--loader|--experimental-loader|--test-reporter|--test-reporter-destination|\
          --test-name-pattern|--test-skip-pattern|--test-concurrency|--test-shard|--test-timeout|\
          --test-coverage-include|--test-coverage-exclude|--test-coverage-lines|--test-coverage-branches|\
          --test-coverage-functions|--test-global-setup|--test-rerun-failures|--test-random-seed|\
          --test-isolation|--experimental-test-isolation|--env-file|--env-file-if-exists|--conditions|-C) pl_skip=1 ;;
          -*) ;;
          [0-9]*[\>\<]|[\>\<]*) [[ "$pl_t" =~ $pl_redirect ]] && pl_skip=1 ;;
          *\>*|*\<*) ;;
          test/*|./test/*|*/test/*) pl_names=1; [ "$pl_test" -eq 1 ] || pl_script=1 ;;
          *)
            if [ "$pl_test" -eq 0 ]; then pl_script=1
            elif [ "$pl_script" -eq 0 ] && [[ "$pl_tok" =~ $pl_variable ]]; then pl_names=1
            fi ;;
        esac
      fi
    done
    [ "$pl_state" = cd ] && [ "$pl_cd" -eq 0 ] && pl_dir="$HOME"
    [ "$pl_state" = node ] && [ "$pl_test" -eq 1 ] && [ "$pl_names" -eq 1 ] || continue
    [ "$pl_pre" -eq 1 ] || [ "$pl_env" -eq 1 ] && continue
    [ -n "$pl_dir" ] && [ -f "$pl_dir/test/setup/tmp-hygiene.ts" ] || continue
    deny "a hand-run \`node --test\` without the setup preload (W1-T6030) — it runs uncontained (no gh refusal stub, live push URLs, the shell's real GH_TOKEN, no gc-disable) and its reds are not regressions. Add \`--import ./test/setup/tmp-hygiene.ts\` after \`--import tsx\`: node --test --import tsx --import ./test/setup/tmp-hygiene.ts <files>"
  done < <(printf '%s\n' "$cmd" | cov_segments)
fi

# 14) W1-T5016: confine worker file tools to CLAUDE_PROJECT_DIR, falling back to the payload cwd.
# Canonicalize both sides, including dangling symlinks. Also allow scratch, worker HOME and the
# session transcript directory, plus reads through the worktree's node_modules link.
# Missing or unresolvable paths, traversal and missing jq fail closed. Bash uses the OS sandbox.
# W1-T5354: Grep and Glob use their path or the session cwd. Judge absolute globs by the literal
# prefix and reject traversal. For Codex apply_patch, check every file header and deny headerless patches.
ft_canon() {  # absolute path -> physical path, resolving every symlink component (dangling included)
  local rest="${1#/}" out="" comp link hops=0
  while [ -n "$rest" ]; do
    comp="${rest%%/*}"
    if [ "$comp" = "$rest" ]; then rest=""; else rest="${rest#*/}"; fi
    case "$comp" in ''|.) continue ;; ..) out="${out%/*}"; continue ;; esac
    if [ -L "$out/$comp" ]; then
      hops=$((hops + 1)); [ "$hops" -le 40 ] || return 1
      link="$(readlink "$out/$comp")" || return 1
      case "$link" in /*) out=""; rest="${link#/}${rest:+/$rest}" ;; *) rest="$link${rest:+/$rest}" ;; esac
    else
      out="$out/$comp"
    fi
  done
  printf '%s\n' "${out:-/}"
}
ft_under() {  # is physical path $1 at or below physical root $2?
  [ -n "$2" ] || return 1
  [ "$2" = "/" ] && return 0
  case "$1/" in "$2"/*) return 0 ;; esac
  return 1
}
ft_check() {  # deny unless tool $1's target $2 is inside the worktree or an allowed root
  local tool="$1" target="$2" real ok=0 nm tmp home proj slug
  case "$target" in '~'*) deny "$tool of a \`~\` path ($target) — name it by its absolute path inside the assigned worktree (W1-T5016, W1-T5354)" ;; esac
  case "$target" in
    /*) : ;;
    *) case "$hook_cwd" in /*) target="$hook_cwd/$target" ;; *) deny "$tool of a relative path with no cwd (W1-T5016)" ;; esac ;;
  esac
  case "/$target/" in */../*) deny "$tool of a path with a \`..\` component ($target) — name the file by its absolute path inside the assigned worktree (W1-T5016)" ;; esac
  real="$(ft_canon "$target")" || deny "$tool target does not resolve ($target, W1-T5016)"
  ft_under "$real" "$ft_root" && ok=1
  if [ "$ok" -eq 0 ] && [ -L "$ft_root/node_modules" ]; then
    case "$tool" in Read|Grep|Glob) nm="$(ft_canon "$ft_root/node_modules")" && ft_under "$real" "$nm" && ok=1 ;; esac
  fi
  if [ "$ok" -eq 0 ]; then
    tmp="$(ft_canon "${TMPDIR:-/tmp}")" && ft_under "$real" "$tmp" && ok=1
  fi
  if [ "$ok" -eq 0 ] && [ -n "${HOME:-}" ]; then
    case "${HOME%/}" in
      */worker-home*) home="$(ft_canon "$HOME")" && ft_under "$real" "$home" && ok=1 ;;
    esac
    for slug in "${ft_anchor//[^A-Za-z0-9]/-}" "${ft_root//[^A-Za-z0-9]/-}"; do
      [ "$ok" -eq 1 ] && break
      proj="$(ft_canon "$HOME/.claude/projects/$slug")" && ft_under "$real" "$proj" && ok=1
    done
  fi
  [ "$ok" -eq 1 ] || deny "$tool outside the assigned worktree ($target resolves to $real; worktree $ft_root, W1-T5016, W1-T5354) — file tools stay inside the worktree. Look there instead: name a path under it, or give Grep and Glob no path to search all of it. Scratch goes under ${TMPDIR:-/tmp}"
}
if [ "$confine_file_tools" -eq 1 ]; then
  if [ "$have_jq" -eq 0 ]; then
    if printf '%s' "$input" | grep -Eq '"tool_name"[[:space:]]*:[[:space:]]*"(Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Glob|apply_patch)"'; then
      deny "a file tool with no jq to read its target — confinement fails closed (W1-T5016)"
    fi
  else
    ft_tool="$(printf '%s' "$input" | jq -r '.tool_name // ""')"
    case "$ft_tool" in
      Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Glob|apply_patch)
        ft_target="$path"
        [ "$ft_tool" = NotebookEdit ] && ft_target="$(printf '%s' "$input" | jq -r '.tool_input.notebook_path // ""')"
        case "$ft_tool" in
          Grep|Glob|apply_patch) : ;;
          *) [ -n "$ft_target" ] || deny "$ft_tool names no path, so it cannot be checked against the assigned worktree (W1-T5016)" ;;
        esac
        ft_anchor="${CLAUDE_PROJECT_DIR:-$hook_cwd}"
        case "$ft_anchor" in /*) : ;; *) deny "$ft_tool with no absolute assigned worktree to compare against (W1-T5016)" ;; esac
        ft_root="$(ft_canon "$ft_anchor")" || deny "the assigned worktree does not resolve (W1-T5016)"
        [ -d "$ft_root" ] || deny "the assigned worktree ($ft_anchor) is not a directory (W1-T5016)"
        case "$ft_tool" in
          Grep|Glob)
            ft_target="$(printf '%s' "$input" | jq -r '.tool_input.path // ""')"
            [ -n "$ft_target" ] || ft_target="${hook_cwd:-$ft_anchor}"
            ft_check "$ft_tool" "$ft_target"
            if [ "$ft_tool" = Glob ]; then
              ft_pat="$(printf '%s' "$input" | jq -r '.tool_input.pattern // ""')"
              case "/$ft_pat/" in */../*) deny "Glob pattern with a \`..\` component ($ft_pat) climbs out of its path (W1-T5354)" ;; esac
              case "$ft_pat" in
                /*) ft_pre="${ft_pat%%[*?[{]*}"; ft_pre="${ft_pre%/*}"; ft_check Glob "${ft_pre:-/}" ;;
              esac
            fi
            ;;
          apply_patch)
            ft_n=0
            while IFS= read -r ft_line; do
              ft_line="${ft_line#"${ft_line%%[![:space:]]*}"}"
              ft_line="${ft_line%"${ft_line##*[![:space:]]}"}"
              case "$ft_line" in
                '*** Add File: '* | '*** Update File: '* | '*** Delete File: '*) ft_target="${ft_line#*File: }" ;;
                '*** Move to: '*) ft_target="${ft_line#*Move to: }" ;;
                *) continue ;;
              esac
              ft_target="${ft_target#"${ft_target%%[![:space:]]*}"}"
              [ -n "$ft_target" ] || deny "apply_patch with an empty file header (W1-T5354)"
              ft_check apply_patch "$ft_target"
              ft_n=$((ft_n + 1))
            done < <(printf '%s\n' "$cmd")
            [ "$ft_n" -gt 0 ] || deny "apply_patch names no file, so it cannot be checked against the assigned worktree (W1-T5354)"
            ;;
          *) ft_check "$ft_tool" "$ft_target" ;;
        esac
        ;;
    esac
  fi
fi

# 16) House rules (2026-10-10) protect stash, Git verification and the remudero host.
# Check the program position in quote-aware segments and nested shells, including remote input.
# W1-T9238: remote writes include path redirects and tee. Local redirects, descriptor duplication
# and /dev/null are allowed. Mid-word redirects are outside this check.
# The operator sets RMD_HOUSE_RULE_OVERRIDE in the launch environment. Inline assignments carry
# no override. Bash tool only, with jq. Falsifier: test/the-house-rules-are-refused-at-the-floor.test.ts.
# Keep the shared hr_* token helpers above invokes_gh (W1-T14048).
HR_STASH="git stash (house rule: never stash: a stash lives outside every branch, is invisible to every other session sharing this clone, and is lost when its worktree is reaped). Commit by explicit path instead (git add <path> && git commit), or copy the file aside (cp <file> <scratch>/) to prove a falsifier, then copy it back. The read-only \`git stash list\` and \`git stash show\` still run."
HR_NOVERIFY="git commit/push/merge with --no-verify, or \`git commit -n\` (house rule: never --no-verify: the hooks are this repo's gates). Fix what the hook reports, then commit or push again."
HR_HOOKSPATH="a core.hooksPath override (house rule: never bypass the hooks: pointing core.hooksPath anywhere but \`hooks\` disarms pre-commit, commit-msg and pre-push). Fix what the hook reports; the only value this repo sets is \`git config core.hooksPath hooks\`."
HR_HOST="the fleet host is READ-ONLY for sessions (house rule)"
hr_override="${RMD_HOUSE_RULE_OVERRIDE-}"
hr_refuse() {  # $1 = rule (stash|no-verify|host), $2 = message. deny exits; an override records and returns.
  case ",$hr_override," in
    *",$1,"*)
      printf 'deny-floor: house rule "%s" OVERRIDDEN by RMD_HOUSE_RULE_OVERRIDE (an operator choice on the record): %s\n' "$1" "$2" >&2
      return 0 ;;
  esac
  deny "$2"
}
hr_host_refuse() {  # $1 = the destructive command as parsed
  hr_refuse host "destructive process control sent to the fleet host over ssh (${hr_host_call-}\`$1\`): $HR_HOST. Read-only queries (ps, docker ps/inspect/logs, systemctl status, journalctl, cat, ls) still run. Report to the operator with the exact command you would have run, and stop."
}
hr_host_write_refuse() {
  hr_refuse host "file write on the fleet host over ssh (${hr_host_call-}\`$1\`): $HR_HOST, no \`>\` or \`tee\` into /tmp, /dev/shm, ~ or anywhere else there. Stream the output back to the Mac instead (\`ssh remudero '<query>' > <local file>\`); if a host write is truly needed, report the exact command to the operator, and stop."
}
hr_host_redirects() {
  local k=1 w r rest tgt dup
  while [ "$k" -lt "$n" ]; do
    w="${t[$k]}"
    k=$((k + 1))
    case "$w" in $'\036'*) continue ;; '<<<') k=$((k + 1)); continue ;; esac
    r="${w#"${w%%[!0-9]*}"}"
    dup=0
    case "$r" in
      '&>>'*) rest="${r#&>>}" ;;
      '&>'*) rest="${r#&>}" ;;
      '>>'*) rest="${r#>>}" ;;
      '>&'*) rest="${r#>&}"; dup=1 ;;
      '>|'*) rest="${r#>|}" ;;
      '>'*) rest="${r#>}" ;;
      *) continue ;;
    esac
    tgt="$rest"
    if [ -z "$tgt" ]; then tgt="${t[$k]-}"; k=$((k + 1)); w="$w $tgt"; fi
    [ -n "$tgt" ] || { hr_host_write_refuse "$w"; continue; }  # `>|` tokenizes as `>` then a pipe: the target is not in this segment
    [ "$tgt" != /dev/null ] || continue
    if [ "$dup" -eq 1 ]; then case "$tgt" in *[!0-9-]*) ;; *) continue ;; esac; fi
    hr_host_write_refuse "$w"
  done
  return 0
}
hr_host_tee() {
  local k="$i" w opts=1
  while [ "$k" -lt "$n" ]; do
    w="${t[$k]}"
    k=$((k + 1))
    case "$w" in $'\036'*) continue ;; esac
    if [ "$opts" -eq 1 ]; then
      case "$w" in --) opts=0; continue ;; -?*) continue ;; esac
    fi
    case "$w" in *'>'*|*'<'*) continue ;; /dev/null) continue ;; esac
    hr_host_write_refuse "tee $w"
  done
  return 0
}
hr_is_hookspath() {  # config keys are case-insensitive
  case "$1" in [cC][oO][rR][eE].[hH][oO][oO][kK][sS][pP][aA][tT][hH]) return 0 ;; esac
  return 1
}
hr_env_split_words() {  # split env -S text into literal argv words without interpreting shell separators or expansions
  local input="$1" len pos=0 ch next quote="" word="" have=0 out="" us=$'\037'
  len=${#input}
  while [ "$pos" -lt "$len" ]; do
    ch="${input:$pos:1}"
    if [ "$quote" = "'" ]; then
      if [ "$ch" = "'" ]; then quote=""; else word="$word$ch"; have=1; fi
      pos=$((pos + 1))
      continue
    fi
    if [ "$quote" = '"' ]; then
      case "$ch" in
        '"') quote="" ;;
        \\)
          if [ $((pos + 1)) -lt "$len" ]; then
            next="${input:$((pos + 1)):1}"
            case "$next" in '"'|\\) word="$word$next"; pos=$((pos + 1)) ;; *) word="$word$ch" ;; esac
          else word="$word$ch"; fi ;;
        *) word="$word$ch" ;;
      esac
      have=1
      pos=$((pos + 1))
      continue
    fi
    case "$ch" in
      ' '|$'\t'|$'\n')
        if [ "$have" -eq 1 ]; then out="${out}${word}${us}"; word=""; have=0; fi ;;
      "'"|'"') quote="$ch"; have=1 ;;
      \\)
        if [ $((pos + 1)) -ge "$len" ]; then return 1; fi
        next="${input:$((pos + 1)):1}"
        case "$next" in
          c) pos=$len; continue ;;
          _) word="$word " ;;
          *) word="$word$next" ;;
        esac
        have=1
        pos=$((pos + 1)) ;;
      *) word="$word$ch"; have=1 ;;
    esac
    pos=$((pos + 1))
  done
  [ -z "$quote" ] || return 1
  if [ "$have" -eq 1 ]; then out="${out}${word}${us}"; fi
  printf '%s' "$out"
}
hr_env_check() {  # inspect env argv, expanding split-string options as literal argv
  local previous="$1" mode="$2" depth="$3" j w encoded split_arg rounds=0 command_line us=$'\037'
  local -a argv=() split=()
  for ((j = i + 1; j < n; j++)); do argv+=("${t[$j]}"); done

  # Expand env's split-string option in place; semicolons in its words stay argv data.
  j=0
  while [ "$j" -lt "${#argv[@]}" ]; do
    w="${argv[$j]}"
    case "$w" in
      --) break ;;
      -u|--unset|-C|--chdir|-P|--path|-a|--argv0) j=$((j + 2)); continue ;;
      -S|--split-string)
        [ $((j + 1)) -lt "${#argv[@]}" ] || deny "env -S has no split-string argument; run the command without env -S so the house-rule floor can inspect it"
        split_arg="${argv[$((j + 1))]}"
        encoded="$(hr_env_split_words "$split_arg")" || deny "env -S has malformed split-string quoting; run the command without env -S so the house-rule floor can inspect it"
        split=()
        if [ -n "$encoded" ]; then IFS=$'\037' read -r -a split <<< "$encoded"; fi
        argv=("${argv[@]:0:j}" "${split[@]}" "${argv[@]:j+2}")
        rounds=$((rounds + 1))
        [ "$rounds" -le 8 ] || deny "env -S nesting exceeds the house-rule parser limit; run the command without nested env -S"
        continue ;;
      --split-string=*)
        split_arg="${w#--split-string=}"
        encoded="$(hr_env_split_words "$split_arg")" || deny "env --split-string has malformed quoting; run the command without env -S so the house-rule floor can inspect it"
        split=()
        if [ -n "$encoded" ]; then IFS=$'\037' read -r -a split <<< "$encoded"; fi
        argv=("${argv[@]:0:j}" "${split[@]}" "${argv[@]:j+1}")
        rounds=$((rounds + 1))
        [ "$rounds" -le 8 ] || deny "env -S nesting exceeds the house-rule parser limit; run the command without nested env -S"
        continue ;;
      -S?*)
        split_arg="${w#-S}"
        encoded="$(hr_env_split_words "$split_arg")" || deny "env -S has malformed split-string quoting; run the command without env -S so the house-rule floor can inspect it"
        split=()
        if [ -n "$encoded" ]; then IFS=$'\037' read -r -a split <<< "$encoded"; fi
        argv=("${argv[@]:0:j}" "${split[@]}" "${argv[@]:j+1}")
        rounds=$((rounds + 1))
        [ "$rounds" -le 8 ] || deny "env -S nesting exceeds the house-rule parser limit; run the command without nested env -S"
        continue ;;
      --unset=*|--chdir=*|--path=*|--argv0=*|-u?*|-C?*|-P?*|-a?*|-i|-v|-0|--ignore-environment|--null|--debug|--help|--version|-[iv0]*)
        j=$((j + 1)); continue ;;
      [A-Za-z_][A-Za-z0-9_]*=*)
        j=$((j + 1)); continue ;;
      *) break ;;
    esac
    j=$((j + 1))
  done

  j=0
  while [ "$j" -lt "${#argv[@]}" ]; do
    w="${argv[$j]}"
    case "$w" in
      --) j=$((j + 1)); break ;;
      -u|--unset|-C|--chdir|-P|--path|-a|--argv0) j=$((j + 2)) ;;
      --unset=*|--chdir=*|--path=*|--argv0=*|-i|--ignore-environment|-0|--null|-v|--debug|--help|--version|-[iv0]*) j=$((j + 1)) ;;
      -u?*|-C?*|-P?*|-a?*) j=$((j + 1)) ;;
      [A-Za-z_][A-Za-z0-9_]*=*) j=$((j + 1)) ;;
      -*) deny "env option '$w' is not recognized by the house-rule parser; run the command without that env option so its executable can be inspected" ;;
      *) break ;;
    esac
  done
  [ "$j" -lt "${#argv[@]}" ] || return 0

  command_line="-"
  w="${argv[$j]}"
  if [ "${w##*/}" = env ] && [ "$depth" -ge 4 ]; then
    deny "nested env wrappers exceed the house-rule parser limit; run the command without nested env wrappers"
  fi
  while [ "$j" -lt "${#argv[@]}" ]; do
    command_line="${command_line}${us}${argv[$j]}"
    j=$((j + 1))
  done
  hr_segment "$command_line" "$previous" "$mode" $((depth + 1))
  return 0
}
hr_check() {  # $1 = shell text, $2 = local|host, $3 = depth
  local hr_line hr_prev="" token_mode=0 hr_piped="" hr_bodies="" hr_rest_line
  if [ "$2" = local ]; then token_mode=R; fi
  [ "$3" -le 4 ] || return 0
  while IFS= read -r hr_line; do
    case "$hr_line" in
      '|'*) case "$hr_prev" in $'-\037}'*) hr_piped="$hr_bodies" ;; esac ;;
      *) hr_piped="" ;;
    esac
    hr_segment "$hr_line" "$hr_prev" "$2" "$3"
    hr_prev="$hr_line"
    # A heredoc belongs to its own command; every shell further down the same pipeline may run its text.
    # A { } group writes the text of any command in it, so what follows its } gets every heredoc so far.
    hr_rest_line="$hr_line"
    while [ "$hr_rest_line" != "${hr_rest_line#*$'\037\036'}" ]; do
      hr_rest_line="${hr_rest_line#*$'\037\036'}"
      hr_bodies="$hr_bodies"$'\037'"${hr_rest_line%%$'\037'*}"
      hr_piped="$hr_piped"$'\037'"${hr_rest_line%%$'\037'*}"
    done
  done < <(printf '%s\n' "$1" | hr_tokens "$token_mode")
  return 0
}
hr_git_c() {  # one `git -c key[=value]`
  local key="${1%%=*}" val=""
  case "$1" in *=*) val="${1#*=}" ;; esac
  if hr_is_hookspath "$key" && [ "$val" != hooks ]; then hr_refuse no-verify "$HR_HOOKSPATH"; fi
  return 0
}
hr_git_noverify() {  # $1 = commit|merge|push; the caller's t[i..] are the subcommand's words
  local w k c vals
  case "$1" in
    commit) vals=" -m -F -C -c -t --message --file --reuse-message --reedit-message --template --author --date --cleanup --fixup --squash --trailer --pathspec-from-file " ;;
    merge) vals=" -m -F -s -X --message --file --strategy --strategy-option --cleanup --into-name " ;;
    *) vals=" -o --repo --push-option --receive-pack --exec " ;;
  esac
  while [ "$i" -lt "$n" ]; do
    w="${t[$i]}"
    i=$((i + 1))
    case "$vals" in *" $w "*) i=$((i + 1)); continue ;; esac
    case "$w" in
      --) break ;;
      '<<<') i=$((i + 1)) ;;
      --no-veri|--no-verif|--no-verify) hr_refuse no-verify "$HR_NOVERIFY" ;;
      --*) ;;
      -?*)
        [ "$1" = commit ] || continue
        k=1
        while [ "$k" -lt "${#w}" ]; do
          c="${w:$k:1}"
          k=$((k + 1))
          case "$c" in
            n) hr_refuse no-verify "$HR_NOVERIFY" ;;
            m|F|C|c|t) if [ "$k" -ge "${#w}" ]; then i=$((i + 1)); fi; break ;;
            S|u) break ;;
          esac
        done ;;
    esac
  done
  return 0
}
hr_git_config() {  # the caller's t[i..] are `git config`'s words
  local w verb="" key=0 read=0 unset=0 val="" have_val=0
  while [ "$i" -lt "$n" ]; do
    w="${t[$i]}"
    i=$((i + 1))
    case "$w" in
      $'\036'*) ;;
      --get|--get-all|--get-regexp|--get-urlmatch|-l|--list) read=1 ;;
      --unset|--unset-all) unset=1 ;;
      --remove-section|--rename-section)
        case "${t[$i]-}" in [cC][oO][rR][eE]) hr_refuse no-verify "$HR_HOOKSPATH" ;; esac
        i=$((i + 1)) ;;
      -f|--file|--blob|--type|--default|--comment|--value|-t) i=$((i + 1)) ;;
      -*) ;;
      *)
        if [ -z "$verb" ] && [ "$key" -eq 0 ]; then
          case "$w" in
            get|list) verb="$w"; read=1; continue ;;
            set|unset|edit|rename-section|remove-section) verb="$w"; continue ;;
          esac
        fi
        case "$verb" in
          rename-section|remove-section)
            case "$w" in [cC][oO][rR][eE]) hr_refuse no-verify "$HR_HOOKSPATH" ;; esac
            return 0 ;;
        esac
        if [ "$key" -eq 0 ]; then
          hr_is_hookspath "$w" || return 0
          key=1
        elif [ "$have_val" -eq 0 ]; then
          val="$w"; have_val=1
        fi ;;
    esac
  done
  [ "$key" -eq 1 ] || return 0
  [ "$read" -eq 0 ] || return 0
  if [ "$unset" -eq 1 ] || [ "$verb" = unset ]; then hr_refuse no-verify "$HR_HOOKSPATH"; return 0; fi
  [ "$have_val" -eq 1 ] || return 0
  if [ "$val" != hooks ]; then hr_refuse no-verify "$HR_HOOKSPATH"; fi
  return 0
}
hr_git() {  # $1 = mode, $2 = depth; the caller's t[i..] are git's words after the program
  local w sub="" pos=""
  while [ "$i" -lt "$n" ]; do
    w="${t[$i]}"
    i=$((i + 1))
    case "$w" in
      -c) hr_git_c "${t[$i]-}"; i=$((i + 1)) ;;
      --config-env) w="${t[$i]-}"; if hr_is_hookspath "${w%%=*}"; then hr_refuse no-verify "$HR_HOOKSPATH"; fi; i=$((i + 1)) ;;
      --config-env=*) w="${w#--config-env=}"; if hr_is_hookspath "${w%%=*}"; then hr_refuse no-verify "$HR_HOOKSPATH"; fi ;;
      -C|--git-dir|--work-tree|--namespace|--super-prefix) i=$((i + 1)) ;;
      -*) ;;
      *) sub="$w"; break ;;
    esac
  done
  case "$sub" in
    stash) case "${t[$i]-}" in list|show) ;; *) hr_refuse stash "$HR_STASH" ;; esac ;;
    commit|merge|push) hr_git_noverify "$sub" ;;
    config) hr_git_config ;;
    worktree)
      if [ "$1" = host ]; then
        while [ "$i" -lt "$n" ]; do
          case "${t[$i]}" in -*) i=$((i + 1)) ;; *) pos="${t[$i]}"; break ;; esac
        done
        if [ "$pos" = prune ]; then hr_host_refuse "git worktree prune"; fi
      fi ;;
  esac
  return 0
}
hr_stdin_kind() {  # classify programs that inherit stdin in the remote command
  local line prog kind="" found w i n stdin_args interactive sub sub2
  local -a t=()
  [ -n "$1" ] || { printf '%s' shell; return 0; }
  while IFS= read -r line; do
    IFS=$'\037' read -r -a t <<< "$line"
    [ "${t[0]}" != '|' ] || continue
    case "$line" in *$'\037\034<'*|*$'\037\0340<'*|*$'\037\036'*|*$'\037<<<'*) continue ;; esac
    i=1; n=${#t[@]}
    hr_skip_prefix
    prog="${t[$i]-}"; i=$((i + 1))
    if [ "${prog##*/}" = docker ]; then
      hr_docker_subcommand
      [ "$sub2" = exec ] || continue
      hr_docker_exec_args
      [ "$interactive" -eq 1 ] || continue
      prog="${t[$i]-}"; i=$((i + 1))
    fi
    case "${prog##*/}" in
      sh|bash|dash|zsh|ksh) found=shell ;;
      node) found=node ;;
      python|python3) found=python ;;
      python3.*) if [[ "${prog##*/}" =~ ^python3\.[0-9]+$ ]]; then found=python; else found=unknown; fi ;;
      ash|fish|csh|tcsh|busybox|perl|ruby|php|lua|deno|bun|R|Rscript|julia|*'`'*|*'$'*) found=unknown ;;
      *) continue ;;
    esac
    stdin_args=0
    while [ "$i" -lt "$n" ]; do
      w="${t[$i]}"; i=$((i + 1))
      case "$found:$w" in
        shell:--init-file|shell:--rcfile|shell:-o|shell:-O|node:-r|node:--require|node:--import|node:--loader|python:-W|python:-X)
          i=$((i + 1)); continue ;;
        shell:--*) ;;
        shell:-) break ;;
        shell:-*c*|node:-e*|node:--eval*|node:-p*|node:--print*|python:-c*|python:-m*) found=""; break ;;
        shell:-*s*) stdin_args=1 ;;
      esac
      case "$w" in
        --) break ;;
        -|[0-9]'>'*|'>'*|'<'*) i=$((i - 1)); break ;;
        -*) ;;
        *) i=$((i - 1)); break ;;
      esac
    done
    if [ "$stdin_args" -eq 0 ]; then
      case "${t[$i]-}" in ''|-|[0-9]'>'*|'>'*|'<'*) ;; *) found="" ;; esac
    fi
    [ -n "$found" ] || continue
    if [ -n "$kind" ] && [ "$kind" != "$found" ]; then kind=unknown; break; fi
    kind="$found"
  done < <(printf '%s\n' "$1" | hr_tokens R)
  printf '%s' "$kind"
}
hr_stdin_refuse() {
  hr_refuse host "cannot inspect stdin program sent to the fleet host over ssh: $1. $HR_HOST. Report to the operator with the exact command you would have run, and stop."
}
hr_stdin_file() {
  local file="$1"
  case "$file" in
    '~/'*) [ -n "${HOME-}" ] || return 1; file="$HOME/${file#\~/}" ;;
    '~'*|'') return 1 ;;
    /*) ;;
    *) case "$hook_cwd" in /*) file="$hook_cwd/$file" ;; *) return 1 ;; esac ;;
  esac
  [ -f "$file" ] && [ -r "$file" ] && cat -- "$file" 2>/dev/null
}
hr_stdin_code() {  # scan calls without running the program or expanding its arguments
  local language="$1" body="$2" depth="$3" call literal hr_host_call
  local node_write='(^|[^[:alnum:]_$])((writeFile|appendFile|unlink|rm|rmdir|rename|mkdir|copyFile|cp|createWriteStream)(Sync)?)[[:space:]]*\('
  local node_fs_write='(^|[^[:alnum:]_$])(fs([[:space:]]*\.[[:space:]]*promises)?[[:space:]]*\.[[:space:]]*(write|writev)(Sync)?)[[:space:]]*\('
  local node_child='(^|[^[:alnum:]_$])(exec|execSync|spawn|spawnSync)[[:space:]]*\('
  local node_kill='(^|[^[:alnum:]_])(process[[:space:]]*\.[[:space:]]*kill)[[:space:]]*\('
  local python_call='(^|[^[:alnum:]_])(os[[:space:]]*\.[[:space:]]*(remove|unlink|rmdir|kill|rename)|shutil[[:space:]]*\.[[:space:]]*(rmtree|move)|subprocess[[:space:]]*\.[[:space:]]*[[:alpha:]_][[:alnum:]_]*)[[:space:]]*\('
  local python_open="(^|[^[:alnum:]_])(open)[[:space:]]*\([^;]*,[[:space:]]*(mode[[:space:]]*=[[:space:]]*)?(['\"])([wax][bt+]*|r[bt]?\+|r\+[bt]?)['\"]"
  local string_arg="^[[:space:]]*('([^']*)'|\"([^\"]*)\"|\`([^\`]*)\`)"
  case "$language" in
    node)
      if [[ "$body" =~ $node_write || "$body" =~ $node_fs_write ]]; then
        call="${BASH_REMATCH[2]}"
      elif [[ "$body" =~ $node_kill ]]; then
        call="${BASH_REMATCH[2]}"
      elif [[ "$body" = *child_process* && "$body" =~ $node_child ]]; then
        call="child_process.${BASH_REMATCH[2]}"
      else return 0
      fi ;;
    python)
      if [[ "$body" =~ $python_call || "$body" =~ $python_open ]]; then call="${BASH_REMATCH[2]}"; else return 0; fi ;;
  esac
  literal="${body#*"${BASH_REMATCH[0]}"}"
  case "$call" in
    child_process.*|subprocess*)
      if [[ "$literal" =~ $string_arg ]]; then
        hr_host_call="$language call $call: " hr_check "${BASH_REMATCH[2]}${BASH_REMATCH[3]}${BASH_REMATCH[4]}" host "$depth"
      fi ;;
  esac
  hr_refuse host "$language call $call in stdin sent over ssh: $HR_HOST. Report to the operator with the exact command you would have run, and stop."
}
hr_ssh() {  # $1 = depth, $2 = the previous segment; the caller's t[i..] are ssh's words
  local w dest host remote="" source="" body="" kind file="" hr_ssh_no_stdin
  local depth=$(( $1 + 1 )) start="$i" remote_start
  local -a p=()
  hr_ssh_skip
  dest="$hr_ssh_dest"
  host="${dest#ssh://}"; host="${host##*@}"; host="${host%%:*}"
  [ "$host" = remudero ] || return 0
  remote_start="$i"; i="$start"
  while [ "$i" -lt "$n" ]; do
    w="${t[$i]}"
    i=$((i + 1))
    case "$w" in
      $'\036\034'*) source=expanding-body; body="$(hr_decode "${w:2}")" ;;
      $'\036'*) source=body; body="$(hr_decode "${w#?}")" ;;
      $'\034<<'*) source=unfinished ;;
      $'\034<'|$'\0340<') source=file; file="$(hr_decode "${t[$i]-}")"; i=$((i + 1)) ;;
      $'\034<'*|$'\0340<'*) source=unresolved; i=$((i + 1)) ;;
      $'\034'*$'\036'*) ;;  # heredoc on a different descriptor
      $'\034'*) i=$((i + 1)) ;;
      '<<') ;;
      '<<<') hr_check "$(hr_decode "${t[$i]-}")" host "$depth"; source=here-string; i=$((i + 1)) ;;
      '<'|'>'|'>>'|[0-9]'>'|[0-9]'>>'|'&>') i=$((i + 1)) ;;
      '<'*|'>'*|[0-9]'>'*|'&>'*) ;;
      *) if [ "$i" -gt "$remote_start" ]; then remote="$remote $w"; fi ;;
    esac
  done
  remote="$(hr_decode "${remote# }")"
  if [ -n "$remote" ]; then hr_check "$remote" host "$depth"; fi
  if [ -z "$source" ] && [ "${t[0]}" = '|' ]; then source=pipe; fi
  case "$source" in ''|here-string) return 0 ;; esac
  [ "$hr_ssh_no_stdin" -eq 0 ] || return 0
  kind="$(hr_stdin_kind "$remote")"
  case "$kind" in
    '') return 0 ;;
    unknown) hr_stdin_refuse 'unsupported or ambiguous stdin interpreter'; return 0 ;;
  esac
  case "$source" in
    unfinished) hr_stdin_refuse 'unfinished heredoc'; return 0 ;;
    unresolved) hr_stdin_refuse 'stdin redirect does not name a local file'; return 0 ;;
    expanding-body) case "$body" in *'$'*|*'`'*) hr_stdin_refuse 'unresolved expansion in stdin heredoc'; return 0 ;; esac ;;
    pipe)
      if [ -n "$2" ]; then IFS=$'\037' read -r -a p <<< "$2"; fi
      if [ "${p[1]-}" = cat ] || [[ "${p[1]-}" = */cat ]]; then
        case "${#p[@]}:${p[2]-}" in
          3:[!-]*) file="${p[2]}" ;;
          4:--|4:$'\034<') file="${p[3]}" ;;
        esac
      fi
      if [ -z "$file" ] || [ "$file" = - ]; then hr_stdin_refuse 'pipe producer must be cat of one local file'; return 0; fi ;;
  esac
  if [ "$source" = file ] || [ "$source" = pipe ]; then
    case "$file" in
      *'$'*|*'`'*|*'*'*|*'?'*|*'['*|*'{'*) hr_stdin_refuse 'unresolved expansion in stdin file path'; return 0 ;;
    esac
    if ! body="$(hr_stdin_file "$file")"; then hr_stdin_refuse 'stdin file is missing, unreadable or not a regular file'; return 0; fi
  fi
  if [ "$depth" -gt 4 ]; then hr_stdin_refuse 'stdin program exceeds the parser nesting limit'; return 0; fi
  case "$kind" in
    shell) hr_check "$body" host "$depth" ;;
    node|python) hr_stdin_code "$kind" "$body" "$depth" ;;
  esac
  return 0
}
hr_docker_subcommand() {  # advance i past docker's subcommand, leaving sub and sub2 in the caller
  local w
  sub=""; sub2=""
  while [ "$i" -lt "$n" ]; do
    w="${t[$i]}"
    i=$((i + 1))
    case "$w" in
      -H|--host|--context|-c|--config|-l|--log-level) i=$((i + 1)) ;;
      -*) ;;
      *) sub="$w"; break ;;
    esac
  done
  case "$sub" in
    container|compose|image|volume|network|system|builder|buildx)
      while [ "$i" -lt "$n" ]; do
        w="${t[$i]}"
        i=$((i + 1))
        case "$w" in
          -f|--file|-p|--project-name|--profile|--env-file|--project-directory) i=$((i + 1)) ;;
          -*) ;;
          *) sub2="$w"; break ;;
        esac
      done ;;
    *) sub2="$sub"; sub="" ;;
  esac
}
hr_docker_exec_args() {  # advance i past docker exec's options and container
  local w
  interactive=0
  while [ "$i" -lt "$n" ]; do
    w="${t[$i]}"; i=$((i + 1))
    case "$w" in
      -e|--env|--env-file|-u|--user|-w|--workdir|--detach-keys|--index) i=$((i + 1)) ;;
      --interactive|--interactive=true|--interactive=1) interactive=1 ;;
      --interactive=false|--interactive=0) interactive=0 ;;
      --*) ;;
      -[itd]*i*|-i*) interactive=1 ;;
      -*) ;;
      *) break ;;
    esac
  done
}
hr_docker() {  # $1 = depth; host mode only; the caller's t[i..] are docker's words
  local sub sub2 interactive
  hr_docker_subcommand
  case "$sub2" in
    restart|stop|kill|rm|rmi|down|prune|pause|remove) hr_host_refuse "docker ${sub:+$sub }$sub2" ;;
    exec)
      hr_docker_exec_args
      hr_check "$(hr_decode "$(hr_rest)")" host $(( $1 + 1 )) ;;
  esac
  return 0
}
hr_segment() {  # $1 = one hr_tokens line, $2 = the previous line, $3 = local|host, $4 = depth
  local -a t
  local n i=1 w prog k c
  IFS=$'\037' read -r -a t <<< "$1"
  n=${#t[@]}
  if [ "$3" = host ]; then hr_host_redirects; fi
  for w in "${t[@]}"; do
    case "$w" in
      GIT_CONFIG*=*[cC][oO][rR][eE].[hH][oO][oO][kK][sS][pP][aA][tT][hH]*) hr_refuse no-verify "$HR_HOOKSPATH" ;;
    esac
  done
  hr_skip_prefix
  case "${t[$i]-}" in env|*/env) hr_env_check "$2" "$3" "$4"; return 0 ;; esac
  [ "$i" -lt "$n" ] || return 0
  prog="${t[$i]##*/}"
  i=$((i + 1))
  case "$prog" in
    git) hr_git "$3" "$4" ;;
    ssh) hr_ssh "$4" "$2" ;;
    bash|sh|zsh|dash|ksh)
      while [ "$i" -lt "$n" ]; do
        w="${t[$i]}"
        i=$((i + 1))
        case "$w" in
          $'\036\034'*) hr_check "$(hr_decode "${w:2}")" "$3" $(( $4 + 1 )) ;;
          $'\036'*) hr_check "$(hr_decode "${w#?}")" "$3" $(( $4 + 1 )) ;;
          '<<<') hr_check "$(hr_decode "${t[$i]-}")" "$3" $(( $4 + 1 )); i=$((i + 1)) ;;
          --*) ;;
          -*c*) hr_check "$(hr_decode "${t[$i]-}")" "$3" $(( $4 + 1 )); i=$((i + 1)) ;;
        esac
      done
      while [ -n "$hr_piped" ]; do
        hr_piped="${hr_piped#$'\037'}"
        w="${hr_piped%%$'\037'*}"
        hr_piped="${hr_piped#"$w"}"
        hr_check "$(hr_decode "${w#$'\034'}")" "$3" $(( $4 + 1 ))
      done ;;
    eval) hr_check "$(hr_decode "$(hr_rest)")" "$3" $(( $4 + 1 )) ;;
  esac
  [ "$3" = host ] || return 0
  case "$prog" in
    kill) case "${t[$i]-}" in -0|-l|-L) ;; *) hr_host_refuse "kill $(hr_rest)" ;; esac ;;
    pkill|killall) hr_host_refuse "$prog $(hr_rest)" ;;
    tee) hr_host_tee ;;
    docker) hr_docker "$4" ;;
    systemctl)
      while [ "$i" -lt "$n" ]; do
        w="${t[$i]}"
        i=$((i + 1))
        case "$w" in
          -H|--host|-M|--machine|-p|--property|-t|--type|-s|--signal|-n|--lines|-o|--output|--state) i=$((i + 1)) ;;
          -*) ;;
          restart|stop|kill|try-restart|reload-or-restart|try-reload-or-restart|condrestart) hr_host_refuse "systemctl $w"; break ;;
          *) break ;;
        esac
      done ;;
    rm)
      k="$i"
      while [ "$k" -lt "$n" ]; do
        w="${t[$k]}"
        k=$((k + 1))
        case "$w" in
          --) break ;;
          --recursive|--force) hr_host_refuse "rm $w"; break ;;
          --*) ;;
          -*[rRf]*) hr_host_refuse "rm $w"; break ;;
        esac
      done ;;
  esac
  return 0
}
hr_tool=""
[ "$have_jq" -eq 1 ] && hr_tool="$(printf '%s' "$input" | jq -r '.tool_name // ""')"
case "$hr_tool" in
  apply_patch|Write|Edit|MultiEdit|NotebookEdit|Read|Grep|Glob) ;;
  *)
    if [ "$have_jq" -eq 1 ]; then
      case "$cmd" in *git*|*ssh*|*GIT_CONFIG*) hr_check "$cmd" local 0 ;; esac
    fi ;;
esac

# 10) W1-T3275: separate status reads seconds apart hit GitHub's secondary limit with core quota
# untouched. Pace reads. Writes retain their own rules, and rate_limit and auth status are exempt.
# W1-T10279: a live Mac broker heartbeat (age under twice its interval) routes raw reads to rmd's gh verb.
# Otherwise use the local 180-second floor. Writes append <repo|*> <number> to invalidate cached reads.
# Refusals name next eligible at stamp mtime + window in UTC. For one bounded read use
# node --import tsx scripts/gh-when-eligible.mjs -- <gh args>: one pause, then locked admission.
# A newer stamp refuses with exit 75 and its updated instant; the helper never waits a second window.
# Keep gh_api_is_write aligned with ghArgvIsWrite in src/lib/github-transport.ts. Explicit methods
# override the POST default for field or input flags. GraphQL is read-only only when its query
# can be verified as such. Unreadable, stdin and empty queries are treated as writes.
# test/github/one-write-rule-for-every-gh-path.test.ts checks the four callers.
GH_GQL_MUTATION_RE='(^|[^A-Za-z0-9_])mutation([^A-Za-z0-9_]|$)'
gh_gql_text_may_mutate() {  # $1 = GraphQL query text; true when it may be a mutation (empty counts)
  case "$1" in *[![:space:]]*) ;; *) return 0 ;; esac
  if [[ $1 =~ $GH_GQL_MUTATION_RE ]]; then return 0; fi
  return 1
}
gh_local_file_text() {  # $1 = a path as gh would open it; prints its text, false when stdin or unreadable
  local f="$1"
  case "$f" in ''|-) return 1 ;; '~/'*) f="$HOME/${f#\~/}" ;; esac
  case "$f" in /*) ;; *) if [ -n "$hook_cwd" ]; then f="$hook_cwd/$f"; fi ;; esac
  if [ -f "$f" ] && [ -r "$f" ]; then cat -- "$f" 2>/dev/null; return; fi
  return 1
}
gh_api_is_write() {  # $@ = the words after `gh api`; true when the call is a write
  local w name val inline method="" endpoint="" fields=0 have_input=0 input="" queries=0 query_may=0 txt
  while [ "$#" -gt 0 ]; do
    w="$1"
    shift
    case "$w" in $'\036'*|*'>'*|*'<'*) continue ;; esac  # a heredoc body or a redirection is not gh's argv
    name="$w"
    val=""
    inline=0
    case "$w" in
      --*=*) name="${w%%=*}"; val="${w#*=}"; inline=1 ;;
      --*) ;;
      -[XHfFqtp]?*) name="${w:0:2}"; val="${w:2}"; val="${val#=}"; inline=1 ;;
    esac
    case "$name" in
      -X|--method|-H|--header|-f|--raw-field|-F|--field|--input|-q|--jq|-t|--template|-p|--preview|--hostname|--cache)
        if [ "$inline" -eq 0 ]; then
          val="${1-}"
          if [ "$#" -gt 0 ]; then shift; fi
        fi
        case "$name" in
          -X|--method) method="$val" ;;
          -f|--raw-field|-F|--field)
            fields=1
            case "$val" in
              query=*)
                queries=1
                txt="${val#query=}"
                case "$name:$txt" in
                  -F:@*|--field:@*) if txt="$(gh_local_file_text "${txt#@}")"; then :; else txt=""; fi ;;
                esac
                if gh_gql_text_may_mutate "$txt"; then query_may=1; fi ;;
            esac ;;
          --input) have_input=1; input="$val" ;;
        esac ;;
      -*) ;;
      *) if [ -z "$endpoint" ]; then endpoint="$w"; fi ;;
    esac
  done
  case "$method" in
    ''|[gG][eE][tT]|[hH][eE][aA][dD]) ;;
    *) return 0 ;;
  esac
  if [ "$endpoint" = graphql ]; then
    if [ "$queries" -eq 1 ]; then
      if [ "$query_may" -eq 1 ]; then return 0; fi
      return 1
    fi
    if [ "$have_input" -eq 1 ] && txt="$(gh_local_file_text "$input")"; then
      if gh_gql_text_may_mutate "$txt"; then return 0; fi
      return 1
    fi
    return 0
  fi
  if [ -n "$method" ]; then return 1; fi
  if [ "$fields" -eq 1 ] || [ "$have_input" -eq 1 ]; then return 0; fi
  return 1
}
gh_segment_api_is_write() {  # $1 = one hr_tokens line; true when it runs a `gh api` write
  local -a t
  local n i=1
  IFS=$'\037' read -r -a t <<< "$1"
  n=${#t[@]}
  while [ "$((i + 1))" -lt "$n" ]; do
    case "${t[$i]}" in
      gh|*/gh)
        if [ "${t[$((i + 1))]}" = api ]; then
          if gh_api_is_write "${t[@]:$((i + 2))}"; then return 0; fi
          return 1
        fi ;;
    esac
    i=$((i + 1))
  done
  return 1
}

# W1-T10311: classify quoted argv and joined method flags, skipping redirections and heredoc bodies.
# Rules 2 and 5 use the original segment scan. Rule 10 uses the executable walk from W1-T14048,
# with the original scan and text checks as fallback. Rule 7 retains W1-T1066's polling verdict.
# Falsifier: test/github/every-gh-rule-judges-the-argv-gh-receives.test.ts.
gh_av_local=0 gh_av_nonlocal=0 gh_av_auth_mut=0 gh_av_pr_merge=0 gh_av_api_merge=0
gh_av_write=0 gh_av_exempt=0 gh_av_inv_num="" gh_av_inv_repo="" gh_av_inv_api=""
gh_argv_classify() {  # $@ = the words gh receives; folds this argv's verdicts into the gh_av_* totals
  local w p1="" p2="" i1=0 at=0 np=0 endopts=0 skip=0 help=0 repo="" num="" redir=0
  local api_target='repos/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/(pulls|issues)/([0-9]+)'
  local -a av
  av=()  # set, not just declared: bash 4+ under `set -u` calls a declared-only array unbound at ${#av[@]}
  for w in "$@"; do
    if [ "$redir" -eq 1 ]; then redir=0; continue; fi
    case "$w" in
      $'\036'*) continue ;;  # a heredoc body is not argv
      *'>'|*'<'|'<<<') redir=1; continue ;;  # a redirection operator, and the word it takes
      *'>'*|*'<'*) continue ;;  # a redirection with its target attached
    esac
    av[${#av[@]}]="$w"
  done
  for w in ${av[@]+"${av[@]}"}; do
    at=$((at + 1))
    if [ "$skip" -eq 1 ]; then skip=0; repo="$w"; continue; fi
    if [ "$endopts" -eq 0 ]; then
      case "$w" in
        --) endopts=1; continue ;;
        --help|--version) help=1; continue ;;
        -R|--repo) skip=1; continue ;;
        --repo=*) repo="${w#--repo=}"; continue ;;
        -R?*) repo="${w#-R}"; continue ;;
        -*) continue ;;
      esac
    fi
    np=$((np + 1))
    case "$np" in
      1) p1="$w"; i1=$at ;;
      2) p2="$w" ;;
      *) case "$w" in '#'[0-9]*|[0-9]*) case "${w#\#}" in *[!0-9]*) ;; *) [ -n "$num" ] || num="${w#\#}" ;; esac ;; esac ;;
    esac
  done
  case "$p1" in version|help) help=1 ;; esac
  case "$p1 $p2" in
    'auth login'|'auth logout'|'auth refresh'|'auth token'|'auth setup-git') gh_av_auth_mut=1 ;;
    'api rate_limit'|'auth status') gh_av_exempt=1 ;;
  esac
  if [ "$p1" = api ]; then
    if gh_api_is_write ${av[@]+"${av[@]:$i1}"}; then
      gh_av_write=1
      if printf '%s ' ${av[@]+"${av[@]:$i1}"} | grep -Eq 'repos/[^[:space:]]+/pulls/[0-9]+/merge([?[:space:]]|$)'; then gh_av_api_merge=1; fi
      if [ -z "$gh_av_inv_api" ] && [[ ${av[*]:$i1} =~ $api_target ]]; then
        gh_av_inv_api="${BASH_REMATCH[1]} ${BASH_REMATCH[3]}"
      fi
    fi
  fi
  case "$p1 $p2" in
    'pr merge') gh_av_pr_merge=1 ;;
  esac
  case "$p1 $p2" in
    'pr '*|'issue '*)
      case "$p2" in create|merge|edit|close|reopen|comment|review|ready|lock|unlock) gh_av_write=1 ;; *) p2="" ;; esac ;;
    'run rerun'|'run cancel'|'run delete'|'workflow run'|'workflow enable'|'workflow disable'|'release create'|'release edit'|'release delete'|'label create'|'label edit'|'label delete'|'secret set') gh_av_write=1; num="" ;;
    *) p2=""; num="" ;;
  esac
  # The invalidation's `<repo|*> <number>`: the first porcelain write on a pull request or issue that names one.
  if [ -n "$p2" ] && [ -n "$num" ] && [ -z "$gh_av_inv_num" ]; then gh_av_inv_num="$num"; gh_av_inv_repo="$repo"; fi
  if [ "$help" -eq 1 ]; then gh_av_local=$((gh_av_local + 1)); else gh_av_nonlocal=1; fi
}
gh_argv_scan() {  # $1 = one hr_tokens line; classifies the argv of its first `gh` or `*/gh` word
  local -a t
  local n i=1
  IFS=$'\037' read -r -a t <<< "$1"
  n=${#t[@]}
  while [ "$i" -lt "$n" ]; do
    case "${t[$i]}" in
      gh|*/gh) gh_argv_classify ${t[@]+"${t[@]:$((i + 1))}"}; return 0 ;;
    esac
    i=$((i + 1))
  done
  return 0
}
if [ "$have_jq" -eq 1 ]; then
  case "$gh_norm" in *gh*)
    while IFS= read -r gh_seg; do gh_argv_scan "$gh_seg"; done < <(printf '%s\n' "$gh_norm" | hr_tokens) ;;
  esac
fi
# Unfinished input also keeps the old partial-argv refusals, including quoted verbs and joined methods.
if [ "$gh_argv_ready" -eq 0 ]; then
  if [ "$gh_av_auth_mut" -eq 1 ]; then deny "gh auth mutation"; fi
  if [ "$worker_lane" -eq 1 ] && [ "$gh_av_pr_merge" -eq 1 ]; then
    deny "a worker may author or repair a PR, but only the orchestrator may merge or arm it"
  fi
  if [ "$worker_lane" -eq 1 ] && [ "$gh_av_api_merge" -eq 1 ]; then
    deny "gh api PUT to a pull-request merge endpoint"
  fi
fi
# 4) W1-T203: block worker commit-status writes to protect review receipts. The orchestrator's
# postReviewStatus calls gh directly, outside PreToolUse. Use gh_api_is_write per command so
# implied POST and joined or quoted methods are covered. Keep the explicit-POST text backstop
# for shell strings the argv parser cannot open.
case "$gh_refusal" in "gh api POST"*) deny "$gh_refusal" ;; esac
if [ "$gh_argv_ready" -eq 0 ] && printf '%s' "$gh_norm" | grep -Eq 'gh[[:space:]]+api\b'; then
  if printf '%s' "$gh_norm" | grep -Eq '(-X|--method)[[:space:]]+POST' &&
     printf '%s' "$gh_norm" | grep -Eq 'repos/[^[:space:]]*/statuses(/|[[:space:]]|$)'; then
    deny "gh api POST to a commit-status endpoint (remudero-review provenance, W1-T203)"
  fi
  while IFS= read -r gh_seg; do
    if gh_status_forge "$gh_seg"; then
      deny "gh api POST to a commit-status endpoint (remudero-review provenance, W1-T203)"
    fi
  done < <(printf '%s\n' "$gh_norm" | hr_tokens)
fi

# W1-T18949: tally rule 10 from executable argv, apart from the earlier refusal scans.
gh_exec_tally() {
  local line
  local -a av
  local gh_av_local=0 gh_av_nonlocal=0 gh_av_auth_mut=0 gh_av_pr_merge=0 gh_av_api_merge=0
  local gh_av_write=0 gh_av_exempt=0 gh_av_inv_num="" gh_av_inv_repo="" gh_av_inv_api=""
  local gh_av_waiter=0 gh_av_direct=0
  gh_floor_deferred=0
  while IFS= read -r line; do
    IFS=$'\037' read -r -a av <<< "$line"
    # Safety mode prefixes each executed gh argv with a marker, then emits gh and its arguments.
    case "${av[0]-}" in -) gh_av_direct=1 ;; waiter) gh_av_waiter=1 ;; *) continue ;; esac
    gh_argv_classify ${av[@]+"${av[@]:2}"}
  done <<< "$1"
  if [ "$gh_av_waiter" -eq 1 ] && [ "$gh_av_direct" -eq 0 ]; then gh_floor_deferred=1; fi
  gh_is_write="$gh_av_write"
  gh_is_exempt="$gh_av_exempt"
  if [ "$gh_av_local" -gt 0 ] && [ "$gh_av_nonlocal" -eq 0 ]; then gh_is_exempt=1; fi
  gh_inv_num="$gh_av_inv_num"
  gh_inv_repo="$gh_av_inv_repo"
  if [ -z "$gh_inv_num" ] && [ -n "$gh_av_inv_api" ]; then
    gh_inv_repo="${gh_av_inv_api% *}"
    gh_inv_num="${gh_av_inv_api#* }"
  fi
}

gh_floor_legacy_flags() {
  gh_is_write=0
  while IFS= read -r gh_seg; do
    if gh_segment_api_is_write "$gh_seg"; then gh_is_write=1; fi
  done < <(printf '%s\n' "$gh_norm" | hr_tokens)
  printf '%s' "$gh_norm" | grep -Eq 'gh[[:space:]]+(pr|issue)[[:space:]]+(create|merge|edit|close|reopen|comment|review|ready|lock|unlock)' && gh_is_write=1
  printf '%s' "$gh_norm" | grep -Eq 'gh[[:space:]]+(run[[:space:]]+(rerun|cancel|delete)|workflow[[:space:]]+(run|enable|disable)|release[[:space:]]+(create|edit|delete)|label[[:space:]]+(create|edit|delete)|secret[[:space:]]+set)' && gh_is_write=1
  [ "$gh_av_write" -eq 1 ] && gh_is_write=1  # W1-T10311: the same list, on the argv gh receives

  gh_is_exempt=0
  printf '%s' "$gh_norm" | grep -Eq 'gh[[:space:]]+api[[:space:]]+rate_limit|gh[[:space:]]+auth[[:space:]]+status' && gh_is_exempt=1
  [ "$gh_av_exempt" -eq 1 ] && gh_is_exempt=1
  # W1-T10311: local version and help invocations avoid routing and pacing only when every
  # apparent gh invocation can be classified as local.
  if [ "$gh_av_local" -gt 0 ] && [ "$gh_av_nonlocal" -eq 0 ]; then
    gh_text_n="$(printf '%s\n' "$gh_norm" | grep -oE '(^|[^A-Za-z0-9_/.-])gh[[:space:]]' | wc -l | tr -dc '0-9' || true)"
    case "$gh_text_n" in ''|*[!0-9]*) gh_text_n=999 ;; esac
    [ "$gh_text_n" -le "$gh_av_local" ] && gh_is_exempt=1
  fi
  return 0
}

if [ -n "$cmd" ] && invokes_gh "$cmd"; then
  gh_floor_fallback=0
  gh_floor_deferred=0
  if [ "$have_jq" -eq 1 ] && [ "$gh_argv_ready" -eq 1 ]; then
    gh_exec_tally "$gh_safety_exec_argv"
  else
    gh_floor_fallback=1
    gh_floor_legacy_flags
  fi

  gh_broker_dir="${RMD_GH_CACHE_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}}/remudero/gh-broker"
  gh_broker_live=0
  if [ -f "$gh_broker_dir/heartbeat" ]; then
    gh_hb_interval="$(head -c 32 "$gh_broker_dir/heartbeat" 2>/dev/null | tr -dc '0-9' || true)"
    gh_hb_mtime="$(stat -c %Y "$gh_broker_dir/heartbeat" 2>/dev/null || true)"
    case "$gh_hb_mtime" in ''|*[!0-9]*) gh_hb_mtime="$(stat -f %m "$gh_broker_dir/heartbeat" 2>/dev/null || true)" ;; esac
    gh_hb_now="$(date +%s 2>/dev/null || echo 0)"
    case "$gh_hb_interval" in ''|*[!0-9]*) gh_hb_interval=0 ;; esac
    case "$gh_hb_mtime" in ''|*[!0-9]*) gh_hb_mtime=0 ;; esac
    case "$gh_hb_now" in ''|*[!0-9]*) gh_hb_now=0 ;; esac
    if [ "$gh_hb_interval" -gt 0 ] && [ "$gh_hb_mtime" -gt 0 ] && [ $(( gh_hb_now - gh_hb_mtime )) -lt $(( 2 * gh_hb_interval )) ]; then
      gh_broker_live=1
    fi
  fi

  if [ "$gh_is_write" -eq 1 ] && [ -d "$gh_broker_dir" ] && [ "$gh_floor_fallback" -eq 1 ]; then
    gh_inv_num="$(printf '%s' "$gh_norm" | sed -n -E 's/.*gh[[:space:]]+(pr|issue)[[:space:]]+[a-z]+[[:space:]]+#?([0-9]+).*/\2/p' | head -1)"
    gh_inv_repo="$(printf '%s' "$gh_norm" | sed -n -E 's/.*(-R|--repo)[[:space:]=]+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+).*/\2/p' | head -1)"
    if [ -n "$gh_av_inv_num" ]; then  # W1-T10311: the argv's number and repo, so `gh pr 'comment' 1 -R 'o/r'` is `o/r 1`
      gh_inv_num="$gh_av_inv_num"
      gh_inv_repo="$gh_av_inv_repo"
    fi
    if [ -z "$gh_inv_num" ]; then
      gh_inv_api="$(printf '%s' "$gh_norm" | sed -n -E 's/.*repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(pulls|issues)\/([0-9]+).*/\1 \3/p' | head -1)"
      gh_inv_repo="${gh_inv_api% *}"
      gh_inv_num="${gh_inv_api#* }"
    fi
  fi
  if [ "$gh_is_write" -eq 1 ] && [ -d "$gh_broker_dir" ]; then
    case "$gh_inv_num" in ''|*[!0-9]*) ;; *)
      printf '%s %s\n' "${gh_inv_repo:-*}" "$gh_inv_num" >> "$gh_broker_dir/invalidations" 2>/dev/null || true ;;
    esac
  fi

  if [ "$gh_is_write" -eq 0 ] && [ "$gh_is_exempt" -eq 0 ] && [ "$gh_broker_live" -eq 1 ]; then
    # `rmd gh` is paced by the broker. A RAW `gh` left once it is blanked out is routed, never floored.
    gh_raw="$gh_route_cmd"
    case "$gh_route_cmd" in *rmd*)
      gh_raw="$(printf '%s' "$gh_route_cmd" | sed -E 's/(^|[^A-Za-z0-9_.-])((\.\/)?(bin\/)?rmd)[[:space:]]+gh([[:space:]])/\1\2 rmd-gh\5/g')" ;;
    esac
    # The outer invokes_gh already found a call when removing the wrapper leaves the text identical.
    if [ "$gh_raw" = "$cmd" ] || invokes_gh "$gh_raw"; then
      gh_class=interactive
      gh_agent=""
      [ "$have_jq" -eq 1 ] && gh_agent="$(printf '%s' "$input" | jq -r '.agent_id // .agent_type // ""' 2>/dev/null || true)"
      if [ "$worker_lane" -eq 1 ] || [ -n "$gh_agent" ]; then gh_class=agent; fi
      printf 'deny-floor: routed - a live GitHub read broker serves this account (W1-T10279).\n' >&2
      if [ "$deny_only" = gh-read ]; then
        # W1-T10302: this floor was wired by .codex/config.toml, so the reader is Codex and the instruction names it.
        printf '  Re-run the read as: rmd gh --class %s --client codex -- <same gh args>\n' "$gh_class" >&2
      else
        printf '  Re-run the read as: rmd gh --class %s -- <same gh args>\n' "$gh_class" >&2
      fi
      printf '  It answers exactly as gh would, from cache when GitHub says the answer is fresh.\n' >&2
      exit 2
    fi
  elif [ "$gh_is_write" -eq 0 ] && [ "$gh_is_exempt" -eq 0 ] && [ "$gh_floor_deferred" -eq 0 ]; then
    # Fail open on cadence bookkeeping errors. Inline RMD_GH_COOLDOWN_S lives in the command
    # text because the hook runs in a separate process. The session environment also works.
    gh_window="${RMD_GH_COOLDOWN_S-180}"
    gh_inline="$(printf '%s' "$cmd" | sed -n 's/.*RMD_GH_COOLDOWN_S=\([0-9][0-9]*\).*/\1/p' | head -1)"
    [ -n "$gh_inline" ] && gh_window="$gh_inline"
    case "$gh_window" in ''|*[!0-9]*) gh_window=180 ;; esac
    if [ "$gh_window" -gt 0 ] 2>/dev/null; then
      # Match src/lib/github-transport.ts exactly. RMD_GH_CACHE_HOME is the explicit host-wide
      # override; XDG/HOME remain the normal fallback for existing installs.
      gh_state_dir="${RMD_GH_CACHE_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}}/remudero"
      # W1-T4085: routeInteractiveGhRead supplies the inline GH_TOKEN in command text. Pace it
      # on the fleet App's separate stamp. Calls without that prefix share the operator stamp.
      gh_bucket=""
      if printf '%s' "$cmd" | grep -Eq '(^|[;&|]|[[:space:]])GH_TOKEN=[^[:space:]]+[[:space:]]+gh([[:space:]]|$)'; then
        gh_bucket="-app"
      fi
      gh_stamp="$gh_state_dir/gh-last-read${gh_bucket}"
      mkdir -p "$gh_state_dir" 2>/dev/null || true
      gh_now="$(date +%s 2>/dev/null || echo 0)"
      # Serialize the read/check/stamp section with the in-process transport. Without this two
      # workers can both see an old stamp and both spend the same secondary-limit slot. mkdir is
      # atomic; failure to acquire within one second is deliberately fail-open. A stale lock from
      # a killed hook is reclaimed after 30 seconds.
      gh_lock="$gh_stamp.lock"
      gh_lock_owned=0
      gh_lock_started="$gh_now"
      while :; do
        if mkdir "$gh_lock" 2>/dev/null; then
          gh_lock_owned=1
          break
        fi
        gh_lock_mtime="$(stat -c %Y "$gh_lock" 2>/dev/null || true)"
        case "$gh_lock_mtime" in ''|*[!0-9]*) gh_lock_mtime="$(stat -f %m "$gh_lock" 2>/dev/null || true)" ;; esac
        case "$gh_lock_mtime" in ''|*[!0-9]*) gh_lock_mtime=0 ;; esac
        gh_now="$(date +%s 2>/dev/null || echo 0)"
        [ "$gh_now" -gt 0 ] 2>/dev/null || break
        if [ "$gh_lock_mtime" -gt 0 ] && [ "$gh_now" -gt 0 ] && [ $(( gh_now - gh_lock_mtime )) -gt 30 ]; then
          rmdir "$gh_lock" 2>/dev/null || true
          continue
        fi
        if [ "$gh_now" -gt 0 ] && [ "$gh_lock_started" -gt 0 ] && [ $(( gh_now - gh_lock_started )) -ge 1 ]; then
          break
        fi
        sleep 0.025
      done
      # Existence is not ownership: after the bounded wait this may still be a sibling's lock.
      gh_now="$(date +%s 2>/dev/null || echo 0)"
      gh_prev=0
      if [ -f "$gh_stamp" ]; then
        # GNU stat -f succeeds with filesystem prose and BSD stat -f emits the requested mtime.
        # Pick the first numeric result. Exit status alone previously left the Linux floor inert.
        gh_prev="$(stat -c %Y "$gh_stamp" 2>/dev/null || true)"
        case "$gh_prev" in ''|*[!0-9]*) gh_prev="$(stat -f %m "$gh_stamp" 2>/dev/null || true)" ;; esac
      fi
      case "$gh_prev" in ''|*[!0-9]*) gh_prev=0 ;; esac
      if [ "$gh_now" -gt 0 ] && [ "$gh_prev" -gt 0 ]; then
        gh_age=$(( gh_now - gh_prev ))
        if [ "$gh_age" -lt "$gh_window" ]; then
          [ "$gh_lock_owned" -eq 1 ] && rmdir "$gh_lock" 2>/dev/null || true
          printf 'deny-floor: blocked - a read-shaped `gh` call %ss after the last one (floor %ss, W1-T3275).\n' "$gh_age" "$gh_window" >&2
          printf '  The SECONDARY rate limit counts CADENCE, not volume: a run of cheap reads trips it while\n' >&2
          printf '  `gh api rate_limit` still reads 5000/5000. Report what you already know and stop -- a wait\n' >&2
          printf '  is the operator to schedule. Writes (create/merge/review/POST) are never refused, and\n' >&2
          printf '  `gh api rate_limit` is exempt. Deliberate burst: RMD_GH_COOLDOWN_S=0, a choice on the record.\n' >&2
          gh_eligible=$(( gh_prev + gh_window ))
          gh_eligible_iso="$(date -u -d "@$gh_eligible" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || date -u -r "$gh_eligible" '+%Y-%m-%dT%H:%M:%SZ')"
          printf '  next eligible at %s\n' "$gh_eligible_iso" >&2
          printf '  One bounded read-only wait: node --import tsx scripts/gh-when-eligible.mjs -- <gh args>\n' >&2
          # W1-T12938: a stale or missing heartbeat in an existing broker directory gets the
          # broker-down diagnostic and recovery command (2026-11-11 to 11-15 outage).
          if [ -d "$gh_broker_dir" ]; then
            gh_down_for="an unknown time"
            if [ "${gh_hb_mtime:-0}" -gt 0 ] && [ "$gh_now" -ge "${gh_hb_mtime:-0}" ]; then
              gh_down_s=$(( gh_now - gh_hb_mtime ))
              if [ "$gh_down_s" -ge 86400 ]; then gh_down_for="$(( gh_down_s / 86400 ))d $(( gh_down_s % 86400 / 3600 ))h"
              elif [ "$gh_down_s" -ge 3600 ]; then gh_down_for="$(( gh_down_s / 3600 ))h $(( gh_down_s % 3600 / 60 ))m"
              elif [ "$gh_down_s" -ge 60 ]; then gh_down_for="$(( gh_down_s / 60 ))m $(( gh_down_s % 60 ))s"
              else gh_down_for="${gh_down_s}s"; fi
            fi
            gh_installer="deploy/mac/install-gh-read-broker.sh"
            gh_hook_root="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd -P || true)"
            if [ -n "$gh_hook_root" ] && [ -f "$gh_hook_root/$gh_installer" ]; then gh_installer="$gh_hook_root/$gh_installer"; fi
            gh_down_detail="its last heartbeat was $gh_down_for ago"
            if [ ! -f "$gh_broker_dir/heartbeat" ]; then gh_down_detail="no heartbeat was ever written"; fi
            printf '  The read broker installed for this account is DOWN: %s, so every session shares this floor. Restore it: bash %s\n' "$gh_down_detail" "$gh_installer" >&2
            # W1-T13841: which start works without a GUI login is read off the agent file, never asked of launchd.
            gh_agent="${HOME:-}/Library/LaunchAgents/com.remudero.gh-read-broker.plist"
            if [ -f "$gh_agent" ]; then
              # Read as one line without comments: plutil writes a key and its value on two.
              if awk '{ t = t $0 " " }
              END {
                while ((i = index(t, "<!--")) > 0) { r = substr(t, i); j = index(r, "-->"); t = substr(t, 1, i - 1) (j > 0 ? substr(r, j + 3) : "") }
                exit (t ~ /<key>LimitLoadToSessionType<\/key>[ \t\r]*(<array>([ \t\r]*<string>[A-Za-z]*<\/string>)*[ \t\r]*)?<string>Background<\/string>/) ? 0 : 1
              }' "$gh_agent" 2>/dev/null; then
                printf '  No GUI login is needed: launchctl bootstrap user/%s %s\n' "$(id -u)" "$gh_agent" >&2
              else
                printf '  Its agent loads only at a GUI login (%s declares no Background session); the installer rewrites it to load without one.\n' "$gh_agent" >&2
              fi
            fi
          fi
          exit 2
        fi
      fi
      # Stamped only on an ALLOWED read, so a refusal never extends its own window.
      : > "$gh_stamp" 2>/dev/null || true
      [ "$gh_lock_owned" -eq 1 ] && rmdir "$gh_lock" 2>/dev/null || true
    fi
  fi
fi

exit 0
