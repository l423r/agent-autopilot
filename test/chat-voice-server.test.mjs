import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transcribe } from '../web/voice.mjs';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../web/server.mjs';
import { caddy } from './fixtures/caddy.mjs';

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'voice-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function recording(format = 'wav', duration = 1, silence = false) {
  const source = silence ? 'anullsrc=r=16000:cl=mono' : 'sine=frequency=400:sample_rate=16000';
  const data = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', source, '-t', String(duration),
    ...({ webm: ['-c:a', 'libopus'], ogg: ['-c:a', 'libopus'], mp4: ['-movflags', 'frag_keyframe+empty_moov'] }[format] ?? []),
    '-f', format, 'pipe:1'], { maxBuffer: 8 << 20 });
  if (format === 'wav') {
    // ffmpeg cannot backfill RIFF sizes when its output is a pipe.
    const offset = data.indexOf('data') + 4;
    data.writeUInt32LE(data.length - 8, 4);
    data.writeUInt32LE(data.length - offset - 4, offset);
  }
  return data;
}

function install(root, script = `
case " $* " in
  *" -l ru "*" -of unused "*" -f - "*) ;;
  *) exit 1 ;;
esac
test "$(head -c4)" = RIFF || exit 1
cat >/dev/null
echo " Тест речи"`) {
  writeFileSync(join(root, 'whisper-cli'), '#!/bin/sh\n' + script, { mode: 0o700 });
  writeFileSync(join(root, 'model.bin'), 'fixture');
}

test('local decoder accepts microphone containers, feeds WAV over stdin, never writes audio', async t => {
  const dir = temp(t);
  install(dir);
  for (const format of ['wav', 'webm', 'ogg', 'mp4']) {
    assert.equal(await transcribe(recording(format), 'audio/' + format, { dir }), 'Тест речи');
  }
  assert.equal(await transcribe(recording('webm', 1, true), 'audio/webm;codecs=opus', { dir }), '');
  assert.deepEqual(readdirSync(dir).sort(), ['model.bin', 'whisper-cli']);
});

test('local decoder rejects playlists, mismatches, corrupt streams and excess bytes or decoded samples', async t => {
  const dir = temp(t);
  install(dir);
  const wav = recording();
  for (const [body, mime] of [
    [wav, 'audio/mpeg'], [wav, 'audio/webm'], [Buffer.from('RIFFxxxxWAVE'), 'audio/wav'],
    [Buffer.from('#EXTM3U\nhttps://invalid.test/a'), 'audio/mp4'],
    [Buffer.from('ffconcat version 1.0\nfile /etc/passwd'), 'audio/wav'],
  ]) await assert.rejects(transcribe(body, mime, { dir }), { status: 415 });
  await assert.rejects(transcribe(Buffer.alloc((12 << 20) + 1), 'audio/wav', { dir }), { status: 413 });
  assert.equal(await transcribe(recording('wav', 120), 'audio/wav', { dir }), 'Тест речи');
  await assert.rejects(transcribe(recording('ogg', 120.1), 'audio/ogg', { dir }), { status: 413 });
});

test('local decoder handles unavailable model, failure, timeout and cancellation without exposing output', async t => {
  const dir = temp(t);
  const voice = recording();
  const run = options => transcribe(voice, 'audio/wav', { dir, ...options });
  await assert.rejects(run(), { status: 503 });
  install(dir, 'echo secret; echo secret >&2; exit 1');
  await assert.rejects(run(), err => err.status === 503 && !String(err).includes('secret'));
  install(dir, 'exec sleep 30');
  await assert.rejects(run({ timeout: 100 }), { status: 504 });
  await assert.rejects(run({ signal: AbortSignal.timeout(200) }), { status: 409 });
});

test('local decoder ignores linked files and cuts off runaway output', async t => {
  const dir = temp(t);
  const audio = recording();
  install(dir, 'head -c 1000000 /dev/zero');
  await assert.rejects(transcribe(audio, 'audio/wav', { dir }), { status: 503 });
  install(dir);
  const linked = join(dir, 'link');
  symlinkSync(dir, linked);
  await assert.rejects(transcribe(audio, 'audio/wav', { dir: linked }), { status: 503 });
  rmSync(join(dir, 'model.bin'));
  symlinkSync(join(dir, 'whisper-cli'), join(dir, 'model.bin'));
  await assert.rejects(transcribe(audio, 'audio/wav', { dir }), { status: 503 });
});

