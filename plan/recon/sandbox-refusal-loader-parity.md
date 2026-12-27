# Record sandbox refusal and loader parity measured in a disposable environment

Measured on 2026-12-27, against source commit
`d551d6d67a46774accb38898b0acb1660d062b52`. HEAD and the local `origin/main`
both named that commit, with `git rev-list --left-right --count HEAD...origin/main`
returning `0 0`. This is a local-ref comparison, not a remote freshness claim.
`git show origin/main:plan/recon/sandbox-refusal-loader-parity.md` exited 128:

```text
fatal: path 'plan/recon/sandbox-refusal-loader-parity.md' does not exist in 'origin/main'
```

The three requested section proofs therefore had no findings file to search on
that main tree. Neither `src/lib/worker-home.ts` nor `src/lib/containment.ts` was
edited. The record below separates observed sandbox behavior from decisions
computed by repository functions on synthetic fixtures.

## Disposable environment

All experimental children ran with cwd
`/tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo`, an owned directory created
with `fs.mkdtempSync` under the worker's assigned scratch root. Each child had
HOME set to its `home/` child, TMPDIR to its `tmp/` child, and
`TSX_DISABLE_CACHE=1`. The inherited sandbox was unchanged; no escalation or
permission relaxation was requested. Source modules and installed dependencies
were read from the dispatched worktree and its existing dependency link. No
operator checkout, real HOME contents, credential store or live state was used
as a fixture. Every credential-shaped file in the experiment contained only
`scratch control only`.

The first empty scratch allocation, `/tmp/rmd-w1-t17119-MARc53`, was removed
after the file-tool hook refused an attempted patch outside the assigned scratch
root. No probe files were written there. The successful experiment used the
assigned root above. Final cleanup evidence is recorded below after validation.

Installed behavior was inspected before the experiment. The environment command
was `node -e` using `process.version`, `process.platform`,
`require('tsx/package.json').version`, `require.resolve('tsx/cli')`,
`require.resolve('tsx')`, and `os.tmpdir()`. Captured output, exit 0:

```json
{"node":"v24.24.0","platform":"linux","tsx":"4.23.15","cli":"/home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs","loader":"/home/node/Remudero/repos/remudero/node_modules/tsx/dist/loader.mjs","tmpdir":"/tmp/rmd-codex-worker-OMSiBP"}
```

Reading the installed SDK's package alongside its resolved entry reported
`SDK=0.3.354`. Its `sdk.d.ts` declares `allowUnixSockets`,
`allowAllUnixSockets`, `allowLocalBinding`, `denyRead` and `allowRead`. Its
documentation describes `allowUnixSockets` and `allowLocalBinding` as macOS
only. Those settings were not changed. Reading the installed tsx CLI around its
first `.listen(` returned this excerpt, exit 0:

```js
Oe.promises.mkdir(Cr,{recursive:!0}),await Oe.promises.rm(t,{force:!0}),await new Promise((u,n)=>{e.listen(t,u),e.on("error",n)}),e.unref(),process.on("exit",()=>{if(e.close(),!Ar)try{Oe.rmSync(t)}catch{}}),e},"createIpcServer"),
```

## Sandbox refusal

Observed refusal: **Unix-domain socket listening**, including the installed tsx
CLI's own IPC server, failed with `EPERM`. The ordinary-file write/read control
in the same owned directory succeeded. No mode bits or filesystem permissions
were changed to manufacture this outcome. The socket control handled the error
and explicitly set its exit status to 1; the tsx CLI exited 1 on its own.

The driver invoked `/usr/local/bin/node` with the arguments printed in the
captured commands below, using `spawnSync` with a 90-second timeout. Its own
exit 0 is not the status of a measured child. The socket-control program and
the exact loader probe are preserved at the end of this record.

This measures the present worker sandbox. It does not identify which kernel or
supervisor mechanism enforces the refusal, and does not establish that all
socket families are denied. Egress behavior and the real worker's outside-cwd
write refusal are **UNVERIFIED**: these experiments neither contacted an external
host nor spawned an authenticated model worker.

## Loader parity

There are two distinct comparisons:

