import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { loadWorkerState, migrateWorkerState } from '../../lib/worker-state.mjs';
import { recordClaudeUsage } from '../../lib/worker-quotas.mjs';

const cli = fileURLToPath(new URL('../../autopilot.mjs', import.meta.url));
const read = path => readFileSync(path, 'utf8');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const plan = '### Task 1: Notes · model: light\n<!-- workload: light -->\n- [ ] text\n';

const executor = `#!/bin/sh
set -eu
name=$(basename "$PWD")
echo "$name" >> ../calls
echo "output-$name"
printf '{"type":"start","step":1,"text":"working-%s"}\\n' "$name" >> "$AUTOPILOT_STEP_REPORT"
echo "$$ $TMPDIR" > "../started-$name"
if test -e "../orphan-$name"; then
  sleep 30 &
  echo "$!" > ../descendant
  while test -e "../orphan-$name"; do sleep 0.02; done
  exit 1
fi
while test -e "../hold-$name"; do sleep 0.02; done
if test -e ../measure; then sleep 0.25; fi
if test -e "../question-$name"; then
  echo '{"type":"needs-decision","question":"Which file?"}' >> "$AUTOPILOT_STEP_REPORT"
  exit 0
fi
if test -e "../solo-$name"; then
  case "$*" in *needs-solo*) echo '{"type":"needs-solo"}' >> "$AUTOPILOT_STEP_REPORT"; exit 0;; esac
fi
if test -e "../partial-$name"; then
  echo partial > partial
  git add partial
  git commit -qm partial
  exit 1
fi
if test -e "../crash-$name"; then echo partial > partial; kill -KILL "$$"; fi
if test -e "../dirty-$name"; then echo partial > partial; exit 1; fi
sed -i 's/\\[ \\]/[x]/' plan.md
git commit -qm done -- plan.md
touch "../committed-$name"
while test -e "../after-$name"; do sleep 0.02; done
printf '{"type":"done","step":1,"text":"done-%s"}\\n' "$name" >> "$AUTOPILOT_STEP_REPORT"
`;

const deliveryExecutor = executor.replace('git commit -qm done -- plan.md',
  'echo done >> progress.md; git add progress.md plan.md; git commit -qm done');

function fixture(t, names, options = {}, memoryKiB = 9999999, base = tmpdir()) {
  const root = mkdtempSync(join(base, 'ap-dispatch-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir);
  const projects = names.map(name => {
    const dir = join(root, name);
    mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.name', 'test');
    git(dir, 'config', 'user.email', 'test@example.invalid');
    writeFileSync(join(dir, 'plan.md'), plan);
    git(dir, 'add', 'plan.md');
    git(dir, 'commit', '-qm', 'init');
    return { name, projectDir: dir, plansDir: '.', planPath: 'plan.md', progressPath: 'progress.md' };
  });
  const cfg = { ...projects[0], projects, stateDir, logDir: join(root, 'logs'), tmpBase: join(root, 'tmp'), tmpDir: join(root, 'tmp'),
    accounts: [{ name: 'local' }], workers: { count: 2, maxLoadPerCpu: 1000, projects: projects.map(p => p.projectDir) },
    maxAttempts: 2, retryMinutes: 1, iterationTimeoutMinutes: 0.2, authPatterns: [], limitPatterns: [], ...options };
  const path = name => join(root, name);
  const put = (name, value = '') => writeFileSync(path(name), value, { mode: 0o700 });
  put('config.json', JSON.stringify(cfg));
  put('state/queue.json', JSON.stringify(projects));
  put('fake', cfg.pushAfterTask ? deliveryExecutor : executor);
  mkdirSync(path('bin'));
  put('bin/git', `#!/bin/sh
if test "$1" = ls-remote && test -e ../unavailable; then exit 128; fi
if test "$1" != push; then exec /usr/bin/git "$@"; fi
name=$(basename "$PWD")
echo "$name" >> ../sent
while test -e "../sending-$name"; do sleep 0.02; done
if test -e "../fail-$name"; then echo '[remote rejected]' >&2; exit 1; fi
for spec do :; done
case "$spec" in *:refs/heads/main) ;; *) exit 1;; esac
exec /usr/bin/git -C "$GIT_CONFIG_VALUE_0" fetch -q "$PWD" "$spec"
`);
  if (cfg.workers) migrateWorkerState(cfg);
  recordClaudeUsage(stateDir, { name: 'local', configDir: null }, { week: { percent: 11 } });
  const processes = new Set();
  t.after(async () => {
    for (const p of processes) {
      p.child.kill('SIGTERM');
      await p.exit;
    }
    rmSync(root, { force: true, recursive: true });
  });
  // Prewarm the real admission monitor with controlled samples, without a 90s sleep.
  put('host.mjs', `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { hostCapacity, workerSettings, workingPaths } from '${new URL('../../lib/worker-budget.mjs', import.meta.url)}';
    const cfg = JSON.parse(fs.readFileSync(process.env.AUTOPILOT_CONFIG));
    const read = fs.readFileSync;
    let pages = 0;
    fs.readFileSync = (file, ...args) => file === '/proc/vmstat' ? 'pswpin ' + pages + '\\npswpout 0'
      : file === '/proc/meminfo' ? 'MemAvailable: ${memoryKiB}' : read(file, ...args);
    fs.statfsSync = () => ({ bavail: 10000000, bsize: 4096 });
    syncBuiltinESMExports();
    const now = Date.now();
    for (const age of [92000, 62000, 32000, 6000])
      hostCapacity(workingPaths(cfg, cfg.projects), new Date(now - age), workerSettings(cfg));
    pages = ${memoryKiB === 1024 * 1024 ? 11 : 0};`);
  function start(mode = 'run') {
    const child = spawn(process.execPath, ['--import', path('host.mjs'), cli, mode], { cwd: root, env: { ...process.env,
      INHERITED_TEST_ONLY: 'discard', PATH: path('bin') + ':' + process.env.PATH, AUTOPILOT_CONFIG: path('config.json'), AUTOPILOT_CLAUDE: path('fake'), AUTOPILOT_CODEX: path('fake') } });
    const p = { child, output: '' };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { p.output += chunk; });
    processes.add(p);
    p.exit = new Promise(resolve => child.on('close', (code, signal) => {
      processes.delete(p);
      resolve(signal ?? code);
    }));
    p.success = async () => assert.equal(await p.exit, 0, p.output);
    return p;
  }
  const state = () => loadWorkerState(stateDir);
  const runs = () => Object.values(state().runs);
  const wait = async predicate => {
    const until = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() > until || !processes.size)
        assert.fail('Did not reach ' + predicate + ' ' + [...processes].map(p => p.output).join(' '));
      await sleep(20);
    }
  };
  function connect(name) {
    const dir = path(name);
    const bare = path(name + '.git');
    git(dir, 'clone', '-q', '--bare', '.', bare);
    git(dir, 'remote', 'add', 'origin', bare);
    git(dir, 'config', 'branch.main.remote', 'origin');
    git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
    return bare;
  }
  return { cfg, path, put, start, state, runs, wait, connect, release: name => rmSync(path('hold-' + name)) };
}

function treeRSS(pid) {
  const proc = '/proc/' + pid;
  try {
    const rss = Number(read(proc + '/status').match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
    const children = read(proc + '/task/' + pid + '/children').match(/\d+/g) ?? [];
    return children.reduce((sum, child) => sum + treeRSS(child), rss);
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return 0;
    throw error;
  }
}

export { deliveryExecutor, executor, fixture, git, plan, read, treeRSS };
