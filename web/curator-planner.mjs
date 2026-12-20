import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { accountEnv } from '../lib/accounts.mjs';

const execute = promisify(execFile);

// A separate, short, stateless planner turn. Never resume a conversation or
// give a tool-enabled project chat a log, a plan path or a write request.
export function askPlanner(cfg, bins, account, data, signal) {
  const prompt = [
    'Ты планировщик. Выбери одну подсказку для очередной попытки. Не используй инструменты.',
    'Ответь одним словом. isolate — изолировать сбой, timeout — проверить время и лог,',
    'evidence — сверить незакрытый шаг с доказательствами, missing — запросить данные у владельца.',
    'Результат ok означает выход без завершения задачи.', JSON.stringify(data),
  ].join('\n');
  return plannerTurn(cfg, bins, account, prompt, signal);
}

export async function plannerTurn(cfg, bins, account, prompt, signal) {
  const codex = account.kind === 'codex';
  const bin = codex ? bins.codexBin ?? process.env.AUTOPILOT_CODEX ?? 'codex'
    : bins.claudeBin ?? process.env.AUTOPILOT_CLAUDE ?? 'claude';
  const model = cfg.chatModel ? ['--model', cfg.chatModel] : [];
  const args = codex ? ['exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
    '--sandbox', 'read-only', '-c', 'approval_policy="never"', ...model, '--', prompt]
    : ['-p', prompt, '--tools', '', '--no-session-persistence', '--max-turns', '1', ...model];
  const cwd = mkdtempSync(join(tmpdir(), 'curator-advice-'));
  try {
    const { stdout } = await execute(bin, args, { cwd, signal, timeout: 60_000, maxBuffer: 64 * 1024,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG, ...accountEnv(account) } });
    return stdout.trim();
  } finally { rmSync(cwd, { force: true, recursive: true }); }
}
