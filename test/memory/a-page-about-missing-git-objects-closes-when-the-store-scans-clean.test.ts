import assert from "node:assert/strict";
import { readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { lastStoreScan, scanStoreWhenDue } from "#src/lib/clone-integrity.js";
import { NEEDS_HUMAN_LABEL, type AsyncIssueGateway } from "#src/lib/escalate.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "store-page-closure");
  const { origin, clone } = originWithClone(join(dir, "managed"), { scope: t, seed: { "payload.txt": "recoverable\n" } });
  const store = realpathSync(join(clone.dir, ".git"));
  const scanPath = join(dir, "scan.json");
  const oid = clone.git("rev-parse", "HEAD:payload.txt");
  const object = join(store, "objects", oid.slice(0, 2), oid.slice(2));
  const bytes = readFileSync(object);
  const pages: { number: number; url: string; title: string; body: string }[] = [];
  const closed: { url: string; comment: string }[] = [];
  const rows: { step: string; fields: Record<string, unknown> }[] = [];
  const labels: string[] = [];
  const issues: AsyncIssueGateway = {
    create: async (title, body) => {
      const number = pages.length + 1;
      const url = `https://github.com/example/project/issues/${number}`;
      pages.push({ number, url, title, body });
      return url;
    },
    listOpen: async (label) => { labels.push(label); return pages.filter(({ url }) => !closed.some((page) => page.url === url)); },
    closeWithComment: async (url, comment) => {
      assert.equal((await lastStoreScan(scanPath))?.kind, "clean", "save the clean scan before closing");
      assert.equal(rows.filter(({ step }) => step === "clone_integrity.scanned").at(-1)?.fields.kind, "clean");
      closed.push({ url, comment });
    },
  };
  const deps = {
    log: (step: string, fields: Record<string, unknown>) => { rows.push({ step, fields }); },
    escalation: { issues: () => issues, ledgerPath: writeLedger([], { scope: t }).path, runId: "store-page-closure" },
  };
  return {
    dir, origin, clone, store, scanPath, pages, closed, rows, labels, issues, deps,
    breakStore: () => {
      unlinkSync(object);
      clone.git("remote", "set-url", "origin", join(dir, "unavailable-origin"));
    },
    restore: () => writeFileSync(object, bytes),
    scan: () => scanStoreWhenDue(clone.dir, scanPath, deps),
    pageRows: () => rows.filter(({ step }) => step === "clone_integrity.page_closed" || step === "clone_integrity.page_close_failed"),
  };
}

test("W1-T20820 a clean scan closes the open page of its store", async (t) => {
  for (const recovery of ["restored", "repaired"]) await t.test(recovery, async (t) => {
    const w = fixture(t);
    const borrower = w.clone.addWorktree(join(w.dir, "borrower"), "run-borrower");
    w.breakStore();
    await w.scan();
    assert.equal(w.pages.length, 1, JSON.stringify(w.rows));
    assert.equal(w.closed.length, 0);
    if (recovery === "restored") w.restore();
    else w.clone.git("remote", "set-url", "origin", w.origin.dir);
    const before = Date.now();
    await scanStoreWhenDue(borrower.dir, w.scanPath, w.deps);
    assert.equal(w.closed.length, 1);
    assert.equal(w.closed[0].url, w.pages[0].url);
    assert.match(w.closed[0].comment, /scanned clean/);
    assert.ok(w.closed[0].comment.includes(JSON.stringify(w.store)));
    const timestamp = w.closed[0].comment.match(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/)?.[0];
    assert.ok(timestamp);
    assert.ok(Date.parse(timestamp) >= before && Date.parse(timestamp) <= Date.now());
    assert.deepEqual(w.pageRows(), [{ step: "clone_integrity.page_closed", fields: { store: w.store, issue_url: w.pages[0].url } }]);
    assert.ok(w.labels.every((label) => label === NEEDS_HUMAN_LABEL));
    const lists = w.labels.length;
    await w.scan();
    assert.equal(w.labels.length, lists, "a saved clean scan does not list again");
    assert.equal(w.closed.length, 1);
  });
});

