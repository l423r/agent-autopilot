import { lstatSync } from 'node:fs';
import { extname, join } from 'node:path';
import { readLocalFile } from '../lib/memory-store.mjs';
import { sensitive } from '../lib/memory-sources.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { splitSuggestion } from './markdown.mjs';

const types = new Set(['js', 'mjs', 'ts', 'tsx', 'jsx', 'vue', 'html', 'css', 'py', 'go',
  'rs', 'java', 'kt', 'cs', 'php', 'rb', 'c', 'cpp', 'sql', 'md']);

function refuse(reason) {
  throw Object.assign(new Error('Обсуждение без изменений недоступно. ' + reason +
    ' Сообщение осталось в черновике.'), { status: 503 });
}

// Pin the tree once. Never open working files, read blobs or pass arbitrary
// tracked names, paths, commit messages or chat history to the model.
function snapshot(root, name, now) {
  const git = args => gitSync(root, ['-c', 'core.fsmonitor=false', ...args], {
    timeout: 3000, env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  const marker = lstatSync(join(root, '.git'));
  if ((!marker.isDirectory() && !marker.isFile()) || git(['rev-parse', '--show-toplevel']).trimEnd() !== root)
    throw Error('Invalid project root');
  if (marker.isFile()) {
    // A linked worktree must also be registered in the opposite direction.
    const gitDir = git(['rev-parse', '--absolute-git-dir']).trimEnd();
    const backlink = readLocalFile(join(gitDir, 'gitdir'), 4096);
    if (backlink?.toString().trimEnd() !== join(root, '.git')) throw Error('Unbound worktree');
  }
  const revision = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw Error('Invalid revision');
  const files = {};
  for (const entry of git(['ls-tree', '-rz', revision]).split('\0')) {
    if (!entry.startsWith('100')) continue;
    const type = extname(entry.slice(entry.indexOf('\t') + 1)).slice(1).toLowerCase();
    if (types.has(type)) files[type] = (files[type] ?? 0) + 1;
  }
  return { name, revision, capturedAt: new Date(now()).toISOString(), files };
}

// This transport has no executor, provider thread, continuation or fallback.
// Only a text response can reach the chat. Redirects and tool requests fail closed.
export function prepareDiscussion(provider, chat, text, now) {
  if (!provider?.apiKey?.trim() || !provider.model?.trim())
    refuse('Не настроен отдельный канал без инструментов.');
  if (sensitive(text))
    throw Object.assign(new Error('Уберите из текста данные доступа и ссылки. Сообщение осталось в черновике.'), { status: 400 });
  let project;
  try {
    if (sensitive(chat.projectName)) throw Error('Unsafe project name');
    project = snapshot(chat.projectDir, chat.projectName, now);
  } catch {
    refuse('Не удалось получить безопасный снимок проекта из Git.');
  }
  const body = JSON.stringify({
    model: provider.model, store: false, tools: [], tool_choice: 'none', max_output_tokens: 4096,
    instructions: 'Обсуждай вопрос без выполнения действий. Доступны только название проекта, ревизия, время и число файлов по типам. Содержимого файлов и локальных изменений у тебя нет.',
    input: JSON.stringify({ project, text }),
  });
  return async signal => {
    const request = provider.fetch ?? fetch;
    const response = await request('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', body, signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + provider.apiKey },
    });
    if (!response.ok) throw Error('Discussion unavailable');
    const { status, output } = await response.json();
    if (status !== 'completed' || !Array.isArray(output) ||
        output.some(item => item.type !== 'reasoning' && (item.type !== 'message' || item.role !== 'assistant')))
      throw Error('Unexpected discussion output');
    const parts = output.filter(item => item.type === 'message').flatMap(item => item.content);
    if (!parts.length || parts.some(p => p.type !== 'output_text' || typeof p.text !== 'string'))
      throw Error('Expected only text');
    const reply = parts.map(p => p.text).join('\n').trim();
    if (!reply || reply.length > 64_000) throw Error('Invalid discussion reply');
    // The panel interprets suggestions as one-click sends and upload
    // references as authenticated image requests. Neither belongs here.
    const plain = splitSuggestion(reply.replaceAll('\0', '')).body.replaceAll('](uploads/', '](uploads /');
    return 'Обсуждение без изменений · ' + project.revision + ' · ' + project.capturedAt + '\n\n' + plain;
  };
}
