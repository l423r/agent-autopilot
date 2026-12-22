import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import * as C from './scripts/system-curator-release.mjs';
import * as S from './scripts/unified-shell-release.mjs';
import {authorize} from './scripts/git-isolation-release.mjs';
const read=f=>readFileSync(f,'utf8'), sha=b=>createHash('sha256').update(b).digest('hex');
const staging=mkdtempSync(tmpdir()+'/audit-'), old=C.previousFixture(staging), dir=staging+'/candidate';
const c=C.build(dir,old,old.hashes),{manifest:s,page}=S.build();
for (const name in c.versions) C.verify(dir,c,name);
assert.equal(c.version,C.version());
assert.equal(s.curator,c.version);
assert.equal(s.previous,c.inputs['web/index.html']);
assert.equal(sha(page),s.next);
console.log(JSON.stringify({curator:c,shell:s},null,2));
const result=read('docs/release-compatibility-result.md');
let missing=[];
for(const [kind,m] of [['System-Curator',c],['Unified-Shell',s]]){
  for(const [name,hash] of Object.entries(m.inputs)){
    const ref=m===c && name==='web/index.html'?'41eb055':process.argv.includes('--index')?'':'HEAD';
    assert.equal(sha(execFileSync('git',['show',ref+':'+name])),hash,name);
    if(ref!=='41eb055')assert.equal(sha(readFileSync(name)),hash,name);
    if(name!=='web/index.html' && s.inputs[name] && c.inputs[name])assert.equal(s.inputs[name],c.inputs[name]);
  }
  console.log(kind,'inputs match',Object.keys(m.inputs).length);
  const plan='docs/plans/2026-12-21-'+kind.toLowerCase()+'.md';
  const proof=read(plan.replace('.md','.progress.md')), label=kind+'-Verified';
  const matches=proof.split('\n').filter(l=>l===label+': review full rehearse '+m.version).length;
  console.log(kind,m.version,'proof lines',matches,'in result',result.includes(m.version));
  if(matches!==1||!result.includes(m.version))missing.push(kind);
  if(matches===1){
    const repo=process.cwd(), head=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
    const state={runs:{test:{projectDir:repo,planPath:plan,taskId:'Task 8',revision:head,runId:'test',reports:{pushRequired:true}}},blocks:{}};
    const check=v=>(m===c?authorize:S.authorize)(state,repo,head,read(plan),proof,v,{plan,proof:label});
    assert.equal(check(m.version),'test');
    assert.throws(()=>check('0'.repeat(64)),/missing-review/);
    console.log(kind,'authorize accepts matching proof and rejects unknown version in fixture');
  }
}
rmSync(staging,{recursive:true});
assert.deepEqual(missing,[],'missing current release evidence');
for(const hash of [s.next,s.previous,c.versions.next,s.inputs['web/index.html'],s.inputs['web/server-metrics.mjs']])assert.ok(result.includes(hash),hash);