test("W1-T20820 a page that cannot be closed does not stop the build", async (t) => {
  for (const failure of ["list", "close", "identity", "realpath", "gateway"]) await t.test(failure, async (t) => {
    const w = fixture(t);
    w.breakStore();
    await w.scan();
    w.restore();
    w.rows.length = 0;
    const reason = `${failure} unavailable`;
    if (failure === "list") w.issues.listOpen = async () => { throw new Error(reason); };
    if (failure === "close") w.issues.closeWithComment = async () => { throw new Error(reason); };
    const deps = { ...w.deps, escalation: { ...w.deps.escalation, issues: () => {
      if (failure === "gateway") throw new Error(reason);
      return w.issues;
    } }, ...(failure === "identity" || failure === "realpath" ? { runGit: async (_dir: string, args: readonly string[]) =>
      args[0] === "rev-parse"
        ? { code: failure === "identity" ? 1 : 0, stdout: join(w.dir, "absent"), stderr: reason }
        : { code: 0, stdout: "", stderr: "" } } : {}) };
    await assert.doesNotReject(scanStoreWhenDue(w.clone.dir, w.scanPath, deps));
    assert.equal((await lastStoreScan(w.scanPath))?.kind, "clean");
    assert.deepEqual(w.closed, []);
    assert.equal(w.pageRows().length, 1);
    assert.equal(w.pageRows()[0].step, "clone_integrity.page_close_failed");
    assert.match(String(w.pageRows()[0].fields.reason), failure === "realpath" ? /ENOENT/ : new RegExp(reason));
    await w.scan();
    assert.equal(w.pageRows().length, 1, "the failure does not make the clean scan due again");
  });
});

test("W1-T20820 a store that is still broken keeps its page", async (t) => {
  const w = fixture(t);
  w.breakStore();
  await w.scan();
  await w.scan();
  assert.equal((await lastStoreScan(w.scanPath))?.kind, "missing");
  assert.equal(w.pages.length, 1);
  assert.deepEqual(w.closed, []);
  assert.deepEqual(w.pageRows(), []);
  w.restore();
  await scanStoreWhenDue(w.clone.dir, w.scanPath, { ...w.deps, runGit: async () => ({ code: -1, stdout: "", stderr: "scan unreadable" }) });
  assert.equal((await lastStoreScan(w.scanPath))?.kind, "unreadable");
  assert.deepEqual(w.closed, []);
  assert.deepEqual(w.pageRows(), []);
});

test("W1-T20820 a clean scan leaves the page of another store open", async (t) => {
  const w = fixture(t), other = fixture(t);
  for (const store of [w, other]) { store.breakStore(); await store.scan(); }
  const otherPage = { ...other.pages[0], number: 99, url: "https://github.com/example/project/issues/99" };
  w.pages.push(otherPage);
  w.restore();
  await w.scan();
  assert.deepEqual(w.closed.map(({ url }) => url), [w.pages[0].url]);
  assert.ok((await w.issues.listOpen!(NEEDS_HUMAN_LABEL)).some(({ url }) => url === otherPage.url));
  assert.equal(w.pageRows().length, 1);
});

test("clean scans close every exact store match and tolerate gateways without closure methods", async (t) => {
  const w = fixture(t);
  w.breakStore(); await w.scan(); w.restore();
  const page = w.pages[0];
  w.pages.push({ ...page, number: 2, url: `${page.url}2`, body: page.body.replaceAll("\n", "\r\n") });
  w.pages.push({ ...page, number: 3, url: `${page.url}3`, body: page.body.replace(`**Git object store:** ${JSON.stringify(w.store)}`, `**Git object store:** ${JSON.stringify(w.store)} extra`) });
  await w.scan();
  assert.deepEqual(w.closed.map(({ url }) => url), [page.url, `${page.url}2`]);
  assert.equal(w.pageRows().length, 2);
  for (const method of ["listOpen", "closeWithComment"] as const) {
    const unsupported = fixture(t);
    unsupported.breakStore(); await unsupported.scan(); unsupported.restore();
    unsupported.labels.length = 0;
    unsupported.issues[method] = undefined;
    await unsupported.scan();
    assert.equal((await lastStoreScan(unsupported.scanPath))?.kind, "clean");
    assert.deepEqual(unsupported.pageRows(), []);
    assert.deepEqual(unsupported.labels, []);
  }
  const noGateway = fixture(t);
  await scanStoreWhenDue(noGateway.clone.dir, noGateway.scanPath, { log: noGateway.deps.log });
  assert.equal((await lastStoreScan(noGateway.scanPath))?.kind, "clean");
  assert.deepEqual(noGateway.labels, []);
});

test("a store that was never scanned lists no issues, and one an earlier container read clean still does", async (t) => {
  const w = fixture(t);
  await w.scan();
  assert.equal((await lastStoreScan(w.scanPath))?.kind, "clean");
  assert.deepEqual(w.labels, [], "the first scan of a store has no page to look for");
  // A page can open after a clean scan, when a later build finds an object missing. The next container's scan must close it.
  w.pages.push({ number: 1, url: "https://github.com/example/project/issues/1", title: "missing", body: `**Git object store:** ${JSON.stringify(w.store)}` });
  writeFileSync(w.scanPath, JSON.stringify({ host: "an-earlier-container", kind: "clean" }));
  await w.scan();
  assert.deepEqual(w.labels, [NEEDS_HUMAN_LABEL]);
  assert.deepEqual(w.closed.map(({ url }) => url), [w.pages[0].url]);
});
