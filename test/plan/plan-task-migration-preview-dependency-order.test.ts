import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";

const record = (id: string, priority = 1, deps: string[] = []) => { const text = `- id: ${id}\n  title: migration fixture\n  repo: remudero\n  type: implement\n  priority: ${priority}\n  depends_on: ${JSON.stringify(deps)}\n  verify: auto\n  risk: low\n  status: queued\n  attempts: 0\n  acceptance:\n    - claim: the fixture holds\n      proof: \"grep: fixture in test/fixture.test.ts\"\n`; assert.equal(parseTasksFromYaml(text,"fixture")[0]!.id,id); return text; };
function fixture(t: TestContext, records: Record<string, string> = {"W1-T1.yaml": record("W1-T1")}, opsText = "[]\n") {
  const root = ownedFixtureDir(t, "migration-preview").dir;
  const seed = {"plan/tasks.yaml": "[]\n", ...Object.fromEntries(Object.entries(records).map(([p,s]) => ["plan/tasks.d/"+p,s]))};
  const pub = originWithClone(join(root,"public"), {scope:t,seed});
  // W1-T13680: a movable task holds its public reservation; seed one per fixture record.
  for (const text of Object.values(records)) for (const m of text.matchAll(/^- id: (\S+)/gm)) pub.origin.git("update-ref",`refs/rmd-id/${m[1]}`,"main");
  const ops = originWithClone(join(root,"ops"), {scope:t,seed:{"plan/tasks.yaml":opsText}});
  const pubCommit=pub.clone.git("rev-parse","HEAD"), opsCommit=ops.clone.git("rev-parse","HEAD");
  const closed = {number:1,state:"MERGED",body:"Remudero-Task: W1-T999",headRefName:"run-W1-T999-1",mergeCommit:{oid:pubCommit},repository:{databaseId:42,nameWithOwner:"fixture/remudero"}};
  const page=(nodes: unknown[])=>({totalCount:nodes.length,pageInfo:{hasNextPage:false,endCursor:null},nodes});
  const publicAnswer={databaseId:42,nameWithOwner:"fixture/remudero",defaultBranchRef:{name:"main",target:{oid:pubCommit}},open:page([]),merged:page([closed])};
  const opsAnswer={databaseId:43,nameWithOwner:"fixture/ops",defaultBranchRef:{name:"main",target:{oid:opsCommit}}};
  const credit={byTrailer:[] as unknown[],byBranch:[] as unknown[],control:publicAnswer.merged.nodes as unknown[]};
  const search=(nodes:unknown[])=>({issueCount:nodes.length,pageInfo:{hasNextPage:false},nodes});
  const response=join(root,"answer.json");
  const save=()=>writeFileSync(response,JSON.stringify({data:{public:publicAnswer,ops:opsAnswer,byTrailer:search(credit.byTrailer),byBranch:search(credit.byBranch),control:search(credit.control),refusedMoves:search([])}})); save();
  const shim=ghShim([{when:"api graphql",stdoutFile:response},{when:"",exit:97,stderr:"forbidden GitHub effect"}]);
  t.after(()=>rmSync(shim.dir,{recursive:true,force:true}));
  const home=join(root,"home");mkdirSync(home);
  let invocation=0;
  const run=(extra:string[]=[],spawn:typeof spawnSync=spawnSync)=>{
    const cache=join(home,`github-fixture-${++invocation}`);mkdirSync(cache);
    save();
    const child=spawn(process.execPath,["--import",import.meta.resolve("tsx"),join(REPO_ROOT,"src/run-task.ts"),"migration-preview","--public-root",pub.clone.dir,"--public-commit",pubCommit,"--public-repo","fixture/remudero","--ops-root",ops.clone.dir,"--ops-commit",opsCommit,"--ops-repo","fixture/ops",...extra],{
      cwd:pub.clone.dir,encoding:"utf8",timeout:300_000,env:{PATH:`${shim.dir}:${process.env.PATH}`,HOME:home,RMD_GH_CACHE_HOME:cache,TMPDIR:tmpdir(),NODE_TEST_CONTEXT:process.env.NODE_TEST_CONTEXT,LANG:"C",GIT_ALLOW_PROTOCOL:"file",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_SYSTEM:"/dev/null",RMD_SELF_SYNC_DONE:"1",GIT_CONFIG_COUNT:"2",GIT_CONFIG_KEY_0:`url.${pub.origin.dir}.insteadOf`,GIT_CONFIG_VALUE_0:"https://github.com/fixture/remudero.git",GIT_CONFIG_KEY_1:`url.${ops.origin.dir}.insteadOf`,GIT_CONFIG_VALUE_1:"https://github.com/fixture/ops.git",
      ...(process.env.NODE_OPTIONS?{NODE_OPTIONS:process.env.NODE_OPTIONS}:{}),...(process.env.NODE_V8_COVERAGE?{NODE_V8_COVERAGE:process.env.NODE_V8_COVERAGE}:{})}});
    assert.equal(child.error,undefined);
    let answer: any;try{answer=JSON.parse(child.stdout.trim());}catch{assert.fail(`actual CLI did not return a preview: ${child.status} ${child.stdout} ${child.stderr}`);}
    return {status:child.status,answer,stderr:child.stderr};
  };
  return {credit,pub,ops,pubCommit,opsCommit,run,publicAnswer,opsAnswer,shim,page,closed,records,root};
}

