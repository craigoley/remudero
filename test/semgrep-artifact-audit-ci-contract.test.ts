import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {parse} from 'yaml';
import {gitRepo} from '#test/helpers/git-repo.js';

const auditor=new URL('../.github/semgrep/runtime-compatibility-audit.py',import.meta.url);
const cases=new URL('../.github/semgrep/test_runtime_compatibility_audit.py',import.meta.url);
const workflow=new URL('../.github/workflows/semgrep-runtime-compatibility.yml',import.meta.url);
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const recipeFiles=[['runtime_source_recipe.py','SOURCE_RECIPE_SHA256'],['prepare-source-build.py','ASSEMBLER_SHA256'],
 ['source-build-policy.json','SOURCE_POLICY_SHA256'],['prepare-source-build-1.190.py','ASSEMBLER_1_190_SHA256'],['source-build-policy-1.190.json','SOURCE_POLICY_1_190_SHA256']] as const;

test('Semgrep policy changes require pinned audit controls before every candidate execution phase',()=>{
 const flow=parse(readFileSync(workflow,'utf8')),job=flow.jobs['runtime-compatibility'];
 const scope=job.steps.find((s:any)=>s.id==='scope');
 for(const path of ['requirements.txt','build-requirements.txt','runtime-compatibility-audit.py',
  'runtime_audit_test_fixtures.py','test_runtime_compatibility_audit.py','runtime_audit_metadata_tests.py',
  ...recipeFiles.map(([name])=>name)])assert.ok(scope.run.includes('.github/semgrep/'+path));
 assert.ok(scope.run.includes('.github/workflows/semgrep-runtime-compatibility.yml'));
 assert.ok(scope.run.includes('test-policy=true'));assert.ok(scope.run.includes('test-policy=false'));
 assert.equal(flow.on.pull_request.paths,undefined);assert.equal(flow.on.pull_request['paths-ignore'],undefined);
 const name='Test Semgrep artifact audit policy',units=job.steps.filter((s:any)=>s.name===name);
 assert.equal(units.length,1);const unit=units[0];assert.equal(unit.env.AUDIT_PHASE,'unit');
 assert.equal(unit.if,"steps.scope.outputs.test-policy == 'true'");
 assert.equal(unit['continue-on-error'],undefined);assert.equal(job.env.AUDITOR_SHA256,hash(readFileSync(auditor)));
 for(const name of ['Set up pinned Python','Create neutral private audit root'])
  assert.equal(job.steps.find((s:any)=>s.name===name).if,unit.if);
 for(const phase of ['download','original','build','built','install','verify']){
  const step=job.steps.find((s:any)=>s.env?.AUDIT_PHASE===phase);
  assert.ok(job.steps.indexOf(unit)<job.steps.indexOf(step));
  assert.equal(step.if,"steps.scope.outputs.changed == 'true'");assert.equal(step.run,unit.run);
 }
 assert.ok(unit.run.includes('"-I", "-S"'));assert.ok(unit.run.includes('git("cat-file", "blob", blob)'));
 assert.ok(unit.run.includes('hashlib.sha256(raw).hexdigest() == expected'));
 const code=readFileSync(auditor,'utf8');
 assert.ok(code.includes('production_loader = load_approved_pip_wheel(str(wheel))'));
 assert.ok(code.includes('"productionLoader": production_loader.provenance'));
 assert.ok(code.includes('print(json.dumps(summary, sort_keys=True), flush=True)'));
});

test('Semgrep Python audit has its own CodeQL language without importing candidate artifacts',()=>{
 const flow=parse(readFileSync(new URL('../.github/workflows/codeql.yml',import.meta.url),'utf8'));
 const job=flow.jobs.analyze;
 assert.deepEqual(job.strategy.matrix.include.filter((row:any)=>row.language==='python'),[{language:'python','build-mode':'none'}]);
 assert.equal(job.steps.find((step:any)=>step.name==='Initialize CodeQL').with.languages,'${{ matrix.language }}');
 assert.equal(job.steps.find((step:any)=>step.name==='Perform CodeQL Analysis').with.category,'/language:${{ matrix.language }}');
 assert.equal(job.steps.some((step:any)=>/pip|semgrep|runtime-compatibility-audit/.test(step.run??'')),false);
 assert.equal(flow.on.pull_request['paths-ignore'].some((path:string)=>path.includes('.github')||path.includes('.py')),false);
 const gate=parse(readFileSync(new URL('../.github/workflows/ci-gate.yml',import.meta.url),'utf8'));
 assert.ok(JSON.parse(gate.jobs['ci-gate'].env.ADVISORY).includes('Analyze (python)'));
 assert.equal(JSON.parse(gate.jobs['ci-gate'].env.REQUIRED).includes('Analyze (python)'),false);
});

