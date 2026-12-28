import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = 'scripts/pult-speed-release.mjs';
async function api() {
  assert.ok(existsSync(script), 'Нет процедуры постоянного запуска и возврата веб-версии');
  return import('../' + script);
}

test('Допуск к постоянному запуску привязан к двум пакетам, исходному подключению и ревизии', async () => {
  const { authorize, previous } = await api();
  const identity = { revision: 'a'.repeat(40), next: 'b'.repeat(64), fallback: 'c'.repeat(64), previous };
  const grant = { ...identity, owner: true, restartWeb: true, full: true, review: true, expires: Date.now() + 60000 };
  authorize(grant, identity);
  assert.throws(() => authorize(null, identity), /approval/);
  for (const key of Object.keys(grant)) {
    assert.throws(() => authorize({ ...grant, [key]: false, exception: true }, identity), /approval/, key);
  }
  assert.throws(() => authorize({ ...grant, expires: Date.now() - 1 }, identity), /approval/);
});

// Model power loss by replaying only durable state. The live adapter is
// separately exercised against real files, processes and mount namespaces.
function bench(saved = {}) {
  const s = structuredClone(saved), events = [];
  const snapshot = () => events.push(structuredClone(s));
  const io = {
    read: () => s.receipt,
    guarded: () => Boolean(s.guard),
    async original() { assert.ok(!s.detached); },
    save(r) { s.receipt = structuredClone(r); snapshot(); },
    async inspect() { assert.ok(!s.detached); return { revision: 'test' }; },
    approve() { if (s.revoked) throw Error('approval-required'); },
    prepare() { s.prepared = true; snapshot(); },
    guard(id) { assert.ok(!s.guard || s.guard === id); s.guard = id; snapshot(); },
    idle() { if (s.busy) throw Error('chat-active'); },
    backup() { s.backed = true; snapshot(); },
    async detach() {
      assert.equal(s.loaded, 'fallback');
      assert.ok(s.backed && s.guard);
      s.detached = true;
      snapshot();
    },
    mounted: () => !s.detached,
    select(key) { assert.ok(s.prepared && s.guard); s.unit = key; snapshot(); },
    reload() { s.loaded = s.unit; snapshot(); },
    restart(confirm) { assert.ok(s.guard); confirm?.(); s.active = s.loaded; snapshot(); },
    async health(key) { assert.equal(s.active, key); assert.equal(s.loaded, key); assert.ok(s.detached); },
    unlock(id) { if (s.guard) assert.equal(s.guard, id); delete s.guard; snapshot(); },
  };
  return { s, events, io };
}

test('Обрыв на каждом переходе установки и возврата позволяет восстановить прежнюю версию', async () => {
  const { transition } = await api();
  const { io, events } = bench();
  assert.equal((await transition('preflight', io)).phase, 'ready');
  assert.equal(events.length, 0);
  assert.equal((await transition('apply', io)).phase, 'applied');
  assert.equal((await transition('rollback', io)).phase, 'rolled-back');
  assert.ok(events.length >= 16);
  for (const saved of events) {
    const b = bench(saved);
    await assert.rejects(transition('apply', b.io), /already-requested/);
    await transition('rollback', b.io);
    assert.ok(!b.s.guard);
    if (b.s.detached) assert.equal(b.s.active, 'fallback');
    assert.notEqual(b.s.unit, 'next');
    assert.equal(b.s.receipt.phase, 'rolled-back');
  }
  console.log('Проверено точек обрыва', events.length);
});

test('Отказ, занятый чат, потеря ответа и повтор не запускают второй выпуск', async () => {
  const { transition } = await api();
  for (const key of ['revoked', 'busy']) {
    const b = bench({ [key]: true });
    await assert.rejects(transition('apply', b.io), /approval-required|chat-active/);
    assert.ok(!b.s.detached && !b.s.guard && !b.s.unit);
  }
  const b = bench();
  await transition('apply', b.io);
  const old = structuredClone(b.s);
  await assert.rejects(transition('apply', b.io), /already-requested/);
  assert.equal((await transition('status', b.io)).phase, 'applied');
  assert.deepEqual(b.s, old);
  b.s.busy = true;
  await assert.rejects(transition('rollback', b.io), /chat-active/);
  assert.ok(!b.s.guard);
  assert.equal(b.s.active, 'next');
});