test("migration preview uses actual dispatch order and refuses remaining public dependants and merged records", t => {
  const f=fixture(t,{"W1-T1.yaml":record("W1-T1",9),"W1-T2.yaml":record("W1-T2",8),"W1-T3.yaml":record("W1-T3",7,["W1-T1"]),"W1-T4.yaml":record("W1-T4",6)});
  f.publicAnswer.merged.nodes.push({...f.closed,number:2,headRefName:"run-W1-T2-123",body:""}); f.publicAnswer.merged.totalCount++;
  // W1-T14825: W1-T1, named by W1-T3, now leads its group instead of being refused as public_dependants; W1-T3 follows it.
  const r=f.run(); assert.equal(r.status,0); assert.equal(r.answer.outcome,"candidate"); assert.equal(r.answer.candidate.id,"W1-T1");
  assert.deepEqual(r.answer.batch.map((m:any)=>m.id),["W1-T1","W1-T3","W1-T4"]);
  assert.ok(!r.answer.refused.some((x:any)=>x.id==="W1-T1"));
  assert.ok(r.answer.refused.some((x:any)=>x.id==="W1-T2"&&x.reason==="merged"));
});

test("W1-T16485 pins the cause of the intermittent failure", t => {
  // CI run 47144119046, shard 1: the preview child was killed at its 30 s limit (spawnSync ETIMEDOUT,
  // 30,823 ms), before it printed any order. Replay a child that needs that long without waiting for it.
  const recordedSlowRunMs=30_824;
  const limits:number[]=[];
  const slowSpawn=((command:string,args:string[],options:{timeout:number})=>{
    limits.push(options.timeout);
    if(options.timeout<=recordedSlowRunMs)return {status:null,stdout:"",stderr:"",error:Object.assign(new Error(`spawnSync ${command} ETIMEDOUT`),{code:"ETIMEDOUT"})};
    return spawnSync(command,args,options);
  }) as unknown as typeof spawnSync;
  const r=fixture(t).run([],slowSpawn);
  assert.equal(limits.length,1);
  assert.equal(r.status,0);
  assert.equal(r.answer.candidate.id,"W1-T1");
});

test("W1-T17622 pins the cause of the intermittent failure", t => {
  // Three PRs failed this test at the 120 s child limit that W1-T16485 raised from 30 s. The first test
  // alone takes about 55 s locally, and the 24-shard coverage lane adds CI contention, so a child can
  // need more than 120 s. Replay a child that needs that long: it must fail at the old limit and pass at the new one.
  const failedLimitMs=120_000;
  const limits:number[]=[];
  const slowSpawn=((command:string,args:string[],options:{timeout:number})=>{
    limits.push(options.timeout);
    if(options.timeout<=failedLimitMs)return {status:null,stdout:"",stderr:"",error:Object.assign(new Error(`spawnSync ${command} ETIMEDOUT`),{code:"ETIMEDOUT"})};
    return spawnSync(command,args,options);
  }) as unknown as typeof spawnSync;
  const r=fixture(t).run([],slowSpawn);
  assert.equal(limits.length,1);
  assert.ok(limits[0]!>failedLimitMs);
  assert.equal(r.status,0);
  assert.equal(r.answer.candidate.id,"W1-T1");
});