test('Semgrep unit receipt rejects incomplete inventory source drift skips and qualification transfer',()=>{
 // Pure receipt/controller fixtures only: these claims are synthetic, NOT an
 // execution of Python 3.12.15 or of the 169 artifact-audit source controls.
 const script=String.raw`
import ast, copy, hashlib, json, pathlib, sys, tempfile, types
source=pathlib.Path(sys.argv[1]); raw=source.read_bytes()
p=types.ModuleType("receipt_contract_fixture");p.__file__=str(source)
exec(compile(raw,str(source),"exec"),p.__dict__)
tests=pathlib.Path(sys.argv[2]); tree=ast.parse(tests.read_bytes())
ids=list(next(ast.literal_eval(n.value) for n in tree.body if isinstance(n,ast.Assign) and
              any(isinstance(t,ast.Name) and t.id=="EXPECTED_TEST_IDS" for t in n.targets)))
expected=dict(p.AUDIT_TEST_SOURCES);expected[source.name]=p.digest(raw)
for name, value in p.AUDIT_TEST_SOURCES.items():
    assert p.digest(source.with_name(name).read_bytes()) == value
r={"schema":"semgrep-audit-unit-controls/v1","state":"SOURCE_MODULE_CONTROLS_PASS",
   **{k:169 for k in ("selected","executed","pass")},
   **{k:0 for k in ("fail","error","skipped","unrun","expectedFailures","unexpectedSuccesses")},
   **{k:True for k in ("complete","successful","inventoryClosed","successfulInventoryClosed","isolated","noSite","exactTargetPatchObserved")},
   **{k:False for k in ("qualified","linuxQualification","pinnedRuntimeQualified","runnerQualified")},
   "invariantErrors":[],"failures":[],"errors":[],"literalInventory":ids,
   "executedIds":list(reversed(ids)),"successfulIds":list(ids),"inventorySha256":p.AUDIT_TEST_INVENTORY,
   "sourceHashes":expected,"expectedAuditorSha256":expected[source.name],
   "pipWheelSha256":p.APPROVED_TOOLS["pip"][1],"pythonVersion":"3.12.15","platform":"linux","machine":"x86_64"}
p.verify_unit_receipt(r,expected); blocked=0
def refuse(row):
    global blocked
    try: p.verify_unit_receipt(row,expected)
    except (p.AuditBlocked,TypeError,ValueError): blocked+=1;return
    raise AssertionError("mutant unexpectedly accepted")
for key in r:
    bad=copy.deepcopy(r);del bad[key];refuse(bad)
for key in ("selected","executed","pass","fail","error","skipped","unrun","expectedFailures","unexpectedSuccesses"):
    for value in (True,False,str(r[key]),r[key]+1):
        bad=copy.deepcopy(r);bad[key]=value;refuse(bad)
for key in ("complete","successful","inventoryClosed","successfulInventoryClosed","isolated","noSite","exactTargetPatchObserved"):
    bad=copy.deepcopy(r);bad[key]=False;refuse(bad)
for key in ("qualified","linuxQualification","pinnedRuntimeQualified","runnerQualified"):
    bad=copy.deepcopy(r);bad[key]=True;refuse(bad)
for key,value in (("pythonVersion","3.12.3"),("platform","darwin"),("machine","aarch64"),
                  ("invariantErrors",["changed"]),("inventorySha256","0"*64),("pipWheelSha256","0"*64),
                  ("expectedAuditorSha256","0"*64),("sourceHashes",{})):
    bad=copy.deepcopy(r);bad[key]=value;refuse(bad)
for key in ("literalInventory","executedIds","successfulIds"):
    for value in (ids[:-1],ids+[ids[0]],ids[:-1]+["unknown.test"]):
        bad=copy.deepcopy(r);bad[key]=value;refuse(bad)
# Reuse a prior unit bootstrap only after verifying the real bytes, never by
# filename/existence. No network operation occurs in these refusal fixtures.
with tempfile.TemporaryDirectory(prefix="rmd-bootstrap-fixture-") as tmp:
    root=pathlib.Path(tmp);wheel=root/"pip-26.2.1-py3-none-any.whl";wheel.write_bytes(b"unapproved")
    try:p._bootstrap_pip(root)
    except p.AuditBlocked as error:assert error.code=="TOOL_HASH"
    else:raise AssertionError("unapproved cached pip accepted")
    wheel.unlink();wheel.symlink_to(root/"missing")
    try:p._bootstrap_pip(root)
    except (p.AuditBlocked,FileNotFoundError):pass
    else:raise AssertionError("dangling pip symlink accepted")
print(json.dumps({"positive":1,"refusedMutants":blocked,"inventory":len(ids)}))
`;
 const run=spawnSync('python3',['-I','-S','-',auditor.pathname,cases.pathname],
  {input:script,encoding:'utf8',timeout:10000,maxBuffer:1<<20});
 assert.equal(run.error,undefined);assert.equal(run.signal,null);assert.equal(run.status,0,run.stderr);
 const result=JSON.parse(run.stdout);assert.equal(result.positive,1);assert.equal(result.inventory,169);
 assert.ok(result.refusedMutants>=90);
});