test('Сбой запуска или API возвращает резерв, повторный отказ оставляет закрытый допуск', async () => {
  const { transition } = await api();
  for (const op of ['detach', 'restart', 'health']) {
    const b = bench(), original = b.io[op];
    b.io[op] = async (...args) => {
      await original(...args);
      b.io[op] = original;
      throw Error('lost');
    };
    await assert.rejects(transition('apply', b.io), /lost/);
    assert.equal(b.s.active, 'fallback');
    assert.equal(b.s.receipt.phase, 'rolled-back');
    assert.ok(!b.s.guard);
  }
  const b = bench();
  b.io.health = () => { throw Error('offline'); };
  await assert.rejects(transition('apply', b.io), /rollback-unconfirmed/);
  assert.ok(b.s.guard);
  assert.notEqual(b.s.receipt.phase, 'applied');
});

test('Отзыв допуска в последней проверке занятости запрещает запуск новой версии', async () => {
  const { transition } = await api();
  const b = bench();
  b.io.idle = () => { if (b.s.loaded === 'next') b.s.revoked = true; };
  await assert.rejects(transition('apply', b.io), /approval-required/);
  assert.ok(b.s.revoked);
  assert.ok(!b.events.some(event => event.active === 'next'));
  assert.equal(b.s.active, 'fallback');
  assert.equal(b.s.receipt.phase, 'rolled-back');
  assert.ok(!b.s.guard);
});

function interruptedStand(scenario) {
  const home = mkdtempSync(join(tmpdir(), 'speed-interrupt-'));
  try {
    const result = execFileSync('/usr/bin/unshare', ['--mount', '--propagation', 'private',
      process.execPath, 'test/fixtures/pult-speed-stand.mjs', scenario], {
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'UTC',
        COMBINED_BASE_DIR: process.env.COMBINED_BASE_DIR }, timeout: 110000,
    });
    return JSON.parse(result);
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('Возврат после перезапуска из резерва до снятия подключения сохраняет чаты', () => {
  assert.deepEqual(interruptedStand('interrupt'), { phase: 'rolled-back', starts: 2, mounted: true });
});

test('Отзыв допуска при сверке процессов перед перезапуском оставляет только резерв', () => {
  assert.deepEqual(interruptedStand('revoke'), { phase: 'rolled-back', starts: 2, revoked: true });
});

test('Два пространства, подмены, холодный запуск, доступ, активная задача и возврат ffd1a552', async () => {
  await api();
  const r = JSON.parse(execFileSync(process.execPath, [script, 'rehearse'], { timeout: 120000 }));
  assert.equal(r.phase, 'rehearsed');
  assert.equal(r.next.html, '2051efdf4da34a4979219e7e47a2660b359e4da63b1dbbb838ee473a37bbee0b');
  if (!r.fixture) {
    // The later chat changes in the checkout must stay out of both packages.
    assert.equal(r.next.digest, '99b913b12a43bc33f2e7427e960fa8bd2193fa5a81baa8f9d4829ab13879be56');
    assert.equal(r.fallback.digest, 'fdb264d80a51a2203888d11a4a3c2b9998961676eed9e4bd5c97379cb648ac73');
  }
  assert.match(r.fallback.html, /^ffd1a552/);
  assert.equal(r.coldStarts, 2);
  assert.equal(r.active, r.fallback.html);
});

test('Статус отличает прерванное открытие чатов, поздний отказ снимает только собственную блокировку', async () => {
  const { transition } = await api();
  const b = bench();
  await transition('apply', b.io);
  const closed = bench(b.events.at(-2));
  assert.equal((await transition('status', closed.io)).phase, 'pending-unlock');
  assert.equal((await transition('rollback', closed.io)).phase, 'rolled-back');
  assert.ok(!closed.s.guard);
  b.io.idle = () => { if (b.s.guard) throw Error('chat-active'); };
  await assert.rejects(transition('rollback', b.io), /chat-active/);
  assert.equal(b.s.receipt.phase, 'applied');
  assert.ok(!b.s.guard);
  const foreign = bench({ guard: 'other' });
  foreign.io.idle = () => { throw Error('busy'); };
  await assert.rejects(transition('apply', foreign.io), /busy/);
  assert.equal(foreign.s.guard, 'other');
});

test('Команды оператора недоступны из изолированного задания', () => {
  for (const mode of ['apply', 'rollback', 'status', 'preflight']) {
    assert.throws(() => execFileSync(process.execPath, [script, mode], { stdio: 'pipe' }),
      error => error.status === 1 && String(error.stderr).trim() === 'operator-only');
  }
});
