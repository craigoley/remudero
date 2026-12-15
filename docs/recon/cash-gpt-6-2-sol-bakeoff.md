# Can the cadence trial cash:gpt-6.2-sol before a host entry exists?

Repository reading at the supplied base `1771067ee5ac19c6312871895247705118c8e03e`.
“Host entry” here means `workerProviders.cashDeploymentEndpoints["gpt-6.2-sol"]`.
It does not mean the Azure deployment itself: an endpoint mapping cannot create a deployment.

## Gate

**Yes, the cadence can attempt the cash trial without that host entry.** It uses the default
cash account in that case. A successful trial requires that account to serve `gpt-6.2-sol`,
credentials and budget to be available, and the replay's other admission conditions to pass.
Absence from `input.deployed` would prevent a trial, but absence from the host map does not
remove this model from the production producer's list.

The current `runDeploymentBakeoff` candidate gate is in
`src/lib/bakeoff-trigger.ts:847–855` (the earlier approximate 166–171 location has drifted):

```ts
// line 847
// W1-T12422: a decision model gets the judge replay only; a cash deployment gets both; Foundry Claude neither.
// line 848
const models = input.replay ? findUntrialedModels(input.deployed.filter((model) => model.billing !== "decisions"), state.trialed, state.readinessDigests) : [];
// lines 851–852
const judgeable = input.deployed.filter((model) => model.billing !== "subscription" && !isFoundryClaudeDeployment(model.model))
  .map((model) => judgeKeyed(model, input.judgeReplayKey));
// line 855
const untrialed = input.judgeReplay ? findUntrialedModels(judgeable, state.judgeTrialed, state.judgeDigests) : [];
```

`findUntrialedModels` (`src/lib/bakeoff-trigger.ts:42–52`) keys by `${billing}:${model}`,
deduplicates, and admits untrialed models or models with a changed recorded readiness digest.
The production path supplies the material value, rather than merely naming the gate:

1. `src/run-task.ts:23803–23821` loads the mounts, constructs the draft replay, and passes
   `measurementBakeoffDeployments(bakeoffMounts)` plus decision deployments to `runSweepBakeoff`.
2. `measurementBakeoffDeployments` (`src/run-task.ts:39292–39306`) walks
   `Object.keys(OPENWEIGHT_PRICES)`, filters with `openWeightDeploymentReady`, and produces
   `{ model, billing: "cash", efforts, readinessDigest }`. Its digest covers price, context,
   temperature and Responses efforts, not host mapping or endpoint.
3. `openWeightDeploymentReady` (`src/lib/worker-provider.ts:5290–5297`) checks price,
   temperature, context window and known text-surface absence. It takes no host configuration.
   The model has a price row (`:4673–4680`), context row (`:1205`), temperature row (`:4824`)
   and Responses efforts (`src/lib/cash-responses.ts:5`).
4. `runSweepBakeoff` (`src/lib/sweep.ts:26491–26492`) forwards the input to the gate.

Draft replay additionally needs open proposals (`src/run-task.ts:39316–39320`); judge replay
needs `shadow: auto` roles (`:39274–39289`). Prior claims, readiness changes, stale judge
figures, interrupted-run recovery and capacity/budget refusals also affect whether work runs.
This is eligibility evidence, not evidence of a live completed cadence trial.

## Routes

For all cash routes below, without a mapping the resolver selects `cashEndpoint`, falling back
to deprecated `openweightEndpoint`, and authenticates with **`RMD_OPENWEIGHT_API_KEY`**.
The billed account is the Azure resource at that resolved endpoint, using deployment
`gpt-6.2-sol`; it is not automatically the account of another mapped deployment. With a mapping,
the endpoint and `keyEnv` both come from that entry. A missing mapped key refuses the request;
it never borrows the default key (`src/lib/config-schema.ts:924–969`, default key at `:817`).

Here “billing key” distinguishes the trial/accounting identity from the credential environment
variable. `cash:gpt-6.2-sol` is a trial identity, not a credential or Azure resource name.

| Route without changing bakeoff-trigger.ts | Billing identity and credential | Daily-cap reservation | Endpoint/account billed |
| --- | --- | --- | --- |
| Automatic cadence draft replay | `cash:gpt-6.2-sol`, with effort arm IDs `cash:gpt-6.2-sol:<effort>`; default key above | Each paid worker request reserves `R(B, 8000)` before transport, against the shared cash allowance; multiple turns/proposals/arms accumulate | Default account's `openai/v1/responses`, model `gpt-6.2-sol` |
| Automatic cadence direct judge replay, when auto roles exist | Same cash trial identity; default key above | Each case reserves `R(B, 1024)`; each corpus replay has a $1 conservative estimate ceiling, with normal daily cap admission | Same default Responses endpoint/account |
| `rmd inbox-bakeoff --sample 1` | Static arm IDs `cash-gpt-6.2-sol-low`, `-medium`, `-high`, billing `cash`; default key above | Each worker request reserves `R(B, 8000)`; this command runs the entire static candidate table, not only this model | Same default Responses endpoint/account for these arms; other candidates use their own providers/accounts |
| `rmd judge-replay --lane direct --candidate gpt-6.2-sol --corpus machine-judge-probes` | Generative cash candidate `gpt-6.2-sol`; source `judge-replay`; default key above | `R(B, 1024)` per request, normal daily cap, $1 conservative estimate ceiling for the replay | Same default Responses endpoint/account, low effort |
| `node --import tsx scripts/cash-request-probe.mjs --deployment gpt-6.2-sol --path openai/v1/responses --body-file <file.json> --output-tokens <n>` | Deployment `gpt-6.2-sol`; source `cash-request-probe`; default key above | `R(B, n)` per attempt under the normal cap; at most two transport attempts | Same default Responses endpoint/account, provided the body names this model |