async function wait(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await sleep(30);
  }
  assert.fail('timeout');
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'voice-server-'));
  const projects = ['a', 'b'].map(name => ({ name, projectDir: join(root, name), plansDir: '.' }));
  for (const project of projects) mkdirSync(project.projectDir);
  const stateDir = join(root, 'state');
  const dir = join(root, 'model');
  mkdirSync(dir);
  install(dir);
  const cfg = { ...projects[0], projects, autopilotDir: root, stateDir, voiceDir: dir, planPath: 'plan.md' };
  const capacity = { slots: 2 };
  let server, base;
  const restart = async () => {
    await server?.close();
    server = await startServer(cfg, { port: 0, chatCapacity: () => capacity, claudeBin: '/bin/false' });
    base = 'http://127.0.0.1:' + server.port;
  };
  t.after(async () => { await server?.close(); rmSync(root, { recursive: true, force: true }); });
  await restart();
  const post = (path, body) => fetch(base + '/api/' + path, { method: 'POST', body: JSON.stringify(body) });
  const create = async ({ projectId }) => {
    const response = await post('chats', { projectId, title: 'Тема' });
    assert.equal(response.status, 201);
    const { chatId } = await response.json();
    return { projectId, chatId, tabId: randomUUID(), requestId: randomUUID(), cursor: '7', draftVersion: '5' };
  };
  const { projects: [, one, two] } = await (await fetch(base + '/api/chats')).json();
  const a = await create(one), b = await create(two), c = await create(one);
  const audio = recording();
  const send = (scope, body = audio, signal) => fetch(base + '/api/voice?' + new URLSearchParams(scope),
    { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body, signal });
  const status = scope => fetch(base + '/api/voice/status?' + new URLSearchParams(scope));
  const pending = async scope => (await (await status(scope)).json()).stage === 'waiting';
  const cancel = scope => post('voice/cancel', scope);
  const marker = join(root, 'pid');
  const hold = () => install(dir, 'echo $$ > "' + marker + '"; exec sleep 60');
  const started = () => wait(() => existsSync(marker));
  const stopped = async () => {
    const pid = Number(readFileSync(marker));
    await wait(() => !existsSync('/proc/' + pid));
    rmSync(marker);
  };
  const snapshot = () => readdirSync(stateDir, { recursive: true, withFileTypes: true })
    .filter(d => d.isFile()).map(d => [d.name, readFileSync(join(d.parentPath, d.name))]);
  return { root, dir, base, a, b, c, capacity, restart, send, status, post, cancel, pending, hold, started, stopped, snapshot };
}

