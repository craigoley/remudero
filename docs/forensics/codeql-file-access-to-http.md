# CodeQL `js/file-access-to-http`: the ten open alerts

This page classifies ten alerts of the CodeQL rule `js/file-access-to-http`. For each one it names
the file read that supplies the value and the outbound HTTP request that receives it.

**No alert is dismissed.** This page changes no code and no scanner setting, so it closes no alert.

## How this was read

The alert numbers and locations are the data recorded when the task was filed. The code-scanning
API was not read again, so this page does not confirm that the ten are still open, or that there
are still only ten. The data-flow paths CodeQL reported were not available. Each source below was
traced by hand through the code at the head where this page was written. Where an alert location
can receive more than one file value, the row says so.

Line numbers in the first column are the recorded ones. "Now" gives the current line where the
request has moved.

## The alerts

The class column says what kind of value flows: a credential, a config-derived URL, or a request
body.

| Alert | Recorded location (now) | File read that supplies the value | HTTP sink | Class |
| --- | --- | --- | --- | --- |
| #230 | `src/lib/service.ts:787` (now 789) | `serve.operatorIdentity` in `config.json`, read by `loadConfig` (`src/lib/config.ts`). When that block is absent, the file named by the operator identity path variable (`src/lib/operator-identity-file.ts:70`). | fetch URL: the key set (JWKS) address, `jwksUrl` or one built from `issuer` | config-derived URL |
| #256 | `scripts/openweight-probe.mjs:537` | The `--prompt-file` contents (`scripts/openweight-probe.mjs:430` and `:450`). The `api-key` header value comes from the environment or the Azure CLI, not from a file. | request body of the chat completion POST | request body |
| #301 | `src/lib/operator-mcp.ts:42` | `state/service-tokens.json`, read and write tokens (`src/lib/operator-mcp.ts:105`) | `Authorization: Bearer` header to the control server. The address comes from the environment or a loopback default, not from a file. | credential |
| #319 | `scripts/arch-remeasure.mjs:365` | `state/service-tokens.json`, read token (`readToken`, line 393) | `authorization: Bearer` header on each probe GET | credential |
| #320 | `scripts/arch-remeasure.mjs:410` | `state/service-tokens.json`, read token (`readToken`, line 393) | `authorization: Bearer` header on the `/v1/views/now` GET | credential |
| #385 | `packages/api-client/src/client.ts:230` | `state/service-tokens.json`, write token (`src/run-task.ts:3247`). The base URL can also come from `consoleUrl` in `config.json`. | `authorization: Bearer` header in `getJson`, reached in this repository by `listFeedback` | credential |
| #386 | `packages/api-client/src/client.ts:244` | Same as #385 | `authorization: Bearer` header in `getStatus`. No caller in this repository invokes it through the production client. | credential |
| #387 | `packages/api-client/src/client.ts:313` | Same as #385 | `authorization: Bearer` header in `subscribeStatus`. No caller in this repository invokes it through the production client. | credential |
| #1223 | `src/lib/worker-provider.ts:5107` (now 5153) | Worker files read by the `read_file` tool (`src/lib/worker-provider.ts:6743`), returned to the model as tool results. The endpoint also comes from `config.json`. The API key comes from the environment. | request body of the cash provider POST | request body |
| #1304 | `src/lib/github-http-read.ts:209` (now 247 to 250) | A GitHub token file named by a `file` entry in `state/github-credential-references.json` (`src/lib/github-credential.ts:216`). Environment and broker-held tokens reach the same header without this read. | `Authorization: token` header on the GitHub GET | credential |

Line 5107 in `worker-provider.ts` and line 209 in `github-http-read.ts` hold no request today.
Each of those files has one `fetch` call, and the row cites it.

## What the classes mean

- **Credential (#301, #319, #320, #385, #386, #387, #1304).** Each sends a token to the service
  that issued or expects it. Removing the flow would remove authentication. What needs checking is
  where the request can be sent, not whether the token is sent.
- **Request body (#256, #1223).** Sending file contents to a model endpoint is what these two
  paths are for.
- **Config-derived URL (#230).** The file decides which host is asked for the keys that verify
  operator sessions.

## The one bounded fix to approve next

**Require `https:` for the operator identity `issuer` and `jwksUrl`, whichever file they come
from** (alert #230).

The identity file path already refuses a value that is not `https:`
(`src/lib/operator-identity-file.ts:44` and `:47`). The `config.json` path does not: the schema
accepts any string, and `operatorSessionProvider` (`src/lib/serve.ts`) builds the key cache from
it. `operatorIdentityConfig` prefers `config.json` over the file. A plain `http:` address there
would let someone on the network path replace the keys that verify operator sessions.

The fix is one check in `operatorSessionProvider`, which both sources pass through, with a test
for the refused case. It should be filed as its own proposal. It hardens the path, and it may not
clear the alert, because CodeQL need not treat a protocol check as a barrier.

## Closure path

1. A person approves a change for an alert, and it is filed and merged as its own task.
2. CodeQL analyzes the push to `main` (`.github/workflows/codeql.yml`).
3. Closure is confirmed only by a CodeQL rescan of the merge commit. A local test or search does
   not prove that an alert closed.

An alert whose flow is intended stays open. Any other disposition is an operator decision that
this page does not make.