`B` is serialized UTF-8 request-body bytes (plus any declared extra input-token ceiling).
At this checkout, `R(B, O) = (5B + 15O) / 1,000,000` dollars: the price row's threshold `-1`
selects conservative long-context reservation rates for every request. Thus a worker request
reserves `$0.12 + $0.000005B`, and a direct judge request `$0.01536 + $0.000005B`.
These are reservations, not quotes for final invoices or fixed whole-trial costs. The shared
allowance counts settled dollars plus unresolved holds, and admission can also withhold the
unused decision-request share. A configured zero normal cap blocks the one-request routes.

Reservation evidence: `src/lib/worker-provider.ts:5430–5452, 5778–5834, 7373–7381`.
The default output ceiling is 8,000 (`:4508`). `sendCashRequest`
(`:5171–5284`) resolves the target, reserves before sending, settles receipts, and keeps uncertain
charges held. Worker reservations select squeezed posture only when `cashSqueezed` is supplied;
the standalone probe and generative direct replay use the normal cap.

Route producers: cadence `src/run-task.ts:23803–23821`; shared draft replay and model pinning
`:39345–39396`; manual command `:39228–39262`; static candidates
`src/lib/inbox-bakeoff.ts:61–63, 241–256`; direct judge resolution, Responses body and transport
`src/lib/judge-replay-batch.ts:597–637, 757–765, 797–798` (ceiling at `:534`, output at `:92`);
standalone probe `scripts/cash-request-probe.mjs:43–56`.
Cadence draft expansion includes an unspecified-effort arm as well as low/medium/high
(`src/lib/bakeoff-trigger.ts:55–66`). Although its ID ends in `off`, the replay translates the
unspecified effort to `default` (`src/lib/inbox-bakeoff.ts:255–256`), which Responses sends as
`medium` (`src/lib/cash-responses.ts:19–20`). Budget for that additional arm too.
For the probe, the operator must make the body's model and output bound agree with the flags;
the script passes the body through unchanged. It tests transport, not draft or judge quality.

Adding a host mapping is another account-selection option for all these cash routes: set the
deployment entry's endpoint and its `RMD_CASH_<NAME>_API_KEY` environment variable on the host.
Reservations remain in the same cash allowance; the Azure resource billed changes to that
mapped endpoint. The mapping alone does not change the cadence readiness digest or guarantee
a fresh trial after a previous claim.

The default `judge-replay` **batch** lane is not a route for this cash model:
`batchPriceFor` only accepts Anthropic model rows (`src/lib/judge-replay-batch.ts:113–120`),
so it refuses this model as `no-price` before reservation (`:397–398`). A Codex subscription
model with the same name is also a different billing route, not evidence for this cash account.

## Recommendation

The operator decision is **which Azure account should pay**, then how much evidence to buy.
No trigger change is necessary. Prefer one bounded Responses probe on the intended account
before buying a multi-arm draft replay; use direct judge replay next if judge quality is the
question. If the intended account is not the default, install its host mapping and credential
first. Do not interpret a missing mapping as protection against default-account spend.

| Option | Cost and consequence |
| --- | --- |
| Keep no mapping and probe the default account | No configuration work; each attempt reserves `R(B,n)` against the normal cap and bills the default Azure resource. For 1,000 body bytes and a 128-token bound, reserve $0.00692 per attempt. A small successful reply buys availability evidence only. |
| Let cadence run on the default account | No source/configuration change; draft arms and any auto-role judge corpora consume the shared allowance. Each draft turn reserves `R(B,8000)`; each judge case `R(B,1024)`, with $1 per corpus replay estimate ceiling. Total depends on proposals, turns, eligible arms and corpora. |
| Run a manual quality trial | Direct judge replay buys bounded corpus evidence at the same normal-cap rates. Manual inbox bake-off buys all static arms (including other models/providers), even with `--sample 1`; it has no model-only flag and no fixed whole-run price. |
| Map to another account first | Host configuration and credential installation work, then the same reservation formulas; requests bill the mapped resource. Verify deployment availability there. This does not automatically invalidate existing trial claims. |
| Defer all trials | $0 new trial spend if the operator actually prevents the relevant invocations; waiting for a mapping alone does not disable the cadence. Availability and quality remain unknown. |

The repository's ordinary price fields are $2 input / $0.10 cached input / $10 output per
million tokens, but its conservative active long-context rates are $4 / $0.20 / $15, with
$5 cache-write/reservation input. Those are the installed accounting policy, not a newly
verified Azure tariff (`src/lib/worker-provider.ts:4673–4680`). Receipt settlement can release
unused reservation; uncertain failures can retain holds. Do not assume every failed probe
costs zero or that a $1 replay estimate is a provider invoice guarantee.

Existing fixture evidence is `test/routing/a-cash-request-can-run-gpt-6-2-sol.test.ts`: its
criterion 3 checks mapped endpoint/key routing, and criterion 4 checks that an unmapped model
targets the default account and can receive `DeploymentNotFound`. These fixtures do not prove
which deployments exist on the live host.

## Scope

No file in `src/` or `test/` changes. This recon adds this document and regenerates
`docs/docs-index.json`. It does not invoke paid routes, edit host configuration, access protected
credentials/state, reset trial history, or change routing.

The host-side task record is absent from this checkout; the supplied title and acceptance
criteria define this document. The target document was absent before editing, so its four
heading proofs did not pass in the starting checkout. Upstream merge state was not queried.
Live endpoint ownership, deployment availability, trial history, remaining cap and invoice
prices remain unverified; the account choices above are conditional on the operator's host
configuration, not assertions that any particular account is currently deployed.
