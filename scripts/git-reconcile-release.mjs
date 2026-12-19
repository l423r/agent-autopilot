// Operator-only rollout. Keep the web service and its live chat running.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

const checkout = dirname(dirname(fileURLToPath(import.meta.url)));
const original = '/var/lib/agent-autopilot-parallel-policy-recovery/1a5faa4d-cd60-4f90-a966-3baa928916f5/current';
const drop = '/etc/systemd/system/agent-autopilot.service.d/95-git-reconcile.conf';
const root = '/var/lib/agent-autopilot-git-reconcile';
const sha = data => createHash('sha256').update(data).digest('hex');
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const changes = ['lib/worker-git.mjs','lib/queue.mjs','lib/dispatcher.mjs'];

export function prepare(base, dest, files, patch) {
  assert(!existsSync(dest));
  const manifest = {};
  for (const [name, hash] of Object.entries(files)) {
    assert(!name.startsWith('/') && !name.split('/').includes('..'));
    const bytes = readFileSync(join(base, name));
    assert.equal(sha(bytes), hash, name);
    const data = changes.includes(name) ? patch(name) : bytes;
    const target = join(dest, name);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, data, { flag: 'wx' });
    manifest[name] = sha(data);
  }
  for (const name of changes) assert(manifest[name] && files[name] !== manifest[name]);
  return manifest;
}

export function idle(state) {
  assert.equal(state.paused, true);
  assert(!Object.values(state.runs).some(r => !r.finishedAt));
  assert.deepEqual(state.blocks, {});
  return JSON.stringify([state.queue, state.primaryPlanId, state.plans, state.blocks]);
}

export async function activate(io) {
  const snapshot = idle(io.state());
  io.backup();
  assert.equal(idle(io.state()), snapshot);
  io.enable();
  try {
    idle(io.state());
    await io.restart(true);
    assert.equal(idle(io.state()), snapshot);
    io.record('confirmed');
  } catch (error) {
    io.disable();
    idle(io.state());
    await io.restart(false);
    assert.equal(idle(io.state()), snapshot);
    io.record('rolled-back');
    throw error;
  }
}

async function live(mode, version) {
  assert.equal(checkout, '/root/agent-autopilot');
  assert.match(version, /^[0-9a-f]{40}$/);
  const dir = join(root, version), dest = join(dir, 'package');
  const stateDir = json(join(checkout, 'config.json')).stateDir;
  const stateFile = join(stateDir, 'workers/state.json');
  const state = () => json(stateFile);
  const ctl = (...args) => execFileSync('systemctl', args, {encoding:'utf8',timeout:45000}).trim();
  const pid = unit => ctl('show', '-p', 'MainPID', '--value', unit);
  const unit = 'agent-autopilot.service', web = 'agent-autopilot-web.service';
  const cmd = () => read('/proc/' + pid(unit) + '/cmdline').split('\0');
  const before = pid(web);
  const spec = '[Service]\nExecStart=\nExecStart=/usr/bin/node ' + dest + '/autopilot.mjs run\n';
  const receipt = join(dir, 'receipt.json');
  const files = json(join(checkout,'docs/plans/2026-12-19-parallel-policy-recovery.sha256.json')).current;
  const patch = name => execFileSync('git', ['show',version+':'+name], {cwd:checkout});
  const verify = (folder, expected) => {
    for (const [name, hash] of Object.entries(expected)) assert.equal(sha(readFileSync(join(folder,name))),hash,name);
  };
  if (mode === 'prepare') {
    assert(!existsSync(dir));
    const manifest = prepare(original, dest, files, patch);
    writeFileSync(join(dir,'manifest.json'), JSON.stringify(manifest,null,2));
    return;
  }
  const manifest = {...files};
  for (const name of changes) manifest[name] = sha(patch(name));
  assert.deepEqual(json(join(dir,'manifest.json')),manifest);
  verify(original, files);
  idle(state());
  const io = {
    state, backup:()=>copyFileSync(stateFile, join(dir,'before.json'), 1),
    enable() {
      writeFileSync(drop+'.new', spec, {flag:'wx',mode:0o600});
      renameSync(drop+'.new',drop);
    },
    disable() { assert.equal(read(drop),spec); unlinkSync(drop); },
    async restart(next) {
      ctl('daemon-reload');
      idle(state());
      ctl('restart',unit);
      for (let i=0;i<30;i++) {
        await sleep(500);
        const running = pid(unit);
        if (running==='0' || !existsSync(join(stateDir,'daemon.lock')) ||
            read(join(stateDir,'daemon.lock')).split(' ')[0] !== running) continue;
        assert(cmd().includes(join(next ? dest : original,'autopilot.mjs')));
        assert.equal(ctl('is-active',unit),'active');
        assert.equal(ctl('is-active',web),'active');
        assert.equal(pid(web),before);
        verify(next ? dest : original,next ? manifest : files);
        return;
      }
      throw Error('daemon lock timeout');
    },
    record(status) {
      const file = existsSync(receipt) ? join(dir,'rollback.json') : receipt;
      writeFileSync(file,JSON.stringify({status,version,at:new Date().toISOString(),pid:pid(unit),
        web:before,manifest:sha(JSON.stringify(manifest)),loaded:cmd()[1]},null,2),{flag:'wx'});
    },
  };
  if (mode === 'rollback') {
    assert(cmd().includes(join(dest,'autopilot.mjs')));
    io.disable();
    idle(io.state());
    await io.restart(false);
    io.record('rolled-back');
    return;
  }
  assert.equal(mode,'apply');
  assert(!existsSync(drop) && !existsSync(receipt) && cmd().includes(join(original,'autopilot.mjs')));
  verify(dest,manifest);
  await activate(io);
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))
  await live(...process.argv.slice(2));