test('Semgrep source recipe stages only exact committed first-party bytes within the existing bound',()=>{
 const flow=parse(readFileSync(workflow,'utf8')),job=flow.jobs['runtime-compatibility'];
 const unit=job.steps.find((step:any)=>step.env?.AUDIT_PHASE==='unit');
 for(const [name,key] of recipeFiles){
  const raw=readFileSync(new URL('../.github/semgrep/'+name,import.meta.url));
  assert.ok(raw.length>0&&raw.length<=65536);assert.equal(job.env[key],hash(raw));
  assert.ok(unit.run.includes('"'+name+'"'));
 }
 assert.ok(readFileSync(cases).length<=65536,'move unchanged controls, never raise the staging ceiling');
 assert.ok(unit.run.includes('assert 0 < size <= 65536'));
 assert.ok(unit.run.includes('rb"100644 blob'));
 const verified=unit.run.indexOf('hashlib.sha256(raw).hexdigest() == expected'),exec=unit.run.indexOf('os.execv');
 assert.ok(verified>=0&&exec>verified);
 assert.ok(unit.run.includes('(stage / name).open("xb")'));
});

test('Semgrep source assembly stays in the isolated parent and cannot activate Scan or bypass original audits',()=>{
 const source=readFileSync(new URL('../.github/semgrep/runtime_source_recipe.py',import.meta.url),'utf8');
 const code=readFileSync(auditor,'utf8');
 assert.ok(source.includes('assembler.prepare(inputs / SOURCE_ARCHIVE[0], inputs / DONOR_ARCHIVE[0], assembled)'));
 assert.ok(source.includes('need(sys.flags.isolated and sys.flags.no_site'));
 const bound=source.indexOf('validate_assembly_receipt(receipt)\n    wheel =');
 const publish=source.indexOf('once(root / "artifacts" / SOURCE_WHEEL, wheel)');
 assert.ok(bound>=0&&publish>bound);
 const verified=source.indexOf('verify_code_bytes(raw, policy)'),exec=source.indexOf('exec(compile(raw,');
 assert.ok(verified>=0&&exec>verified);
 assert.ok(source.includes('validate_source_wheel(wheel)'));
 assert.ok(source.includes('"schema": "rmd-semgrep-source-assembly/v1"'));
 assert.ok(source.includes('raw_release("semgrep", UPSTREAM_VERSION, filename, sha256, inputs / filename)'));
 assert.ok(source.includes('excluded.add("semgrep")'));
 assert.ok(code.includes('recipe.prepare_source_artifact(root, _raw_release, _once, _json_once)'));
 assert.ok(code.includes('result = audit_locked_artifacts(build, runtime, artifacts, api)'));
 assert.ok(code.includes('_require_original_audit(root, inventory)'));
 assert.ok(code.includes('_metadata_signature(built, api) == _metadata_signature(original, api)'));
 assert.ok(code.includes('recipe["cliVersion"]'));
 const installed=withAuditor(`
seen = []
for version in ("1.181.0+remudero.1", "1.190.0+remudero.1"):
    p._source_recipe(version).verify_source_runtime(pathlib.Path("/unused"), lambda root, argv: seen.append(argv[-1]))
print(json.dumps(seen))`);
 for(const [index,cli,engine] of [[0,'1.181.0','0f6e09374a'],[1,'1.190.0','c8296e84e1']] as const){
  assert.ok(installed[index].includes(`m.version('semgrep')=='${cli}+remudero.1' and semgrep.__VERSION__=='${cli}'`));
  assert.ok(installed[index].includes(`semgrep-core version: ${cli} (${engine})`));
  assert.equal(installed[index].includes("m.version('wcmatch')=='13.0.2'"),index===1);
 }
 assert.ok(!source.includes('subprocess.run([sys.executable'));
 assert.ok(!source.includes('os.environ')&&!source.includes('sys.path'));
 assert.ok(source.includes('previous = os.umask(0o077)'));
 assert.ok(source.includes('finally:\n        os.umask(previous)'));
 assert.ok(source.includes('target.mkdir(mode=0o700)'));
 assert.ok(!source.includes('os.chmod('));
 assert.ok(code.includes('create_private_venv(root, "build-env", _run)'));
 assert.ok(code.includes('create_private_venv(root, "runtime-env", _run)'));
 const controls=readFileSync(new URL('../.github/semgrep/runtime_audit_metadata_tests.py',import.meta.url),'utf8');
 assert.ok(controls.includes('def test_source_recipe_27_real_stdlib_creation(self):'));
 assert.ok(controls.includes('r.create_private_venv(root, "runtime-env", self.p._run)'));
 assert.ok(controls.includes('H.assert_frozen_inputs(self.c)'));
});

