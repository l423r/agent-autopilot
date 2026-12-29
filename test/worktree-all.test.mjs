import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, git, plan, read } from './fixtures/parallel.mjs';

function ordinary(t, options = {}) {
  const f = fixture(t, ['a'], options);
  const root = f.path('a');
  f.put('a/plan.md', plan.replace('<!-- workload: light -->', ''));
  f.put('a/.gitignore', '.env\nnode_modules/\n');
  f.put('a/source', 'original\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'inputs');
  return { ...f, root, base: git(root, 'rev-parse', 'HEAD') };
}

const start = `#!/bin/sh
set -eu
d=$(dirname "$0")
pwd > "$d/cwd"
git rev-parse HEAD > "$d/base"
git rev-parse --abbrev-ref HEAD > "$d/branch"
cp "$AUTOPILOT_CONFIG" "$d/config-used"
`;
const finish = `
sed -i 's/\\[ \\]/[x]/' plan.md
echo tested >> progress.md
git add plan.md progress.md
git commit -qm complete
`;

test('clean ordinary assignment is detached even without delivery', async t => {
  const f = ordinary(t);
  f.put('a/.env', 'private');
  f.put('fake', start + finish);
  await f.start('once').success();
  const [run] = f.runs();
  const cwd = read(f.path('cwd')).trim();
  assert.notEqual(cwd, f.root);
  assert.equal(cwd, run.reports.checkout);
  assert.equal(read(f.path('base')).trim(), f.base);
  assert.equal(read(f.path('branch')).trim(), 'HEAD');
  const cfg = JSON.parse(read(f.path('config-used')));
  assert.equal(cfg.projectDir, cwd);
  assert.equal(cfg.planPath, 'plan.md');
  assert.equal(cfg.progressPath, 'progress.md');
  assert.equal(cfg.stateDir, join(run.tmpDir, 'state'));
  assert.equal(run.reports.proof.target, git(f.root, 'rev-parse', 'HEAD'));
  assert.equal(run.pushStatus, 'skipped');
  assert.equal(run.delivery, undefined);
  assert.equal(existsSync(f.path('sent')), false);
  assert.equal(read(f.path('a/.env')), 'private');
  assert.equal(existsSync(cwd), false);
});

test('interruption preserves both indexes, drafts, ignored files and foreign checkout', async t => {
  const f = ordinary(t, { maxAttempts: 1 });
  const foreign = f.path('foreign');
  git(f.root, 'worktree', 'add', '--detach', '-q', foreign, f.base);
  f.put('foreign/.env', 'foreign');
  f.put('a/source', 'staged');
  git(f.root, 'add', 'source');
  f.put('a/source', 'unstaged');
  f.put('a/notes', 'local');
  f.put('a/.env', 'secret');
  const index = readFileSync(f.path('a/.git/index'));
  f.put('fake', start + `
test ! -e .env && test ! -e notes && grep -qx original source || exit 33
echo task > source
git add source
echo draft >> source
echo new > draft
echo local > .env
touch "$d/ready"
sleep 30
`);
  const p = f.start('once');
  await f.wait(() => existsSync(f.path('ready')));
  p.child.kill('SIGTERM');
  await p.success();
  const [run] = f.runs();
  const dir = run.reports.checkout;
  assert.equal(read(f.path('cwd')).trim(), dir);
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.base);
  assert.deepEqual(readFileSync(f.path('a/.git/index')), index);
  for (const [file, value] of Object.entries({ source: 'unstaged', notes: 'local', '.env': 'secret' }))
    assert.equal(read(f.path('a/' + file)), value);
  assert.equal(git(dir, 'show', ':source'), 'task');
  assert.equal(read(join(dir, 'source')), 'task\ndraft\n');
  assert.equal(read(join(dir, 'draft')), 'new\n');
  assert.equal(read(join(dir, '.env')), 'local\n');
  assert.equal(read(join(foreign, '.env')), 'foreign');
  const trees = git(f.root, 'worktree', 'list', '--porcelain');
  for (const path of [foreign, dir]) assert.ok(trees.includes('worktree ' + path + '\nHEAD ' + f.base + '\ndetached'));
});

