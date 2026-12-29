import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

// Collect declarations, including test matrix expansions, without running a second suite.
const names = globalThis.registeredNames = [];
const source = 'export function test(name){globalThis.registeredNames.push(name)}; export default test;';
registerHooks({resolve(id, context, next) {
  if (id === 'node:test') return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)};
  return next(id,context);
}});
const [key, ...args] = process.argv.slice(2);
const pattern = new RegExp(args.find(arg => arg.startsWith('--test-name-pattern='))?.slice(20) ?? '');
const expected = [];
for (const file of args.filter(arg => arg.endsWith('.mjs'))) {
  await import(resolve(file));
  const selected = names.splice(0).filter(name => pattern.test(name));
  assert.ok(selected.length, file);
  expected.push(...selected);
  console.log(file, selected.length);
}
assert.ok(expected.length);
if (key === 'list') {
  console.log('Expected', expected.length);
} else {
  const tap = readFileSync(new URL(key + '.log', import.meta.url), 'utf8');
  const actual = Array.from(tap.matchAll(/^ok (\d+) - (.*)$/gm), ([_,i,name],idx) => {
    assert.equal(+i, idx + 1);
    return name.replaceAll('\\#','#');
  });
  assert.deepEqual(actual.sort(), expected.sort());
  assert.ok(tap.includes('1..'+expected.length+'\n# tests '+expected.length+'\n# suites 0\n# pass '+expected.length+
    '\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'));
  assert.doesNotMatch(tap, /^(not ok|Bail out!)/m);
  const peak = tap.match(/peak_rss_bytes (\d+) memory_stop False exit 0\n$/);
  assert.ok(+peak?.[1] > 0);
  assert.equal(readFileSync(new URL(key + '.rss.log', import.meta.url), 'utf8').trim().split(' ').at(-1), peak[1]);
  const files = [...tap.matchAll(/^([a-f0-9]{64}) ((?:lib|test|scripts|web|docs)\/.*)$/gm)];
  for (const [,hash,file] of files)
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), hash, file);
  console.log(key, actual.length, 'TAP exact names, multiplicity, ordinals, counts, exit 0, peak RSS', peak[1], 'SHA-256 OK', files.length);
}
