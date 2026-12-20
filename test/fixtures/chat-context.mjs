import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateChats, openChatStore } from '../../web/chat.mjs';

export function fixture(t, count = 8) {
  const root = mkdtempSync(join(tmpdir(), 'chat-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = { projectDir: join(root, 'project'), autopilotDir: root, stateDir: join(root, 'state'),
    planPath: 'plan.md', chatModel: 'alpha', chatContext: { reserveTokens: 10000 } };
  mkdirSync(cfg.projectDir);
  const dir = join(cfg.stateDir, 'web');
  migrateChats(dir);
  const fake = join(root, 'fake.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const prompt = args[args.indexOf('-p') + 1];
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
const session_id = resume || 'fake-' + process.pid;
appendFileSync('../requests', JSON.stringify({prompt, resume, session_id}) + '\\n');
const emit = msg => console.log(JSON.stringify(msg));
const { tokens, window, events, answer } = JSON.parse(readFileSync('../telemetry'));
emit({type:'system',subtype:'init',model,session_id});
for (const event of events ?? []) emit(event);
const usage = tokens && {input_tokens: tokens-300, cache_read_input_tokens: 100,
  cache_creation_input_tokens: 100, output_tokens: 100};
emit({type:'assistant',message:{model,usage,content:[{type:'text',text:answer || 'Ответ получен'}]}});
emit({type:'result',session_id,usage:{input_tokens:982000}, modelUsage:{[model]:{contextWindow:window,inputTokens:987000}}});
`, { mode: 0o700 });
  const store = () => openChatStore({ cfg, dir, claudeBin: fake });
  const projectId = store().projects()[1].projectId;
  const { chatId } = store().createTopic(projectId, 'Фото');
  const open = () => store().open(projectId, chatId);
  const path = file => join(dir, 'chats', chatId, file);
  const read = file => readFileSync(path(file));
  const history = Array.from({ length: count }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', text: 'Реплика №' + i + '.',
  }));
  function seed() {
    writeFileSync(path('history.jsonl'), history.map(e => JSON.stringify(e)).join('\r\n'));
    return read('history.jsonl');
  }
  seed();
  function telemetry(tokens, window = 110000, extra = {}) {
    writeFileSync(join(root, 'telemetry'), JSON.stringify({ tokens, window, ...extra }));
  }
  const requests = () => readFileSync(join(root, 'requests'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  async function send(text, ...metrics) {
    telemetry(...metrics);
    await open().send(text, () => {});
    return requests().at(-1);
  }
  return { cfg, dir, fake, open, store, projectId, chatId, history, seed, path, read, send, telemetry, requests };
}