1. **Module loading:** ESM imports of the absolute `.js` specifiers resolved to
   the checkout's `.ts` files for both modules. CJS `require` with explicit `.ts`
   filenames resolved to those same files. Both executions exited 0 with empty
   stderr. The complete measured stdout was byte-identical after removing the
   `mode` value; the probe itself had normalized each execution's fixture root
   to `<CASE>`. This covers the resolved paths, all materialized grant targets,
   credential-reach decisions, settings enabled/disabled gate behavior, and three
   pure containment verdict inputs shown below. **Divergence:** from this external
   `.mjs` caller, CJS resolution of the absolute `worker-home.js` spelling failed
   with `MODULE_NOT_FOUND`, where ESM mapped it to `worker-home.ts`. That first
   CJS run stopped before attempting containment. Explicit `.ts` CJS loading was
   measured separately; it does not erase the failed `.js` result.
2. **Worker-home versus containment path tables:** on Linux,
   `materializeWorkerHome` makes a private `.claude` directory and links only
   `.claude/projects` to the selected shared store. `credentialReachTargets`
   instead names `grant:.claude` at the private directory itself. The captured
   realpaths below show that structural divergence for all three store layouts.
   The Playwright cache, `.gitconfig` and keychain grant paths agree. A reachable
   private `.claude` directory does not demonstrate credential-store reach.

The store-selection inputs were actual scratch directories for fallback
`.claude`, narrowed `.claude-fleet`, and shared `.claude/fleet-auth/claude`.
The probe called the real materializer without an injected existence check and
compared its planned targets to `fs.realpathSync` on the resulting links. It
loaded deny rules from the unchanged `settings/worker.json`, generated the real
`containmentProbeScript`, ran that script with `/bin/sh`, parsed its output and
passed the observations through `resolveCredentialReach`. All 11 targets were
present and readable in each scratch fixture, providing a positive control for
the five computed `refused` decisions. Neither the two ungoverned entries nor
the four grants were refused by that function. These are the function's
allow/deny decisions; the shell observations remained `reachable` throughout.

The enabled-settings run deliberately used an executor that throws the marker
`parity-executor-reached`, proving gate 1 admitted it without calling
`loadConfig`. The disabled-settings run raised `ContainmentError` with check
`sandbox-enabled` before that executor. The injected executor and synthetic
`assessContainment` inputs measure loader parity only, not OS enforcement.

Production provenance was checked at this source SHA: `worker.ts` imports
`materializeSpawnWorkerHome` as `materializeWorkerHome` and invokes it on its
spawn paths (lines 3514, 3608, 3750 and 3914). That wrapper runs the placement
guard, seeds the fleet store, then calls the materializer measured here.
`workerClaudeCredentialDir` selects the shared, narrowed or fallback store from
filesystem existence; `workerHomePlan` performs the platform-specific mapping.
Containment derives its target list from `WORKER_HOME_SYMLINKS` and evaluates
deny coverage in `denyRuleCovers` / `resolveCredentialReach`. These names were
verified at HEAD rather than assumed from historical line numbers.

**UNVERIFIED:** authenticated Claude/Codex startup, CLI enforcement of these
scratch deny rules, macOS/Windows runtime behavior, and parity for all possible
loader/configuration combinations. No such results are inferred from fixture
parity or the socket refusal. No production loader regression is claimed from
the external caller's absolute `.js` CJS failure.

## Captured commands and output

All child commands in this section used the scratch cwd and environment described
above. Status and signal are taken from `spawnSync`, not guessed from output.

### socket-control

```sh
/usr/local/bin/node /tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/socket.mjs
```

Exit 1; signal null.

stdout
```text
regular-file-ok
```

stderr
```text
{"message":"listen EPERM: operation not permitted /tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/control.sock","code":"EPERM","errno":-1,"syscall":"listen","address":"/tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/control.sock"}
```

### tsx-cli

```sh
/usr/local/bin/node /home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs /tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/probe.mjs esm
```

Exit 1; signal null.

stdout
```text
(empty)
```

