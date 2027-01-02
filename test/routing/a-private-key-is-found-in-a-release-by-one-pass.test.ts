import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { buildFieldTrialsFlowSnapshot, buildFieldTrialsRelease, findPrivateReleaseKey, projectFlowRow,
  type FieldTrialsConsent, type FieldTrialsLedgerRead } from "#src/lib/field-trials-flow.js";

test("W1-T19198: a private key is found wherever a text holds it, and nowhere else", () => {
  const cases: { keys: string[]; texts: string[]; found: string | undefined }[] = [
    { keys: ["abcdef"], texts: ["abcdef-tail"], found: "abcdef" },
    { keys: ["abcdef"], texts: ["head-abcdef"], found: "abcdef" },
    { keys: ["abcdef"], texts: ["head-abcdef-tail"], found: "abcdef" },
    { keys: ["abcdef"], texts: ["abcdef"], found: "abcdef" },
    { keys: ["abababa", "bababa"], texts: ["zzabababazz"], found: "abababa" },
    { keys: ["bababa", "abababa"], texts: ["zzabababazz"], found: "bababa" },
    { keys: ["abcdef"], texts: ["abc", "def"], found: undefined },
    { keys: ["abcdef"], texts: ["ABCDEF"], found: undefined },
    { keys: ["abcde", ""], texts: ["abcde"], found: undefined },
    { keys: ["abcdef-middle-uvwxyz"], texts: ["abcdef-other-uvwxyz"], found: undefined },
    { keys: ["abcdef-middle-uvwxyz"], texts: ["abcdef-middle-", "uvwxyz"], found: undefined },
    { keys: ["abcdef-middle-uvwxyz"], texts: ["abcdef", "uvwxyz", "middle"], found: undefined },
    { keys: ["aaaaaaa"], texts: ["aaaaaa"], found: undefined },
    { keys: ["abc\0def"], texts: ["head-abc\0def-tail"], found: "abc\0def" },
    { keys: ["😀😀😀"], texts: ["head-😀😀😀-tail"], found: "😀😀😀" },
    { keys: ["😀😀a"], texts: ["head-😀😀a-tail"], found: undefined },
    { keys: ["\ude00abcd\ud83d"], texts: ["😀abcd😀"], found: "\ude00abcd\ud83d" },
    { keys: ["abcdef"], texts: [], found: undefined },
    { keys: [], texts: ["abcdef"], found: undefined },
  ];
  for (const { keys, texts, found } of cases) assert.equal(findPrivateReleaseKey(keys, texts), found, JSON.stringify({ keys, texts }));

  const ledger: FieldTrialsLedgerRead = { state: "observed", reason: null, forms: { gzip: 0, plain: 0, live: 1 },
    malformedRows: 0, duplicateRows: 0, futureRows: 0, unreadSources: 0, newestTs: null,
    rows: [projectFlowRow({ ts: "2026-10-06T01:00:00.000Z", step: "worker.assignment", task_id: "model-private",
      worker_assignment: { id: "assignment-private", selected: { model: "model-private" } } }, "fixture-fingerprint")] };
  const snapshot = buildFieldTrialsFlowSnapshot({ asOf: "2026-10-20T06:00:00.000Z",
    sources: [{ label: "core", repo: "acme/core", ledger }], github: { version: "field-trials-github-v1", repos: {} } });
  const consent: FieldTrialsConsent = { version: "field-trials-consent-v1", repos: [
    { repo: "acme/core", rights: "aggregate-opt-in", receipt: "fixture-owner-consent" }] };
  assert.ok(snapshot.privateKeys.includes("model-private"), "a ledger task id supplies the private key in production");
  const release = (privateKeys: string[]) => buildFieldTrialsRelease({ ...snapshot, privateKeys }, consent, "fixture-salt");
  const clean = release([]);
  assert.equal(clean.state, "candidate");
  assert.ok(JSON.stringify(clean).includes("model-private"), "the selected model supplies the matching release text");
  assert.deepEqual(release(snapshot.privateKeys), { state: "refused", reason: "private-join-key-in-release" });
});

test("W1-T19198: on random keys and texts the new check answers as the old one", async () => {
  const text = fc.array(fc.constantFrom("a", "b", "c", "A", "-", "\0", "😀", "\ud83d", "\ude00"), { maxLength: 40 })
    .map((chars) => chars.join(""));
  await fc.assert(fc.property(fc.array(text, { maxLength: 8 }), fc.array(text, { maxLength: 8 }), fc.nat(), fc.boolean(),
    (texts, randomKeys, offset, includeHeld) => {
      const keys = [...randomKeys, ...texts.map((value) => includeHeld
        ? value.slice(offset % (value.length + 1)) : `${value.slice(0, 6)}!${value.slice(-6)}`)];
      const repeatedTexts = [...texts, ...texts.slice(0, 2)];
      const expected = keys.find((key) => key.length >= 6 && repeatedTexts.some((value) => value.includes(key)));
      assert.equal(findPrivateReleaseKey(keys, repeatedTexts), expected);
    }), { seed: 19198, numRuns: 3000 });
});

test("W1-T19198: a key that no text can hold is not searched for, and a key that is no text stops the check", (t) => {
  const value = "abcdef-otherX-uvwxyz";
  const includes = String.prototype.includes;
  const slice = String.prototype.slice;
  const searched: { value: string; key: string }[] = [];
  let indexedRuns = 0;
  const includesMock = t.mock.method(String.prototype, "includes", function (this: string, key: string, position?: number) {
    searched.push({ value: String(this), key });
    return includes.call(this, key, position);
  });
  const sliceMock = t.mock.method(String.prototype, "slice", function (this: string, start?: number, end?: number) {
    if (String(this) === value && start !== undefined && end === start + 6) indexedRuns += 1;
    return slice.call(this, start, end);
  });
  const keys = ["abc", "ABSENT-mid-uvwxyz", "abcdef-mid-ABSENT", "abcdef-too-long-middle-uvwxyz", "abcdef-middle-uvwxyz"];
  const absent = findPrivateReleaseKey(keys, [value, value]);
  const absentSearches = searched.splice(0);
  const absentRuns = indexedRuns;
  const exact = findPrivateReleaseKey(["abc", value, "abcdef-middle-uvwxyz"], [value, value]);
  const exactSearches = searched.splice(0);
  includesMock.mock.restore();
  sliceMock.mock.restore();
  assert.equal(absent, undefined);
  assert.deepEqual(absentSearches, [{ value, key: "abcdef-middle-uvwxyz" }], "only a key with both end runs gets one full search per distinct text");
  assert.equal(absentRuns, value.length - 5, "overlapping six-character runs are indexed once per distinct text");
  assert.equal(exact, value);
  assert.deepEqual(exactSearches, [], "an exact text match stops before any full search or later key");

  const failure = new Error("private-key scan failed");
  t.mock.method(String.prototype, "includes", () => { throw failure; });
  assert.throws(() => findPrivateReleaseKey(["abcdef-middle-uvwxyz"], [value]), (error) => error === failure);
});
