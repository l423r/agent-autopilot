import { setTimeout as sleep } from 'node:timers/promises';
import { cancelled, MAX_VOICE, transcribe, voiceFormat } from './voice.mjs';
import { cleanupDictation } from './voice-cleanup.mjs';

const error = (status, message = 'Запрос не найден') => Object.assign(new Error(message), { status });
const oversized = () => error(413, 'Запись больше 12 МиБ');
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

// Reserve a queue slot before buffering. Cancellation also works mid-upload.
function receive(req, signal) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => finish(error(408, 'Запись не получена вовремя')), 60000);
    function data(chunk) {
      size += chunk.length;
      if (size > MAX_VOICE) finish(oversized());
      else chunks.push(chunk);
    }
    const abort = () => finish(cancelled());
    const end = () => finish();
    function finish(reason) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      req.off('data', data).off('end', end).off('error', abort);
      if (reason) {
        req.resume();
        reject(reason);
      } else resolve(Buffer.concat(chunks));
    }
    signal.addEventListener('abort', abort, { once: true });
    req.on('error', abort).on('end', end).on('data', data);
  });
}

export function voiceRoutes({ dir, fields, store, checkVersion, ready, readJson, sendJson }) {
  const jobs = new Map();

  function locate(req, body) {
    const field = fields(req, body);
    const projectId = field('projectId'), chatId = field('chatId');
    const requestId = field('requestId'), tabId = field('tabId');
    if (!validId(requestId) || !validId(tabId)) throw error(404);
    const job = jobs.get(requestId);
    if (job && (job.projectId !== projectId || job.chatId !== chatId || job.tabId !== tabId
      || job.viewer !== req.chatViewer())) throw error(404);
    const chat = store.open(projectId, chatId);
    checkVersion(chat, field('version'));
    return { projectId, chatId, tabId, requestId };
  }

  function lookup(req, body) {
    const scope = locate(req, body);
    const job = jobs.get(scope.requestId);
    if (!job) throw error(404);
    return job;
  }

  async function recognize(req, res) {
    const scope = locate(req);
    const field = fields(req);
    const cursor = field('cursor'), draftVersion = field('draftVersion');
    if (!/^\d{1,9}$/.test(cursor) || !validId(draftVersion)) throw error(400, 'Не указана позиция в черновике');
    if (Number(req.headers['content-length']) > MAX_VOICE) throw oversized();
    const mime = req.headers['content-type'];
    voiceFormat(mime);
    if (jobs.has(scope.requestId) || jobs.size >= 2) throw error(409, 'Очередь распознавания занята');
    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort();
    const job = { ...scope, viewer: req.chatViewer(), stage: 'uploading', cancel };
    jobs.set(scope.requestId, job);
    res.once('close', cancel);
    try {
      const audio = await receive(req, signal);
      job.stage = 'waiting';
      const deadline = Date.now() + 180000;
      // Insertion order is FIFO. Keep the head until its child has exited.
      while (jobs.values().next().value !== job || !ready()) {
        if (Date.now() >= deadline) throw error(503, 'Недостаточно ресурсов для распознавания');
        await sleep(250, null, { signal }).catch(() => { throw cancelled(); });
      }
      job.stage = 'recognizing';
      const original = await transcribe(audio, mime, { dir, signal });
      if (signal.aborted) throw cancelled();
      store.open(scope.projectId, scope.chatId);
      job.stage = 'editing';
      sendJson(res, 200, { ...scope, cursor: Number(cursor), draftVersion, ...cleanupDictation(original) });
    } finally {
      res.off('close', cancel);
      jobs.delete(scope.requestId);
    }
  }

  return {
    routes: {
      'POST /api/voice': recognize,
      'GET /api/voice/status': (req, res) => sendJson(res, 200, { stage: lookup(req).stage }),
      'POST /api/voice/cancel': async (req, res) => {
        lookup(req, await readJson(req)).cancel();
        sendJson(res, 200, { ok: true });
      },
    },
    cancelTopic(chatId) {
      for (const job of jobs.values()) if (job.chatId === chatId) job.cancel();
    },
    close() {
      for (const job of jobs.values()) job.cancel();
    },
  };
}