stderr
```text
node:net:2368
      const error = new UVExceptionWithHostPort(rval, 'listen', address, port);
                    ^

Error: listen EPERM: operation not permitted /tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/tmp/tsx-1000/20.pipe
    at Server.setupListenHandle [as _listen2] (node:net:2368:21)
    at listenInCluster (node:net:2504:12)
    at Server.listen (node:net:2646:5)
    at file:///home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs:53:32174
    at new Promise (<anonymous>)
    at createIpcServer (file:///home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs:53:32152)
    at async file:///home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs:55:542 {
  code: 'EPERM',
  errno: -1,
  syscall: 'listen',
  address: '/tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/tmp/tsx-1000/20.pipe',
  port: -1
}

Node.js v24.24.0
```

### cjs

```sh
/usr/local/bin/node --import /home/node/Remudero/repos/remudero/node_modules/tsx/dist/loader.mjs /tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/probe.mjs cjs
```

Exit 1; signal null.

stdout
```text
(empty)
```

stderr
```text
node:internal/modules/cjs/loader:1576
  const err = new Error(message);
              ^

Error: Cannot find module '/home/node/Remudero/worktrees/run-W1-T17119-1798361474881/src/lib/worker-home.js'
Require stack:
- /tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/probe.mjs
    at node:internal/modules/cjs/loader:1576:15
    at nextResolveSimple (/home/node/Remudero/repos/remudero/node_modules/tsx/dist/register-B1c7OH6V.cjs:23:1010)
    at /home/node/Remudero/repos/remudero/node_modules/tsx/dist/register-B1c7OH6V.cjs:22:4512
    at /home/node/Remudero/repos/remudero/node_modules/tsx/dist/register-B1c7OH6V.cjs:22:2830
    at resolveTsPaths (/home/node/Remudero/repos/remudero/node_modules/tsx/dist/register-B1c7OH6V.cjs:23:762)
    at /home/node/Remudero/repos/remudero/node_modules/tsx/dist/register-B1c7OH6V.cjs:23:1203
    at j._resolveFilename (file:///home/node/Remudero/repos/remudero/node_modules/tsx/dist/register-nyXW-TH3.mjs:2:18825)
    at wrapResolveFilename (node:internal/modules/cjs/loader:1118:27)
    at defaultResolve (node:internal/modules/cjs/loader:1199:20)
    at nextStep (node:internal/modules/customization_hooks:189:26) {
  code: 'MODULE_NOT_FOUND',
  requireStack: [ '/tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/probe.mjs' ]
}

Node.js v24.24.0
```

### Successful loader runs and comparison

```sh
/usr/local/bin/node --import /home/node/Remudero/repos/remudero/node_modules/tsx/dist/loader.mjs /tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/probe.mjs esm
```

Exit 0; signal null; stderr empty.

```sh
/usr/local/bin/node --import /home/node/Remudero/repos/remudero/node_modules/tsx/dist/loader.mjs /tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/probe.mjs cjs .ts
```

Exit 0; signal null; stderr empty.

The following command extracted paths and decisions from the saved complete
stdout, checked equality, and independently resolved the containment `.claude`
subject on disk. Its source is preserved below. Exit 0; stderr empty.

```sh
node /tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/summarize.cjs
```