for(const name of ['test_prepare_source_build.py','test_runtime_compatibility_audit.py']){
 test(`W1-T18225 criterion 1: ${name} imports only modules it uses`,()=>{
  const text=readFileSync(new URL('../.github/semgrep/'+name,import.meta.url),'utf8');
  const modules=[...text.matchAll(/^import (\w+)$/gm)].map((match)=>match[1]!);
  assert.ok(modules.length>5,'the import lines were read');
  const body=text.replace(/^(?:import|from) .*$/gm,'');
  assert.deepEqual(modules.filter((module)=>!new RegExp(`\\b${module}\\b`).test(body)),[]);
 });
}

test('W1-T19449 criterion 1: the Semgrep audit has git name the bytes it received and refuses altered ones',()=>{
 const script=String.raw`
import json, pathlib, subprocess, sys, tempfile, types
source=pathlib.Path(sys.argv[1]); work=pathlib.Path(sys.argv[2]); head=sys.argv[3]; raw=source.read_bytes()
p=types.ModuleType("blob_identity_fixture");p.__file__=str(source)
exec(compile(raw,str(source),"exec"),p.__dict__)
assert b"hashlib.sha1" not in raw
real=subprocess.run; names=("build-requirements.txt","requirements.txt")
def altered(argv,**options):
    done=real(argv,**options)
    if "cat-file" in argv and "blob" in argv: done.stdout=done.stdout[:-1]+bytes([done.stdout[-1]^1])
    return done
class Stop(Exception): pass
def stop(root): raise Stop()
p._bootstrap_pip=stop
seen=[]
with tempfile.TemporaryDirectory(prefix="rmd-blob-identity-") as tmp:
    base=pathlib.Path(tmp); folder=work/".github"/"semgrep"
    for label,run in (("intact",real),("altered",altered)):
        root=base/label; root.mkdir(); p.subprocess=types.SimpleNamespace(run=run)
        path=".github/semgrep/requirements.txt"
        try: seen.append(p._committed_blob(root,work,head,path,262144)==(folder/"requirements.txt").read_bytes())
        except p.AuditBlocked as error: seen.append(error.code)
        try: p.phase_download(root,work,head)
        except Stop: seen.append(all((root/n).read_bytes()==(folder/n).read_bytes() for n in names))
        except p.AuditBlocked as error: seen.append(error.code)
print(json.dumps(seen))
`;
 const repo=gitRepo({kind:'blob-identity'}),folder='.github/semgrep/';
 mkdirSync(join(repo.dir,folder),{recursive:true});
 for(const name of ['build-requirements.txt','requirements.txt'])copyFileSync(new URL('../'+folder+name,import.meta.url),join(repo.dir,folder,name));
 repo.git('add','.');repo.git('commit','--quiet','-m','fixture');
 const run=spawnSync('python3',['-I','-S','-',auditor.pathname,repo.dir,repo.git('rev-parse','HEAD').trim()],{input:script,encoding:'utf8',timeout:20000,maxBuffer:1<<20});
 assert.equal(run.error,undefined);assert.equal(run.status,0,run.stderr);
 assert.deepEqual(JSON.parse(run.stdout),[true,true,'SOURCE_GIT_BYTES','LOCK_GIT_BYTES']);
});

