import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { inspectTree, reconcile } from '../lib/worker-git.mjs';
import { fixture, git, ownerDuring, logFixture, plan, read } from './fixtures/parallel.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const file = 'web/chat.mjs';
const check = `import assert from 'node:assert/strict';
import { answer } from './web/chat.mjs';
assert.equal(answer(), 42);
`;

// The executor sees only the committed input. A second writer can change
// the original in parallel. The local bare repository imports only the requested SHA.
async function runCase(t, { base, owner, task, mixed, capture = false, dependent = false,
  ownerEdit, conflict = false, action = '', before = '', after = '', expired = true, live = owner, setup, largeJournal = false, success = false }) {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('a');
  mkdirSync(f.path('a/web'));
  const markdown = plan.replace('<!-- workload: light -->', '') + '- [ ] verify\n';
  f.put('a/plan.md', markdown);
  writeFileSync(f.path('a/' + file), base);
  f.put('a/check.mjs', check);
  const prior = largeJournal ? 'a'.repeat(1100000) + '\n' : 'prior\n'; f.put('a/progress.md', prior);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  const revision = git(dir, 'rev-parse', 'HEAD');
  const origin = f.path('origin.git');
  git(dir, 'clone', '-q', '--bare', '.', origin);
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'config', 'branch.main.remote', 'origin');
  git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
  f.put('a/' + file, owner);
  f.put('task', task);
  f.put('mixed', mixed);
  f.put('state/curator.json', JSON.stringify({ schemaVersion: 1, projects: { a: {
    enabled: true, expiresAt: Date.now() + (expired ? -60000 : 60000), used: 0, budget: 1,
  } } }));
  setup?.(f, dir);
  const index = git(dir, 'ls-files', '-sv');
  f.put('fake', `#!/bin/sh
set -eu
d="$(dirname "$0")"
pwd > "$d/cwd"
git diff --exit-code --quiet
${capture ? `sed -i 's|// header|const localOnly = n => n;|' web/chat.mjs
git add web/chat.mjs
git commit -qm capture
git restore --source HEAD^ --staged --worktree web/chat.mjs
git commit -qm undo` : ''}
cat "$d/task" > web/chat.mjs
unset NODE_TEST_CONTEXT
node --test check.mjs
${before}
sed -i 's/\\[ \\]/[x]/' plan.md
echo passed >> progress.md
git add plan.md progress.md web/chat.mjs
${action}
git commit -qm done
${after}
`);
  if (ownerEdit) await ownerDuring(f, ownerEdit);
  else await f.start('once').success();
  const state = f.state();
  const [run] = Object.values(state.runs);
  assert.equal(run.revision, revision);
  if (run.reports.ownerV1[0].text || !setup) assert.equal(run.reports.ownerV1[0].text, hash(owner));
  assert.notEqual(read(f.path('cwd')).trim(), dir);
  const result = await reconcile(f.cfg, run, false, run.result);
  const blocked = ownerEdit || conflict || capture || dependent || (!!action || !!before || !!after || !!setup) && !success;
  assert.equal(git(origin, 'rev-parse', 'main'), blocked ? revision : run.commit);
  assert.equal(read(f.path('a/' + file)), blocked ? live : mixed);
  if (blocked) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), revision);
    assert.equal(git(dir, 'ls-files', '-sv'), index);
    assert.ok(existsSync(run.reports.checkout));
    assert.equal(read(f.path('a/plan.md')), markdown);
    assert.equal(read(f.path('a/progress.md')), 'prior\n');
    if (dependent) assert.match(read(run.reports.log), /localOnly is not defined/);
  } else {
    assert.equal(run.result, 'ok');
    assert.match(read(run.reports.log), /# pass 1/);
    assert.equal(run.commit, git(dir, 'rev-parse', 'HEAD'));
    assert.equal(git(dir, 'show', 'HEAD:plan.md'), markdown.replaceAll('[ ]', '[x]').trimEnd());
    assert.ok(execFileSync('git', ['show','HEAD:progress.md'], {cwd:dir,maxBuffer:2**22,encoding:'utf8'}) === prior + 'passed\n');
    assert.equal(execFileSync('git', ['show', 'HEAD:' + file], { cwd: dir, encoding: 'utf8' }), task);
    assert.equal(git(dir, 'diff', '--cached'), '');
    assert.equal(existsSync(run.reports.checkout), false);
    assert.equal(git(dir, 'log', '--format=%P', revision + '..HEAD'), revision);
    const clean = f.path('clean');
    git(dir, 'clone', '-q', '.', clean);
    assert.equal(git(clean, 'rev-parse', 'HEAD'), run.commit);
    assert.equal(git(clean, 'status', '--porcelain'), '');
    const replay = spawnSync(process.execPath, ['--test', 'check.mjs'], {
      cwd: clean, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    assert.equal(replay.status, 0, replay.stdout + replay.stderr);
    assert.match(replay.stdout, /# pass 1/);
    const tree = await inspectTree(run, run.locks);
    assert.notEqual(tree.dirty, run.reports.dirty);
    assert.equal(result.done, true);
  }
  return { f, dir, state, run, result };
}

function blocked({ f, state, run, result }, reason = /локальных правок Git/) {
  assert.equal(result.uncertain, true);
  assert.equal(state.blocks[run.planId], run.runId);
  assert.equal(state.plans[run.planId].status, 'halted');
  assert.match(state.plans[run.planId].reason, reason);
  assert.equal(run.reports.pushRequired, true);
  assert.equal(run.pushStatus, 'pending');
  assert.equal(!!run.pushProcess, false);
  assert.equal(existsSync(f.path('sent')), false);
}

function reachedShim({ f, state, run, result }) {
  assert.equal(result.uncertain, undefined);
  assert.equal(state.plans[run.planId].status, 'done');
  assert.equal(run.pushStatus, 'sent');
  assert.equal(read(f.path('sent')), 'a\n');
}

// Independent oracle on synthetic bytes only. A clean merge alone is insufficient.
function restore({ f }, { base, owner, task, mixed }, conflict = false) {
  f.put('base', base);
  f.put('owner', owner);
  for (const [source, from, to, target] of [
    ['owner', 'base', 'task', mixed], ['mixed', 'task', 'base', owner],
  ]) {
    const merge = spawnSync('git', ['merge-file', '-p', source, from, to], { cwd: f.path(''), encoding: 'utf8' });
    if (conflict) {
      assert.equal(merge.status, 1, merge.stderr);
      assert.match(merge.stdout, /^<<<<<<< /m);
    } else {
      assert.equal(merge.status, 0, merge.stderr);
      assert.equal(hash(merge.stdout), hash(target));
    }
  }
}

function braces(localEnd) {
  const block = i => `export function part${i}(flag) {
    const input = ${i};
    const bias = input + 1;
    const value = bias * 2;
    return value + ${i};
    // end ${i}
    // boundary ${i}
}
`;
  const base = 'export const answer = () => 49 + part7(0);\n' + Array.from({ length: 8 }, (_, i) => block(i)).join('');
  const edit = (source, i, end) => source.replace(`    return value + ${i};`, `    if (flag === ${i}) {
        return value + ${i};
${end}
    return -${i};`);
  let task = base;
  for (let i = 1; i <= 7; i++) task = edit(task, i, '    }');
  return { base, owner: edit(base, 0, localEnd), task, mixed: edit(task, 0, localEnd) };
}

function hunks(dir, ...args) {
  const patch = execFileSync('git', ['diff', '-U3', ...args, '--', file], { cwd: dir, encoding: 'utf8' });
  return patch.split(/^(?=@@ )/m).slice(1).map(part => {
    const lines = part.split('\n').slice(1, -1);
    const side = omit => lines.filter(line => !line.startsWith(omit)).map(line => line.slice(1) + '\n').join('');
    return { before: side('+'), after: side('-'), added: lines.filter(line => line.startsWith('+')) };
  });
}

// 6ab1e0fd-6d43-4396-8c27-8b6fcb1f244e, 1c8a915 → fd90571.
for (const same of [true, false]) test('chat-steer Task 6: seven disjoint hunks, shared brace = ' + same, async t => {
  const c = braces(same ? '    }' : '    };');
  const r = await runCase(t, { ...c, expired: same });
  const patches = hunks(r.dir, 'HEAD^', 'HEAD');
  assert.equal(patches.length, 7);
  const local = new Set(hunks(r.dir, 'HEAD').flatMap(p => p.added));
  const common = new Set(patches.flatMap(p => p.added).filter(line => local.has(line)));
  assert.deepEqual([...common], same ? ['+    }'] : []);
  for (const { before, after } of patches) {
    for (const [source, part] of [[c.base, before], [c.owner, before], [c.task, after], [c.mixed, after]])
      assert.equal(source.split(part).length, 2);
  }
  restore(r, c);
  reachedShim(r);
});

test('chat-steer Task 6: competing edits of the same return statement', async t => {
  const c = braces('    };');
  c.owner = c.owner.replace('return value + 3;', 'return 99;');
  c.mixed = c.mixed.replace('return value + 3;', 'return 99;');
  const r = await runCase(t, { ...c, conflict: true });
  restore(r, c, true);
  blocked(r);
});

// 55b542e → b232977. Both sides arrive at the same env expression.
// The local removal of the comment cannot be inferred from the final line.
test('shifted launcher next to a shared env result needs evidence of the original comment removal', async t => {
  const base = `const launch = options => options.env.value;
export function answer() {
  const env = { value: 42 };
  return launch({
    env: env, // temporary
  });
}
`;
  const local = text => ('const alternate = options => options.env.value;\n' + text)
    .replace('return launch(', 'return alternate(').replace(' // temporary', '');
  const edit = text => text.replace('env: env, // temporary', 'env,').replace('env: env,', 'env,');
  const owner = local(base);
  const c = { base, owner, task: edit(base), mixed: edit(owner) };
  const r = await runCase(t, c);
  const [patch] = hunks(r.dir, 'HEAD^', 'HEAD');
  assert.equal(owner.includes(patch.before), false);
  assert.equal(c.mixed.includes(patch.after), false);
  assert.equal(local(c.task), c.mixed);
  reachedShim(r);
});

test('several insertions break exact three-line context but round-trip in both directions', async t => {
  const base = `export function answer() {
  const input = 40;
  const scale = 1;
  const bias = 0;
  return input * scale + bias;
}
`;
  const local = text => text.replace('  const input', '  // local input\n  const input')
    .replace('  const scale', '  // local scale\n  const scale');
  const edit = text => text.replace('  const bias = 0;', '  const increment = 2;\n  const bias = increment;')
    .replace('  return input * scale + bias;', '  const total = input * scale + bias;\n  return total;');
  const c = { base, owner: local(base), task: edit(base), mixed: edit(local(base)) };
  const r = await runCase(t, c);
  const [patch] = hunks(r.dir, 'HEAD^', 'HEAD');
  assert.equal(c.owner.includes(patch.before), false);
  assert.equal(c.mixed.includes(patch.after), false);
  restore(r, c);
  reachedShim(r);
});

function separate(dependent = false) {
  const base = `// header
export function answer() {
  const input = 40;
  const delta = 2;
  const total = input + delta;
  return input;
}
`;
  const local = text => text.replace('// header', 'const localOnly = n => n;');
  const task = base.replace('return input;', dependent ? 'return localOnly(total);' : 'return total;');
  return { base, owner: local(base), task, mixed: local(task) };
}

test('removing the local line leaves a clean checkout but loses the initial bytes', async t => {
  const c = separate();
  const r = await runCase(t, { ...c, live: c.base, ownerEdit: dir => git(dir, 'restore', file) });
  assert.equal(git(r.dir, 'status', '--porcelain'), '');
  blocked(r);
});

test('intermediate capture and undo pollute history even with an exact final tree', async t => {
  const c = separate();
  const r = await runCase(t, { ...c, capture: true });
  assert.equal(git(r.run.reports.checkout, 'show', 'HEAD~2:' + file), c.owner.trimEnd());
  assert.equal(git(r.run.reports.checkout, 'show', 'HEAD~1:' + file), c.base.trimEnd());
  restore(r, c);
  blocked(r);
});

test('mixed-only success fails the clean test before integration', async t => {
  const c = separate(true);
  const r = await runCase(t, { ...c, dependent: true });
  restore(r, c);
  const mixed = r.f.path('oracle');
  mkdirSync(mixed + '/web', { recursive: true });
  r.f.put('oracle/' + file, c.mixed);
  r.f.put('oracle/check.mjs', check);
  const replay = spawnSync(process.execPath, ['--test', 'check.mjs'], {
    cwd: mixed, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.equal(replay.status, 0);
  assert.match(replay.stdout, /# pass 1/);
  blocked(r);
});

test('exact ranges distinguish repeated text from competing substitutions', async t => {
  const { combineEdits } = await import('../lib/worker-git.mjs');
  const f = fixture(t, ['a']);
  const c = braces('    }');
  const apply = (owner, task) => combineEdits(f.path(''), c.base, owner, task);
  assert.equal(apply(c.owner, c.task), c.mixed);
  assert.throws(() => apply(c.owner.replace('return value + 3;', 'return 99;'), c.task));
  assert.throws(() => apply(c.owner, c.mixed));
  const base = 'first\nold\nlast\n'.repeat(5);
  assert.throws(() => combineEdits(f.path(''), base, base.replace('old', 'local'),
    base.slice(0, 30) + base.slice(30).replace('old', 'new')));
});

for (const missing of [false, true]) test('private checkout before execution, missing dependency = ' + missing, async t => {
  const f = fixture(t, ['a']);
  const root = f.path('a');
  f.put('a/plan.md', plan.replace('<!-- workload: light -->', ''));
  f.put('a/input.mjs', 'export const original = true;\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'inputs');
  const revision = git(root, 'rev-parse', 'HEAD');
  const secret = 'private-test-marker';
  f.put('a/input.mjs', secret);
  f.put('a/required.mjs', secret);
  if (missing) {
    f.cfg.projects[0].gitDependencies = ['required.mjs'];
    f.put('config.json', JSON.stringify(f.cfg));
  }
  f.put('fake', `#!/bin/sh
set -eu
pwd > "${f.path('cwd')}"
test "$(git rev-parse HEAD)" = ${revision}
test "$(git rev-parse --git-common-dir)" = "${root}/.git"
test "$(git rev-parse --git-path index)" != "${root}/.git/index"
test ! -e required.mjs
git diff --exit-code --quiet
test -z "$(git status --porcelain)"
touch "${f.path('clean-start')}"
exit 1
`);
  await f.start('once').success();
  const [r] = f.runs();
  assert.equal(existsSync(f.path('cwd')), !missing);
  if (missing) {
    assert.match(f.state().plans[r.planId].reason, /required\.mjs/);
    assert.equal(r.process, null);
  } else {
    assert.notEqual(read(f.path('cwd')).trim(), root);
    assert.ok(existsSync(f.path('clean-start')));
  }
  assert.equal(git(root, 'rev-parse', 'HEAD'), revision);
  assert.equal(read(f.path('a/input.mjs')), secret);
  assert.equal(JSON.stringify(f.state()).includes(secret), false);
  assert.equal(git(root, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
  assert.ok(!existsSync(r.tmpDir));
});

for (const [label, action] of Object.entries({
  'missing journal entry': 'git restore --source HEAD --staged --worktree progress.md',
  'journal rewrite': 'echo replacement > progress.md; git add progress.md',
  'plan rewrite': 'echo extra >> plan.md; git add plan.md',
  'journal capture and reversal': 'echo replacement > progress.md; git add progress.md; git commit -qm bad; printf "prior\\npassed\\n" > progress.md; git add progress.md',
  'mode': 'chmod +x web/chat.mjs; git add web/chat.mjs',
  'binary': 'printf "\\000" >> web/chat.mjs; git add web/chat.mjs',
  'link': 'rm web/chat.mjs; ln -s ../check.mjs web/chat.mjs; git add web/chat.mjs',
  'rename': 'git mv web/chat.mjs web/other.mjs',
  'submodule': 'git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),module"',
  'foreign history': 'git checkout -q --orphan foreign',
  'uncommitted work': 'echo extra >> web/chat.mjs',
})) test('no transfer or overwrite after ' + label, async t => {
  const reasons = {
    mode: /web\/chat\.mjs.*смена режима.*100755/, binary: /web\/chat\.mjs.*NUL/,
    link: /web\/chat\.mjs.*операция.*120000/, rename: /web\/chat\.mjs.*удаление/,
  };
  blocked(await runCase(t, { ...separate(), action }), reasons[label]);
});

test('owner edits the same file while the clean check is running', async t => {
  const c = separate();
  blocked(await runCase(t, { ...c, live: c.owner + '// changed\n', ownerEdit: dir => writeFileSync(dir + '/' + file, '// changed\n', { flag: 'a' }) }));
});

test('foreign staged version of the destination survives unchanged', async t => {
  const c = separate();
  const r = await runCase(t, { ...c, setup(f, dir) {
    f.put('a/' + file, '// staged\n' + c.base);
    git(dir, 'add', file);
    f.put('a/' + file, c.owner);
  } });
  assert.equal(git(r.dir, 'show', ':' + file), '// staged\n' + c.base.trimEnd());
  blocked(r);
});

test('the shim receives only the verified commit, mismatching proofs fail closed', async t => {
  const c = separate();
  const r = await runCase(t, { ...c, success: true, setup(f) {
    f.put('bin/git', read(f.path('bin/git')).replace('echo "$name"', 'echo "$*" > ../args\necho "$name"'));
  } });
  reachedShim(r);
  assert.ok(read(r.f.path('args')).trimEnd().endsWith(' ' + r.run.commit + ':refs/heads/main'));
  for (const field of ['source', 'target', 'index', 'dirty', 'files']) {
    const run = structuredClone(r.run);
    run.reports.proof[field] = hash('wrong');
    assert.equal((await reconcile(r.f.cfg, run, false)).uncertain, true, field);
  }
});

for (const stage of ['before ref', 'after ref', 'mode before send', 'index at gate']) {
  test('transfer interruption or edit at ' + stage + ' keeps both versions', async t => {
    const f = fixture(t, ['a'], { pushAfterTask: true });
    const dir = f.path('a');
    const c = separate();
    f.put('a/plan.md', plan.replace('<!-- workload: light -->', ''));
    f.put('a/source', c.base);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'inputs');
    f.connect('a');
    f.put('a/source', c.owner);
    f.put('fake', `#!/bin/sh
set -eu
sed -i 's/return input;/return total;/' source
sed -i 's/\\[ \\]/[x]/' plan.md
echo done > progress.md
git add plan.md progress.md source
git commit -qm done
`);
    const crash = stage.endsWith('ref');
    f.put('bin/git', `#!/bin/sh
set -eu
case "$*" in
  *"update-ref refs/heads/main "*)
    ${stage === 'before ref' ? ':' : '/usr/bin/git "$@"'}
    ${crash ? 'kill -KILL "$PPID"' : 'touch ../integrated'}
    exit 0;;
  *"show "*":./plan.md")
    if test -e ../integrated && test "${stage}" = "mode before send"; then chmod 600 plan.md; fi;;
  *"for-each-ref "*)
    if test -e ../integrated && test "${stage}" = "index at gate"; then
      /usr/bin/git update-index --assume-unchanged source
    fi;;
  push*) touch ../sent; exit 0;;
esac
exec /usr/bin/git "$@"
`);
    const p = f.start('once');
    assert.equal(await p.exit, crash ? 'SIGKILL' : 0, p.output);
    await f.start('once').success();
    const [run] = f.runs();
    assert.equal(f.runs().length, 1);
    assert.equal(f.state().blocks[run.planId], run.runId);
    assert.equal(existsSync(f.path('sent')), false);
    assert.equal(read(f.path('a/source')), c.mixed);
    assert.equal(read(run.reports.checkout + '/source'), c.task);
    if (crash) {
      const backup = f.path('a/.git/autopilot-' + run.runId);
      assert.equal(read(backup + '/old-2'), c.owner);
      assert.equal(existsSync(backup + '/index.old'), true);
    }
  });
}

test('failed clean check after commit cannot authorize integration', async t => {
  blocked(await runCase(t, { ...separate(), after: 'exit 1' }));
});

test('missing local import of a declared test is identified before expensive execution', async t => {
  const f = fixture(t, ['a']);
  const root = f.path('a');
  f.put('a/plan.md', '### Task 1: Inputs\n- [ ] node --test check.mjs\n');
  f.put('a/check.mjs', "import './helper.mjs';\n");
  f.put('a/helper.mjs', "import './local.mjs';\n");
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'inputs');
  f.put('a/local.mjs', 'private-marker');
  f.put('fake', '#!/bin/sh\nexit 1\n');
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.process, null);
  assert.match(f.state().plans[run.planId].reason, /local\.mjs/);
  assert.equal(JSON.stringify(f.state()).includes('private-marker'), false);
  assert.equal(existsSync(f.path('sent')), false);
});

test('known chat dependency is checked in the committed tree before startup', async t => {
  const f = fixture(t, ['a']);
  const root = f.path('a');
  mkdirSync(f.path('a/test'));
  mkdirSync(f.path('a/web'));
  f.put('a/plan.md', '### Task 1: Chat\n- [ ] Edit web/chat.mjs\n');
  f.put('a/' + file, 'export const start = () => unavailable();\n');
  f.put('a/test/chat-steer-transport.test.mjs', `import { test } from 'node:test';
import { start } from '../web/chat.mjs';
test('two clarifications reach the same turn', start);
`);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'inputs');
  f.put('a/' + file, 'export const start = () => "private-marker";\n');
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(run.process, null);
  assert.match(f.state().plans[run.planId].reason, /web\/chat\.mjs/);
  assert.equal(JSON.stringify(f.state()).includes('private-marker'), false);
  assert.equal(existsSync(run.reports.checkout), false);
});

test('no local bytes enter Git objects through a successful transfer', async t => {
  const c = separate();
  const r = await runCase(t, c);
  reachedShim(r);
  for (const text of [c.owner, c.mixed]) {
    const id = execFileSync('git', ['hash-object', '--stdin'], { cwd: r.dir, input: text, encoding: 'utf8' }).trim();
    assert.notEqual(spawnSync('git', ['cat-file', '-e', id], { cwd: r.dir }).status, 0);
  }
  assert.doesNotMatch(JSON.stringify(r.state) + read(r.run.reports.log), /const localOnly/);
});

test('private index must contain exactly the expected entries and flags', async t => {
  blocked(await runCase(t, { ...separate(), setup(f) {
    const shim = read(f.path('bin/git'));
    f.put('bin/git', shim.replace('if test "$1"', `case "$*" in
  *"update-index -z --index-info"*)
    /usr/bin/git "$@" || exit 1
    exec /usr/bin/git update-index --assume-unchanged plan.md;;
esac
if test "$1"`));
  } }));
});

for (const when of ['unreadable Git status', 'index changed after reservation']) {
  test('review: no shared execution with ' + when, async t => {
    const f = fixture(t, ['a'], { pushAfterTask: true });
    const bare = f.connect('a');
    const base = git(bare, 'rev-parse', 'main');
    if (when === 'unreadable Git status') {
      f.put('a/private', 'owner');
      f.put('bin/git', read(f.path('bin/git')).replace('#!/bin/sh', `#!/bin/sh
if test "$1" = status; then exit 128; fi`));
    } else {
      f.put('host.mjs', read(f.path('host.mjs')) + `
        import { execFileSync } from 'node:child_process';
        const rename = fs.renameSync;
        fs.renameSync = (src, dest) => {
          rename(src, dest);
          if (dest.endsWith('/workers/state.json') && JSON.parse(read(dest)).events.at(-1).type === 'assigned') {
            fs.writeFileSync('a/private', 'owner');
            execFileSync('git', ['-C', 'a', 'add', 'private']);
          }
        };
        syncBuiltinESMExports();
      `);
    }
    await f.start('once').success();
    const [run] = f.runs();
    assert.equal(read(f.path('a/private')), 'owner');
    assert.equal(existsSync(f.path('calls')), false);
    assert.equal(run.process, null);
    assert.equal(f.state().blocks[run.planId], run.runId);
    assert.equal(git(f.path('a'), 'rev-parse', 'HEAD'), base);
    assert.equal(git(bare, 'rev-parse', 'main'), base);
    assert.ok(!existsSync(run.tmpDir));
  });
}

test('review: revoked project cannot integrate the private commit', async t => {
  blocked(await runCase(t, { ...separate(), setup(f) {
    f.put('revoked', JSON.stringify({ ...f.cfg, projects: [] }));
  }, after: 'cp "$d/revoked" "$d/config.json"' }));
});

test('review: swapping a parent at link time cannot redirect a transfer', async t => {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('a');
  mkdirSync(f.path('a/out'));
  mkdirSync(f.path('elsewhere'));
  f.put('a/out/keep', 'tracked\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'inputs');
  const bare = f.connect('a');
  const base = git(bare, 'rev-parse', 'main');
  f.put('a/private', 'owner');
  f.put('fake', read(f.path('fake')).replace('git commit -qm done',
    'echo task > out/new; git add out/new; git commit -qm done'));
  f.put('host.mjs', read(f.path('host.mjs')) + `
    const link = fs.linkSync;
    fs.linkSync = (src, dest) => {
      if (dest.endsWith('/new')) {
        fs.renameSync('a/out', 'a/saved');
        fs.symlinkSync('../elsewhere', 'a/out');
      }
      link(src, dest);
    };
    syncBuiltinESMExports();
  `);
  await f.start('once').success();
  const [run] = f.runs();
  assert.equal(read(f.path('a/saved/keep')), 'tracked\n');
  assert.equal(existsSync(f.path('elsewhere/new')), false);
  assert.equal(f.state().blocks[run.planId], run.runId);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
  assert.equal(git(bare, 'rev-parse', 'main'), base);
});

test('review: repository diff settings cannot hide an intermediate gitlink', async t => {
  blocked(await runCase(t, { ...separate(), setup(f, dir) {
    git(dir, 'config', 'diff.ignoreSubmodules', 'all');
  }, before: `git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),module"
git commit -qm gitlink
git update-index --force-remove module` }));
});

test('new PNG and large append-only journal survive isolated delivery', async t => {
  await runCase(t, { ...braces('    }'), success: true, largeJournal: true,
    action: 'printf "\\211PNG\\015\\012\\032\\012\\000" > preview.png; git add preview.png' });
});

test('af08ace → 96f33f3 reports a forbidden log, not an owner edit', async t => {
  const f = logFixture(t, false);
  await f.start('once').success();
  const [r] = f.runs();
  const reason = f.state().plans[r.planId].reason;
  assert.match(reason, /baseline\.log\.gz.*NUL/);
  assert.doesNotMatch(reason, /локальных правок|private-content/);
  assert.equal(git(f.dir, 'ls-files', '-sv'), f.index);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), r.revision);
  assert.equal(git(f.bare, 'rev-parse', 'main'), r.revision);
  assert.equal(read(f.path('a/progress.md')).length, f.journal.length);
  assert.equal(git(r.reports.checkout, 'log', '-1', '--format=%s'), '96f33f3');
  f.verifyOwner();
});
