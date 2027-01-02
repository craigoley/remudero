# Model routing and cost evidence

The daily model watch also reads each managed repository's committed `.remudero/mounts.yaml` on its default
branch. It names differing Claude alias leads and Codex leads for each capability and effort, showing the
repository's model beside core's. A delivered alert repeats only when the repository's table blob or core's
leads change; delivery history lives in `state/routing-table-copies.json`. Only HTTP 404 means no table.
Other read failures are recorded as unread and retried on the next daily pass. A table rejected by core's
validator raises no difference because workers fall back to core. These are reports: a repository may pin
models on purpose, and the watch edits neither table and opens no repository pull request.

## Decision

**2027-01-01 second Codex economy model (W1-T20598).** The three Codex economy rows and their built-in
fallback list `gpt-6-luna` first and `gpt-5.6-luna` second, so economy work stays on Codex while
`gpt-6-luna` is unavailable. The account still offers `gpt-5.6-luna` (model list read 2027-01-01), and
OpenAI names no retirement date for it. This holds for Codex only: the mount ranks, capabilities and
cash (Azure) tables stay without it. Its price row values finished Codex runs and admits no cash request.

**2026-12-31 Codex retirement cleanup.** Codex candidate rows and their built-in fallbacks omit
`gpt-5.4-mini` (retired 2026-08-31), `gpt-5.3-codex-spark` (2026-09-14), `gpt-5.5` (2026-10-14),
and `gpt-5.6-sol` (removed 2026-12-02; automatic switching began 2026-12-23). The remaining order
was unchanged: economy kept only `gpt-6-luna` (a second model returned on 2027-01-01, above); balanced and frontier keep `gpt-6.2-sol`, `gpt-6.1-sol`,
then `gpt-6-sol`. Existing price rows remain for historical receipts. The dated routing decisions
below describe their original rows.

**2026-10-27 Terra 6.1 cash switch (W1-T10839).** `gpt-6.1-terra` uses the East US deployment
configured by `workerProviders.cashDeploymentEndpoints`, including its own endpoint and key.
Cash balanced low/medium/high now list nano, OSS, GPT-6 Luna, GPT-5.6 Luna, **Terra 6.1, Sol 6.1**.
Cash frontier low/medium/high list GPT-6 Luna, GPT-5.6 Luna, **Terra 6.1, Terra 5.6**; the older
Terra remains trailing. Cash economy and every Codex row retain their existing order. In particular,
Codex frontier stays Sol 6.1. Built-in balanced/frontier cash fallbacks mirror these rows.

`CASH_RESPONSES_DEPLOYMENTS` is the single declaration used by endpoint selection, the worker
transport, tool lineage and request validation. Sol allows low/medium/high/xhigh/max; Terra also
allows none. Both use `/openai/v1/responses` on their own deployment endpoint. Default effort
normalizes to medium; unsupported efforts name the deployment and its allowed set. Terra omits
temperature and has no declared `json_object` support pending measurement. The Sonnet cash fallback
tries Sonnet 5.5 first, then Terra 6.1 and Sol 6.1, filtering each by readiness and prompt capacity.

Terra's [Microsoft GA announcement](https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/gpt-6-1-terra-now-generally-available-in-microsoft-foundry-build-agents-that-see/4567769)
provides these Global Standard rates per million tokens (readAt 2026-10-27):

| Context | Input | Cached input | Cache write | Output |
| --- | ---: | ---: | ---: | ---: |
| Short | $1.00 | $0.05 | $1.25 | $5.00 |
| Long | $2.00 | $0.10 | $2.50 | $7.50 |

