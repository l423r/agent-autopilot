import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { tap } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const script = fileURLToPath(import.meta.url);
const dimensions = ['task', 'stage', 'role', 'version', 'tree', 'config', 'dependencies',
  'environment', 'setup', 'data', 'isolation', 'build', 'review', 'purpose'];
const switches = ['independent', 'separate', 'stability', 'sideEffects'];

function fields(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).some(k => !allowed.includes(k)))
    throw Error('Invalid or unsupported fields');
}

function validate(request) {
  fields(request, ['context', 'checks']);
  const { checks, context = {} } = request;
  fields(context, dimensions);
  if (!Array.isArray(checks) || !checks.length) throw Error('Expected non-empty checks');
  const ids = new Set();
  for (const check of checks) {
    fields(check, ['id', 'files', 'context', 'env', 'flags', 'filter', ...switches]);
    const { id, files, flags = [], env = {}, filter, context: overrides = {} } = check;
    fields(overrides, dimensions);
    fields(env, ['TZ', 'LANG', 'LC_ALL', 'TMPDIR', 'NODE_ENV']);
    if (Object.values(env).some(v => typeof v !== 'string' || v.includes('\0'))
        || switches.some(k => k in check && typeof check[k] !== 'boolean'))
      throw Error('Invalid environment or switch');
    if (!Array.isArray(flags) || flags.some(f => typeof f !== 'string' || !/^--test-(concurrency|timeout)=[1-9]\d*$/.test(f))
        || (filter !== undefined && (typeof filter !== 'string' || !filter || filter.includes('\0'))))
      throw Error('Invalid Node test options');
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) throw Error('Expected unique requirement id');
    ids.add(id);
    if (!Array.isArray(files) || !files.length || new Set(files).size !== files.length)
      throw Error('Expected a non-empty list of distinct files');
    for (const file of files) {
      if (typeof file !== 'string' || !/^(?:[\w][\w.-]*\/)*[\w][\w.-]*\.test\.[cm]?js$/.test(file)
          || realpathSync(file) !== resolve(file) || !statSync(file).isFile())
        throw Error('Expected a local Node test file');
    }
  }
}

function barriers(check) {
  const keys = dimensions.filter(key => {
    const value = check.context[key];
    return typeof value !== 'string' || !value.trim() || /^(unknown|\?|unsure)$/i.test(value.trim());
  });
  if (check.context.purpose !== 'targeted') keys.push('purpose');
  if (check.independent !== true) keys.push('independent');
  return [...keys, ...switches.slice(1).filter(key => check[key])];
}

// Adjacent only: never move a later requirement ahead of a setup or review boundary.
export function planBatches({ context, checks }) {
  const groups = [];
  let previous;
  for (const raw of checks) {
    const check = { env: {}, flags: [], ...raw, context: { ...context, ...raw.context } };
    const reasons = barriers(check);
    if (previous) {
      reasons.push(...barriers(previous));
      for (const key of dimensions) if (previous.context[key] !== check.context[key]) reasons.push(key);
      for (const key of ['env', 'flags', 'filter']) {
        if (!isDeepStrictEqual(previous[key], check[key])) reasons.push(key);
      }
    }
    if (!previous || reasons.length) groups.push({ reasons: [...new Set(reasons)], checks: [] });
    groups.at(-1).checks.push(check);
    previous = check;
  }
  return groups;
}

// Include dirty, untracked and ignored inputs (also installed dependencies).
// Compare inode and nanosecond change times without reading file contents.
function snapshot() {
  const hash = createHash('sha256');
  function visit(dir) {
    for (const name of readdirSync(dir).sort()) {
      if (dir === '.' && name === '.git') {
        const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD']);
        if (head.status !== 0) throw Error('Unknown revision');
        hash.update(head.stdout);
        continue;
      }
      const path = join(dir, name);
      const s = lstatSync(path, { bigint: true });
      hash.update(JSON.stringify([path, String(s.ino), String(s.size), String(s.ctimeNs), String(s.mtimeNs)]));
      if (s.isDirectory()) visit(path);
      else if (s.isSymbolicLink()) {
        if (relative('.', realpathSync(path)).startsWith('..')) throw Error('External input');
      } else if (!s.isFile()) throw Error('Unknown input');
    }
  }
  try {
    visit('.');
    return hash.digest('hex');
  } catch { return null; }
}

