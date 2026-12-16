# Unclosed helper calls compared to end of file

CHECK-SITE: `src/lib/fix-round-assertion-drop.ts` — `assertionStatements` (with `droppedAssertions` comparing the read statements)
MEASURED-AT: `91dc89d0f027e5ace799bc2822006265a9f96447`
SWEPT-TEST-FILES: 6168 tracked `*.test.{js,ts,tsx}`-style files under `test/`, recursively
UNCLOSED-HELPER-CALL-FILES: 42 — `assertionStatements` leaves a call span open through EOF:

- `test/a-busy-daemon-tree-behind-on-deploy-logic-reaches-the-drain-recycle.test.ts`
- `test/a-flake-incident-proof-is-a-test-not-a-comment.test.ts`
- `test/a-prose-reply-reaches-the-fleet-as-an-input.test.ts`
- `test/a-push-that-falsifies-its-open-prs-own-proof-is-caught-at-pre-push.test.ts`
- `test/a-rename-only-pull-request-takes-the-fast-lane.test.ts`
- `test/a-run-task-advance-is-classified-by-review-path.test.ts`
- `test/a-test-that-writes-the-tracked-tree-is-observed-by-every-other-worker.test.ts`
- `test/an-import-sweep-sees-every-import-form.test.ts`
- `test/ci/the-author-preflight-is-advisory-and-its-static-step-runs-only-checks-ci-does-not.test.ts`
- `test/ci/the-author-preflight-re-runs-itself-under-the-node-version-nvmrc-pins.test.ts`
- `test/ci/the-mac-read-broker-installs-and-restarts-without-a-gui-login.test.ts`
- `test/console-api/read-model/read-model-fixtures-close-their-writers.test.ts`
- `test/console-token-refresh.test.ts`
- `test/containment-and-isolation-comments-match-the-once-per-boot-ruling.test.ts`
- `test/coverage-session-blanking.test.ts`
- `test/feedback-thread-survives-a-reply.test.ts`
- `test/fix-rung-retrigger-accounting.test.ts`
- `test/fixture-copy-census.test.ts`
- `test/github/a-pr-carrying-another-open-prs-unpassed-commits-is-refused.test.ts`
- `test/inbox/a-fleet-escalation-files-into-the-private-ops-repo.test.ts`
- `test/ledger/the-union-reader-names-the-cold-archives-it-did-not-read.test.ts`
- `test/mint-refuses-an-uncorroborated-ceiling.test.ts`
- `test/owner-qualified-dispatch.test.ts`
- `test/owner-self-host-gating.test.ts`
- `test/recon-artifact-reuse.test.ts`
- `test/reopened-keys-are-reopened-once.test.ts`
- `test/review/a-refused-post-for-changed-input-retires-its-own-pending-and-requeues-the-head.test.ts`
- `test/serve-access-jwt-wiring.test.ts`
- `test/serve-board-pacer-wiring.test.ts`
- `test/shared-pause-unreachable-anchor.test.ts`
- `test/sweep-conflicted-disposition.test.ts`
- `test/terminal-run-pinned-job-requeue.test.ts`
- `test/test-slot-private-mutation.test.ts`
- `test/test-slot-private-recovery.test.ts`
- `test/the-affected-suite-reach-ratchet.test.ts`
- `test/the-daemon-verb-lives-in-its-own-module.test.ts`
- `test/the-implement-lane-s-model-lives-on-the-run-not-the-verdict-row.test.ts`
- `test/the-sync-spawn-meter-names-its-caller-without-source-maps.test.ts`
- `test/the-sync-spawn-walk-keeps-one-copy-of-its-text-helpers.test.ts`
- `test/the-verb-census-proves-it-can-see-its-own-corpus.test.ts`
- `test/trailer-tiebreak-one-spelling.test.ts`
- `test/verdict-calibration-join-fraction.test.ts`

ADD-ONLY-FALSE-CHARGES: 42 — the same 42 paths listed above. Appending `// harmless add-only line` changes the reader's captured statement in each file, and the real `droppedAssertions` comparison reports each as dropped.

POSITIVE-CONTROL: PASS — planted `assert.equal(value, 1;` remains open; appending a line makes `droppedAssertions` report it (one refusal).

GUARD-COVERAGE: `readAssertionDropRefusal` in `src/lib/fix-round-assertion-drop.ts` walks only test files named by the base-to-round git diff, filtering with `ASSERTION_TEST_FILE` (`*.test.{js,cjs,mjs,ts,cts,mts,tsx}` at any depth). It compares the assertions in those changed files; it does not sweep unchanged test files. This means its walk covers a changed file that carries an add-only edit, while it misses open spans in every unchanged file.

## Follow-ups

task: bound or correctly parse unclosed assertion spans so harmless trailing additions cannot change earlier captured statements; the 42 measured files currently produce false charges.

Command used:

```sh
node --import tsx --input-type=module -e 'import{readdir,readFile}from"node:fs/promises";import{join}from"node:path";import{assertionStatements,droppedAssertions}from"./src/lib/fix-round-assertion-drop.ts";const fs=[];async function w(d){for(const e of await readdir(d,{withFileTypes:true})){const p=join(d,e.name);if(e.isDirectory())await w(p);else if(/\.test\.(?:[cm]?[jt]s|tsx)$/.test(p))fs.push(p)}}await w("test");fs.sort();let u=[],c=[];for(const p of fs){const s=await readFile(p,"utf8"),a=assertionStatements(s),b=assertionStatements(s+"\n// harmless add-only line\n");if([...a].some(x=>!b.has(x))){u.push(p);if(droppedAssertions([{path:p,start:s,main:s,after:s+"\n// harmless add-only line\n"}]).length)c.push(p)}}const x="assert.equal(value, 1;\n",y=x+"// added\n";console.log(`SWEPT=${fs.length} UNCLOSED=${u.length} CHARGED=${c.length}\nUNCLOSED\n${u.join("\n")}\nCHARGED\n${c.join("\n")}\nCONTROL=${droppedAssertions([{path:"test/control.test.ts",start:x,main:x,after:y}]).length}`)'
```