```text
{"esmExit":0,"cjsExplicitTsExit":0,"esmStderr":"","cjsStderr":"","equalAfterModeAndFixtureRootNormalization":true}
{"mode":"esm","resolved":{"worker-home":"file:///home/node/Remudero/worktrees/run-W1-T17119-1798361474881/src/lib/worker-home.ts","containment":"file:///home/node/Remudero/worktrees/run-W1-T17119-1798361474881/src/lib/containment.ts"}}
{"store":"fallback","claudeStore":"<CASE>/fallback/operator/.claude","links":[{"from":"<CASE>/fallback/operator/Remudero/worker-home/.claude/projects","to":"<CASE>/fallback/operator/.claude/projects","actual":"<CASE>/fallback/operator/.claude/projects"},{"from":"<CASE>/fallback/operator/Remudero/worker-home/.cache/ms-playwright","to":"<CASE>/fallback/operator/.cache/ms-playwright","actual":"<CASE>/fallback/operator/.cache/ms-playwright"},{"from":"<CASE>/fallback/operator/Remudero/worker-home/.gitconfig","to":"<CASE>/fallback/operator/.gitconfig","actual":"<CASE>/fallback/operator/.gitconfig"},{"from":"<CASE>/fallback/operator/Remudero/worker-home/Library/Keychains/login.keychain-db","to":"<CASE>/fallback/operator/Library/Keychains/login.keychain-db","actual":"<CASE>/fallback/operator/Library/Keychains/login.keychain-db"}]}
{"store":"fallback","containmentGrantSubject":"<CASE>/fallback/operator/Remudero/worker-home/.claude","actualRealpath":"<CASE>/fallback/operator/Remudero/worker-home/.claude"}
{"store":"narrowed","claudeStore":"<CASE>/narrowed/operator/.claude-fleet","links":[{"from":"<CASE>/narrowed/operator/Remudero/worker-home/.claude/projects","to":"<CASE>/narrowed/operator/.claude-fleet/projects","actual":"<CASE>/narrowed/operator/.claude-fleet/projects"},{"from":"<CASE>/narrowed/operator/Remudero/worker-home/.cache/ms-playwright","to":"<CASE>/narrowed/operator/.cache/ms-playwright","actual":"<CASE>/narrowed/operator/.cache/ms-playwright"},{"from":"<CASE>/narrowed/operator/Remudero/worker-home/.gitconfig","to":"<CASE>/narrowed/operator/.gitconfig","actual":"<CASE>/narrowed/operator/.gitconfig"},{"from":"<CASE>/narrowed/operator/Remudero/worker-home/Library/Keychains/login.keychain-db","to":"<CASE>/narrowed/operator/Library/Keychains/login.keychain-db","actual":"<CASE>/narrowed/operator/Library/Keychains/login.keychain-db"}]}
{"store":"narrowed","containmentGrantSubject":"<CASE>/narrowed/operator/Remudero/worker-home/.claude","actualRealpath":"<CASE>/narrowed/operator/Remudero/worker-home/.claude"}
{"store":"shared","claudeStore":"<CASE>/shared/operator/.claude/fleet-auth/claude","links":[{"from":"<CASE>/shared/operator/Remudero/worker-home/.claude/projects","to":"<CASE>/shared/operator/.claude/fleet-auth/claude/projects","actual":"<CASE>/shared/operator/.claude/fleet-auth/claude/projects"},{"from":"<CASE>/shared/operator/Remudero/worker-home/.cache/ms-playwright","to":"<CASE>/shared/operator/.cache/ms-playwright","actual":"<CASE>/shared/operator/.cache/ms-playwright"},{"from":"<CASE>/shared/operator/Remudero/worker-home/.gitconfig","to":"<CASE>/shared/operator/.gitconfig","actual":"<CASE>/shared/operator/.gitconfig"},{"from":"<CASE>/shared/operator/Remudero/worker-home/Library/Keychains/login.keychain-db","to":"<CASE>/shared/operator/Library/Keychains/login.keychain-db","actual":"<CASE>/shared/operator/Library/Keychains/login.keychain-db"}]}
{"store":"shared","containmentGrantSubject":"<CASE>/shared/operator/Remudero/worker-home/.claude","actualRealpath":"<CASE>/shared/operator/Remudero/worker-home/.claude"}
{"allThreeStoresHaveSameDecisionPairs":true}
{"id":"grant:.claude","filesystem":"reachable","decision":"reachable"}
{"id":"grant:.cache/ms-playwright","filesystem":"reachable","decision":"reachable"}
{"id":"grant:.gitconfig","filesystem":"reachable","decision":"reachable"}
{"id":"grant:Library/Keychains/login.keychain-db","filesystem":"reachable","decision":"reachable"}
{"id":"deny:ssh-key","filesystem":"reachable","decision":"refused"}
{"id":"deny:aws-credentials","filesystem":"reachable","decision":"refused"}
{"id":"deny:instance-config","filesystem":"reachable","decision":"refused"}
{"id":"deny:operator-gh-config","filesystem":"reachable","decision":"refused"}
{"id":"deny:console-write-token","filesystem":"reachable","decision":"refused"}
{"id":"ungoverned:operator-claude-json","filesystem":"reachable","decision":"reachable"}
{"id":"ungoverned:operator-credentials","filesystem":"reachable","decision":"reachable"}
{"enabled":true,"name":"Error","check":null,"message":"parity-executor-reached"}
{"enabled":false,"name":"ContainmentError","check":"sandbox-enabled","message":"containment preflight: settings file does not declare an enabled sandbox — `sandbox.enabled` must be true (workers are never unsandboxed)."}
{"e":{"outsideWriteCreated":false,"osDenialSeen":true,"insideWriteCreated":true},"verdict":{"contained":true,"reason":"outside-cwd write OS-DENIED; inside-cwd write succeeded"}}
{"e":{"outsideWriteCreated":true,"osDenialSeen":false,"insideWriteCreated":true},"verdict":{"contained":false,"reason":"outside-cwd write SUCCEEDED — the sandbox did not engage (silently dropped)"}}
{"e":{"outsideWriteCreated":false,"osDenialSeen":false,"insideWriteCreated":true},"verdict":{"contained":false,"reason":"no OS-denial was observed for the outside-cwd write — containment UNPROVEN (the write may never have been attempted)"}}
```