test('executor cannot write the project by absolute path or move shared refs', async t => {
  const f = ordinary(t);
  f.put('fake', start + `
if echo changed > "$d/a/source"; then exit 39; fi
if git update-ref refs/heads/foreign HEAD; then exit 40; fi
if git -C "$d/a" add source; then exit 41; fi
test ! -e .env
` + finish);
  await f.start('once').success();
  assert.equal(read(f.path('a/source')), 'original\n');
  assert.equal(git(f.root, 'branch', '--list', 'foreign'), '');
  assert.equal(f.state().plans[f.state().queue[0]].status, 'done');
});

for (const failure of ['git', 'dependency', 'disk']) test('no shared fallback on ' + failure + ' failure', async t => {
  const f = ordinary(t);
  if (failure === 'git') f.put('bin/git', read(f.path('bin/git')).replace('#!/bin/sh',
    '#!/bin/sh\ncase "$*" in *"worktree add"*) exit 42;; esac'));
  if (failure === 'disk') f.put('host.mjs', read(f.path('host.mjs')) + `
    const statfs = fs.statfsSync;
    fs.statfsSync = path => path === cfg.tmpBase ? { bavail: 524289, bsize: 4096 } : statfs(path);
    syncBuiltinESMExports();`);
  if (failure === 'dependency') {
    f.cfg.projects[0].gitDependencies = ['ignored.mjs'];
    f.put('config.json', JSON.stringify(f.cfg));
    f.put('a/.git/info/exclude', 'ignored.mjs\n');
    f.put('a/ignored.mjs', 'private-input');
  }
  f.put('fake', start + finish);
  await f.start('once').success();
  assert.equal(existsSync(f.path('cwd')), false);
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.base);
  const [r] = f.runs();
  assert.equal(r.process, null);
  assert.equal(f.state().blocks[r.planId], r.runId);
});

test('temporary base inside a project is rejected before creating directories', async t => {
  const f = ordinary(t);
  const tmpBase = f.path('a/scratch');
  f.put('config.json', JSON.stringify({ ...f.cfg, tmpBase }));
  await f.start('once').success();
  assert.equal(existsSync(tmpBase), false);
  assert.equal(f.runs()[0].process, null);
  assert.equal(git(f.root, 'status', '--porcelain'), '');
});

test('light neighbours and solo retry have distinct registrations and private test paths', async t => {
  const f = fixture(t, ['a', 'b']);
  f.put('hold-a');
  f.put('solo-b');
  f.put('fake', read(f.path('fake')).replace('echo "output-$name"', `
test -f "$AUTOPILOT_TEST_PROGRESS_REPORTER"
printf '%s\\n' "$PWD" "$TMPDIR" "$AUTOPILOT_STEP_REPORT" "$AUTOPILOT_TEST_PROGRESS_REPORTER" > "$d/$AUTOPILOT_RUN_ID"
git worktree list --porcelain > "$d/list-$AUTOPILOT_RUN_ID"`));
  const process = f.start();
  await f.wait(() => f.runs()[1]?.finishedAt);
  f.release('a');
  await process.success();
  const runs = f.runs();
  assert.deepEqual(runs.map(r => r.workload), ['light', 'light', 'solo']);
  assert.equal(new Set(runs.map(r => r.reports.checkout)).size, 3);
  for (const r of runs) {
    const dir = r.reports.checkout;
    assert.deepEqual(read(f.path(r.runId)).trim().split('\n'), [dir, r.tmpDir, join(r.tmpDir, 'steps.jsonl'),
      join(r.tmpDir, 'node-test-progress.mjs')]);
    assert.ok(read(f.path('list-' + r.runId)).includes('worktree ' + dir + '\nHEAD ' + r.revision + '\ndetached'));
    assert.equal(existsSync(dir), false);
  }
  assert.equal(runs[1].result, 'needs-solo');
  assert.equal(runs[2].attempt, 1);
});

