import test from 'node:test';
import assert from 'node:assert/strict';
import {activate, idle, prepare} from '../scripts/git-reconcile-release.mjs';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

test('release uses verified package and only three overlays', t => {
  const dir=mkdtempSync(join(tmpdir(),'git-release-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'lib'));
  const files={};
  for (const name of ['lib/dispatcher.mjs','lib/queue.mjs','lib/worker-git.mjs','web.mjs']) {
    writeFileSync(join(dir,name),name);
    files[name]=createHash('sha256').update(name).digest('hex');
  }
  const next=prepare(dir,join(dir,'new'),files,name=>'updated '+name);
  assert.equal(next['web.mjs'],files['web.mjs']);
  writeFileSync(join(dir,'lib/queue.mjs'),'unexpected');
  assert.throws(()=>prepare(dir,join(dir,'bad'),files,()=>''), /queue/);
});
for (const outcome of ['confirmed','failed','busy','unpaused','duplicate','changed']) {
  test('dispatcher-only release with active web chat '+outcome, async ()=>{
    const data={paused:true,runs:{},plans:{},queue:['x'],blocks:{}};
    const log=[];
    if(outcome==='busy')data.runs.x={finishedAt:null};
    if(outcome==='unpaused')data.paused=false;
    const io={state:()=>data,backup(){if(outcome==='duplicate')throw Error('backup exists')},
      enable(){log.push('enable')},disable(){log.push('disable')},
      async restart(next){
        if(next && outcome==='failed')throw Error('failed');
        if(outcome==='changed')data.queue=next?[]:['x'];
      },record:s=>log.push(s)};
    if(outcome==='confirmed')await activate(io);
    else await assert.rejects(activate(io));
    assert.deepEqual(log,outcome==='confirmed'?['enable','confirmed']:
      ['failed','changed'].includes(outcome)?['enable','disable','rolled-back']:[]);
    assert.throws(()=>idle({...data,blocks:{x:'pending'}}));
  });
}
test('a concurrent resume prohibits a second restart', async () => {
  const snapshot = { paused:true, runs:{}, blocks:{} };
  const events=[];
  await assert.rejects(activate({
    state:()=>snapshot, backup(){},enable(){},disable(){events.push('disable')},
    async restart(next){events.push(next);snapshot.paused=false;snapshot.runs.x={finishedAt:null}},
  }));
  assert.deepEqual(events,[true,'disable']);
});
