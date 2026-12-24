// One private app-server per panel answer. Only the initialize handshake may
// fall back to exec. Once a thread is opened we never replay a request.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

const tools = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'collabAgentToolCall', 'webSearch', 'imageView', 'imageGeneration', 'sleep']);

export function unavailable() {
  return Object.assign(new Error('Уточнения сейчас недоступны.'), { code: 'STEER_UNAVAILABLE' });
}

function unconfirmed() {
  return Object.assign(new Error('Доставка уточнения не подтверждена.'), { code: 'STEER_UNCONFIRMED' });
}

// initialize has no list of supported methods. Require the protocol version
// verified against the generated v2 schema. Unknown builds keep ordinary chat.
function supported(userAgent) {
  const match = /^\S+\/0\.(\d+)\.(\d+)(?:\s|$)/.exec(userAgent);
  return match && (+match[1] > 177 || (+match[1] === 177 && +match[2] >= 4));
}

function nonblank(value, limit) {
  return typeof value === 'string' && value.length <= limit && !!value.trim() && !value.includes('\0');
}

// Reject the whole group to preserve question and option indices for answers.
function asyncQuestions({ delivery, questions }) {
  if (delivery !== 'async' || !Array.isArray(questions) || !questions.length || questions.length > 10) return;
  const result = [];
  for (const question of questions) {
    if (!nonblank(question?.title, 2000) || Object.keys(question).some(k => k !== 'title' && k !== 'options')) return;
    const options = question.options ?? [];
    if (!Array.isArray(options) || options.length > 20 || !options.every(option => nonblank(option, 1000))) return;
    result.push({ title: question.title, options });
  }
  return result;
}

