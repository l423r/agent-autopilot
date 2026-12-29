import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
d=$(dirname "$0")
name=$(basename "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")")
echo "$name" >> "$d/calls"
echo "output-$name"
printf '{"type":"start","step":1,"text":"working-%s"}\\n' "$name" >> "$AUTOPILOT_STEP_REPORT"
echo "$$ $TMPDIR" > "$d/started-$name"
if test -e "$d/orphan-$name"; then
  sleep 30 &
  echo "$!" > "$d/descendant"
  while test -e "$d/orphan-$name"; do sleep 0.02; done
  exit 1
fi
while test -e "$d/hold-$name"; do sleep 0.02; done
if test -e "$d/measure"; then sleep 0.25; fi
if test -e "$d/question-$name"; then
  echo '{"type":"needs-decision","question":"Which file?"}' >> "$AUTOPILOT_STEP_REPORT"
  exit 0
fi
if test -e "$d/solo-$name"; then
  case "$*" in *needs-solo*) echo '{"type":"needs-solo"}' >> "$AUTOPILOT_STEP_REPORT"; exit 0;; esac
fi
if test -e "$d/partial-$name"; then
  echo partial > partial
  git add partial
  git commit -qm partial
  exit 1
fi
if test -e "$d/crash-$name"; then echo partial > partial; kill -KILL "$$"; fi
if test -e "$d/dirty-$name"; then echo partial > partial; exit 1; fi
sed -i 's/\\[ \\]/[x]/' plan.md
git commit -qm done -- plan.md
touch "$d/committed-$name"
while test -e "$d/after-$name"; do sleep 0.02; done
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
  put('fake', deliveryExecutor);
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
case "$spec" in *'^{commit}:'*) spec=$(/usr/bin/git rev-parse --verify "\${spec%%:*}"):\${spec#*:};; esac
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

// af08ace → 96f33f3. Six unrelated owner files stay outside Git.
export function logFixture(t, repair) {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('a');
  const journal = 'я'.repeat(943718) + '\n';
  f.put('a/progress.md', journal);
  git(dir, 'add', 'progress.md');
  git(dir, 'commit', '-qm', 'af08ace');
  const bare = f.connect('a');
  const snapshots = Array.from({ length: 6 }, (_, i) => {
    const file = f.path('a/local-' + i + '.png');
    const data = Buffer.from('89504e470d0a1a0a000' + i, 'hex');
    writeFileSync(file, data);
    return { file, data };
  });
  const index = git(dir, 'ls-files', '-sv');
  f.put('fake', `#!/bin/sh
set -eu
d=$(dirname "$0")
echo "$PWD" >> "$d/invocations"
sed -i 's/\\[ \\]/[x]/' plan.md
echo passed >> progress.md
printf '\\211PNG\\015\\012\\032\\012\\000' > preview.png
printf private-content | gzip -n > baseline.log.gz
git add plan.md progress.md baseline.log.gz preview.png
${repair ? `
case "$*" in *AUTOPILOT_TRANSFER_CHECK*UTF-8*) ;; *) exit 11;; esac
check() { node "$AUTOPILOT_TRANSFER_CHECK" --check-index; }
if check 2>"$d/error"; then exit 12; fi
git rm -qf baseline.log.gz
node -e 'require("fs").writeFileSync("part.log","я".repeat(550000))'
git add part.log
if check 2>"$d/size"; then exit 13; fi
git rm -qf part.log
git rm -qf plan.md
if check 2>"$d/operation"; then exit 14; fi
git restore --source HEAD --staged --worktree plan.md
sed -i 's/\\[ \\]/[x]/' plan.md
node -e 'for (const n of [1,2]) require("fs").writeFileSync(n+".log","я".repeat(275000))'
git add plan.md 1.log 2.log
check
` : ''}
git commit -qm 96f33f3
`);
  return { ...f, dir, bare, journal, index, verifyOwner() {
    for (const { file, data } of snapshots) assert.deepEqual(readFileSync(file), data);
  } };
}

export function editedPlans(t, names = ['a']) {
  const f = fixture(t, names, { pushAfterTask: true });
  const dir = f.path('a');
  f.put('a/second.md', plan);
  git(dir, 'add', 'second.md');
  git(dir, 'commit', '-qm', '33bafb1');
  const bare = f.connect('a');
  const peer = f.path('peer');
  git(dir, 'clone', '-q', bare, peer);
  for (const file of ['plan.md', 'second.md']) f.put('a/' + file, plan + '\nnew checks\n');
  git(dir, 'commit', '-qam', '6d664d6');
  f.put('fake', deliveryExecutor.replace('commit -qm done', 'commit -qm fc877c5'));
  return { ...f, dir, bare, peer, head: git(dir, 'rev-parse', 'HEAD') };
}

// Simulate the independent owner outside the executor's read-only mounts.
export async function ownerDuring(f, edit) {
  f.put('fake', read(f.path('fake')) + `
d=$(dirname "$0")
git rev-parse HEAD > "$d/worker-head"
touch "$d/worker-waiting"
while test ! -f "$d/owner-ready"; do sleep 0.01; done
`);
  const job = f.start('once');
  await f.wait(() => existsSync(f.path('worker-waiting')));
  edit(f.path('a'), read(f.path('worker-head')).trim());
  f.put('owner-ready');
  await job.success();
}
