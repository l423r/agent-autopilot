import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidRecord } from '../lib/pidfile.mjs';
import * as chat from '../web/chat.mjs';

const fake = fileURLToPath(new URL('./fixtures/fake-claude-stream.mjs', import.meta.url));
const image = 'uploads/37f913ba-6378-4fe9-aba4-8145f772251c.png';
const files = ['history.jsonl', 'session.json', 'codex-session.json', image];
const hashes = dir => Object.fromEntries(files.map(name =>
  [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')]));
const count = dir => readFileSync(join(dir, 'history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).length;

let root, dir, active, cfg;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-migration-'));
  dir = join(root, 'web');
  active = join(dir, 'chats');
  cfg = { autopilotDir: root, projects: ['a', 'b'].map(name => {
    const projectDir = join(root, name);
    mkdirSync(projectDir);
    return { name, projectDir };
  }) };
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

function legacy() {
  mkdirSync(join(dir, 'uploads'), { recursive: true });
  const entries = [
    { role: 'user', text: 'Проверь ракурсы 3/4', images: [image.slice(8)] },
    { role: 'assistant', text: 'Готово\n![Осмотр](' + image + ')' },
  ];
  writeFileSync(join(dir, 'history.jsonl'), entries.map(e => JSON.stringify(e)).join('\r\n'));
  writeFileSync(join(dir, image), Buffer.from([137, 80, 78, 71, 0, 255]));
  writeFileSync(join(dir, 'session.json'), '{"sessionId":"old-claude"}');
  writeFileSync(join(dir, 'codex-session.json'), '{"sessionId":"old-codex"}');
  return hashes(dir);
}

const store = () => chat.openChatStore({ cfg, dir, claudeBin: fake, accountEnv: () => ({ FAKE_STREAM: 'ok' }) });

test('empty installation has one empty Общий topic and no project history', () => {
  const first = chat.migrateChats(dir);
  assert.equal(first.records, 0);
  assert.deepEqual(chat.migrateChats(dir), first);
  const s = store();
  assert.equal(s.projects()[0].name, 'Общий');
  assert.deepEqual(s.topics('general').map(t => t.chatId), [first.chatId]);
  assert.deepEqual(s.open('general', first.chatId).history(), []);
  assert.deepEqual(s.topics(s.projects()[1].projectId), []);
});

test('verified byte copies, both sessions and links survive import, restart and rollback', async () => {
  const before = legacy();
  const report = chat.migrateChats(dir);
  assert.equal(report.records, count(dir));
  assert.deepEqual(report.hashes, before);
  const general = store().open('general', report.chatId);
  for (const copy of [dir, join(active, 'backup'), general.dir]) {
    assert.equal(count(copy), 2);
    assert.deepEqual(hashes(copy), before);
  }
  const history = general.history();
  assert.ok(history.every(e => e.id));
  assert.notEqual(history[0].id, history[1].id);
  assert.equal(history[0].images[0], image.slice(8));
  assert.ok(history[1].text.includes(image));
  await general.send('Продолжаем', () => {});
  assert.equal(JSON.parse(readFileSync(join(general.dir, 'session.json'))).sessionId, 'old-claude');
  assert.deepEqual(chat.migrateChats(dir), report);
  const reopened = store().open('general', report.chatId);
  assert.deepEqual(reopened.history().slice(0, 2), history);
  assert.equal(count(reopened.dir), 4);
  const updated = hashes(reopened.dir);
  const archive = chat.rollbackChats(dir);
  assert.equal(existsSync(active), false);
  assert.deepEqual(hashes(dir), before);
  assert.equal(count(dir), 2);
  assert.deepEqual(hashes(join(archive, report.chatId)), updated);
  assert.equal(count(join(archive, report.chatId)), 4);
  assert.equal(chat.rollbackChats(dir), null);
  const next = chat.migrateChats(dir);
  assert.equal(store().open('general', next.chatId).history().length, 2);
  assert.deepEqual(hashes(join(archive, report.chatId)), updated);
});

test('invalid history reports the line and leaves every original available for retry', () => {
  legacy();
  writeFileSync(join(dir, 'history.jsonl'), '{"role":"assistant","text":"да"}\n{bad\n');
  const before = hashes(dir);
  assert.throws(() => chat.migrateChats(dir), /history\.jsonl:2/);
  assert.deepEqual(hashes(dir), before);
  assert.equal(existsSync(active), false);
  legacy();
  assert.equal(chat.migrateChats(dir).records, 2);
});

test('migration refuses a live PID (including old format), unknown PID or linked files', () => {
  const before = legacy();
  for (const record of [pidRecord(process.pid), String(process.pid), 'invalid']) {
    writeFileSync(join(dir, 'child.pid'), record);
    assert.throws(() => chat.migrateChats(dir), /PID/);
    assert.equal(existsSync(active), false);
  }
  writeFileSync(join(dir, 'child.pid'), '999999999');
  symlinkSync(join(dir, 'session.json'), join(dir, 'uploads', 'alias'));
  assert.throws(() => chat.migrateChats(dir), /file/i);
  assert.deepEqual(hashes(dir), before);
  rmSync(join(dir, 'uploads', 'alias'));
  assert.equal(chat.migrateChats(dir).records, 2);
});

test('disk full, copy mismatch or new process before publication never exposes a partial store', () => {
  const before = legacy();
  for (const fault of ['full', 'mismatch', 'busy']) {
    let calls = 0;
    const copy = (from, to) => {
      copyFileSync(from, to);
      if (++calls !== files.length + 1) return;
      if (fault === 'full') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      if (fault === 'mismatch') writeFileSync(to, 'damaged');
      if (fault === 'busy') writeFileSync(join(dir, 'child.pid'), pidRecord(process.pid));
    };
    assert.throws(() => chat.migrateChats(dir, { copy }),
      { full: { code: 'ENOSPC' }, mismatch: /mismatch/i, busy: /PID/ }[fault]);
    assert.deepEqual(hashes(dir), before);
    assert.equal(existsSync(active), false);
    assert.ok(!readdirSync(dir).some(f => f.startsWith('.chats-')));
  }
  rmSync(join(dir, 'child.pid'));
  const { chatId } = chat.migrateChats(dir);
  assert.equal(count(store().open('general', chatId).dir), 2);
});

test('rollback refuses a running topic and detects backup or legacy corruption', () => {
  legacy();
  chat.migrateChats(dir);
  const s = store();
  const { projectId } = s.projects()[1];
  const { chatId } = s.createTopic(projectId, 'Вопрос');
  const pid = join(s.open(projectId, chatId).dir, 'child.pid');
  writeFileSync(pid, pidRecord(process.pid));
  assert.throws(() => chat.rollbackChats(dir), /PID/);
  rmSync(pid);
  writeFileSync(join(dir, image), 'changed');
  assert.throws(() => chat.rollbackChats(dir), /mismatch/i);
  legacy();
  writeFileSync(join(active, 'backup', image), 'changed');
  assert.throws(() => chat.rollbackChats(dir), /mismatch/i);
  assert.ok(existsSync(active));
});

test('project and topic pairs isolate files, history, PID, recovery and sessions', async () => {
  legacy();
  const { chatId: general } = chat.migrateChats(dir);
  const s = store();
  const [, a, b] = s.projects();
  const first = s.createTopic(a.projectId, 'Фото');
  const second = s.createTopic(a.projectId, 'Фото');
  const third = s.createTopic(b.projectId, 'Фото');
  assert.equal(new Set([first.chatId, second.chatId, third.chatId]).size, 3);
  assert.deepEqual(s.topics(a.projectId), [first, second]);
  for (const id of [general, third.chatId, '../', 'unknown']) {
    assert.throws(() => s.open(a.projectId, id), /unknown/i);
  }
  const one = s.open(a.projectId, first.chatId);
  const two = s.open(a.projectId, second.chatId);
  assert.deepEqual(one.history(), []);
  writeFileSync(join(one.dir, image), 'local');
  const done = one.send('Только здесь', () => {});
  assert.ok(existsSync(join(one.dir, 'child.pid')));
  assert.ok(!existsSync(join(two.dir, 'child.pid')));
  assert.equal(two.busy(), false);
  await done;
  assert.ok(existsSync(join(one.dir, 'session.json')));
  for (const name of files) assert.equal(existsSync(join(two.dir, name)), false);
  writeFileSync(join(two.dir, 'history.jsonl'), '{"role":"user","text":"без ответа"}\n');
  cfg.projects[0].name = 'Новое имя';
  const after = store();
  assert.equal(after.open(a.projectId, first.chatId).history()[0].text, 'Только здесь');
  assert.deepEqual(after.open(a.projectId, second.chatId).history().map(e => e.role), ['user', 'error']);
  assert.deepEqual(after.open(b.projectId, third.chatId).history(), []);
  assert.equal(after.open('general', general).history().length, 2);
  cfg.projects.shift();
  assert.throws(() => after.open(a.projectId, first.chatId), /unknown/i);
  assert.throws(() => after.createTopic(a.projectId, 'Удалён'), /unknown/i);
  assert.throws(() => after.open(b.projectId, first.chatId), /unknown/i);
  assert.ok(existsSync(join(one.dir, image)));
});

test('open handles cannot modify the old tree after a transition or access a detached project', async () => {
  const before = legacy();
  const old = chat.createChat({ cfg, dir, claudeBin: fake });
  const { chatId } = chat.migrateChats(dir);
  await assert.rejects(old.send('Поздняя запись', () => {}), /migration/);
  assert.throws(() => old.reset(), /migration/);
  assert.deepEqual(hashes(dir), before);
  const s = store();
  const general = s.open('general', chatId);
  const [, a] = s.projects();
  const topic = s.createTopic(a.projectId, 'Архив');
  const handle = s.open(a.projectId, topic.chatId);
  cfg.projects.shift();
  assert.throws(() => handle.history(), /Unknown/);
  await assert.rejects(handle.send('Ещё', () => {}), /Unknown/);
  chat.rollbackChats(dir);
  await assert.rejects(general.send('Поздняя запись', () => {}), /registry/);
  assert.equal(existsSync(active), false);
});

test('a live legacy-format PID cannot be overwritten by topic recovery', () => {
  const { chatId } = chat.migrateChats(dir);
  const path = join(active, chatId);
  const pending = '{"role":"user","text":"ещё идёт"}\n';
  writeFileSync(join(path, 'history.jsonl'), pending);
  writeFileSync(join(path, 'child.pid'), String(process.pid));
  assert.throws(() => store().open('general', chatId), /PID/);
  assert.equal(readFileSync(join(path, 'history.jsonl'), 'utf8'), pending);
  assert.equal(readFileSync(join(path, 'child.pid'), 'utf8'), String(process.pid));
});

test('a malformed session, symlinked uploads directory or topic must fail closed', () => {
  legacy();
  writeFileSync(join(dir, 'codex-session.json'), '{}');
  assert.throws(() => chat.migrateChats(dir), /codex-session\.json/);
  assert.equal(existsSync(active), false);
  legacy();
  const { chatId } = chat.migrateChats(dir);
  const path = join(active, chatId);
  rmSync(join(path, 'uploads'), { recursive: true });
  symlinkSync(join(dir, 'uploads'), join(path, 'uploads'));
  assert.throws(() => store().open('general', chatId), /Unsafe/);
  rmSync(path, { recursive: true });
  symlinkSync(dir, path);
  assert.throws(() => store().open('general', chatId), /Unsafe/);
});

test('a panel with no configured projects still opens Общий', () => {
  const { chatId } = chat.migrateChats(dir);
  cfg = { autopilotDir: root };
  const s = store();
  assert.deepEqual(s.projects().map(p => p.projectId), ['general']);
  assert.deepEqual(s.open('general', chatId).history(), []);
});

test('refused import keeps the old panel readable and preserves the bad line verbatim', () => {
  legacy();
  const file = join(dir, 'history.jsonl');
  const data = readFileSync(file, 'utf8').replace('\r\n', '\n{bad\n');
  writeFileSync(file, data);
  assert.throws(() => chat.migrateChats(dir), /history\.jsonl:2/);
  const old = chat.createChat({ cfg, dir, claudeBin: fake });
  assert.deepEqual(old.history().map(e => e.role), ['user', 'assistant']);
  assert.equal(readFileSync(file, 'utf8'), data);
});

test('a change of directory needs an explicit binding to recover the same topic', async () => {
  chat.migrateChats(dir);
  const s = store();
  const [, a] = s.projects();
  const { chatId } = s.createTopic(a.projectId, 'Мой проект');
  const handle = s.open(a.projectId, chatId);
  await handle.send('Старое сообщение', () => {});
  cfg.projects[0].projectDir = join(root, 'moved');
  mkdirSync(cfg.projects[0].projectDir);
  const [, fresh] = s.projects();
  assert.notEqual(fresh.projectId, a.projectId);
  assert.throws(() => s.open(fresh.projectId, chatId), /Unknown/);
  cfg.projects[0].projectId = a.projectId;
  assert.throws(() => handle.history(), /binding/);
  const moved = s.open(a.projectId, chatId);
  assert.equal(moved.projectDir, cfg.projects[0].projectDir);
  assert.equal(moved.history()[0].text, 'Старое сообщение');
});

test('review: migrated session cannot resume over a newer run by another provider', async () => {
  legacy();
  const { chatId } = chat.migrateChats(dir);
  const topic = store().open('general', chatId);
  const file = join(topic.dir, 'history.jsonl');
  const newer = ['user', 'assistant'].map(role => JSON.stringify({ role, runId: 'other', text: 'Новый обмен ' + role }));
  writeFileSync(file, readFileSync(file, 'utf8') + '\n' + newer.join('\n') + '\n');
  const args = join(root, 'args');
  const current = chat.openChatStore({ cfg, dir, claudeBin: fake, accountEnv: () => ({ FAKE_ARGV: args }) });
  await current.open('general', chatId).send('Дальше', () => {});
  const argv = JSON.parse(readFileSync(args));
  assert.ok(!argv.includes('--resume'));
  assert.match(argv[argv.indexOf('-p') + 1], /Новый обмен assistant/);
});
