import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('..', import.meta.url));

test('neutral Codex levels through CLI: legacy mark, new config priority, retry, default and manual', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ap-tier-cli-'));
  const notices = [];
  const ntfy = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    notices.push({ title: new URL(req.url, 'http://localhost').searchParams.get('title'), body });
    res.end('{}');
  });
  await new Promise(resolve => ntfy.listen(0, '127.0.0.1', resolve));
  try {
    const planFile = join(root, 'plan.md');
    writeFileSync(planFile, [
      '### Task 1: Механика · model: haiku\n- [ ] шаг',
      '### Task 2: Разработка\n- [ ] шаг',
      '### Task 3: Ревью · model: advanced\n- [ ] шаг',
      '### Task 4: [manual] Проверка · model: advanced\n- [ ] шаг',
    ].join('\n'));
    writeFileSync(join(root, 'progress.md'), '');
    const config = {
      projectDir: root, planPath: 'plan.md', progressPath: 'progress.md', autopilotDir: repo,
      stateDir: join(root, 'state'), logDir: join(root, 'logs'),
      executor: 'codex', accounts: [{ name: 'codex', kind: 'codex', codexHome: root }],
      notifyEachTask: true, ntfyTopic: 'test', ntfyServer: `http://127.0.0.1:${ntfy.address().port}`,
      retryMinutes: 0, maxAttempts: 3, iterationTimeoutMinutes: 1,
      codexModels: {
        haiku: { model: 'ignored-legacy', effort: 'high' }, light: { model: 'gpt-fast', effort: 'low' },
        sonnet: { model: 'gpt-main', effort: 'medium' }, advanced: { model: 'gpt-strong', effort: 'high' },
      },
    };
    writeFileSync(join(root, 'config.json'), JSON.stringify(config));
    const once = mode => exec('node', [join(repo, 'autopilot.mjs'), 'once'], {
      timeout: 15_000,
      env: { ...process.env, AUTOPILOT_CONFIG: join(root, 'config.json'),
        AUTOPILOT_CODEX: join(repo, 'test/fixtures/fake-codex.sh'),
        FAKE_CODEX_MODE: mode, FAKE_PLAN: planFile, FAKE_ACCOUNT_LOG: join(root, 'calls.log') },
    });
    await once('crash');
    for (let i = 0; i < 4; i++) await once('ok');
    const runs = readFileSync(join(root, 'logs/runs.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(runs.map(r => [r.task, r.model, r.attempt, r.result, r.done]), [
      ['Task 1', 'light', 1, 'error', false], ['Task 1', 'standard', 2, 'ok', true],
      ['Task 2', 'standard', 1, 'ok', true], ['Task 3', 'advanced', 1, 'ok', true],
    ]);
    assert.deepEqual(runs.map(r => [r.actualModel, r.effort]), [
      ['gpt-fast', 'low'], ['gpt-main', 'medium'], ['gpt-main', 'medium'], ['gpt-strong', 'high'],
    ]);
    assert.deepEqual(notices.filter(message => /Task \d готова/.test(message.title))
      .map(message => message.body.split('\n')[0]), [
      'Механика · standard (gpt-main / medium)',
      'Разработка · standard (gpt-main / medium)',
      'Ревью · advanced (gpt-strong / high)',
    ]);
    const logs = readdirSync(config.logDir).filter(f => f.startsWith('iter-')).sort()
      .map(f => readFileSync(join(config.logDir, f), 'utf8'));
    for (const [i, [model, effort]] of [
      ['gpt-fast', 'low'], ['gpt-main', 'medium'], ['gpt-main', 'medium'], ['gpt-strong', 'high'],
    ].entries()) assert.match(logs[i], new RegExp(` -m ${model} -c model_reasoning_effort="${effort}"$`, 'm'));
    assert.equal(readFileSync(join(root, 'calls.log'), 'utf8').trim().split('\n').length, 4);
    assert.equal(JSON.parse(readFileSync(join(root, 'state/state.json'))).status, 'waiting-user');
    assert.match(readFileSync(planFile, 'utf8'), /model: haiku\n- \[x\]/);
    assert.match(readFileSync(planFile, 'utf8'), /\[manual\] Проверка · model: advanced\n- \[ \]/);
  } finally {
    await new Promise(resolve => ntfy.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
