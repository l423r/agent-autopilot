import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChat } from '../web/chat.mjs';
import { assertStopped, executing } from './fixtures/process.mjs';

function fixture(t, mode = 'pause') {
  const root = mkdtempSync(join(tmpdir(), 'steer-'));
  const dir = join(root, 'state');
  const projectDir = join(root, 'project');
  const home = join(root, 'home');
  for (const path of [dir, projectDir, home]) mkdirSync(path);
  const codexBin = join(root, 'codex');
  const log = join(root, 'calls');
  const promptFile = join(root, 'prompt');
  writeFileSync(promptFile, 'planner');
  writeFileSync(codexBin, '#!/usr/bin/env node\n' + readFileSync(new URL('./fixtures/chat-app-server', import.meta.url)), { mode: 0o700 });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const open = (scenario = mode, profile = home, cwd = projectDir, stateDir) => createChat({
    ...(stateDir && { topic: { projectId: 'general', title: 'Краска' } }),
    cfg: { codexOnly: true, chatModel: 'test-model', stateDir }, dir, projectDir: cwd, promptFile, codexBin,
    accountEnv: () => ({ HOME: home, CODEX_HOME: profile, SCENARIO: scenario, CALLS: log }),
    killGraceMs: 200, codexRpcTimeoutMs: 1500,
  });
  const chat = open();
  t.after(() => { chat.stop(); rmSync(root, { force: true, recursive: true }); });
  const events = [];
  async function pause() {
    let signal;
    const ready = new Promise(resolve => { signal = resolve; });
    const done = chat.start('Покрась машину', event => {
      events.push(event);
      if (event.type === 'tool' && event.phase === 'started') signal();
    }, { id: 'panel-run' });
    await Promise.race([ready, done.then(() => assert.fail('Ход закончился до паузы в инструменте'))]);
    return { done };
  }
  return { chat, open, pause, calls, events, dir, home, projectDir, root };
}