The long-context threshold could not be verified from [Microsoft pricing](https://azure.microsoft.com/en-us/pricing/details/cognitive-services/openai-service/).
The row therefore conservatively reserves and estimates **every** Terra request at long-context
rates, using a threshold of -1 even for zero-input receipts. Reservations allow $2.50 per million
input tokens for cache writes. These estimates can exceed an invoice; they cannot assume Sol's
threshold. [Terra's own model metadata](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure#gpt-61)
lists 922K input tokens; the local context row uses that ceiling and leaves room for output.
Azure OpenAI's unbilled-429 policy is explicitly recorded on the price row.

The live host caps, read 2026-11-23, are **dailyCapUsd { normal: 10, squeezed: 50 }, fleetCapUsd 50**:
$10 on a normal UTC day, and $50 only on a day no subscription has readable headroom. (On 2026-10-27
the cap was a plain 50.) The separate Foundry Claude $5 normal/$10 squeezed sublimit stays in force.
The inbox bake-off now includes three tools-enabled Terra candidates at low, medium and high;
each replay uses a balanced mount and pins both deployment and effort. The ordinary inbox mount
and cash economy row stay unchanged. A catalog-listed Terra with the readiness rows is classified
ready by the successor watcher even when the checkout already routes Terra 6.1. These trial entries
do not promote an inbox-draft winner.

**A Claude release is noticed at the source.** The measurement cadence's model watch also reads
Anthropic's [pricing](https://platform.claude.com/docs/en/about-claude/pricing.md) and
[lifecycle](https://platform.claude.com/docs/en/about-claude/model-deprecations.md) pages
(`src/lib/claude-release-watch.ts`). It compares the newest active model of each routed Claude family
with that family's lead. A successor that costs no more in every price tier is recorded as cleared for
a trial; a dearer one raises one operator ask with both prices; one with no price row waits. It also
names each routed candidate Anthropic has retired. The rows are `model.successor.read`, `.refused` and
`.alerted` with source `claude-docs`, and the last reading is `state/claude-release-watch.json`. When
either page has no row for a routed lead, the whole reading is refused: a moved table never reads as
"nothing new". A model marked Legacy is read like any other. A row with a state word the watch does not know is recorded
with `state: "unknown"` and starts nothing, and a page where no row has a known word is refused. Astra and Fable stay human-gated and are never reported as a release to trial.

**A model a task waits for is noticed when it arrives.** Some Azure models are open to approved accounts only. The same
daily read of the account's catalog compares it with `plan/wanted-models.yaml` in the private plan repository, where each
entry names the waiting task, the model and a control model the account is known to list. A listed model raises one ask
that names only the task. While the control is missing or an account is unreadable, the answer is `unknown`, never "not
listed". The rows are `model.successor.*` with source `wanted-models`; none carries a model name.

The watch's read of the Codex catalog waits up to 60 seconds and starts a second try after 6. Its rows carry
`codex_read_ms` and `codex_second_try`. A pass still refuses the whole comparison when Codex does not answer.

**A same-price Claude release is adopted by the fleet itself.** The `model-adoption` garden
(`src/lib/model-adoption-gardener.ts`) reconciles `.remudero/mounts.yaml` and
`.remudero/model-trials.json` with settled evidence, one reviewed PR at a time:

| Step | When | Change |
| --- | --- | --- |
| `start-trial` | the watch cleared the model, and one short call answered under its own name | its ladder rows and a trial record that copies the capability's latest rules and length, placed first in the file because the router takes the first match; the alias lead stays on the incumbent, so no traffic moves |
| `adopt` | its trial makes it the default arm, which can come while a holdout of tasks still runs the incumbent | `claude_alias_lead` and every exact pin of the incumbent move to it |
| `roll-back` | the trial returns the default to the incumbent | the same rows move back |
| `prune` | Anthropic retired the model, or its trial ended against it | its ladder rows leave, and its trial record stays with `closed: true` so a release that lost is not tried again; never while a pin (with or without its date), an alias, another capability or a running trial names it. A test that names a release reads `fixedClaudeTable()`, so a removal passes its own checks |

The balanced capability also carries the reviews, so it adopts only on a trial record with
`reviews: true`. A release the installed CLI does not know yet simply waits: the call is tried again
in each six-hour read bucket, and the trial starts once the CLI update lands. A dearer release never
reaches this garden. To stop one step, create `state/MODEL-ADOPTION_OFF-<step>`; to decline one change,
close its PR.

**A trial that can't win on cost hands over.** A record that waits for another (`after`) may name `afterSettled`. Once both
arms of the earlier trial have taken that many tasks, half of them have settled, and its candidate costs more than it may to
win, the daily pass writes `handed_over` on its `model_trial.result` row, with the figures. New tasks then go to the waiting
trial. The earlier one keeps the tasks it has taken and ends when they have settled, so it ends with at least that number. No
success rate is read for this, so the earlier result isn't biased.

**A same-price Codex release takes the same steps.** The successor watch records the Codex account's
catalog in `state/codex-release-watch.json`. A release is a newer generation of a family that leads a
`capabilities.codex` row (the row's first entry, the incumbent). When an untried one is listed, the
garden reads the standard-tier table of OpenAI's [pricing](https://developers.openai.com/api/docs/pricing.md)
page. No tier of input, cached input or output may cost more than the incumbent's. Each listed release
is compared on its own, so a dearer or unpriced one does not hold back an older one that qualifies.
The newest that qualifies is tried first, one trial at a time against an incumbent. A page that cannot
be read, or prices no model in the rows, starts nothing. Changes that are already settled still land,
and the scorecard names the refusal as `codexPricesUnread`. With no such change left the pass fails
(`model-adoption.gardener_failed`), so the gardener overseer notices it. A release or incumbent with
no price row waits.

| Step | Change |
| --- | --- |
| `start-trial` | the release goes second in every row its family leads, and one record under `codex_trials` in `.remudero/model-trials.json` keeps both prices |
| `adopt` | the release moves to the head of those rows, and older models trail |
| `roll-back` | the incumbent returns to the head |
| `prune` | a release that lost its trial leaves the rows, and its record stays with `closed: true` |

The trial is registered under the first capability the family leads that prefers Codex. It covers
every row that lists both models and is led by one of them: the router sets the task's arm ahead of the
row on each Codex build and fix, which also stands the Sol and Terra trials aside for that call. An
operator's console preference or `workerProviders.codexModel(s)` outranks it. The arm's notional cost
uses the registered price, because a new release has no price row in the code. Claude-side readers
(sealed builds, review pairs, the public trial page) read `trials` only. A withheld model and a
human-gated family are never a release. A model only Azure lists is not one either, and no cash row
changes: deploying on Azure is still an operator step.

**2026-10-07 Haiku 5.5 switch.** Claude subscription economy aliases resolve to
`claude-haiku-5-5`, with Haiku 4.5 retained as the same-capability health fallback. Cash economy
retains OSS 120B, nano and both Luna generations ahead of Haiku; balanced and frontier ordering
stays unchanged. Foundry Haiku may run ordinary economy work; Opus/Sonnet still require an actual
blocked-subscription squeeze. Every Foundry turn uses the existing atomic fleet cash allowance,
the fixed $50 UTC daily ceiling and the unchanged shared Claude $5 normal/$10 squeezed sublimit.

The [Haiku release](https://www.anthropic.com/claude-haiku-5-5) prices input/output at
$0.10/$0.50 per million through 100,000 prompt tokens and $0.50/$2.50 above it. The threshold
includes uncached input, cache reads and cache creation; the higher tier applies to the whole
request. Reservations use a conservative byte ceiling and one-hour cache-write price, while
settlement prices each turn independently. These are usage-based estimates, not an Azure invoice.
Sonnet 5.5's published cache-read rate is now $0.10 per million. Thinking blocks are parsed by
type; an empty visible answer or failed local tool is a failure, never a completed chain.

New `haiku55-vs-luna6-low`, `-medium` and `-high` subscription epochs start October 7 with daily
review and at least 20 tasks per arm. They join only when both actual concrete candidates are
eligible; existing assignment, served-identity, crossover, lineage and missing-evidence rules
still apply. Synthetic cash bakeoffs against OSS/nano/Luna are separate experiments and must
reserve inside the fleet allowance before transport. No cash candidate is promoted from a
list-price comparison or an insufficient sample, and public trial release stays separately held.

**2026-10-02 Sol 6.1 switch.** `gpt-6.1-sol` now leads every subscription balanced and frontier
Sol seat. `gpt-6-sol` and `gpt-5.6-sol` trail for account availability and supported effort fallback.
Claude keeps frontier preference; economy keeps Luna/Spark. No effort or subscription share changes.
The old concrete-model experiments remain readable. New high-effort epochs `sol61-vs-sonnet55`
and `sol61-vs-sonnet5` start on October 2 and are reviewed daily from that day. The minimum remains
20 tasks per arm; daily observations are provisional, and reaching the minimum is not a winner.
The daily fleet refresh at 04:17 UTC writes private dated JSON/text reviews and `latest.json` under
`state/field-trials/routing-daily/`, before its GitHub collection. Each repository is reported
separately with sample growth, missing receipts, crossovers and ledger quality. Remote collection
failure cannot prevent this local review. A readable but incomplete ledger permits a provisional
report; it cannot establish a comparison. Review matched task/risk/lane/stack cohorts before
changing routing, and retain the existing Field Trials verified-outcome and release boundaries.
Retries keep their task assignment; a fallback to Sol 6 belongs to its original epoch. Assignment,
served model, terminal receipt, non-starter, crossover, risk/class/lane and pinned stack remain
separate evidence. Before/after adoption is observational; it does not establish a causal winner.

Private GitHub collection refreshes recent PR, commit and deployment list heads during historical
backfill. A dated head read does not advance the historical watermark or discard its resume page.
Historical pages rotate across these resources; deployment statuses and recent missing PR detail
retain room in the request budget. The daily default is 24 total requests across three repositories,
within the existing 1..24 bound. Status and detail requests count toward that total, including failed
reads. A smaller override can defer those joins; incomplete history and unreadable deployment
permission remain explicit. This does not change the model cash allowance or publication consent.

Azure Foundry offers `gpt-6.1-sol`, version `2026-09-29`, in our East US 2 account (GlobalStandard).
Cash balanced rows retain nano/OSS/Luna ahead of Terra 6.1 and Sol 6.1; economy does not offer either.
A squeezed Sonnet 5.5 deployment returning 404 can walk to ready, context-fitting Terra 6.1, then Sol 6.1. Frontier
cash remains the existing bounded Opus emergency. All paid Sol turns reserve against the same
fleet allowance and $50/day operator cap, including retries; no cap is raised by this change.

[Sol 6.1](https://developers.openai.com/api/docs/models/gpt-6.1-sol) uses Responses for tools and
supports low/medium/high/xhigh/max API reasoning. The adapter preserves encrypted reasoning and
function-call items, executes the same bounded tools, and reports failed or incomplete responses.
A failed local tool ends the Sol chain. Missing usage or the Responses `cache_write_tokens`
counter leaves the conservative reservation charged ([cache accounting](https://developers.openai.com/api/docs/guides/prompt-caching));
an unknown transport outcome does too, while a definite 404 or 410 settles to zero. Actual served identity
comes from the response, never from the deployment name. Per-turn cache reads/writes, output,
duration, cost estimate and assignment identity feed the existing worker-attempt/Field Trials path.

[Azure's published Global Standard rates](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/provisioned-throughput-sizing)
are $2 input, $0.10 cached input, $2.50 cache write and $10 output per million. Above 272K input,
the entire request uses $4/$0.20/$5/$15. Reservations use the higher cache-write input rate and
8K output ceiling; settlement uses each turn's receipt, rather than pricing the summed conversation
as one long request. The Azure input bound is 922K, with room for output. Provisioning, source
merge, runtime boot and first selected/served timestamps are separate switch evidence. Retain the
private deployment/probe receipt and refresh `rmd field-trials` after runtime activation.

**2026-09-24 balanced-lane guard.** Codex `balanced.low`, `.medium`, and `.high` now offer
`gpt-6-sol`, then `gpt-5.6-sol`. They do not offer Luna or the retiring `gpt-5.5`. A Sonnet mount
can execute a multi-turn worker chain at any effort, and its high-effort Sol fallback previously
dropped to Luna if Sol was unavailable. The high-effort GPT-6 Sol-versus-Sonnet A/B remains tagged
only when GPT-6 Sol serves the Codex arm, and is scheduled for review on 2026-10-08. The older Sol
fallback and lower-effort balanced work remain in the headroom auction without that A/B tag.
Codex economy rows retain Luna for lower-risk work, and frontier work still prefers Claude Opus 5.5.
Some economy mounts still run multi-turn docs, plan, review, or manual workers; their deterministic
checks and human review remain necessary. This policy does not claim that every Luna call is a
single-call classification, or that an unvalidated Luna worker chain is reliable.
The separate cash ladder still includes Luna on balanced rows and can promote it when both
subscriptions are blocked. That path is governed by the existing cash cap and tool eligibility;
this Codex subscription change does not establish an end-to-end ban on balanced Luna spawns.

This change is a safety boundary, not a measured claim that one model fails at a specific rate on
Remudero tasks. The motivating external test reported four malformed or incorrect Luna outputs in
50 structured calls and one missed failure in a six-step chain. Four of 50 is 8%, not the 4%
retry rate claimed in the test summary. Those small, harness-specific samples should prompt a
fleet comparison, not a claimed production error rate. Remudero has no DeepSeek V4 Flash route to
replace, and its heartbeat is a script rather than a model call.
The [Anthropic Terminal-Bench table](https://www.anthropic.com/claude-opus-5-5) compares Opus 5.5
with GPT-5.6 Sol, not GPT-6 Sol; it cannot by itself establish the quoted 23-point gap for the
model this router serves.
OpenAI describes [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) as intended for
focused, high-volume tasks and [Sol](https://developers.openai.com/api/docs/models/gpt-6-sol) as
built for complex coding and agentic workflows. The provider's [Structured Outputs guidance](https://developers.openai.com/api/docs/guides/structured-outputs)
also favors strict schemas and validation over trusting prompt-only JSON formatting. The Codex CLI
worker route uses model-selected tool calls rather than an API JSON-schema response, so a parser
retry alone cannot prove a multi-step task completed correctly.

**2026-12-21 Claude 5.6.** Opus 5.6 and Sonnet 5.6 lead `capabilities.claude_candidates`, and
`capabilities.claude_alias_lead` decides what `opus` and `sonnet` mean:

- A request for `claude-opus-5-6` or `claude-sonnet-5-6` runs that model. An incident on it, or a CLI
  answer that it is unavailable, moves the turn to the 5.5 model below it. The row keeps
  `routed_model` (asked for) beside `served_model` (answered), so a fallback is never read as a 5.6 result.
- An alias starts at its capability's lead line and moves only down from there. The lines name 5.5
  until the trial has a verdict. To promote or roll back a release, change its one line.
- An exact id starts at itself, so a 5.5 pin never moves up. The Architect and `synthesis.retro` are
  exact pins and change with the lead line.
- [List prices](https://platform.claude.com/docs/en/about-claude/pricing) equal 5.5: Opus $4 input and
  $20 output, Sonnet $2 and $10 per million tokens.

**2026-09-22 model change.** Opus 5.5 replaced Opus 5, GPT-6 Luna replaced GPT-5.6 Luna in
economy rows, and Terra was phased out:

- Frontier work (`opus`, `claude-opus-5-5`) **prefers Claude**: it runs on Opus 5.5 whenever the
  Claude subscription has headroom, and reaches Codex `gpt-6-sol` only when Claude is below
  reserve or unreadable (`capabilities.provider_preference` in `.remudero/mounts.yaml`). Before
  this, the auction split frontier work by headroom alone, and 84 of 127 Opus-requested runs went
  to `gpt-5.6-sol`.
- Codex economy rows put Spark first at low and high effort, with `gpt-6-luna` next. The
  medium-effort row puts Luna first. The original balanced Luna policy was superseded above.
- Every assignment an automatic auction decided under that preference records
  `routing.capabilityPreference`; a Sol fallback also records `routing.preferenceBypass`.
- GPT-6 models reach the Codex subscription before the pay-per-token cash (Azure) ladder.
- `gpt-6-astra` is visible on the account (and is its default) but is not routed.

**W1-T4081 follow-up: retired models are historical evidence only.** The shipped mount ranks,
capabilities and cash request tables exclude `gpt-5.6-luna` and `gpt-5.6-terra`. The Codex rows and
default fallbacks exclude Terra; Luna trails on the economy rows since 2027-01-01 (above). The Azure rank entries use `gpt-6-luna` and `gpt-6.1-terra`.

The earlier Luna-first balanced experiment preferred `gpt-5.6-luna`, then `gpt-5.6-terra`.
Historical assignments, ledger entries, telemetry and experiment receipts keep their original
model IDs so results can still be compared with the current ladder. Cash deployment ordering
continues to use measured task shapes, context limits, and per-request receipts.

### A measured share of balanced builds can go to the headroom auction (W1-T20385)

Balanced work prefers Codex, so a balanced build goes there also while Claude has room to spare.
`capabilities.preference_cohort` in `.remudero/mounts.yaml` names a sample of builds that enter the
normal auction then, which weighs both subscriptions by headroom and time to reset.

- `share` is the part of the builds in the sample, from 0 to 1. **The shipped value is 0: no build
  moves.** The task id decides, so every attempt at a task gets the same answer.
- A sampled build leaves its preference only when Claude's reading is fresh, each of its windows
  has more than `review_reserve_percent` left, and no green pull request waited for a review when
  the daemon let the build in. In every other case, and when a reading is missing, it goes to
  Codex at once.
- A later turn of a build that began on Codex stays there: a new provider would start from a
  summary only.
- Only builds are sampled. Reviews, fix rounds and an operator's own provider choice are not. The
  auction for a sampled build has the same credits and cash limits as before.
- The `worker.assignment` row keeps the answer in `routing.capabilityPreference.cohort`: the
  cohort's `id` and an `outcome`. The sample is drawn last: `stood-aside` is a build the auction
  placed, `not-sampled` is one that could have moved and is the group to compare with, and any other
  word is the reason a build could not move.
- To roll back, set `share` to 0. Change `id` for a new sample.

### Live Claude trial draws can prefer a safe subscription

A Claude registration in `.remudero/model-trials.json` may opt in with
`liveClaudeSubscription: true`. Only `sonnet-5-6-low-vs-5-5` enables it. Its existing handover
still decides when new tasks enter; task-stable arms, effort, stop dates and decision rules stay
the same. A decided trial no longer supplies this preference.

An automatic, unpinned implement spawn carrying that live draw prefers Claude before the ordinary
balanced Codex preference. Both arms use the same safety checks, independently of arm identity,
effort and the balanced cohort's sample share (which stays zero). The checks reuse that cohort's
`review_reserve_percent`: every Claude window must have more room left, its reading must be fresh,
and the review queue must be known and empty. Without the reserve configuration, ordinary routing
applies. Explicit provider or model preferences, mount pins, exclusions, continuation and draft
affinity, and reviewer role preferences retain priority. Fix spawns keep ordinary routing.

The preference opens only a Claude subscription route. A failed check leaves ordinary routing and
its existing fallback rules in charge; it does not open credits or cash. The assignment's
`routing.decision.modelTrialPreference` records the trial id and outcome, including the reason a
check refused it. A successful preference names the rule `model-trial-preference`. A draw served
by another provider stays visible as `model_trial_elsewhere` and does not enter the live Claude
arm counts.

After deployment, check the first daily `model_trial.result` for the low-effort trial: both arms
should gain live assignments when eligible draws occur. Compare each arm's `assigned` and
`elsewhere` counts with its `worker.assignment` rows. For each crossover, inspect
`routing.decision.modelTrialPreference.outcome`, the recorded routing rule, exclusions, policy and
capacity evidence; a higher-priority route can bypass the trial preference entirely. An empty
arm with no eligible draws is incomplete evidence, not a trial verdict. To withdraw this route,
remove the opt-in or set it to false.

### A handed draft goes to the lab that wrote it, for a counted trial

A build can go on from code on the branch `start-<task id>`, but only when the router picks the lab that wrote it.
`.remudero/draft-trial.json` names a trial in which Claude is asked first for a draft that Claude wrote.

- `tasks` is the most tasks that get a turn. **It is 15, the number the operator approved on 2027-01-01.** No task gets one after `until`.
- The operator's own preference, the reserve and every capacity rule stand above it. Without room on Claude, the build goes
  where it would have gone, and starts from main.
- The row `implement.handed_start` with outcome `trial_turn` numbers each turn.
- To end it early, set `tasks` to 0.

## What is measured

Every worker assignment already writes an immutable `worker.assignment` ledger event before the
call begins. The terminal `verdict` row now carries the same `selection_assignment_id`, configured
and served-model fields, token envelope, call duration, worker-level `success`, cost, and any
capability fallback. A task verdict (for example `blocked_ci`) is deliberately not treated as a
model-call failure.

`GET /v1/analytics` now publishes a bounded `routingTelemetry` (`routing-v1`) aggregate. It joins
those two records by assignment ID and reports only:

- provider, assigned model, task type, and routing rule;
- assignment and terminal-result counts, success/failure counts, token, duration, and modeled call
  cost totals;
- controlled fallback categories; and
- the last 30 UTC daily token-per-terminal-result inputs.

An assignment with no terminal receipt remains incomplete. A terminal receipt that has no matching
assignment remains separately counted. Neither case becomes a fabricated success, provider receipt,
or zero-cost call.

### Benchmark evidence quality (internal)

`GET /v1/analytics?projectionVersion=benchmark-quality-v1` serves a separate, read-scoped quality
projection from the existing process-owned analytics snapshot. It does not scan the ledger on GET,
alter `routing-v1`, or add bytes to the full analytics response. The first refresh after upgrading
an older checkpoint replays the existing archive/live union once to establish complete coverage;
subsequent refreshes resume the same cursor. A missing or unreadable source is `unavailable`, not an
empty healthy cohort. Intermediate `implement.done` rows are never terminal worker outcomes.
Malformed or non-object archive rows likewise make benchmark quality `ledger-source-malformed`;
the local audit records source path, form, first/last line ordinal and count without retaining
the bad payload. The benchmark response exposes only counts by source form, never paths. Its
checkpoint retains the finding across cursor resumes and rechecks a changed archive. An incomplete
live final line is a distinct `ledger-live-torn-tail`: the cursor resumes at that line's starting
byte so a later completed write can recover. An existing live path that cannot be read is
`ledger-live-unreadable`, even when an archive still yields valid rows; repair triggers recheck.
The dispatch-history audit keeps its prior
best-effort posture; source-quality uncertainty does not stop a worker, review, or PR.
Each dispatch worker now emits a distinct `worker.attempt` receipt at the shared spawn boundary;
the projection prefers it over a run `verdict` for the same assignment. Older verdict-only rows
remain labeled legacy evidence. A call that returned successfully is not a verified task fix.

The assignment-based coverage denominators name missing task class, risk, requested/selected/served
model, provider, effort, outcome, tokens, duration, billing mode, and cost separately. No terminal
receipt is distinct from a terminal whose provider did not report a field. Unmatched terminal rows
and duplicate assignment/terminal IDs are separate counts. The projection carries scan time and
the latest retained source timestamp, but no run, task, repo, account, prompt, or source identifier.
The OpenAPI contract is internal and the public Field Trials page does not fetch this endpoint.

`total_cost_usd` comes from the worker-result envelope, not an invoice. The quality projection sums
API-mode request estimates and subscription-mode notional amounts in different fields, only when
both billing mode and a finite nonnegative cost are present. A missing cost never becomes a measured
zero, and a subscription call with zero notional dollars is still a call consuming capacity. A
configured model differing from the provider-served model is counted as routing evidence; it is
**not** called an experimental crossover because no random-allocation receipt exists yet. This
projection cannot support a public causal model ranking on its own.

The private `benchmark-run-v1` envelope rides the existing `worker.assignment`, per-call
`worker.attempt`, and run `verdict` rows; it is not an extra worker call or a public endpoint. It freezes the
assignment-time task class, risk, requested and selected stack. The executing harness commit is
attested from the module actually loaded by the worker process, only when that module is tracked
and the tracked source, launcher, and package inputs are clean at load time; an operator checkout, origin/main HEAD, or
image build stamp from a different mounted source is not substituted. Prompt, tool, scorer, and
environment revisions remain unavailable until an immutable resolved artifact or explicit trial
manifest pins them. Invalid or conflicting pins stay unavailable with a bounded reason.
Comparability names mismatched and missing stack fields separately; only two completely observed,
matching working stacks classify comparable. This is an identity check, not a model-effect estimate.
Rights are private without a local consent receipt, and allocation is observational without a
randomization receipt. An attempt envelope names worker-call outcome and per-field missingness;
observed zero tokens, duration, or cost differ from absent measurements. API request estimates
and subscription notional cost occupy separate fields. Intermediate worker rows and verdicts
without a matching assignment cannot become joined benchmark outcomes. This metadata is a
producer contract for the later cohort gardener, not a model score or publication authorization.
The run verdict stays a separate end-to-end phase; a thrown spawn emits a failed call with unknown
usage, and a failed telemetry write cannot affect the worker or PR path. A daemon cycle without a
model call contributes source freshness and coverage, never a synthetic model trial.

### Non-dispatch worker coverage

Dispatch is not the whole model population. Inbox drafting, cash fallback rungs, reviews and fixes,
triage, standalone judges, specialists, and auxiliary sweeps may call a worker outside the main
task dispatcher. The non-dispatch boundary now writes a private assignment and `worker.attempt`
for each such call, preserving the enclosing run/lane where available. A cash ladder model that
fails because its deployment is absent or rejects the required response format gets its own
failed attempt before the successor gets a new assignment. The final rung is recorded once, from
the returned worker result. These are model-call observations, not independent verified task wins.

An assignment write failure leaves the attempt's join unavailable and logs coverage debt; it does
not suppress the caller's existing assignment callback or change the worker route. A missing
result has unknown tokens, duration, and cost rather than fabricated zeros. The source caller
census warns locally about an unclassified entrypoint and proposes follow-up work, without
becoming a PR gate. The cohort gardener must still reconcile the actual three-instance runtime
population, GitHub outcomes, and consent before any aggregate is eligible for publication.
The enclosing run/assignment IDs remain local ledger join keys, never metric labels. If a later
OpenTelemetry export uses bounded dimensions, its overflow bucket must be reported as lost
dimension coverage, not a trustworthy provider/model slice: the SDK retains the total but strips
the overflowing measurement's original attributes ([OpenTelemetry cardinality guidance](https://opentelemetry.io/blog/2026/cardinality-limits-in-opentelemetry/)).

### Local cohort gardener (internal)

Each daemon instance now runs a detached, best-effort cohort pass over its own ledger state. It
audits gzip/plain rotations and the live tail in bounded, resumable source batches, checkpoints
source hashes and a local `benchmark-cohort-v1` snapshot atomically, and re-audits edited sources
or a changed live prefix. Supervised idle instances also run one model-free, four-source pass
within each existing five-minute pulse, with a two-minute process timeout and no added PR-probe
delay; failure is a logged maintenance result, not a reason to block review. A live scan records
only a newline-terminated byte prefix, rehashes that exact prefix after reading, and records
pending tail bytes for the next pass. Concurrent append or an unfinished final line no longer
suppresses a complete snapshot for the audited prefix. A retired, truncated, or rewritten source
must reconcile its exact evidence lines in a successor before the snapshot can be observed; an
unproven in-place model-label change is not silently accepted. Exact replay lines are deduplicated;
late attempts, terminal
fallback, corrections, and retractions rebuild affected dimension partitions. A missing or
malformed source with no bounded clean suffix, unreadable archive, or incomplete scan yields
`unavailable` with last-good age rather than a fresh zero. A damaged checkpoint triggers full replay and stays
unavailable until that replay completes. None of these conditions gates a worker or PR.
An unchanged faulty source is recorded locally by source hash, count of malformed rows, and
bounded timestamp range only when **every** nonempty row has a canonical timestamp (including
damaged rows). The raw archive is never rewritten by this projection. Later sources continue to be
audited. The fault's file mtime is included in the cutoff so a later cohort cannot predate the
archive's last write. A strictly later UTC-day assignment with a newly minted UUIDv4, and no joined receipt
that crosses the fault's timestamp bound, can enter an explicitly `observed-partial` clean cohort;
older, legacy-ID, or unbounded joins remain excluded with visible missingness. This uses the
assignment producer's fresh-random-ID causal contract, not archive filenames as a time guarantee.
If any malformed line lacks that timestamp, no clean model denominator is asserted. The complete
cohort remains unavailable until every source is healthy or a retired source's evidence is
reconciled. A partial clean cohort is not a public ranking or experiment effect.

Dimensions are UTC day, task class, selected provider/model, and observed or explicitly unavailable
harness revision. Assignment-based denominators distinguish no worker call from a call with missing
served-model, billing, or cost evidence. A per-call attempt wins over a final verdict as worker
call evidence; neither proves task correctness. Estimated API dollars and subscription notional
amounts remain separate. The pressure report measures source and checkpoint bytes, relevant
evidence bytes by UTC day, observed events per run, dimension count, and rebuilt partitions;
it does not delete raw rows or impose a fixed storage cutoff. Run and assignment IDs stay in the
private local checkpoint as join keys, never graph labels. There is no uploader, public cohort
endpoint or randomized-effect estimate. A read-only, optional verified-outcome overlay can now
join a fresh `task-case-file-v1` snapshot to the cohort's private task/run/assignment keys. It
credits completion only when that run names the same PR and the current head has successful
review, acceptance and CI evidence plus merged task credit. Open PRs are censored at the cutoff;
closed unmerged PRs, old or unreadable case files, and assignments predating the join keys are
counted as unavailable. The overlay reports per-class/selected-model completion, observed repair
runs, merge latency, and API versus subscription-notional cost coverage. No case-file snapshot
means the original explicit `unavailable-no-github-verification-join` state; an empty or missing
snapshot never becomes a zero-failure claim. Cached ledger projections refresh this overlay
without replaying the ledger, while the daemon's ordinary pass continues without GitHub polling.
An analyst can pass a fresh JSON array of `rmd case-file <task-id> --json` results to the internal
`node --import tsx src/lib/benchmark-cohort.ts <state-dir> --case-files <snapshot.json>` entrypoint;
it prints only aggregate outcome groups and refuses unreadable or malformed input.
Neither this observational join nor worker-call success promotes a model. The public
Field Trials route remains feature-flagged to 404 until consent, quality, and review are ready.

## Baseline and savings

On 2026-09-18, a read-only, rotation-safe production-ledger census found 326 retained
`worker.assignment` records from 2026-09-11 through 2026-09-17: 208 Claude selections (63.8%)
and 118 Codex selections (36.2%). The Codex selections were 80 GPT-5.5 (67.8%), 28 Terra (23.7%),
9 Luna (7.6%), and 1 Spark (0.8%); no selected `cash` provider was observed. This is a routing
decision mix, not an invoice or a spend total.

Only 140 assignments joined to a retained task type: 138 `implement` and 2 `diagnose`. No
commodity task type was observed in that join, and Haiku was not selected in the 326 assignments.
The other 186 assignments have no matching retained `run.start` type. That falsifies an immediate
claim that moving routine lint, schema, or documentation work from Sonnet would save a measured
amount here; there is no such observed population in this retention window. The dashboard makes
that future decision auditable rather than treating the absence as zero usage.

The same census found 229 terminal `verdict` rows but none with a
`selection_assignment_id`, so it cannot produce a historical assignment-to-outcome quality, token,
latency, or cost baseline. This change starts that joined series. The current subscription has no
per-request invoice inside the ledger, so it is not valid to convert a model preference into dollars
per month. Cash rows do carry provider-reported or modeled request cost, while subscription rows
express capacity use, terminal quality, token use, and latency.

The first 30 days after deployment are the comparison window. Compare like-for-like task type,
risk, routing rule, and provider before promoting or rolling back a model. A raw across-model total
is not a quality or cost measurement because the task populations can differ.

The [current OpenAI list prices](https://developers.openai.com/api/docs/models/gpt-6.1-sol) put Sol 6.1
at $2 input, $0.10 cached input, and $10 output per million tokens; the corresponding
[Luna prices](https://developers.openai.com/api/docs/models/gpt-6-luna) are $0.10, $0.01, and
$0.50. Both apply higher rates above 272K input tokens. Anthropic lists Opus 5.5 at $4 input,
$0.20 cache reads, and $20 output per million tokens in its
[launch announcement](https://www.anthropic.com/claude-opus-5-5). These are API list prices,
while the Codex and Claude routing auction here spends subscriptions. The quoted $4–10 monthly
personal-agent estimate does not establish Remudero savings.

## A cash deployment's per-minute token ceiling

Azure enforces a deployment's tokens-per-minute quota as a per-request ceiling, partner models
included: a ~25K-token prompt to a 20,000 TPM deployment returns HTTP 429 at once and can never
succeed, however long it waits. The daemon holds only data-plane keys, so it cannot read the quota
from management APIs. It reads it from the deployment's own responses instead: every cash
chat-completions and Responses reply, success or failure, carries `x-ratelimit-limit-tokens` and
`x-ratelimit-renewalperiod-tokens`.

- **Where it is learned.** `recordCashCapacity` in `src/lib/worker-provider.ts` keeps the two
  integers per resolved endpoint and deployment in `state/cash-capacity.json` (an atomic, owner-only
  file). Changing a deployment's endpoint starts unlearned at that endpoint. A changed
  limit replaces the old one and writes one `cash.capacity.observed` ledger row; an unchanged limit
  writes nothing. No number is declared in code or config: the ceiling is whatever the deployment
  last reported.
- **A second fit ceiling.** `openWeightDeploymentHolds` gates a request on the smaller of the
  deployment's context window and its learned limit, using the same prompt estimate plus the
  completion allowance. A deployment that has not answered yet is gated by its context window
  alone, so its first request teaches the limit. A candidate skipped for the learned limit is
  recorded in a `cash.capacity.shortfall` ledger row with reason `capacity_shortfall`, naming the
  deployment, the request's estimate and the limit. Persisted limits are loaded before selection,
  including the first selection after a restart.
- **An oversized 429 is not transient.** A 429 whose request estimate exceeds the limit reported by
  that same response is a `capacity_shortfall`: it is never retried after `retry-after`, and the
  same run walks to the next alternative. The limit it reported is recorded so the next request
  skips the deployment before transport. A 429
  under the limit keeps the ordinary cooldown retry.
- **Lane readiness.** `cashCapacityReadiness(learnedLimitTokens, needTokens)` is a pure answer
  (`unlearned`, `covered`, or `shortfall` with the missing tokens) for a lane to call with its
  observed prompt sizes.

Raising a deployment's quota is the operator's portal step; the next response reports the new limit
and the ceiling follows it.

## Muse Ember 1.1

`muse-ember-1.1` is a cash deployment on the Responses route (`/openai/v1/responses`).

- **Efforts.** It takes `minimal`, `low`, `medium`, `high`, `xhigh` and `max`. `none` is refused
  before any request is sent. The API reads an omitted effort as `max`, so the adapter always sends
  one, and the default effort is `medium`, as for each Responses deployment.
- **Price.** $0.07 input, $0.002 cached input and $0.35 output per million tokens, with no
  long-context tier (readAt 2026-12-25). The context window is 1,048,576 tokens. The names of its
  Azure meters are not known yet, so the invoice check reads `no export rows` for it.
- **It leads no row.** No cash row in `.remudero/mounts.yaml` and no code fallback names it. It is
  priced, shaped and ready, so the measurement cadence's bake-off tries it, and `shadow: auto` can
  draw it once its judge replay passes the pool bar.
- **Retirement.** Azure retires this version on 2027-03-18, so no row may lead with it.

## Model surfaces

One model id can have two surfaces. The **text** surface is a Responses or chat reply with output
text; every worker path and every cash ladder row uses it. The **decisions** surface is a reply
that gives a probability for each declared option and no output text, at its own price
(`src/lib/decision-model.ts`). The deployment name and the served model can be the same string on
both surfaces, for example `gpt-6-luna`.

- **State is keyed by model id and surface.** `openWeightAbsenceKey` in
  `src/lib/worker-provider.ts` is the one key of the 404 absence mark. A 410 Gone, which a
  retired deployment answers, counts the same as a 404: it costs nothing and sets the same mark, and
  any other failure stays charged and leaves the deployment ready. A 404 on the decisions
  surface never takes the worker deployment of the same name out of selection, and a worker 404
  never stops decision requests. A caller that names no surface uses the text surface, so each
  worker path marks, reads and clears absence as before. The per-minute token limit stays keyed by
  endpoint and deployment, because both surfaces of one deployment share its quota.
- **Figures are keyed by model id and surface.** Each `decision.answered` row carries
  `model_surface: "decisions"`; the judge calibration reader maps each shadow answer with surface
  `text`. `typedAnswerKey` in `src/lib/typed-answer-scores.ts` keys every typed-answer figure by
  role, model id and surface, so a Decisions distribution and a generated answer from the same
  model id give two figures, never one. `decision.answered` rows do not enter the field-trials
  snapshot.
- **Calibration and thresholds belong to one model on one surface.** A calibration figure or a
  stored threshold read on one surface says nothing about the other surface of the same model id.

The field `model_surface` is not the `surface` field of a shadow judge row, which names the judge
role (review, risk, verify-human).

## Paid pilot accounting

Daily and full trial collection count invalid timestamps separately from future rows. Both are
excluded before assignment cohorts and watermarks, while the raw receipts and private quarantine
findings remain intact. An older snapshot without the invalid-timestamp count reports that count
as unavailable. A current partial source remains partial; these diagnostics do not promote a model.

The narrow `cash-simple` paid trial is a separate, task-stable allocation for low-risk, single-file
docs or plan-lint implementation. Its pilot-only daily spend is the sum of distinct API-billed
cash worker-call `total_cost_usd` receipts joined to trial assignment IDs, attributed to the
call's UTC day. The final task verdict's `cost_usd` can include other subscription and repair
work and is not the cash-arm budget. These receipts are worker/provider estimates, not invoices;
subscription notional amounts remain separate. An unreadable ledger source, conflicting call
receipt, or missing cost evidence temporarily holds only the paid arm with a reason. Control and
ordinary subscription work continue, and no benchmark check holds a PR. The existing overall
daily cash cap is still an independent backstop. Trial PR-open rate is an operational diagnostic,
not verified completion or a public causal model ranking.

For a three-daemon host, that backstop is a **fleet** cap only after all cash instances use
the migrated `workerProviders.fleetCashAllowancePath`. Each instance otherwise maintains a
local allowance. The shared path serializes reservation and settlement across processes and
refuses missing or unreadable state. The read-only `--report` mode of
`deploy/migrate-fleet-cash-allowance.sh` shows the combined UTC-day commitment and source mtime;
it does not report an invoice or grant permission to raise the $50 ceiling.

## A cash model shadows each low-stakes judge

W1-T12187. The risk judge and the decision summary each have a row of their own in
`.remudero/mounts.yaml`: `risk_judge` and `feedback_summary`. Each row is on one line and has the
shape of `escalation_judge`. Today each row names the model and effort that the cheapest routed
cell gives (`haiku`, `low`) and no provider, so neither role changed model when the rows were
added. A host with no row falls back to that cell with its provider removed.

After the role answers, the same prompt goes once to a cash model in shadow
(`shadowJudgeCall` in `src/lib/judge-shadow.ts`):

- The caller already holds the role's own answer. It does not wait for the shadow, and the shadow
  changes nothing.
- The call asks the first ready model of the cash row for the row's tier, at low effort. For the
  rows above, that is the cash economy row. A `shadow: { deployment }` arm on the row pins one
  deployment, as on the `ci_judge` and `fix_progress_judge` rows of W1-T11075.
- The call reserves against the normal figure of the daily cash cap. It never sets the squeezed
  figure. When the cap refuses, no request is sent.
- A role whose row already names `provider: cash` is not shadowed.

Each call writes one ledger row:

| Step | When | Fields |
| --- | --- | --- |
| `judge_shadow.compared` | a reply came back | `role`, `primary_model`, `primary_cost_usd`, `shadow_model`, `shadow_cost_usd`; the risk judge adds `primary_answer`, `shadow_answer` and `agreement`; the decision summary adds `parses` and no agreement |
| `judge_shadow.skipped` | the cap or a capacity limit refused the call (`refusal`), or the call failed, timed out or gave no usable answer | `role`, `reason` |

`judgeShadowSummary` reads those rows and the `judge_shadow.paired`, `judge_shadow.refused` and
`judge_shadow.unavailable` rows of the ci judge and the fix-progress judge. For each role it gives
the number of paired calls, the share that agree, the share of calls with no usable shadow answer,
the number of refused calls and the median cost of each model. A refused call made no request, so
it is not counted as a call. The decision summary has no agreement figure.

The config gardener reads that summary over the last 14 days. Its class `move-judge-to-cash`
proposes one change: `provider: cash` on the one-line row of one role. The bar is:

| Figure | Bar |
| --- | --- |
| Paired calls in 14 days | at least 200 |
| Agreement | at least 98% |
| Calls with no usable shadow answer | at most 2% |

These three numbers are new and are not measured yet. A role with no agreement figure, a role with
no one-line row of its own and a row that is not on the lowest tier get no proposal. The change is
a canary like a mount change: the gardener compares implement runs after the merge with the equal
window before it, and a guardrail breach opens a pull request that reverts the line.

## A judge's shadow can name a decision model

W1-T12417. A judge row may name its shadow by name: `shadow: <name>`. When a `decision_models` row
has that name, the shadow is that decision model. Any other name is a cash deployment, as
`shadow: { deployment }` is. A role that names no shadow keeps the shadow above.

The fixed-option judges call the same shadow, in this order, and each writes its rows under its own
role name: `risk-judge`, `ci-judge`, `fix-progress`, `verify-human`, `refresh-value`,
`quiet-worker-watchdog`, `head-rehome` and `typed-judgment` (each single-question typed-judgment
spawn). The risk judge and the decision summary have the cash shadow above when they name none; the
other roles are shadowed only when a shadow is named. The judges with no row of their own name theirs
in the `judge_shadows` section, one line each. A typed-judgment spawn with no entry of its own uses
the `typed-judgment` entry. The ruling, machine-filing and flight judges have no shadow.

A decision-model shadow:

- starts after the judge answered. The judge acts on its own answer only, and the shadow never
  changes it.
- sends the judge's own prompt as the one input and the role's options as one choice question
  (`JUDGE_SHADOW_QUESTIONS`; a typed-judgment spawn sends its own question and options). It is one
  `askDecisionModel` request, which reserves against the normal figure of the daily cash cap.
- sends nothing when the deployment's learned per-minute limit cannot hold the request.
- passes the judged head and, where there is one, the pull request. The `decision.answered` row
  records them as `head_sha` and `pr_url`, so W1-T12425's outcome rows join it by head. A shadow
  with no judged head records neither. A judge that holds a pull request number (the risk judge,
  the ci judge, fix-progress and refresh-value) passes it with the head, and the shadow turns it
  into the pull request's URL from the origin of the judge's checkout. A checkout whose origin
  cannot be read records the head with no pull request.

It writes one `judge_shadow` row with `model_surface: decisions`:

| Step | When | Fields added |
| --- | --- | --- |
| `judge_shadow.compared` | a distribution came back | `distribution`, `latency_ms`, `shadow_cost_usd`, `primary_answer`, `shadow_answer`, `agreement` |
| `judge_shadow.skipped` | the candidate is unavailable, a 429 rate-limited it, the cap refused it (`refusal: budget`), the learned limit is too small (`refusal: capacity`), the request failed, the answer was rejected, or it abstained (`abstained`) | `reason` |

A row may store a tuned threshold: `threshold: { model, surface, value }`. It is read only for that
model id and that surface (`decisions` or `text`, see "Model surfaces"). Below it, the top option of
a distribution counts as an abstention. No other model or surface reads it.

The config gardener also scores each role's shadow models with W1-T12414's scorer, one figure per
role, model and surface, over the last 14 days. When one model clears the per-model bar, it proposes
one edit that makes that model the role's primary. The bar is the table above, plus a Brier
score of at most 0.1 for a model with a Brier figure. The ceiling is new and unmeasured: no shadow
answer had a known outcome on 2026-11-17. A judge that fails closed (the risk judge) gets no proposal.

- A decision model, on a judge whose own answer is exactly one option (`refresh-value`,
  `head-rehome`, `typed-judgment`): the role's `judge_shadows` line becomes
  `{ primary: <name>, threshold: { model: <deployment>, surface: decisions, value } }`. The value is
  the lowest top-option probability among the answers that cleared the bar, so the stored threshold
  names the model id (its deployment) and the surface it was measured on, and is read only for that
  pair. The judge asks the decision model first. It answers when its top option reaches the
  threshold. When it is unavailable, rate-limited, refused, rejected, abstaining or below the
  threshold, one `judge_shadow.skipped` row (`served_as: primary`) says why and the judge's own spawn
  answers as before. The role's shadow line is replaced, so the role is no longer shadowed.
- A cash model, on a role's one-line row: `provider: cash`, when cash serves that row with that
  model first. A generated answer has no probability, so no threshold is stored for it.

A decision model on `ci-judge` or `fix-progress` gets no proposal: their verdicts carry a reason, a
suite list or an approach that a decision model cannot give. The edit is a canary like a mount
change and goes through the fleet's review and merge; a guardrail breach opens a pull request that
reverts the line.

## A new model joins each judge's shadow pool by itself

W1-T12422. A role's shadow may be `shadow: auto` (on its row, or in `judge_shadows`). Its pool is
every `decision_models` candidate and every ready cash deployment (priced, shaped and bounded, not a
Foundry Claude deployment) whose newest direct judge replay for that role passed the pool bar. No
model is named in code. A role that names one candidate keeps the behaviour above.

For each shadowed call the shadow draws one member: `sha256(role, input digest)` over the members in
name order (`shadowPoolMember` in `src/lib/judge-shadow.ts`). The same input always draws the same
member, and over many inputs each member gets about the same share. The drawn member is asked as a
named candidate is asked, so the number of paid shadow calls does not grow with the pool. An empty
pool asks nothing and writes nothing. A cash member drawn for a role whose primary already runs on
cash (the verify-human judge) is not asked, as above.

The pool bar, read from the member's newest replay for the role:

| Figure | Bar |
| --- | --- |
| Rejected cases | at most 10% of the cases sent |
| Median settled cost of one case | at most $0.003 (W1-T12187's measured median judge call) |

The measurement cadence's bake-off runs the replays with no operator step. It keys a decision model
as `decisions:<candidate>`, apart from `cash:<deployment>`, with a readiness digest over its
`decision_models` row. For each new or changed key it runs W1-T12421's direct replay once per corpus
the auto roles read: the risk judge reads `risk-judge-dispositions`, and every other role reads
`all`, since no corpus of its own exists yet. Each replay is bounded by W1-T12421's $1.00 ceiling and
reserves against the normal daily cash cap. A cash deployment gets the inbox-draft trial and the
judge replay; a decision model gets the judge replay only. A replay that stopped on a 429 or a budget
refusal is not marked trialed and is tried again on a later pass. The figures are kept in
`state/judge-shadow-pool.json`, and the proposal adds a table of them beside the inbox-draft table,
naming each model that stays out and why.

## Optional shadow reviews on Codex share one budget

W1-T20384. After a live review by Claude, the same head can be reviewed once more on Codex. That shadow
review publishes nothing; it is evidence about the reviewers (`src/lib/review-shadow-pairs.ts`).
`.remudero/review-shadow-budget.json` bounds how many of them run:

- `mode` is `off`, `observe` or `enforce`. Under `observe` every shadow runs as before, and its
  `review.shadow_pair` row says in `review_budget` what the budget would have decided.
- `shares` gives the share of heads to sample, by task risk and then by live reviewer model; `*` covers
  every other model. The draw is a hash of the pull request and the commit, so it does not depend on the
  verdict or the hour.
- `maxPer24h` is the most heads admitted in any 24 hours by all instances together. It is a backstop for
  a busy day. A limit that is reached every day leaves out the heads that come late, so lower a share
  instead. The count is one SQLite file beside `workerProviders.fleetCashAllowancePath`. An instance
  without that path has no fleet count, and under `enforce` it starts no shadow on Codex.

A waiting live review, a restart that waits, and the capacity readings still decide first. A place is taken
last and is not given back. Shadows on Claude, the reviews of a model trial and the known-answer cases are
not counted. To undo the budget, set `mode` to `observe` or `off`, or revert the change.

## Rollback

The policy switch is the candidate membership and order of `capabilities.codex.balanced` in
`.remudero/mounts.yaml`. Review joined terminal receipts by comparable task type, risk, routing
rule, and provider. Revert through the normal reviewed PR path if the routing aggregate shows a
material quality, terminal-success, capacity, or latency regression. Do not restart or recycle a
daemon merely to change a mount policy; deployment remains governed by the established graceful
lifecycle scripts.

A new kind of rule is different: it takes effect at the daemon restart that brings its code. When the
table holds a key the running code does not know, the daemon keeps the last table it understood and
prints one `mounts.newer_than_code` row that names the key. The first table a process reads has
nothing to fall back to: it loads without the unknown rule, and the row says `kept: false`.
