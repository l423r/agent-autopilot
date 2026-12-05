#!/usr/bin/env node
// Stand-in for the `claude` binary in tests. Behaviour is chosen by FAKE_MODE.
let mode = process.env.FAKE_MODE ?? 'ok';
const result = (isError, text) => console.log(JSON.stringify({ type: 'result', is_error: isError, result: text }));

// `slow`: a long iteration — waits 2 s, then behaves like `tick`.
if (mode === 'slow') {
  await new Promise(r => setTimeout(r, 2000));
  mode = 'tick';
}

if (mode === 'ok') {
  result(false, 'done');
} else if (mode === 'limit') {
  result(true, 'Claude usage limit reached ∙ resets 3pm');
  process.exitCode = 1;
} else if (mode === 'tick') {
  // Tick every box of the first unfinished task in FAKE_PLAN (empty: the plan named in the
  // prompt, relative to cwd), like a successful real run.
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const prompt = process.argv[process.argv.indexOf('-p') + 1] ?? '';
  const planFile = process.env.FAKE_PLAN || resolve(prompt.match(/план `([^`]+)`/)[1]);
  const lines = readFileSync(planFile, 'utf8').split('\n');
  const first = lines.findIndex(l => l.startsWith('- [ ]'));
  if (first !== -1) {
    let start = first;
    while (start > 0 && !lines[start].startsWith('### ')) start--;
    for (let i = start + 1; i < lines.length && !lines[i].startsWith('#'); i++) lines[i] = lines[i].replace('- [ ]', '- [x]');
    writeFileSync(planFile, lines.join('\n'));
  }
  result(false, 'ticked');
} else if (mode === 'args') {
  // Prints its command line (without the prompt) so tests can check the flags.
  console.log(`args: ${process.argv.slice(2).filter((a, i, all) => all[i - 1] !== '-p').join(' ')}`);
} else if (mode === 'env') {
  console.log(`env: CODEX_HOME=${process.env.CODEX_HOME ?? '-'}`);
} else if (mode.startsWith('report')) {
  const { appendFileSync } = await import('node:fs');
  const file = process.env.AUTOPILOT_STEP_REPORT;
  const report = event => { if (file) appendFileSync(file, JSON.stringify(event) + '\n'); };
  if (mode === 'report-single') report({ type: 'steps', steps: ['Тест', 'Правка', 'Повтор тестов'] });
  report({ type: 'done', step: 2, text: 'Не начинал' });
  report({ type: 'start', step: 99, text: 'Чужой номер' });
  report({ type: 'start', step: 1, text: 'Проверяю очередь' });
  report({ type: 'start', step: 1, text: 'Проверяю кнопку возврата' });
  report({ type: 'start', step: 1, text: 'Проверяю очередь' });
  report({ type: 'done', step: 1, text: 'Очередь видна\nсырой вывод' });
  report({ type: 'done', step: 1, text: 'Очередь видна' });
  report({ type: 'done', step: 1, text: 'Повтор' });
  report({ type: 'start', step: 1, text: 'Просроченный отчёт' });
  report({ type: 'start', step: 2, text: 'Запускаю тесты очереди' });
  report({ type: 'start', step: 2, text: 'Запускаю тесты очереди' });
  report({ type: 'steps', steps: ['Поздняя подмена', 'Не учитывать'] });
  report({ type: 'done', step: 2, text: 'Тест очереди зелёный' });
  report({ type: 'start', step: 3, text: 'Сверяю итог' });
  report({ type: 'done', step: 3, text: 'Итог сверен' });
  result(false, 'no final checkboxes ticked');
} else if (mode === 'killparent') {
  process.kill(process.ppid, 'SIGKILL');
} else if (mode === 'hang') {
  console.log('working...');
  setInterval(() => {}, 1000);
}