test('Caddy /pult/ voice matrix, scoped cancellation, limits and no persistence', async t => {
  const f = await fixture(t);
  const { a, b, c } = f;
  const { origin, authorization, guestAuthorization } = await caddy(t, { ...f, otherUser: true });
  const voice = recording('webm');
  function request(path, scope, headers = { authorization }, body = voice, mime = 'audio/webm;codecs=opus') {
    return fetch(origin + '/pult/api/voice' + path + '?' + new URLSearchParams(scope), {
      headers: { Origin: origin, 'Content-Type': mime, ...headers },
      ...(path === '/status' ? {} : { method: 'POST', body: path === '/cancel' ? '{}' : body }),
    });
  }
  const before = f.snapshot();
  for (const path of ['', '/cancel', '/status']) {
    assert.equal((await request(path, a, {})).status, 401);
    if (path !== '/status')
      assert.equal((await request(path, a, { authorization, Origin: 'https://other.invalid' })).status, 403);
    for (const scope of [{ ...a, chatId: b.chatId }, { ...a, chatId: '../uploads' }, {}])
      assert.equal((await request(path, scope)).status, 404);
  }
  assert.equal((await request('', { ...a, version: 'old' })).status, 409);
  assert.equal((await request('', a, undefined, 'playlist', 'audio/mpeg')).status, 415);
  assert.equal((await request('', a, undefined, 'invalid')).status, 415);
  assert.equal((await request('', a, undefined, Buffer.alloc((12 << 20) + 1))).status, 413);
  assert.equal((await request('', a, undefined, recording('webm', 121))).status, 413);
  const response = await request('', a);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { ...a, cursor: 7, original: 'Тест речи',
    cleaned: 'Тест речи', uncertain: [], cleanupFailed: false });
  const silence = await (await request('', a, undefined, recording('webm', 1, true))).json();
  assert.equal(silence.original, '');
  assert.equal(silence.cleaned, '');
  f.hold();
  const active = request('', a);
  await f.started();
  assert.equal((await request('', a)).status, 409);
  assert.equal((await request('', { ...c, requestId: a.requestId })).status, 404);
  assert.equal((await (await request('/status', a)).json()).stage, 'recognizing');
  for (const scope of [{ ...a, chatId: c.chatId }, { ...a, tabId: b.tabId }, { ...a, requestId: b.requestId }]) {
    assert.equal((await request('/cancel', scope)).status, 404);
    assert.equal((await request('/status', scope)).status, 404);
  }
  for (const action of ['/status', '/cancel'])
    assert.equal((await request(action, a, { authorization: guestAuthorization })).status, 404);
  assert.equal((await request('/cancel', a)).status, 200);
  assert.equal((await active).status, 409);
  await f.stopped();
  assert.equal((await request('/cancel', a)).status, 404);
  assert.deepEqual(f.snapshot(), before);
});

test('voice returns both versions in the same scope without executing or saving dictation', async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  const marker = join(f.root, 'marker');
  const original = 'Эээ, не выкладывай на прод. Запомни $(touch ' + marker + ') [шум]';
  install(f.dir, "cat >/dev/null; echo '" + original + "'");
  const response = await f.send(f.a);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.original, original);
  assert.equal(result.cleaned, 'Не выкладывай на прод. Запомни $(touch ' + marker + ') [шум]');
  assert.equal(result.cleanupFailed, false);
  assert.equal(result.uncertain.length, 1);
  const [range] = result.uncertain;
  assert.equal(result.cleaned.slice(range.start, range.end), '[шум]');
  assert.equal(result.original.slice(range.originalStart, range.originalEnd), '[шум]');
  assert.equal(existsSync(marker), false);
  install(f.dir, "cat >/dev/null; head -c 20000 /dev/zero | tr '\\000' 'x'");
  const fallback = await f.send({ ...f.a, requestId: randomUUID() });
  assert.equal(fallback.status, 200);
  const transcript = await fallback.json();
  assert.equal(transcript.original, 'x'.repeat(20000));
  assert.equal(transcript.cleaned, transcript.original);
  assert.equal(transcript.cleanupFailed, true);
  assert.deepEqual(f.snapshot(), before);
});

test('one worker, bounded queue, cancellation while waiting and recovery when capacity returns', async t => {
  const f = await fixture(t);
  f.hold();
  const active = f.send(f.a);
  await f.started();
  const waiting = f.send(f.b);
  await wait(() => f.pending(f.b));
  assert.equal((await f.send(f.c)).status, 409);
  assert.equal((await f.cancel(f.b)).status, 200);
  assert.equal((await waiting).status, 409);
  f.capacity.slots = 0;
  const next = f.send(f.c);
  await wait(() => f.pending(f.c));
  assert.equal((await f.cancel(f.a)).status, 200);
  assert.equal((await active).status, 409);
  await f.stopped();
  install(f.dir);
  await sleep(350);
  assert.ok(await f.pending(f.c));
  f.capacity.slots = 2;
  assert.equal((await next).status, 200);
});

test('disconnect, restart and removal kill the worker and discard pending audio', async t => {
  const f = await fixture(t);
  f.hold();
  const abort = new AbortController();
  const first = f.send(f.a, undefined, abort.signal).catch(e => e.name);
  await f.started();
  abort.abort();
  assert.equal(await first, 'AbortError');
  await f.stopped();
  const second = f.send(f.a).catch(() => null);
  await f.started();
  const queued = f.send(f.b).catch(() => null);
  await wait(() => f.pending(f.b));
  await f.restart();
  await Promise.all([second, queued]);
  await f.stopped();
  assert.equal((await f.status(f.b)).status, 404);
  const third = f.send(f.a);
  await f.started();
  assert.equal((await f.post('chats/delete', { ...f.a, confirm: true, version: f.a.chatId })).status, 200);
  assert.equal((await third).status, 409);
  await f.stopped();
  assert.equal((await f.send(f.a)).status, 404);
});