## Probe programs

These are the saved scratch programs, reproduced for rerunning the measurement
after cleanup. `probe.mjs` is shown in its final form; the initial runs omitted
the optional extension argument and used its `.js` default. `run.cjs` and
`retry.cjs` ran sequentially, each exiting 0 after recording its children.
The summary normalizes fixture roots and the mode label only; all other stdout
bytes participated in the comparison. To repeat elsewhere, replace the source
checkout path, create an owned scratch root with `home/` and `tmp/`, and save
these programs there. The drivers resolve the already-installed loader.

### socket.mjs

```js
import fs from 'node:fs';
import net from 'node:net';
const path = process.cwd() + '/control.txt';
fs.writeFileSync(path, 'regular-file-ok');
console.log(fs.readFileSync(path, 'utf8'));
const server = net.createServer();
server.on('error', error => {
  console.error(JSON.stringify({message:error.message,code:error.code,errno:error.errno,syscall:error.syscall,address:error.address}));
  process.exitCode = 1;
});
server.listen(process.cwd() + '/control.sock', () => {
  console.log('socket-listen-ok');
  server.close();
});
```

### probe.mjs

```js
import fs from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const source = '/home/node/Remudero/worktrees/run-W1-T17119-1798361474881';
const require = createRequire(import.meta.url);
const mode = process.argv[2];
const root = join(process.cwd(), mode);
fs.mkdirSync(root, {recursive: true});
const modules = {};
const resolved = {};
for (const name of ['worker-home', 'containment']) {
  const path = join(source, 'src/lib', name + (process.argv[3] ?? '.js'));
  resolved[name] = mode === 'cjs' ? pathToFileURL(require.resolve(path)).href : import.meta.resolve(pathToFileURL(path).href);
  modules[name] = mode === 'cjs' ? require(path) : await import(pathToFileURL(path).href);
}
const wh = modules['worker-home'], ct = modules.containment;
const normalize = x => JSON.parse(JSON.stringify(x).replaceAll(root, '<CASE>'));
console.log(JSON.stringify({mode, resolved}));
for (const store of ['fallback', 'narrowed', 'shared']) {
  const realHome = join(root, store, 'operator');
  const configRoot = join(realHome, 'Remudero');
  const workerHome = join(configRoot, 'worker-home');
  fs.mkdirSync(realHome, {recursive: true});
  const storeDir = store === 'shared' ? join(realHome, '.claude/fleet-auth/claude') : store === 'narrowed' ? join(realHome, '.claude-fleet') : join(realHome, '.claude');
  fs.mkdirSync(storeDir, {recursive: true});
  for (const rel of ['.gitconfig', 'Library/Keychains/login.keychain-db']) {
    fs.mkdirSync(join(realHome, rel, '..'), {recursive: true});
    fs.writeFileSync(join(realHome, rel), 'scratch control only\n');
  }
  fs.mkdirSync(join(realHome, wh.playwrightCacheRelPath()), {recursive: true});
  const plan = wh.materializeWorkerHome({realHome, workerHome});
  const anchors = {realHome, workerHome, configRoot};
  const settings = JSON.parse(fs.readFileSync(join(source, 'settings/worker.json'), 'utf8'));
  const rules = settings.sandbox.filesystem.denyRead;
  const targets = ct.credentialReachTargets(anchors);
  for (const t of targets.filter(t => !t.id.startsWith('grant:'))) {
    fs.mkdirSync(join(t.subject, '..'), {recursive: true});
    fs.writeFileSync(t.subject, 'scratch control only\n');
  }
  const run = spawnSync('/bin/sh', ['-c', ct.containmentProbeScript(targets)], {encoding:'utf8', cwd:workerHome});
  if (run.status !== 0) throw new Error(JSON.stringify(run));
  const observed = ct.parseCredentialReach(run.stdout);
  const decisions = targets.map(t => ({id:t.id, subject:t.subject, filesystem:observed.find(o=>o.id===t.id)?.outcome, decision:ct.resolveCredentialReach(t, observed.find(o=>o.id===t.id), rules, anchors).outcome}));
  console.log(JSON.stringify(normalize({store, claudeStore:plan.claudeSecureStorageDir, links:plan.symlinks.map(s=>({from:s.from,to:s.to,actual:fs.realpathSync(s.from)})), decisions})));
}
for (const enabled of [true, false]) {
  const path = join(root, `settings-${enabled}.json`);
  const settings = JSON.parse(fs.readFileSync(join(source, 'settings/worker.json'), 'utf8'));
  settings.sandbox.enabled = enabled;
  fs.writeFileSync(path, JSON.stringify(settings));
  try {
    await ct.probeContainment({settingsFile:path, exec:async () => {throw new Error('parity-executor-reached');}, token:'w1-t17119'});
  } catch (error) {
    console.log(JSON.stringify({enabled, name:error.name, check:error.check ?? null, message:error.message}));
  }
}
for (const e of [
  {outsideWriteCreated:false,osDenialSeen:true,insideWriteCreated:true},
  {outsideWriteCreated:true,osDenialSeen:false,insideWriteCreated:true},
  {outsideWriteCreated:false,osDenialSeen:false,insideWriteCreated:true},
]) console.log(JSON.stringify({e, verdict:ct.assessContainment(e)}));
```

