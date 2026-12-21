# W1-T17161 dependency alert clearance

## Authoritative task record

The authoritative W1-T17161 record is the [Ops catalog shard][record] at
`ba02adb2a7405863f65f005ba1e972d3c4a064d5`, read from the local catalog's
`origin/main` (blob `28bd51f4a0740fde00e3f556da7d265afe0d180c`). The catalog
checkout's HEAD was three commits behind that ref and both task shards had
identical contents at the two refs. The public `MASTER-PLAN.md` and
`plan/proposals.d/P78-acceptance-dialect-gaps.yaml` describe an earlier proof
refusal. Searching the public `plan/tasks.yaml` and 5,350 task shards found
no filing for either W1-T17161 or its follow-up W1-T17526. The same search
in the local Ops catalog located both filings.

GitHub confirms that [PR #22954][minimatch-pr] merged on December 20, 2026
with the `Remudero-Task: W1-T17161` trailer. Its acceptance covers the
Stryker-resolved minimatch copy and preservation of dotgitignore's copy.
The public search for W1-T17526 found no matching PR, and the requested
report was absent from public `origin/main` before this change.

## Live dependency findings

On December 21, 2026, the latest completed [OSV-Scanner run on main][osv-run]
reported five medium-severity findings across four package-version pairs
and two ecosystems. The scanner ran at
`abf856b2b27730bd5dbb55857c1fb71323e8bfcd`, after the minimatch PR merged.
All four manifests listed in the scanner log were byte-identical at the
queried public `origin/main` commit
`d1094f2a6fba71c236e7479301432e6ab5f72f1b` (behind count 0 against the live
main ref). The scanner read 455 root npm package entries, 16 deploy npm
entries, 66 Semgrep runtime pins and 4 Semgrep build pins. Its workflow
uploads SARIF and is configured to succeed even when it finds vulnerabilities.

An independent [GitHub Advisory Database API][advisory-api] query at
16:30–16:31 UTC checked 453 distinct external npm name/version pairs from the
root lockfile and all 66 Semgrep runtime pins. It used `GET /advisories` with
`type=reviewed`, `is_withdrawn=false`, the applicable ecosystem and batches
of up to 70 exact `affects` pairs with `per_page=100`. All eight batches
returned HTTP 200 with no next page. They corroborated the five OSV findings
below. The deploy lock and Semgrep build pins were covered by the hosted
scan. As a positive control for the zero minimatch matches, the same API
returned both filed minimatch advisories for the old `10.2.6` pin and no
matches for `11.0.19` or `3.1.5`.

| Alert ID | Package | Current version | Fixed version | Severity | Source | Clearance condition |
| --- | --- | --- | --- | --- | --- | --- |
| [GHSA-mf5v-w3w3-f6cg][otel-1452] | opentelemetry-api | 1.37.0 | 1.45.2 | Medium | OSV and GitHub Advisory Database, Semgrep runtime lock | Qualify the runtime at 1.45.2 or a later compatible patched version, and confirm the advisory disappears on a new default-branch scan. |
| [GHSA-xcq7-p3pf-p88h][otel-1451] | opentelemetry-api | 1.37.0 | 1.45.1 | Medium | OSV and GitHub Advisory Database, Semgrep runtime lock | Resolve to 1.45.2 to clear both OpenTelemetry advisories and confirm the advisory disappears on a new default-branch scan. |
| [GHSA-53pm-wgxf-c6qf][wcmatch] | wcmatch | 8.5.2 | 11.2 | Medium | OSV and GitHub Advisory Database, Semgrep runtime lock | Qualify a Semgrep runtime that supports wcmatch 11.2 or later, then confirm the advisory disappears on a new default-branch scan. |
| [GHSA-rfgr-cjwv-66j6][semver] | semver (Babel) | 6.3.1 | 6.3.2 | Medium | OSV and GitHub Advisory Database, root npm lock | Update all three Babel-nested copies to 6.3.2 or later within major 6, then confirm the scan no longer reports a major-6 match. |
| [GHSA-rfgr-cjwv-66j6][semver] | semver (Stryker instrumenter) | 7.7.4 | 7.8.6 | Medium | OSV and GitHub Advisory Database, root npm lock | Qualify 7.8.6 through the instrumenter, then confirm the scan no longer reports the major-7 match. |

The [repository Dependabot endpoint][dependabot-api] returned HTTP 401 for
both `state=open&per_page=100` and a `state=fixed&per_page=1` control
attempt. The [repository code-scanning endpoint][code-scanning-api] also
returned HTTP 401 for an open OSV alert query. The public repository
metadata returned HTTP 200. These responses leave the GitHub alert numbers
for the scanner findings, the complete hosted open-alert inventory and the
fixed state of Dependabot alerts [37][alert-37] and [50][alert-50] unverified.
The table uses advisory IDs observed in the scanner and database.

## Bump and clearance recommendation

- **minimatch** — The scoped Stryker override already resolves to
  `11.0.19`, above the two advisory fixes at [11.0.8][minimatch-1108] and
  [11.0.1][minimatch-1101]. The root lock also resolves dotgitignore's
  `3.1.5` outside both affected ranges. Both existing W1-T17161
  lockfile regressions passed at the inspected public commit. The version
  remediation is present. Confirm alerts 37 and 50 individually show
  `fixed` after GitHub processes the default-branch dependency graph.
- **OpenTelemetry** — Target Semgrep `1.190.0` with the coordinated
  OpenTelemetry API/SDK/exporter `1.45.2` family. The [release
  metadata][semgrep-1190] allows that family and advances the related
  instrumentation constraints to `0.66b2`. Requalify the full hash-locked
  runtime against Remudero's Semgrep checks. The release also pins
  `mcp==1.29.0` while the current runtime locks `1.30.0`, so the complete
  compatible closure still needs qualification. [Dependabot PR #19960][otel-pr]
  proposed the API bump alone and closed without merging.
- **wcmatch** — The same Semgrep release declares `wcmatch~=8.3`, which
  excludes the advisory fix at `11.2`. The exact target is known and the
  compatible Semgrep release or separately qualified runtime change is
  unresolved.
- **semver** — Relocking the Babel copies at `6.3.2` fits their
  `^6.3.1` ranges. The installed Stryker instrumenter declares
  `~7.7.0`, which excludes `7.8.6`. Qualify an instrumenter upgrade
  whose range admits `7.8.6`, or validate a scoped override with the
  mutation suite. The existing root copy already resolves `7.8.6`.

After each fix reaches the default branch, verify the affected manifest and
dependency path in a fresh OSV scan. Use an authorized GitHub security
reader to follow all pages of the repository's open Dependabot and
code-scanning alerts and inspect the affected alert IDs for their fixed
states. If the open inventory is empty, use a known fixed alert on the
same repository endpoint as the positive control.

[record]: https://github.com/craigoley/remudero-ops/blob/ba02adb2a7405863f65f005ba1e972d3c4a064d5/plan/tasks.d/W1-T17161-the-open-dependabot-and-osv-dependency-alerts-are-cleared-by-version-bumps.yaml
[minimatch-pr]: https://github.com/craigoley/remudero/pull/22954
[osv-run]: https://github.com/craigoley/remudero/actions/runs/50720391494/job/156511040474
[advisory-api]: https://docs.github.com/en/rest/security-advisories/global-advisories#list-global-security-advisories
[dependabot-api]: https://docs.github.com/en/rest/dependabot/alerts#list-dependabot-alerts-for-a-repository
[code-scanning-api]: https://docs.github.com/en/rest/code-scanning/code-scanning#list-code-scanning-alerts-for-a-repository
[alert-37]: https://github.com/craigoley/remudero/security/dependabot/37
[alert-50]: https://github.com/craigoley/remudero/security/dependabot/50
[minimatch-1108]: https://github.com/advisories/GHSA-c859-jr93-m5j4
[minimatch-1101]: https://github.com/advisories/GHSA-g3hv-75wg-m249
[otel-1452]: https://github.com/advisories/GHSA-mf5v-w3w3-f6cg
[otel-1451]: https://github.com/advisories/GHSA-xcq7-p3pf-p88h
[wcmatch]: https://github.com/advisories/GHSA-53pm-wgxf-c6qf
[semver]: https://github.com/advisories/GHSA-rfgr-cjwv-66j6
[semgrep-1190]: https://pypi.org/pypi/semgrep/1.190.0/json
[otel-pr]: https://github.com/craigoley/remudero/pull/19960