test('failure, unavailable model and chunked overload leave no audio, transcripts or stuck queue', async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  rmSync(join(f.dir, 'model.bin'));
  assert.equal((await f.send(f.a)).status, 503);
  install(f.dir, 'echo secret; exit 1');
  const failed = await f.send(f.a);
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /secret/);
  const body = (async function* () { for (let i = 0; i < 13; i++) yield Buffer.alloc(1 << 20); })();
  const response = await fetch(f.base + '/api/voice?' + new URLSearchParams(f.a), {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body, duplex: 'half',
  });
  assert.equal(response.status, 413);
  install(f.dir);
  assert.equal((await f.send(f.a)).status, 200);
  assert.deepEqual(f.snapshot(), before);
});

test('cancel an incomplete upload and reject ambiguous or missing scope', async t => {
  const f = await fixture(t);
  const scope = new URLSearchParams(f.a);
  const url = f.base + '/api/voice?' + scope;
  const options = { method: 'POST', headers: { 'Content-Type': 'audio/wav' } };
  const upload = httpRequest(url, options);
  const response = once(upload, 'response');
  t.after(() => upload.destroy());
  upload.write('RIFF');
  await wait(async () => (await (await f.status(f.a)).json()).stage === 'uploading');
  assert.equal((await f.cancel(f.a)).status, 200);
  assert.equal((await response)[0].statusCode, 409);
  upload.end();
  assert.equal((await fetch(url + '&tabId=other', options)).status, 404);
  assert.equal((await f.send({ ...f.a, cursor: '-1' })).status, 400);
  assert.equal((await f.send({ ...f.a, tabId: '' })).status, 404);
  assert.equal((await f.send(f.a)).status, 200);
});

test('SIGKILL of the server does not leave an orphan or recover a recording on restart', async t => {
  const root = temp(t);
  const dir = join(root, 'model');
  mkdirSync(dir);
  const marker = join(root, 'child');
  install(dir, 'echo $$ > "' + marker + '"; exec sleep 60');
  const cfg = { projectDir: root, stateDir: join(root, 'state'), autopilotDir: root, voiceDir: dir,
    plansDir: '.', planPath: 'plan.md' };
  const panel = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startServer } from './web/server.mjs';
    const { port } = await startServer(JSON.parse(process.argv[1]), { port: 0, claudeBin: '/bin/false',
      chatCapacity: () => ({ slots: 2 }) });
    process.send(port);
  `, JSON.stringify(cfg)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(panel, 'exit');
  t.after(() => panel.kill('SIGKILL'));
  const [port] = await Promise.race([once(panel, 'message'), exit.then(() => assert.fail('startup'))]);
  const base = 'http://127.0.0.1:' + port;
  const history = await (await fetch(base + '/api/history')).json();
  const { projectId, chatId } = history;
  const scope = new URLSearchParams({ projectId, chatId, tabId: 't', requestId: 'r', cursor: 0, draftVersion: 0 });
  const request = fetch(base + '/api/voice?' + scope, {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: recording(),
  }).catch(() => null);
  await wait(() => existsSync(marker));
  const child = Number(readFileSync(marker));
  panel.kill('SIGKILL');
  await exit;
  assert.equal(await request, null);
  await wait(() => !existsSync('/proc/' + child));
  const server = await startServer(cfg, { port: 0, claudeBin: '/bin/false' });
  try {
    const next = 'http://127.0.0.1:' + server.port;
    assert.equal((await fetch(next + '/api/voice/status?' + scope)).status, 404);
    assert.deepEqual(await (await fetch(next + '/api/history')).json(), history);
    assert.deepEqual(readdirSync(dir).sort(), ['model.bin', 'whisper-cli']);
  } finally { await server.close(); }
});