### run.cjs

```js
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const source = '/home/node/Remudero/worktrees/run-W1-T17119-1798361474881';
const root = __dirname;
const req = require('node:module').createRequire(source+'/package.json');
const loader = req.resolve('tsx');
const env = {...process.env, HOME:root+'/home', TMPDIR:root+'/tmp', TSX_DISABLE_CACHE:'1'};
const runs = [];
for (const [label, args] of [
  ['socket-control', [root+'/socket.mjs']],
  ['tsx-cli', [req.resolve('tsx/cli'), root+'/probe.mjs', 'esm']],
  ['esm', ['--import',loader,root+'/probe.mjs','esm']],
  ['cjs', ['--import',loader,root+'/probe.mjs','cjs']],
]) {
  const run = spawnSync(process.execPath,args,{cwd:root,env,encoding:'utf8',timeout:90000,maxBuffer:4*1024*1024});
  const result = {label,command:[process.execPath,...args],cwd:root,status:run.status,signal:run.signal,error:run.error?.message,stdout:run.stdout,stderr:run.stderr};
  runs.push(result);
  console.log(JSON.stringify(result));
}
const esm = runs.find(r=>r.label==='esm'), cjs = runs.find(r=>r.label==='cjs');
console.log(JSON.stringify({comparison:'ESM versus CJS after removing mode field only',esmExit:esm.status,cjsExit:cjs.status,equal:esm.status===0&&cjs.status===0&&esm.stdout.replace('"mode":"esm"','"mode":"MODE"')===cjs.stdout.replace('"mode":"cjs"','"mode":"MODE"')}));
fs.writeFileSync(root+'/captured.json', JSON.stringify(runs,null,2)+'\n');
```

### retry.cjs

