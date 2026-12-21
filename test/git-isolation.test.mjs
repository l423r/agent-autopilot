import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { inspectTree, reconcile } from '../lib/worker-git.mjs';
import { fixture, git, plan, read } from './fixtures/parallel.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const file = 'web/chat.mjs';
const check = `import assert from 'node:assert/strict';
import { answer } from './web/chat.mjs';
assert.equal(answer(), 42);
`;

// One real dispatcher iteration, with the fixture's recording-only Git shim.
// The executor stages the task version separately from its working copy.
async function runCase(t, { base, owner, task, mixed, capture = false, dependent = false }) {
  const f = fixture(t, ['a'], { pushAfterTask: true });
  const dir = f.path('a');
  mkdirSync(f.path('a/web'));
  const markdown = plan.replace('<!-- workload: light -->', '') + '- [ ] verify\n';
  f.put('a/plan.md', markdown);
  writeFileSync(f.path('a/' + file), base);
  f.put('a/check.mjs', check);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  const revision = git(dir, 'rev-parse', 'HEAD');
  const origin = f.path('origin.git');
  git(dir, 'clone', '-q', '--bare', '.', origin);
  git(dir, 'remote', 'add', 'origin', origin);
  f.put('a/' + file, owner);
  f.put('task', task);
  f.put('mixed', mixed);
  f.put('fake', `#!/bin/sh
set -eu
${capture ? `git add web/chat.mjs
git commit -qm capture
git restore --source HEAD^ --staged web/chat.mjs
git commit -qm undo` : ''}
cat ../task > web/chat.mjs
git add web/chat.mjs
cat ../mixed > web/chat.mjs
unset NODE_TEST_CONTEXT
node --test check.mjs
sed -i 's/\\[ \\]/[x]/' plan.md
echo passed > progress.md
git add plan.md progress.md
git commit -qm done
`);
  await f.start('once').success();
  const state = f.state();
  const [run] = Object.values(state.runs);
  assert.equal(run.result, 'ok');
  assert.match(read(run.reports.log), /# pass 1/);
  assert.equal(run.revision, revision);
  assert.equal(run.commit, git(dir, 'rev-parse', 'HEAD'));
  assert.equal(git(dir, 'show', 'HEAD:plan.md'), markdown.replaceAll('[ ]', '[x]').trimEnd());
  assert.equal(git(dir, 'show', 'HEAD:progress.md'), 'passed');
  const saved = execFileSync('git', ['show', 'HEAD:' + file], { cwd: dir, encoding: 'utf8' });
  assert.equal(saved, task);
  assert.equal(read(f.path('a/' + file)), mixed);
  assert.equal(git(dir, 'diff', '--cached'), '');
  assert.equal(git(origin, 'rev-parse', 'main'), revision);
  const clean = f.path('clean');
  git(dir, 'clone', '-q', '.', clean);
  assert.equal(git(clean, 'rev-parse', 'HEAD'), run.commit);
  assert.equal(git(clean, 'status', '--porcelain'), '');
  const replay = spawnSync(process.execPath, ['--test', 'check.mjs'], {
    cwd: clean, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.equal(replay.status, dependent ? 1 : 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, dependent ? /localOnly is not defined/ : /# pass 1/);
  const tree = await inspectTree(run, run.locks);
  assert.notEqual(tree.dirty, run.reports.dirty);
  assert.equal(run.reports.ownerV1[0].text, hash(owner));
  const result = await reconcile(f.cfg, run, false, run.result);
  assert.equal(result.done, true);
  return { f, dir, state, run, result };
}

function blocked({ f, state, run, result }) {
  assert.equal(result.dirtyConflict, true);
  assert.equal(result.uncertain, true);
  assert.equal(state.blocks[run.planId], run.runId);
  assert.equal(state.plans[run.planId].status, 'halted');
  assert.match(state.plans[run.planId].reason, /локальных правок Git/);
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
  const r = await runCase(t, c);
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
  if (same) blocked(r); // Characterize the false positive until Task 2.
  else reachedShim(r);
});

test('chat-steer Task 6: competing edits of the same return statement', async t => {
  const c = braces('    };');
  c.owner = c.owner.replace('return value + 3;', 'return 99;');
  c.mixed = c.mixed.replace('return value + 3;', 'return 99;');
  const r = await runCase(t, c);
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
  blocked(r);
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
  blocked(r); // Task 2 should accept the verified round trip.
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
  c.mixed = c.task;
  const r = await runCase(t, c);
  assert.equal(git(r.dir, 'status', '--porcelain'), '');
  blocked(r);
});

test('intermediate capture and undo pollute history even with an exact final tree', async t => {
  const c = separate();
  const r = await runCase(t, { ...c, capture: true });
  assert.equal(git(r.dir, 'show', 'HEAD~2:' + file), c.owner.trimEnd());
  assert.equal(git(r.dir, 'show', 'HEAD~1:' + file), c.base.trimEnd());
  restore(r, c);
  blocked(r);
});

test('mixed-only success can reach the transfer shim despite a broken clean commit', async t => {
  const c = separate(true);
  const r = await runCase(t, { ...c, dependent: true });
  restore(r, c);
  reachedShim(r); // Task 2 must stop this even though the owner's bytes survived.
});