export function startCodexTurn({ bin, cwd, env, model, sessionId, prompt, images, emit, onSession,
  onText, usage, killGroup, killGraceMs, timeoutMs = 15000 }) {
  const child = spawn(bin, ['app-server', '--listen', 'stdio://'], {
    cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true,
  });
  const requests = new Map();
  const early = [];
  let sequence = 0;
  let threadId, turnId, outcome, shutdownTimer, forceTimer;
  let stopping = false;
  let available = true;
  let initializing = true;
  // Keep prefixes only until completion. A null entry suppresses late replays.
  const messages = new Map();
  let replyLength = 0;

  function terminate() {
    if (!child.pid) return;
    killGroup(child.pid, 'SIGTERM');
    forceTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), killGraceMs);
  }

  function finish(result) {
    if (outcome) return;
    const wasAvailable = canSteer();
    outcome = result;
    if (wasAvailable) emit({ type: 'steering', canSteer: false });
    clearTimeout(shutdownTimer);
    for (const { timer, reject } of requests.values()) {
      clearTimeout(timer);
      reject?.(unconfirmed());
    }
    requests.clear();
    child.stdin.end();
    shutdownTimer = setTimeout(terminate, killGraceMs);
  }

  function fail(message) {
    finish({ is_error: true, result: message });
  }

  function disconnected() {
    if (initializing && !stopping) finish({ fallback: true });
    else fail('Канал Codex закрылся до окончания ответа.');
  }

  function send(message) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  function request(method, params, accept, reject) {
    const id = ++sequence;
    const timer = setTimeout(() => {
      requests.delete(id);
      if (reject) reject(unconfirmed());
      else if (initializing) disconnected();
      else fail('Codex не подтвердил запрос вовремя.');
    }, initializing ? Math.min(timeoutMs, 3000) : timeoutMs);
    requests.set(id, { timer, accept, reject });
    send({ id, method, params });
  }

  function canSteer() {
    return !!turnId && available && !stopping && !outcome;
  }

  async function steer(text, clientUserMessageId) {
    if (!canSteer()) throw unavailable();
    const expectedTurnId = turnId;
    return new Promise((accept, reject) => {
      request('turn/steer', { threadId, expectedTurnId, clientUserMessageId, input: [{ type: 'text', text }] },
        result => {
          if (result?.turnId !== expectedTurnId) reject(unconfirmed());
          else accept({ turnId: expectedTurnId });
        }, reject);
    });
  }

  function stop() {
    // A compatibility fallback is still pending until this process closes.
    if (outcome?.fallback) {
      outcome = { is_error: true, result: 'Остановлено.' };
      stopping = true;
      return true;
    }
    if (outcome || stopping) return false;
    stopping = true;
    if (turnId) {
      emit({ type: 'steering', canSteer: false });
      request('turn/interrupt', { threadId, turnId }, () => {});
      shutdownTimer = setTimeout(() => fail('Остановлено.'), killGraceMs);
    } else fail('Остановлено.');
    return true;
  }

  function startThread(info) {
    if (!supported(info?.userAgent)) return finish({ fallback: true });
    initializing = false;
    const home = env.CODEX_HOME || (env.HOME && resolve(env.HOME, '.codex'));
    if (home && info.codexHome !== resolve(cwd, home)) return fail('Профиль Codex не совпадает.');
    send({ method: 'initialized' });
    request(sessionId ? 'thread/resume' : 'thread/start', {
      ...(sessionId && { threadId: sessionId }), cwd, ...(model && { model }),
      approvalPolicy: 'never', sandbox: 'danger-full-access',
    }, result => {
      threadId = result?.thread?.id;
      if (!threadId || (sessionId && threadId !== sessionId) || result.cwd !== cwd)
        return fail('Диалог или рабочий каталог Codex не совпадает.');
      onSession(threadId);
      const input = [{ type: 'text', text: prompt }, ...images.map(path => ({ type: 'localImage', path }))];
      request('turn/start', { threadId, input }, response => {
        const turn = response?.turn;
        if (!turn?.id || turn.status !== 'inProgress') return fail(turn?.error?.message || 'Ход Codex не начат.');
        turnId = turn.id;
        if (canSteer()) emit({ type: 'steering', canSteer: true });
        for (const [method, params] of early) notification(method, params);
        early.length = 0;
      });
    });
  }

  function notification(method, params) {
    if (outcome || !threadId || params?.threadId !== threadId) return;
    // The response and notifications can race. Only the response binds this turn.
    if (!turnId) {
      if (params.turnId || method === 'turn/completed') early.push([method, params]);
      return;
    }
    if (method === 'turn/completed') {
      const turn = params.turn;
      if (turn?.id !== turnId) return;
      if (turn.status === 'completed') finish({});
      else fail(turn.error?.message || 'Ход Codex прерван.');
      return;
    }
    if (params.turnId !== turnId || stopping) return;
    const { item, tokenUsage } = params;
    if (method === 'error' && !params.willRetry) {
      fail(params.error?.message || 'Ошибка хода Codex.');
    } else if (method === 'thread/tokenUsage/updated' && tokenUsage) {
      usage.observe({ type: 'token_count', info: { model_context_window: tokenUsage.modelContextWindow,
        last_token_usage: { total_tokens: tokenUsage.last?.totalTokens } } });
    } else if (method === 'item/agentMessage/delta') {
      message(params.itemId, params.delta);
    } else if (method === 'item/completed' && item?.type === 'agentMessage') {
      message(item.id, item.text, item);
    } else if (['item/started', 'item/completed'].includes(method) && tools.has(item?.type)) {
      emit({ type: 'tool', tool: item.type, phase: method.split('/')[1] });
    }
  }

  function message(id, text, completed) {
    const key = nonblank(id, 256) ? id : undefined;
    const prefix = messages.get(key);
    if (prefix === null || typeof text !== 'string') return;
    const streamed = prefix?.text ?? '';
    if (completed) {
      if (key) messages.set(key, null);
      else messages.delete(key);
      if (!text.startsWith(streamed)) return;
    }
    const suffix = completed ? text.slice(streamed.length) : text;
    const separator = replyLength && suffix && prefix?.end !== replyLength ? '\n\n' : '';
    const start = prefix?.start ?? replyLength + separator.length;
    if (suffix) {
      replyLength += separator.length + suffix.length;
      onText(separator + suffix);
    }
    if (!completed) {
      if (suffix) messages.set(key, { start, end: replyLength, text: streamed + suffix });
      return;
    }
    // UTF-16 offsets into the concatenated deltas, excluding separators.
    // Never let a fragmented item replace an intervening message.
    const end = suffix ? replyLength : prefix?.end ?? start;
    if (!key || end - start !== text.length) return;
    const questions = asyncQuestions(completed);
    if (questions) emit({ type: 'questions', itemId: key, start, end, questions });
  }

  function receive({ method, id, params, result, error }) {
    if (method) {
      if (id !== undefined) {
        // Never grant approvals or permissions on behalf of the caller.
        send({ id, error: { code: -32601, message: 'Unsupported client request' } });
      } else notification(method, params);
      return;
    }
    const pending = requests.get(id);
    if (!pending) return;
    requests.delete(id);
    clearTimeout(pending.timer);
    if (!error) return pending.accept(result);
    if (pending.reject) {
      if (error.code === -32601) {
        available = false;
        emit({ type: 'steering', canSteer: false });
        pending.reject(unavailable());
      } else if (error.code === -32602 || error.code === -32600) {
        pending.reject(Object.assign(new Error('Codex отклонил уточнение.'), { code: 'STEER_REJECTED' }));
      } else {
        pending.reject(unconfirmed());
      }
    } else if (initializing) finish({ fallback: true });
    else fail(error.message || 'Ошибка запроса Codex.');
  }

  child.stderr.resume();
  child.on('error', disconnected);
  child.stdin.on('error', disconnected);
  child.stdout.on('error', disconnected);
  const lines = createInterface({ input: child.stdout });
  lines.on('error', disconnected);
  lines.on('close', disconnected);
  lines.on('line', line => {
    if (outcome) return;
    try { receive(JSON.parse(line)); }
    catch { fail('Неверный ответ протокола Codex.'); }
  });
  const done = new Promise(resolve => child.on('close', () => {
    disconnected();
    clearTimeout(shutdownTimer);
    clearTimeout(forceTimer);
    // Detached tools can close their pipes and outlive the group leader.
    if (stopping && child.pid) killGroup(child.pid, 'SIGKILL');
    resolve(outcome);
  }));
  request('initialize', { clientInfo: { name: 'autopilot_chat', version: '1.0.0' } }, startThread);
  return { pid: child.pid, canSteer, ended: () => stopping || !!outcome, steer, stop, done };
}