// Node may count an empty filtered file as a passing wrapper. Use test events
// for file coverage, independently of names and diagnostic text in TAP.
export default async function* reporter(events) {
  const covered = new Set();
  const fileEntries = new Map();
  async function* observe() {
    for await (const event of events) {
      const { type, data } = event;
      // Node enqueues the file wrapper once. An actual test with the
      // same name has its own enqueue event even at line 1, column 1.
      if (type === 'test:enqueue' && data.file && resolve(data.name) === resolve(data.file))
        fileEntries.set(data.file, (fileEntries.get(data.file) ?? 0) + 1);
      if (type === 'test:pass' && data.file && !data.skip && !data.todo &&
          data.details.type !== 'suite' && (resolve(data.name) !== resolve(data.file) || fileEntries.get(data.file) > 1))
        covered.add(relative('.', data.file));
      yield event;
    }
  }
  yield* tap(observe());
  writeFileSync(3, JSON.stringify([...covered]));
}

export function completeTap(text) {
  const summary = /^1\.\.(\d+)\n# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n# fail 0\n# cancelled 0\n# skipped (\d+)\n# todo (\d+)\n# duration_ms \d+(?:\.\d+)?\n$/m.exec(text);
  if (!text.startsWith('TAP version 13\n') || !summary || !text.endsWith(summary[0]) ||
      /^(?:not ok |Bail out!)/m.test(text)) return false;
  const [, planned, tests, suites, passed, skipped, todo] = summary.map(Number);
  if (text.match(/^1\.\./gm)?.length !== 1 || text.match(/^ *ok \d+ /gm)?.length !== tests + suites)
    return false;
  const numbers = [...text.matchAll(/^ok (\d+) /gm)];
  return passed > 0 && passed + skipped + todo === tests && numbers.length === planned
    && numbers.every((m, i) => Number(m[1]) === i + 1);
}

function execute(checks, reasons) {
  const files = [...new Set(checks.flatMap(check => check.files))];
  const requirements = checks.map(({ id, files }) => ({ id, files }));
  const { flags, filter, env } = checks[0];
  const args = ['--test', '--test-reporter=' + script, ...flags];
  if (filter) args.push('--test-name-pattern=' + filter);
  const run = spawnSync(process.execPath, [...args, ...files], {
    env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit', 'pipe'],
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  if (run.stdout) process.stderr.write(run.stdout);
  const covered = new Set(JSON.parse(run.output?.[3] || '[]'));
  const missing = files.filter(file => !covered.has(file));
  const complete = completeTap(run.stdout || '');
  if (run.error || run.status !== 0 || !complete || missing.length) process.exitCode = 1;
  return { reasons, files, requirements, exit: run.status, complete, missing };
}

function main(request) {
  validate(request);
  const groups = planBatches(request);
  const baseline = groups.some(g => g.checks.length > 1) && snapshot();
  const batches = [];
  for (const { checks, reasons } of groups) {
    if (checks.length === 1) {
      batches.push(execute(checks, reasons));
      continue;
    }
    if (baseline && baseline === snapshot()) {
      const result = execute(checks, reasons);
      batches.push(result);
      if (baseline === snapshot()) continue;
      result.invalidated = true;
    }
    for (const check of checks) batches.push(execute([check], [...reasons, 'tree']));
  }
  console.log(JSON.stringify({ batches }));
}

if (process.argv[1] === script) {
  try {
    if (process.argv.length !== 2) throw Error('Expected JSON on stdin');
    main(JSON.parse(readFileSync(0, 'utf8')));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