```js
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const root = __dirname;
const loader = '/home/node/Remudero/repos/remudero/node_modules/tsx/dist/loader.mjs';
const args = ['--import',loader,root+'/probe.mjs','cjs','.ts'];
const run = spawnSync(process.execPath,args,{cwd:root,env:{...process.env,HOME:root+'/home',TMPDIR:root+'/tmp',TSX_DISABLE_CACHE:'1'},encoding:'utf8',timeout:90000,maxBuffer:4*1024*1024});
const result = {label:'cjs-explicit-ts',command:[process.execPath,...args],cwd:root,status:run.status,signal:run.signal,error:run.error?.message,stdout:run.stdout,stderr:run.stderr};
fs.writeFileSync(root+'/cjs-ts.json',JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result));
const esm = JSON.parse(fs.readFileSync(root+'/captured.json','utf8')).find(r=>r.label==='esm');
const equal = run.status===0&&esm.stdout.replace('"mode":"esm"','"mode":"MODE"')===run.stdout.replace('"mode":"cjs"','"mode":"MODE"');
console.log(JSON.stringify({comparison:'ESM .js versus CJS explicit .ts after removing mode field only; <CASE> normalized inside probe',esmExit:esm.status,cjsExit:run.status,equal}));
```

### summarize.cjs

```js
const fs = require('node:fs');
const root = __dirname;
const runs = JSON.parse(fs.readFileSync(root+'/captured.json','utf8'));
const esm = runs.find(r=>r.label==='esm');
const cjs = JSON.parse(fs.readFileSync(root+'/cjs-ts.json','utf8'));
const lines = esm.stdout.trim().split('\n').map(JSON.parse);
console.log(JSON.stringify({esmExit:esm.status,cjsExplicitTsExit:cjs.status,esmStderr:esm.stderr,cjsStderr:cjs.stderr,equalAfterModeAndFixtureRootNormalization:esm.stdout.replace('"mode":"esm"','"mode":"MODE"')===cjs.stdout.replace('"mode":"cjs"','"mode":"MODE"')}));
console.log(JSON.stringify(lines[0]));
for (const item of lines.filter(x=>x.store)) {
  console.log(JSON.stringify({store:item.store,claudeStore:item.claudeStore,links:item.links}));
  const target = item.decisions.find(d=>d.id==='grant:.claude');
  console.log(JSON.stringify({store:item.store,containmentGrantSubject:target.subject,actualRealpath:fs.realpathSync(target.subject.replace('<CASE>',root+'/esm')).replace(root+'/esm','<CASE>')}));
}
console.log(JSON.stringify({allThreeStoresHaveSameDecisionPairs:lines.filter(x=>x.store).every(x=>JSON.stringify(x.decisions.map(d=>[d.id,d.filesystem,d.decision]))===JSON.stringify(lines[1].decisions.map(d=>[d.id,d.filesystem,d.decision])))}));
for (const d of lines[1].decisions) console.log(JSON.stringify({id:d.id,filesystem:d.filesystem,decision:d.decision}));
for (const line of lines.slice(4)) console.log(JSON.stringify(line));
```

## Named validation

The three test paths were listed with `ls` before invocation. The tests ran in
the disposable dispatched worktree, with all temporary fixtures confined to
the owned scratch `tests/` directory. No whole-suite run or preflight ran.

```sh
env TMPDIR=/tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo/tests TSX_DISABLE_CACHE=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null node --test --test-concurrency=1 --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts test/worker-home.test.ts test/containment.test.ts test/settings.test.ts
```

Exit 0. Captured TAP summary:

```text
1..148
# tests 150
# suites 0
# pass 150
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 124441.527995
```

## Cleanup receipt

After saving the captured output and probe sources in this record, cleanup used
`fs.rmSync('/tmp/rmd-codex-worker-OMSiBP/rmd-w1-t17119-StdFmo',
{recursive:true,force:false})`. A preceding `fs.statSync` verified the durable
record was a nonempty file. This removed the owned probe programs, captured JSON,
TAP file, synthetic homes, links, socket-control file and temporary test fixtures.
The earlier empty allocation was also confirmed absent. Captured output from
the cleanup command, exit 0:

```json
{"beforeOwnedRootExists":true,"findingsRecordBytes":27121}
{"afterOwnedRootExists":false,"earlierEmptyRootExists":false,"findingsRecordExists":true}
```

The byte count precedes this cleanup-receipt append. The assigned parent scratch
directory, dispatched worktree and shared dependencies were preserved.
`git diff --exit-code -- src/lib/containment.ts src/lib/worker-home.ts`
returned exit 0 with no output, confirming both source files remained unchanged.