test('two clarifications reach the same suspended turn in one private process', async t => {
  const { chat, pause, calls, events, dir, home, projectDir } = fixture(t);
  const { done } = await pause();
  assert.equal(chat.canSteer(), true);
  assert.deepEqual(await chat.steer('В белый цвет', 'first'), { turnId: 'turn-A' });
  assert.deepEqual(await chat.steer('Жемчужный', 'second'), { turnId: 'turn-A' });
  await done;
  const trace = calls();
  assert.deepEqual(trace.map(c => c.method), ['spawn', 'initialize', 'initialized', 'thread/start',
    'turn/start', 'turn/steer', 'turn/steer']);
  assert.deepEqual(trace[0].args, ['app-server', '--listen', 'stdio://']);
  assert.equal(trace[0].home, home);
  assert.equal(trace[0].cwd, projectDir);
  assert.deepEqual(trace[3].params, { cwd: projectDir, model: 'test-model',
    approvalPolicy: 'never', sandbox: 'danger-full-access' });
  assert.equal(trace[4].params.input[0].text, 'planner\n\nПокрась машину');
  assert.deepEqual(trace.slice(-2).map(c => c.params), [['first', 'В белый цвет'], ['second', 'Жемчужный']]
    .map(([clientUserMessageId, text]) => ({ threadId: 'thread-A', expectedTurnId: 'turn-A',
      clientUserMessageId, input: [{ type: 'text', text }] })));
  assert.equal(events.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Начал\n\nЖемчужный');
  assert.deepEqual(events.filter(e => e.type === 'tool').map(e => e.phase), ['started', 'completed']);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(chat.latest().runId, 'panel-run');
  assert.equal(chat.latest().text, 'Начал\n\nЖемчужный');
  assert.equal(chat.meter().usedTokens, 123);
  assert.equal(chat.meter().windowTokens, 100000);
  assert.equal(chat.canSteer(), false);
  assert.equal(existsSync(join(dir, 'child.pid')), false);
  assert.doesNotMatch(JSON.stringify(events), /thread-A|turn-A|private/);
});

for (const mode of ['wrong', 'reject', 'lost', 'timeout', 'ended']) {
  test('steer never reports delivery or retries on ' + mode, async t => {
    const { chat, pause, calls } = fixture(t, mode);
    const { done } = await pause();
    await assert.rejects(chat.steer('цвет', 'id'), {
      code: mode === 'reject' ? 'STEER_REJECTED' : 'STEER_UNCONFIRMED',
    });
    if (mode !== 'ended' && mode !== 'lost') chat.stop();
    await done;
    assert.equal(chat.canSteer(), false);
    await assert.rejects(chat.steer('ещё', 'later'), { code: 'STEER_UNAVAILABLE' });
    const trace = calls().map(c => c.method);
    for (const method of ['spawn', 'turn/start', 'turn/steer'])
      assert.equal(trace.filter(m => m === method).length, 1);
    assert.equal(chat.latest().role, mode === 'ended' ? 'assistant' : 'error');
  });
}

for (const mode of ['pause', 'stuck']) {
  test('stop interrupts only the active turn and reaps the process, ' + mode, async t => {
    const { chat, pause, calls, dir } = fixture(t, mode);
    const { done } = await pause();
    const pid = Number(readFileSync(join(dir, 'child.pid'), 'utf8').split(' ')[0]);
    assert.equal(pid, calls()[0].pid);
    chat.stop();
    chat.stop();
    assert.equal(chat.canSteer(), false);
    await assert.rejects(chat.steer('нет', 'cancel'), { code: 'STEER_UNAVAILABLE' });
    await done;
    assert.deepEqual(calls().filter(c => c.method === 'turn/interrupt').map(c => c.params),
      [{ threadId: 'thread-A', turnId: 'turn-A' }]);
    assert.match(chat.latest().text, /Остановлено/);
    assert.equal(existsSync(join(dir, 'child.pid')), false);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
}

test('older protocol keeps exec chat, legacy session and image input, without steering', async t => {
  const { chat, calls, dir } = fixture(t, 'old');
  writeFileSync(join(dir, 'codex-session.json'), JSON.stringify({ sessionId: 'thread-old' }));
  const done = chat.send('фото', () => {}, { images: ['image.png'] });
  assert.equal(chat.canSteer(), false);
  await assert.rejects(chat.steer('цвет', 'id'), { code: 'STEER_UNAVAILABLE' });
  await done;
  assert.equal(chat.latest().text, 'обычный ответ');
  assert.equal(calls().filter(c => c.method === 'exec').length, 1);
  assert.ok(!calls().some(c => c.method === 'turn/start'));
  const args = calls().find(c => c.args?.[0] === 'exec').args;
  assert.deepEqual(args.slice(-5), ['--image', join(dir, 'uploads', 'image.png'), '--', 'thread-old', '-']);
});

test('legacy resume with images, then a different profile or directory gets a fresh thread and context', async t => {
  const { chat, calls, open, dir, root } = fixture(t, 'normal');
  writeFileSync(join(dir, 'codex-session.json'), JSON.stringify({ sessionId: 'thread-old' }));
  await chat.send('фото', () => {}, { images: ['image.png'] });
  await open().send('рядом', () => {});
  const other = join(root, 'second');
  mkdirSync(other);
  await open('normal', other).send('новый профиль', () => {});
  await open('normal', other, other).send('другой каталог', () => {});
  assert.deepEqual(calls().filter(c => c.method.startsWith('thread/')).map(c => c.params.threadId),
    ['thread-old', 'thread-old', undefined, undefined]);
  const inputs = calls().filter(c => c.method === 'turn/start').map(c => c.params.input);
  assert.deepEqual(inputs[0][1], { type: 'localImage', path: join(dir, 'uploads', 'image.png') });
  assert.doesNotMatch(inputs[1][0].text, /фото/);
  assert.match(inputs[2][0].text, /фото/);
  assert.match(inputs[3][0].text, /новый профиль/);
});

for (const mode of ['wrong-home', 'wrong-cwd', 'limit', 'lost-start']) {
  test('failure without a second request, then explicit recovery, ' + mode, async t => {
    const { chat, open, calls } = fixture(t, mode);
    await chat.send('начало', () => {});
    assert.equal(chat.latest().role, 'error');
    if (mode === 'limit') assert.match(chat.latest().text, /usage limit/);
    assert.equal(calls().filter(c => c.method === 'spawn').length, 1);
    assert.equal(calls().filter(c => c.method === 'turn/start').length, mode.startsWith('wrong') ? 0 : 1);
    const recovered = open('normal');
    await recovered.send('новое сообщение', () => {});
    assert.equal(recovered.latest().role, 'assistant');
    assert.equal(calls().filter(c => c.method === 'spawn').length, 2);
    assert.equal(calls().at(-1).method, 'turn/start');
    if (mode === 'lost-start') assert.equal(calls().at(-2).method, 'thread/resume');
  });
}

test('notifications racing the start acknowledgement are filtered by its eventual turn id', async t => {
  const { chat } = fixture(t, 'early');
  await chat.send('привет', () => {});
  assert.equal(chat.latest().text, 'Рано\n\nНачал\n\nответ');
});

test('stop after turn/completed while the child is closing preserves the answer', async t => {
  const { chat, pause, calls } = fixture(t, 'linger');
  const { done } = await pause();
  await new Promise(resolve => setTimeout(resolve, 50));
  chat.stop();
  await done;
  assert.equal(chat.latest().text, 'Начал\n\nготово');
  assert.equal(calls().some(c => c.method === 'turn/interrupt'), false);
});

test('method missing during a turn disables steering without sending again', async t => {
  const { chat, pause, calls } = fixture(t, 'unsupported');
  const { done } = await pause();
  await assert.rejects(chat.steer('цвет', 'id'), { code: 'STEER_UNAVAILABLE' });
  assert.equal(chat.canSteer(), false);
  chat.stop();
  await done;
  assert.equal(calls().filter(c => c.method === 'spawn').length, 1);
});

test('another engine never exposes a steering channel', async t => {
  const { root, dir } = fixture(t);
  const chat = createChat({ dir, cfg: { autopilotDir: root } });
  assert.equal(chat.canSteer(), false);
  await assert.rejects(chat.steer('цвет', 'id'), { code: 'STEER_UNAVAILABLE' });
});

test('early rejection cannot be retried after turn/start with the same request ID', async t => {
  const { chat, pause, calls, open } = fixture(t);
  const started = pause();
  const send = (target, text = 'цвет') => target.clarify('panel-run', text, 'early', () => {});
  const refused = await send(chat);
  assert.equal(refused.reason, 'STEER_UNAVAILABLE');
  const { done } = await started;
  const retry = await send(chat);
  chat.stop();
  await done;
  assert.deepEqual(retry, refused);
  assert.deepEqual(await send(open()), refused);
  assert.throws(() => send(chat, 'замена'), { status: 409 });
  assert.equal(calls().filter(c => c.method === 'turn/steer').length, 0);
});

test('stop while the incompatible app-server closes cancels the fallback', async t => {
  const { chat, calls, root } = fixture(t, 'old-closing');
  const done = chat.send('отменить', () => {});
  const closing = () => existsSync(join(root, 'calls')) && calls().some(c => c.method === 'closing');
  for (let i = 0; i < 200 && !closing(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(closing());
  chat.stop();
  await done;
  assert.equal(calls().some(c => c.method === 'exec'), false);
  assert.match(chat.latest().text, /Остановлено/);
});

test('stop reaps a background tool after its parent exits', async t => {
  const { chat, pause, calls } = fixture(t, 'background');
  const { done } = await pause();
  const { pid } = calls().find(c => c.method === 'background');
  t.after(() => { if (executing(pid)) process.kill(pid, 'SIGKILL'); });
  assert.ok(executing(pid));
  chat.stop();
  await done;
  await assertStopped(pid);
});

test('rollback reader excludes refused and ambiguous instructions and respects revoked memory', async t => {
  const { previousFixture } = await import('../scripts/chat-steer-release.mjs');
  const { root, dir, chat, open, pause } = fixture(t, 'reject');
  const old = previousFixture(root);
  const { chatHistory } = await import(join(old, 'web/chat-history.mjs'));
  const { prepareContext } = await import(join(old, 'web/chat-compaction.mjs'));
  const { done } = await pause();
  await chat.clarify('panel-run', 'отказ', '1', () => {});
  chat.stop();
  await done;
  const { memoryStore } = await import('../lib/memory-store.mjs');
  const db = memoryStore(root, 'global');
  const rule = db.change({ action: 'create', type: 'preference', topic: 'Цвет', text: 'Пример', version: db.list().version });
  db.change({ action: 'confirm', id: rule.card.id, version: rule.version });
  for (const [mode, text] of [['lost', 'обрыв'], ['pause', 'принято']]) {
    const next = open(mode, undefined, undefined, root);
    let ready;
    const tool = new Promise(resolve => { ready = resolve; });
    const answer = next.start('краска', e => { if (e.type === 'tool') ready(); }, { id: mode });
    await tool;
    await next.clarify(mode, text, '2', () => {});
    if (mode === 'pause') await next.steer('закрытый ответ', '3');
    await answer;
  }
  const entries = chatHistory(join(dir, 'history.jsonl')).history();
  assert.equal(entries.filter(e => e.kind === 'steer').length, 3);
  assert.ok(entries.find(e => e.runId === 'pause').memory.used.length);
  const replay = () => prepareContext({ history: () => entries, input: 'дальше', systemPrompt: '',
    memoryKey: 'new', meter: { percent: null } }).replay;
  assert.match(replay(), /принято/);
  assert.doesNotMatch(replay(), /закрытый ответ/);
  assert.doesNotMatch(replay(), /отказ|обрыв/);
  assert.deepEqual(entries.filter(e => e.kind === 'steer' && e.role === 'user').map(e => e.text), ['принято']);
});

// Anonymized item/completed from Codex 0.177.4, with a choice and a free-form question.
const questionItem = {
  type: 'agentMessage', id: 'question', phase: 'final_answer', delivery: 'async',
  text: 'Какой цвет?\n- Белый\n- Синий\n- Серый\n\nКакую надпись добавить?',
  questions: [{ title: 'Какой цвет?', options: ['Белый', 'Синий', 'Серый'] },
    { title: 'Какую надпись добавить?', options: null }],
};
const complete = item => ({ method: 'item/completed', params: { item } });
const delta = (itemId, delta) => ({ method: 'item/agentMessage/delta', params: { itemId, delta } });

async function messages(t, frames) {
  const { root, events, chat, pause, calls } = fixture(t, 'messages');
  writeFileSync(join(root, 'calls.messages'), JSON.stringify(frames));
  const { done } = await pause();
  const during = events.filter(e => e.type === 'questions');
  assert.deepEqual(await chat.steer('Цвет — синий', 'sample'), { turnId: 'turn-A' });
  await done;
  assert.equal(calls().filter(c => c.method === 'turn/steer').length, 1);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.filter(e => e.type === 'delta').map(e => e.text).join(''), chat.latest().text);
  return { during, events, text: chat.latest().text, calls: calls() };
}

for (const [mode, prefix] of [['full delta', questionItem.text], ['partial delta', 'Какой'], ['complete only', '']]) {
  test('async questions survive ' + mode, async t => {
    const intro = '🎨 Эскиз';
    const frames = [complete({ type: 'agentMessage', id: 'intro', text: intro })];
    if (prefix) frames.push(delta('question', prefix.slice(0, 2)), delta('question', prefix.slice(2)));
    frames.push(complete(questionItem));
    const { during, events, text } = await messages(t, frames);
    const start = intro.length + 2;
    const end = start + questionItem.text.length;
    assert.equal(text, intro + '\n\n' + questionItem.text + '\n\nГотово');
    assert.deepEqual(during, [{
      type: 'questions', itemId: 'question', start, end,
      questions: [questionItem.questions[0], { title: questionItem.questions[1].title, options: [] }],
    }]);
    const before = events.slice(0, events.indexOf(during[0])).filter(e => e.type === 'delta');
    assert.equal(before.map(e => e.text).join(''), text.slice(0, end));
  });
}

test('async questions keep their own ranges on duplicate completion and neighboring items', async t => {
  const first = complete(questionItem);
  const next = { ...questionItem, id: 'next', text: 'Размер?', questions: [{ title: 'Размер?' }] };
  const { during, text } = await messages(t, [
    first, first, complete(next), first, delta('question', questionItem.text), complete(next),
  ]);
  assert.equal(text, questionItem.text + '\n\nРазмер?\n\nГотово');
  assert.deepEqual(during.map(e => [e.itemId, text.slice(e.start, e.end), e.questions.length]),
    [['question', questionItem.text, 2], ['next', next.text, 1]]);
});

test('async questions still point to a fully streamed item completed after its neighbor', async t => {
  const { during, text } = await messages(t, [
    delta('question', questionItem.text), complete({ type: 'agentMessage', id: 'later', text: 'Продолжаю' }),
    complete(questionItem),
  ]);
  assert.equal(text, questionItem.text + '\n\nПродолжаю\n\nГотово');
  assert.deepEqual(during.map(e => [e.itemId, e.start, e.end]), [['question', 0, questionItem.text.length]]);
});

test('question metadata is all-or-nothing, bounded and never inferred from lists or suggest', async t => {
  const choice = questionItem.questions[0];
  const invalid = [
    { delivery: null }, { delivery: 'sync' }, { id: ' ' }, { id: 'x'.repeat(257) },
    { id: undefined }, { id: undefined },
    { questions: null }, { questions: [] }, { questions: 'bad' }, { questions: [choice, null] },
    { questions: [{ title: ' ' }] }, { questions: [{ title: 'a'.repeat(2001) }] },
    { questions: [{ ...choice, options: 'yes' }] }, { questions: [{ ...choice, options: ['Да', 1] }] },
    { questions: [{ ...choice, options: [' '] }] }, { questions: [{ ...choice, options: ['a'.repeat(1001)] }] },
    { questions: [{ ...choice, options: Array(21).fill('a') }] }, { questions: Array(11).fill(choice) },
    { questions: [{ ...choice, extra: true }] },
  ].map((patch, i) => ({ ...questionItem, id: 'bad-' + i, text: 'Вопрос ' + i, ...patch }));
  const items = [...invalid, { type: 'agentMessage', id: 'list', text: '1. Один\n2. Два\n<!-- suggest: Дальше -->' }];
  const { during, text } = await messages(t, items.map(complete));
  assert.deepEqual(during, []);
  assert.equal(text, [...items.map(item => item.text), 'Готово'].join('\n\n'));
});

test('question events ignore unrelated threads, turns, synchronous input and permissions', async t => {
  const { during, text, calls } = await messages(t, [
    ...[{ threadId: 'other' }, { turnId: 'other' }].map(scope =>
      ({ method: 'item/completed', params: { item: questionItem, ...scope } })),
    ...['item/tool/requestUserInput', 'item/permissions/requestApproval'].map((method, i) =>
      ({ method, id: 90 + i, params: { questions: questionItem.questions } })),
  ]);
  assert.deepEqual(during, []);
  assert.equal(text, 'Готово');
  assert.deepEqual(calls.filter(c => c.id >= 90).map(c => [c.id, c.error?.code]), [[90, -32601], [91, -32601]]);
});