/** Runs the committed auditor, never a candidate: `body` sees it as `p` and prints one JSON value. */
const withAuditor=(body:string)=>{
 const script='import hashlib, io, json, pathlib, sys, types, zipfile\nfrom unittest.mock import patch\n'
  +'source = pathlib.Path(sys.argv[1])\np = types.ModuleType("auditor")\np.__file__ = str(source)\n'
  +'exec(compile(source.read_bytes(), str(source), "exec", dont_inherit=True), p.__dict__)\n'+body;
 const run=spawnSync('python3',['-I','-S','-B','-',auditor.pathname],{input:script,encoding:'utf8',timeout:10000});
 assert.equal(run.status,0,run.stderr);return JSON.parse(run.stdout);
};

test('W1-T19573 criterion 1: the checker takes the reviewed Semgrep 1.181 and 1.190 runtimes and refuses any other',()=>{
 const pin=(version:string,sha256:string)=>[version,sha256];
 const mcp=pin('1.30.0','666edb5009503e1047c9d60346a756f94b261f05cc2625f23d41c728ffc484d0');
 const wcmatch=pin('13.0.2','e1ec0c2dd63ac766fdc8cedcc20786cb76593bdb7f6051665e756a07ef6d5cf9');
 const old=pin('1.181.0+remudero.1','95b93c166f3ebaad3b407bfd4bf573499e1560b46c6500980e8d9acfc96fae52');
 const next=pin('1.190.0+remudero.1','6924ae41bb102e7e5499b0a826f28e9809ed14536c69490b0cd32ac05732b4ea');
 const cases=[{semgrep:old,mcp},{semgrep:next,mcp,wcmatch},
  {semgrep:next,mcp},{semgrep:[next[0],old[1]],mcp,wcmatch},{semgrep:[old[0],next[1]],mcp},
  {semgrep:['1.190.0',next[1]],mcp,wcmatch},{semgrep:['1.191.0+remudero.1',next[1]],mcp,wcmatch},{mcp}];
 const seen=withAuditor(`
out = []
for pins in json.loads(${JSON.stringify(JSON.stringify(cases))}):
    try:
        out.append(p._runtime_recipe({name: tuple(pin) for name, pin in pins.items()})["cliVersion"])
    except p.AuditBlocked as error:
        out.append(error.code)
print(json.dumps(out))`);
 assert.deepEqual(seen,['1.181.0','1.190.0','SOURCE_RECIPE_WCMATCH','SOURCE_RECIPE_PIN','SOURCE_RECIPE_PIN',
  'RUNTIME_RECIPE','RUNTIME_RECIPE','RUNTIME_RECIPE']);
});

test('W1-T19573 criterion 2: only the engine file of the approved 1.190 wheel may pass the 256 MiB file limit',()=>{
 const seen=withAuditor(`
api = types.SimpleNamespace(parse_wheel_filename=lambda name: ("semgrep", "1.0", (), {"any"}), sys_tags=lambda: ["any"])
def code(path, approved, size):
    sink = io.BytesIO()
    with zipfile.ZipFile(sink, "w", zipfile.ZIP_DEFLATED) as wheel:
        wheel.writestr(path, b"\\0" * size)
    raw = sink.getvalue()
    recipe = p._source_recipe()
    recipe.SOURCE_WHEEL_SHA256 = hashlib.sha256(raw).hexdigest() if approved else recipe.SOURCE_WHEEL_SHA256
    small = {"MAX_ARCHIVE": p.MAX_ARCHIVE >> 14, "MAX_ENGINE": p.MAX_ENGINE >> 14, "_source_recipe": lambda: recipe}
    try:
        with patch.multiple(p, **small):
            p.scan_wheel("semgrep-1.0-py3-none-any.whl", raw, api)
    except p.AuditBlocked as error:
        return error.code
engine, over = "semgrep/bin/semgrep-core", (256 << 6) + 1
print(json.dumps([p.MAX_ARCHIVE >> 20, p.MAX_ENGINE >> 20, p._source_recipe().SOURCE_VERSION, code(engine, True, over),
                  code(engine, True, (288 << 6) + 1), code(engine, False, over), code("semgrep/bin/other", True, over)]))`);
 // DIST_INFO_IDENTITY is the next check after the size limit: this fixture has no dist-info on purpose.
 assert.deepEqual(seen,[256,288,'1.190.0+remudero.1','DIST_INFO_IDENTITY','EXPANSION_BOUND','EXPANSION_BOUND','EXPANSION_BOUND']);
});
