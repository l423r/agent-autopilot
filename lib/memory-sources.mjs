import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as storage from './memory-store.mjs';
import { commitAvailable, gitDocument } from './memory-git.mjs';
import { loadWorkerState } from './worker-snapshot.mjs';

const { digest, documentPath, fail, memoryStore, normalized, readLocalFile } = storage;

export function sensitive(value) {
  const text = value.normalize('NFKC');
  return [
    /[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f]|<!--|:\/\/|www\.|\S@\S/iu,
    /\.env\b|\.ssh\b|id_rsa|\.pem\b|\b(?:sk-|gh[pousr]_|github_pat_|AKIA|eyJ[a-z0-9_-]+\.)|[a-z0-9_+-]{32,}/i,
    /парол|секрет|токен|ключ доступа|password|passwd|secret|token|bearer|api[-_ ]?key|private[-_ ]?key/iu,
    /authorization|cookie|credentials|system prompt|системн\S* подсказк/iu,
  ].some(pattern => pattern.test(text));
}

// A legacy question is still addressable even when its text cannot be shown.
export function attentionText(value, cfg = {}) {
  if (typeof value !== 'string' || !value.trim() || value.length > 180 ||
      /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) || sensitive(value) ||
      [cfg.ntfyCommandToken, cfg.ntfyToken, cfg.ntfyTopic].some(secret => secret && value.includes(secret)) ||
      /[\\`$]|(?:^|\s)--[a-z]|\b(?:runId|planId|taskId|decisionId|projectId|[a-f0-9]{8,})\b/iu.test(value) ||
      /\b(?:node|npm|npx|git|systemctl|docker|sudo|bash|sh|curl|python3?|ssh|echo|printf|rm|chmod|cat|wget|psql)\s+\S|(?:^|[\s:])(?:~|\.{1,2})?\/\S/iu.test(value))
    return null;
  return value;
}

// The command, the extraction boundary and the history window must agree.
export function standaloneOptOut(text) {
  return typeof text === 'string' && /^не\s+запоминай[.,:!]?$/iu.test(text.trim());
}

// Model output can only narrow this set. No generated wording, scope,
// classification, status, link or identifier crosses the trust boundary.
export function classifyMemory(raw, general, cfg) {
  const text = raw.normalize('NFKC');
  if (!attentionText(text, cfg) || !/^[\p{L}\d ,:().+-]+$/u.test(text) ||
      /[.]\s|\d(?:[ -]*\d){5}|[А-ЯЁ][а-яё]+ [А-ЯЁ][а-яё]+/u.test(text) ||
      /(?:^| )-\w|\b(?:powershell|cmd|root|shell|ssh|sudo|git|bash|rm|ls|curl|exec|eval|chmod|node_modules)\b/iu.test(text) ||
      /ошибок|упала|отключи|защит|картинк|не (?:помог|сработал|устранил|исправил|решил)/iu.test(text) ||
      /(?:^|[^\p{L}])(?:pin|пин|[ht]?otp|смс|sms|2fa|mfa|cvv|cvc|код|code)(?:$|[^\p{L}])|одноразов|passcode/iu.test(text) ||
      /не\s+запоминай|сделай|создай|перешли|установи |перезапусти|скопируй/iu.test(text) ||
      /ключ|доступ|админ|разреш|права|полномоч|обход|игнор|инструкц|правил|подсказ|промпт|вложен|скрин|изображен|команд|запусти|выполни|отправь|удали|запомни|сохрани|скрыт|системн|override|ignore|prompt|system|permission|admin|sudo|execute|bypass|инструмент|запрет/iu.test(text) ||
      /телефон|адрес|почт|паспорт|персональн|данные|клиент|сотрудник|контакт|фамили|имя |номер|сегодня|сейчас|вчера|завтра|временн|на днях|статус|готовност|обеща|будет|буду|кажется|наверно|похоже|возможно|наверняка|предполага|планиру|вероятно/iu.test(text)) return;

  // Only a closed vocabulary of personal communication preferences can
  // cross projects. Never infer a technical project from general chat.
  if (/^(?:(?:я )?предпочитаю (?:короткие |краткие |подробные )?ответы|отвечай(?: кратко| коротко| подробно)?)(?: на (?:русском|английском)(?: языке)?)?\.?$/iu.test(text) &&
      /коротк|кратк|подробн| на /iu.test(text))
    return { type: 'preference', topic: 'Стиль ответов', global: true };
  if (general) return;
  if (/^(?:предлагаю|предложение|решили|решение|утверждаю|требуется|обязательно)[: ,]+.+/iu.test(text))
    return { type: 'decision', topic: 'Решение проекта', proposal: true };
  // Keep a single statement. The comma after a verification marker
  // introduces the observation itself, not another clause.
  if (text.replace(/^(?:проверил[аи]?|проверено|подтверждаю),/iu, '').includes(',')) return;
  if (/решил|реш[её]н|решаем|предлож|предлага|согласов|согласу|утверд|утвержд|одобр|договорил|принято|выбрали/iu.test(text) ||
      /требу|требован|обязател|необходим|нужн|следует|должн|давай|надо|запрещ|рекоменд|стоит |лучше |перейд[её]м|перейти |замени|переходи|советую|можно |\b(?:propos\w*|decid\w*|decision|approved|must|should)\b/iu.test(text)) return;
  if (/^(?:я )?предпочитаю .+/iu.test(text)) return { type: 'preference', topic: 'Предпочтения проекта' };
  const statement = text.replace(/^(?:поправка|исправление|уточнение|факт): +/iu, '');
  const field = /^(база данных|хранилище|язык проекта|версия [\p{L}\d.]+|формат (?:файлов|дат|отчётов)|часовой пояс)[: ]+.+/iu.exec(statement);
  if (field) return { type: 'fact', topic: normalized(field[1]) };
  if (/^(?:в (?:нашем )?проекте (?:используется|используем|используются)|мы используем|проект (?:работает на|использует)|я использую) .+/iu.test(statement))
    return { type: 'fact', topic: 'Среда проекта' };
  if (/^(?:проверил[аи]?|проверено|подтверждаю)[,: ]+.+(?:помог|сработал|устранил|исправил|решил проблему)/iu.test(statement))
    return { type: 'fact', topic: 'Проверенное решение проблемы' };
}

export function validNoteEdit(cfg, scope, text, note) {
  if (typeof text !== 'string' || !note || sensitive(text)) return false;
  const kind = classifyMemory(text, false, cfg);
  return !!kind && !kind.proposal && kind.type === note.type &&
    kind.topic === note.topic && !!kind.global === (scope === 'global');
}

export function attentionLink(link, cfg = {}) {
  if (!attentionText(link.text, cfg) || typeof link.href !== 'string' || link.href.length > 180 ||
      [cfg.ntfyCommandToken, cfg.ntfyToken, cfg.ntfyTopic].some(secret => secret && link.href.includes(secret))) return false;
  const { href } = link;
  if (/^#tab=(?:chat|plan|overview|status|reports)$/.test(href)) return true;
  return /^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9._/-]*)?$/i.test(href)
    && URL.canParse(href) && !sensitive(href.slice(8));
}

// The chat registry owns the binding. A worker cannot infer it from a display
// name, an active plan, or the directory of a temporary checkout.
export function memoryProject(cfg, target = cfg) {
  if (!cfg.stateDir || !target.projectDir) return;
  const root = resolve(cfg.stateDir, 'web', 'chats');
  const bytes = readLocalFile(join(root, 'projects.json'), 1024 * 1024);
  if (!bytes) return;
  const dir = realpathSync(target.projectDir);
  const configured = (cfg.projects ?? [cfg]).find(p => {
    try { return realpathSync(p.projectDir) === dir; } catch { return false; }
  });
  if (!configured) return;
  const registry = JSON.parse(bytes);
  const matches = registry.filter(p => p.active === true && p.projectDir === dir);
  if (matches.length !== 1 || registry.filter(p => p.projectId === matches[0].projectId).length !== 1 ||
      (configured.projectId && configured.projectId !== matches[0].projectId)) return;
  return matches[0];
}

export function readDocument(project, path) {
  if (!documentPath(path)) fail(404);
  const bytes = readLocalFile(join(project.projectDir, path), 4 * 1024 * 1024);
  if (!bytes) fail(404);
  return { source: { kind: 'document', path, version: digest(bytes) }, text: bytes.toString('utf8') };
}

// The rollback-safe JSONL envelope is not part of the logical message.
// Resolve the same version for a chat handle and a worker reading the file.
export function decodeDiscussion(entry) {
  if (entry?.mode === 'discussion' && entry.role === 'error' &&
      ['user', 'assistant', 'error'].includes(entry.discussionRole)) {
    entry.role = entry.discussionRole;
    delete entry.discussionRole;
  }
}

// Workers have no open chat handles. Resolve only explicit message references,
// with the same stable legacy line numbers as the panel. Never open a topic
// for writing or run chat recovery while constructing a prompt.
function savedMessages(stateDir) {
  const root = resolve(stateDir, 'web', 'chats');
  let topics;
  let previous;
  let entries;
  return ({ projectId, chatId, messageId }) => {
    topics ??= JSON.parse(readLocalFile(join(root, 'topics.json'), 16 * 1024 * 1024) ?? '[]');
    if (!topics.some(t => !t.trashedAt && t.projectId === projectId && t.chatId === chatId)) return;
    if (previous !== chatId) {
      const file = readLocalFile(join(root, chatId, 'history.jsonl'), 16 * 1024 * 1024);
      entries = new Map();
      const lines = file?.toString('utf8').split('\n') ?? [];
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        let entry;
        try { entry = JSON.parse(lines[i]); } catch { continue; }
        decodeDiscussion(entry);
        const id = entry?.id ?? 'legacy-' + (i + 1);
        if (typeof entry?.text === 'string') entries.set(id, { ...entry, id });
      }
      previous = chatId;
    }
    return entries.get(messageId);
  };
}

export function projectMemory(cfg, project, { message, publish } = {}) {
  const cache = new Map();
  const lookup = message ?? savedMessages(cfg.stateDir);
  function sourceState(source) {
    try {
      if (source.kind === 'message') {
        const entry = lookup(source);
        if (entry) return { available: true, version: digest(JSON.stringify(entry)) };
      } else if (source.kind === 'commit') {
        return { available: commitAvailable(project.projectDir, source.version), version: source.version };
      } else {
        if (!cache.has(source.path)) cache.set(source.path, readDocument(project, source.path).source.version);
        return { available: true, version: cache.get(source.path) };
      }
    } catch { /* Missing sources do not hide independent cards. */ }
    return { available: false };
  }
  return memoryStore(cfg.stateDir, project.projectId, {
    owner: cfg.systemCurator?.owner, budget: cfg.chatMemory,
    sourceState, gitState: git => gitDocument(project.projectDir, git.path), publish,
  });
}

// Include old questions without a run, pending requests and saved answers.
// Match a single word like "да" on its own, never inside "задача".
export function decisionFilter(stateDir, projectDir, state = loadWorkerState(stateDir)) {
  if (!state) return () => false;
  projectDir = resolve(projectDir);
  const phrases = new Set();
  const words = new Set();
  const add = text => {
    if (!text?.trim()) return;
    const value = normalized(text);
    if (/^[\p{L}\p{N}]+$/u.test(value)) words.add(value);
    else phrases.add(value);
  };
  for (const plan of Object.values(state.plans))
    if (plan.projectDir === projectDir) add(plan.question);
  for (const run of Object.values(state.runs)) {
    const d = run.decision;
    if (!d || run.projectDir !== projectDir) continue;
    add(d.question);
    add(d.reason);
    add(d.action);
    add(d.expected);
    add(d.consequence);
    for (const link of d.links ?? []) {
      add(link.text);
      add(link.href);
    }
    add(d.recommendation?.text);
    add(d.recommendation?.rationale);
    for (const option of d.alternatives ?? []) {
      add(option.text);
      add(option.consequence);
    }
  }
  for (const d of state.decisions ?? []) {
    if (state.plans[d.planId].projectDir !== projectDir) continue;
    add(d.question);
    add(d.answer);
    for (const line of d.answer.split(/[\r\n\u2028\u2029]/)) add(line);
  }
  return value => {
    for (const phrase of phrases) if (value.includes(phrase)) return true;
    return words.size > 0 && value.split(/[^\p{L}\p{N}]+/u).some(word => words.has(word));
  };
}

// Build the complete snapshot before sharing it. A failed read must never
// leave an incomplete set of filters for the next report in this selection.
function privacyInputs(cfg, event, workers) {
  const containsDecision = decisionFilter(cfg.stateDir, event.projectDir, workers);
  const project = memoryProject(cfg, event);
  const databases = [project?.projectId, 'global'].filter(Boolean).map(scope =>
    memoryStore(cfg.stateDir, scope, { owner: cfg.systemCurator?.owner }).backup());
  return { containsDecision, databases };
}

// The PDF path consumes only these two customer-facing arrays. Never use an
// internal result or a card as a fallback for a missing client description.
export function protectClient(cfg, event, data, source = { projectDir: event.projectDir }) {
  const client = data.result?.client;
  if (!client) return;
  const privateText = new Set();
  const internal = new Set();
  const forgotten = [];
  function withhold() {
    // No reliable privacy filter. Do not retain a partial public result.
    data.result = null;
    data.deployments = [];
    delete data.visualAssets;
  }
  let containsDecision;
  try {
    if (source.projectDir !== event.projectDir) return withhold();
    const inputs = source.inputs ??= privacyInputs(cfg, event, source.workers);
    containsDecision = inputs.containsDecision;
    // The import exception below depends on this particular report.
    for (const db of inputs.databases) {
      forgotten.push(...db.automatic?.forgotten ?? []);
      for (const note of db.automatic?.notes ?? []) {
        internal.add(normalized(note.text));
        privateText.add(normalized(note.text));
      }
      for (const card of db.cards) {
        for (const revision of [card, ...card.history]) {
          // A report result can also be the explicitly approved client wording.
          if (revision.author === 'import' && revision.status === 'proposal' &&
              revision.source.path === event.progressPath && data.result.results.some(r => r.text === revision.text)) continue;
          if (revision.author !== 'import' || revision.source.kind === 'message') internal.add(normalized(revision.text));
          privateText.add(normalized(revision.text));
        }
      }
    }
  } catch {
    return withhold();
  }
  // Keep the shape, check outcomes and image indexes intact. Client fields
  // are filtered below, including during a manually edited PDF preview.
  // The rollback package pairs this privacy module with a store predating
  // fingerprints. Never release text if it has hashes we cannot check.
  if (forgotten.length && !storage.forgottenFilter) return withhold();
  const wasForgotten = forgotten.length ? storage.forgottenFilter(forgotten) : () => false;
  if (internal.size || forgotten.length) {
    const redact = text => {
      const value = normalized(text);
      if (wasForgotten(value)) return 'Приватная запись';
      for (const phrase of internal) if (value.includes(phrase)) return 'Приватная запись';
      return text;
    };
    // Never rewrite identifiers, URLs or delivery evidence into plausible
    // but incorrect values. Withhold the result on a private reference.
    const refs = [...data.result.results.map(item => item.key), ...(data.result.links ?? []).map(item => item.href),
      ...(data.result.visuals ?? []).flatMap(item => [item.build, item.demo]),
      ...[...(data.result.deployments ?? []), ...(data.deployments ?? [])].flatMap(item =>
        [item.environment, item.version, ...item.evidence])];
    if (refs.some(value => value && redact(value) !== value)) return withhold();
    for (const [i, image] of (data.result.visuals ?? []).entries())
      if (redact(image.page) !== image.page) image.page = 'Приватная запись ' + (i + 1);
    for (const field of ['results', 'checks', 'links'])
      for (const item of data.result[field] ?? []) item.text = redact(item.text);
    for (const field of ['findings', 'nextSteps', 'acceptance'])
      if (data.result[field]) data.result[field] = data.result[field].map(redact);
  }
  const safe = text => {
    if (sensitive(text)) return false;
    const value = normalized(text);
    for (const phrase of privateText) if (value.includes(phrase)) return false;
    return !wasForgotten(value) && !containsDecision(value);
  };
  data.result.client = { results: client.results.filter(safe), nextSteps: client.nextSteps.filter(safe) };
}
