#!/bin/bash
# Install the account's standalone provisioner; enable only future materializations.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
NODE="${RMD_SEED_NODE:-$(command -v node)}"
MODE="${1:---install}"
case "$MODE" in --check|--install) ;; *) echo 'usage: install-dependency-seeds.sh [--check|--install]' >&2; exit 2 ;; esac
TOOL_VERSION=$("$NODE" - "$HERE" "$HOME" "$NODE" "$MODE" <<'JS'
const fs=require('node:fs'), crypto=require('node:crypto'), path=require('node:path');
const [repo,home,node,mode]=process.argv.slice(2);
const files=['src/lib/dependency-seeds.ts','src/lib/clock.ts','scripts/dependency-seeds.mjs','deploy/dependency-seed-guard.sh'];
const payload=files.map(file=>({file:file.replace(/^deploy\//,''),data:fs.readFileSync(path.join(repo,file)),mode:file.endsWith('.sh')||file.endsWith('.mjs')?0o755:0o644}));
const hash=crypto.createHash('sha256');
for(const {data} of payload) hash.update(data).update('\0');
const version=hash.digest('hex');
const tool=path.join(home,'.local/share/remudero/dependency-seed-tools',version);
const dest=path.join(home,'.local/bin/remudero-dependencies');
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const wrapper='#!/bin/sh\n# dependency-seed-tool: '+version+'\nPATH='+quote(path.dirname(node))+':"$PATH"\nexport PATH\nexec '+quote(node)+' '+quote(path.join(tool,'scripts/dependency-seeds.mjs'))+' "$@"\n';
function matches(file,data,mode){
  try { const stat=fs.lstatSync(file); return stat.isFile()&&(stat.mode&0o777)===mode&&fs.readFileSync(file).equals(Buffer.from(data)); }
  catch(error){ if(error.code==='ENOENT')return false; throw error; }
}
let installed='missing',wrapperExists=false;
try {
  const text=fs.readFileSync(dest,'utf8'); wrapperExists=true;
  installed=text.match(/^# dependency-seed-tool: ([a-f0-9]{64})$/m)?.[1]??text.match(/dependency-seed-tools\/([a-f0-9]{64})\//)?.[1]??'unknown';
} catch(error){ if(error.code!=='ENOENT')throw error; }
const complete=payload.every(p=>matches(path.join(tool,p.file),p.data,p.mode));
const status=!wrapperExists?'MISSING':installed!==version||!complete||!matches(dest,wrapper,0o755)?'DRIFTED':'ok';
if(mode==='--check'){
  console.log(status+' '+version+' '+installed);
}else{
  const atomic=(file,data,mode)=>{
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const stage=file+'.install-'+crypto.randomUUID();
    try { fs.writeFileSync(stage,data,{mode,flag:'wx'}); fs.chmodSync(stage,mode); fs.renameSync(stage,file); }
    finally { fs.rmSync(stage,{force:true}); }
  };
  if(!fs.existsSync(tool)){
    fs.mkdirSync(path.dirname(tool),{recursive:true});
    const stage=fs.mkdtempSync(path.join(path.dirname(tool),'.install-'));
    try {
      for(const p of payload){const file=path.join(stage,p.file);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,p.data,{mode:p.mode});fs.chmodSync(file,p.mode);}
      fs.renameSync(stage,tool);
    }finally{fs.rmSync(stage,{recursive:true,force:true});}
  }else if(!complete){
    // An installed version is immutable. A changed or partial one is refused, and the working wrapper stays.
    throw new Error('incomplete dependency tool version: '+tool);
  }
  if(!matches(dest,wrapper,0o755)) atomic(dest,wrapper,0o755);
  console.log(version);
}
JS
)
if [ "$MODE" = --check ]; then printf '%s\n' "$TOOL_VERSION"; exit 0; fi
TOOL="$HOME/.local/share/remudero/dependency-seed-tools/$TOOL_VERSION"
if [ ! -e "$HOME/.config/remudero/dependency-seeds.json" ]; then
  if [ -n "${RMD_DEPENDENCY_SEED_ROOT:-}" ]; then "$NODE" "$TOOL/scripts/dependency-seeds.mjs" enable --root "$RMD_DEPENDENCY_SEED_ROOT"
  else "$NODE" "$TOOL/scripts/dependency-seeds.mjs" enable; fi
fi
echo "installed account dependency seeds: $HOME/.local/bin/remudero-dependencies"