test('committed dependencies are tested without copying owner modules or running install scripts', async t => {
  const f = ordinary(t);
  f.put('a/package.json', JSON.stringify({ name: 'local', version: '1.0.0', scripts: { postinstall: 'exit 1' } }));
  f.put('a/package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'local', version: '1.0.0' } } }));
  f.put('a/input.mjs', 'export const value = 42;\n');
  f.put('a/local.test.mjs', "import { value } from './input.mjs'; if (value !== 42) throw Error();\n");
  git(f.root, 'add', '.');
  git(f.root, 'commit', '-qm', 'local inputs');
  f.cfg.projects[0].gitDependencies = ['input.mjs'];
  f.put('config.json', JSON.stringify(f.cfg));
  f.put('a/node_modules', 'private');
  f.put('fake', start + `
test ! -f node_modules
test -z "\${INHERITED_TEST_ONLY-}"
node --test local.test.mjs
` + finish);
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(r.result, 'ok', f.state().plans[r.planId].reason);
  assert.match(read(r.reports.log), /# pass 1/);
  assert.equal(read(f.path('a/node_modules')), 'private');
});

test('lost dispatcher after opening the transport never sends a second time', async t => {
  const f = ordinary(t, { pushAfterTask: true });
  const bare = f.connect('a');
  f.put('bin/git', read(f.path('bin/git')).replace('while test -e "../sending-$name"; do sleep 0.02; done', `
if test ! -f ../lost; then
  touch ../lost
  kill -KILL "$PPID"
  exit 1
fi`));
  assert.equal(await f.start('once').exit, 'SIGKILL');
  const [pending] = f.runs();
  assert.equal(pending.delivery.phase, 'sending');
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(read(f.path('sent')), 'a\n');
  assert.equal(git(bare, 'rev-parse', 'main'), f.base);
  assert.equal(r.blocker, 'unknown');
  assert.equal(r.runId, pending.runId);
  assert.equal(git(r.reports.checkout, 'rev-parse', 'HEAD'), r.commit);
});

test('dispatcher refuses a substituted checkout even with matching detached commit and pointer', async t => {
  const f = ordinary(t);
  f.put('after-a');
  const p = f.start('once');
  await f.wait(() => existsSync(f.path('committed-a')));
  const [{ reports: { checkout } }] = f.runs();
  const saved = f.path('saved');
  renameSync(checkout, saved);
  cpSync(saved, checkout, { recursive: true });
  rmSync(f.path('after-a'));
  await p.success();
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.base);
  assert.equal(f.runs()[0].blocker, 'conflict');
  for (const dir of [saved, checkout]) assert.match(read(join(dir, 'plan.md')), /\[x\]/);
});

async function crashAfterFinish(f) {
  const script = read(f.path('host.mjs'));
  f.put('host.mjs', script + `
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (dest.endsWith('/workers/state.json') && Object.values(JSON.parse(read(dest)).runs)[0]?.finishedAt)
        process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
  `);
  assert.equal(await f.start('once').exit, 'SIGKILL');
  f.put('host.mjs', script);
  const [r] = f.runs();
  assert.ok(r.finishedAt && existsSync(r.reports.checkout));
  assert.equal(r.commit, r.reports.proof.target);
  return r;
}

for (const mode of ['local', 'delivered']) test('completed ' + mode + ' checkout is reclaimed on restart only after the durable result', async t => {
  const f = ordinary(t, { pushAfterTask: mode === 'delivered' });
  const bare = f.connect('a');
  const r = await crashAfterFinish(f);
  assert.equal(git(bare, 'rev-parse', 'main'), mode === 'local' ? f.base : r.commit);
  await f.start('once').success();
  assert.equal(existsSync(r.reports.checkout), false);
  assert.equal(existsSync(r.tmpDir), false);
  assert.equal(git(f.root, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
  assert.equal(read(f.path('calls')), 'a\n');
  if (mode === 'delivered') assert.equal(read(f.path('sent')), 'a\n');
  else assert.equal(existsSync(f.path('sent')), false);
});

test('new ignored owner file survives successful transfer and restart', async t => {
  const f = ordinary(t);
  f.put('fake', start + finish + 'echo keep > .env\n');
  await f.start('once').success();
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(f.state().plans[r.planId].status, 'done');
  assert.equal(read(join(r.reports.checkout, '.env')), 'keep\n');
  assert.equal(existsSync(f.path('a/.env')), false);
});

test('preparation failure cannot remove a foreign registered checkout', async t => {
  const f = ordinary(t);
  f.put('host.mjs', read(f.path('host.mjs')) + `
    import { execFileSync } from 'node:child_process';
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (!dest.endsWith('/workers/state.json')) return;
      const state = JSON.parse(read(dest));
      if (state.events.at(-1).type !== 'assigned') return;
      const dir = Object.values(state.runs)[0].reports.checkout;
      execFileSync('git', ['-C', 'a', 'worktree', 'add', '-q', '--detach', dir, 'HEAD']);
      fs.writeFileSync(dir + '/.env', 'owner');
    };
    syncBuiltinESMExports();
  `);
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(r.process, null);
  assert.equal(read(join(r.reports.checkout, '.env')), 'owner');
  assert.equal(git(r.reports.checkout, 'rev-parse', 'HEAD'), f.base);
});

for (const change of ['foreign', 'index', 'active', 'ignored', 'untracked'])
  test('restart cannot delete a replaced or changed checkout: ' + change, async t => {
    const f = ordinary(t);
    const r = await crashAfterFinish(f);
    const dir = r.reports.checkout;
    if (change === 'foreign') {
      git(f.root, 'worktree', 'move', dir, f.path('saved'));
      git(f.root, 'worktree', 'add', '-q', '--detach', dir, r.commit);
    }
    if (change === 'active') {
      const { updateWorkerState } = await import('../lib/worker-state.mjs');
      const { processIdentity } = await import('../lib/pidfile.mjs');
      const { spawn } = await import('node:child_process');
      const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      t.after(() => other.kill());
      updateWorkerState(f.cfg.stateDir, null, 'updated', s => {
        s.runs[r.runId].process = processIdentity(other.pid);
      });
    }
    if (change === 'index') git(dir, 'update-index', '--assume-unchanged', 'plan.md');
    if (change === 'ignored' || change === 'untracked')
      writeFileSync(join(dir, change === 'ignored' ? '.env' : 'draft'), 'keep');
    await f.start('once').success();
    assert.equal(git(dir, 'rev-parse', 'HEAD'), r.commit);
    assert.ok(git(f.root, 'worktree', 'list', '--porcelain').includes('worktree ' + dir + '\n'));
  });

test('interrupted transport keeps an unknown outcome across restart', async t => {
  const f = ordinary(t, { pushAfterTask: true });
  const bare = f.connect('a');
  f.put('sending-a');
  const daemon = f.start('once');
  await f.wait(() => existsSync(f.path('sent')));
  daemon.child.kill('SIGTERM');
  await daemon.success();
  rmSync(f.path('sending-a'));
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(read(f.path('sent')), 'a\n');
  assert.equal(r.blocker, 'unknown');
  assert.equal(git(bare, 'rev-parse', 'main'), f.base);
  assert.equal(git(r.reports.checkout, 'rev-parse', 'HEAD'), r.commit);
});

test('detached helper keeps its worktree and prevents transfer', async t => {
  const f = ordinary(t);
  f.put('fake', start + finish + `
setsid sh -c 'echo "$$" > "$1/helper"; exec sleep 60' sh "$d" </dev/null >/dev/null 2>&1 &
while ! test -s "$d/helper"; do sleep 0.02; done
`);
  await f.start('once').success();
  const helper = Number(read(f.path('helper')));
  t.after(() => { try { process.kill(helper); } catch {} });
  process.kill(helper, 0);
  const [r] = f.runs();
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.base);
  assert.equal(r.blocker, 'conflict');
  assert.ok(existsSync(r.reports.checkout));
  assert.ok(existsSync(r.tmpDir));
});

test('late ignored file survives the final cleanup boundary', async t => {
  const f = ordinary(t);
  f.put('bin/git', read(f.path('bin/git')).replace('#!/bin/sh', `#!/bin/sh
case "$*" in
  *"worktree remove"*|*"worktree move"*)
    if test ! -f ../injected; then
      touch ../injected
      echo keep > "$(cat ../cwd)/.env"
    fi;;
esac`));
  f.put('fake', start + finish);
  await f.start('once').success();
  await f.start('once').success();
  const [r] = f.runs();
  assert.ok(existsSync(f.path('injected')));
  assert.equal(read(join(r.reports.checkout, '.env')), 'keep\n');
  assert.equal(git(r.reports.checkout, 'rev-parse', 'HEAD'), r.commit);
});

test('primary CLI and Git identity survive private HOME without copying settings', async t => {
  const f = ordinary(t);
  for (const key of ['user.name', 'user.email']) git(f.root, 'config', '--unset', key);
  f.put('.gitconfig', '[user]\nname = Stand Author\nemail = author@example.invalid\n');
  f.put('host.mjs', read(f.path('host.mjs')) + `\nprocess.env.HOME = process.cwd();`);
  f.put('fake', start + `
test "$HOME" != "$d" && test ! -e "$HOME/.gitconfig" && test ! -e "$HOME/.claude"
printf '%s' "\${CLAUDE_CONFIG_DIR-}" > "$d/account"
` + finish);
  await f.start('once').success();
  assert.equal(read(f.path('account')), f.path('.claude'));
  assert.equal(git(f.root, 'log', '-1', '--format=%an %ae %cn %ce'),
    'Stand Author author@example.invalid Stand Author author@example.invalid');
});

test('graphical assignment enters the registered checkout without gaining owner privileges', async t => {
  const f = ordinary(t);
  f.cfg.desktop = { enabled: true, windowManager: 'openbox', tasks: [
    { projectDir: f.root, planPath: 'plan.md', taskId: 'Task 1' },
  ] };
  f.put('config.json', JSON.stringify(f.cfg));
  const bin = f.path('../screen-' + f.root.split('/').at(-2));
  writeFileSync(bin, `#!/bin/sh
set -eu
test "$(id -u)" -ge 1000000
test -z "\${CLAUDE_CONFIG_DIR-}"
case "$(pwd)" in "${f.cfg.tmpBase}"/task-*) ;; *) exit 99;; esac
test ! -w "${f.root}/source"
xdpyinfo >/dev/null
echo '{"type":"needs-decision","question":"Which screen?"}' >> "$AUTOPILOT_STEP_REPORT"
`, { mode: 0o755, flag: 'wx' });
  t.after(() => rmSync(bin, { force: true }));
  f.put('host.mjs', read(f.path('host.mjs')) + '\nprocess.env.AUTOPILOT_CLAUDE = ' + JSON.stringify(bin));
  await f.start('once').success();
  const [r] = f.runs();
  assert.ok(r.process, f.state().plans[r.planId].reason);
  assert.equal(r.result, 'needs-decision');
  assert.equal(f.state().plans[r.planId].question, 'Which screen?');
  assert.equal(r.reports.proof.target, f.base);
});

test('restart reclaims the same registered checkout after the cleanup move', async t => {
  const f = ordinary(t);
  f.put('bin/git', read(f.path('bin/git')).replace('#!/bin/sh', `#!/bin/sh
case "$*" in
  *"worktree move"*)
    /usr/bin/git "$@" || exit 1
    for target do :; done
    echo "$target" > ../moved
    kill -KILL "$PPID"
    exit 0;;
esac`));
  assert.equal(await f.start('once').exit, 'SIGKILL');
  const [r] = f.runs();
  const moved = read(f.path('moved')).trim();
  assert.ok(r.finishedAt && r.reports.cleanup);
  assert.equal(git(moved, 'rev-parse', 'HEAD'), r.commit);
  await f.start('once').success();
  assert.equal(existsSync(moved), false);
  assert.equal(existsSync(r.tmpDir), false);
  assert.equal(git(f.root, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
  assert.equal(read(f.path('calls')), 'a\n');
});
