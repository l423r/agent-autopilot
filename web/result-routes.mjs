import { join } from 'node:path';
import { digest, fail } from '../lib/memory-store.mjs';
import { readReport } from '../lib/report-events.mjs';
import { withStateLock } from '../lib/state-files.mjs';
import { controlRoute, projectFor } from './control.mjs';
import { reportImage, reportVisualImage } from './report-files.mjs';
import { acceptResult, exactResult, resultCard } from './reports.mjs';

const required = ['projectId', 'planId', 'taskId', 'reportId', 'resultVersion'];
const fields = [...required, 'step'];
const canDiscuss = card => card.status === 'ready' || !!card.manual;

function read(cfg, input, owner) {
  if (input.step !== undefined) {
    if (!/^[1-9]\d*$/.test(input.step)) fail(400, 'Неверный номер шага');
    input.step = Number(input.step);
  }
  const card = resultCard(cfg, input);
  if (!owner) {
    card.canAccept = false;
    if (card.manual) card.manual.tick = null;
  }
  return { ...card, canDiscuss: !!owner && canDiscuss(card) };
}

function image(cfg, input) {
  if (!input.resultVersion || !input.reportId || !/^(0|[1-9]\d*)$/.test(input.index))
    fail(400, 'Укажите версию и снимок');
  const card = resultCard(cfg, input);
  const target = card.images.find(item => item.index === Number(input.index));
  if (!target) fail(404);
  const project = projectFor(cfg, input.projectId);
  const report = readReport(cfg, input.reportId);
  if (report?.projectDir !== project.projectDir || report.planId !== input.planId || report.status !== 'ready') fail(404);
  const asset = target.snapshot ? reportVisualImage(cfg, report, target.index) : reportImage(project, report, input.index);
  if (!asset || digest(asset.bytes) !== target.digest) fail(409, 'Снимок изменился');
  return asset;
}

export function resultRoutes(currentPolicy, io, { createTopic }) {
  const write = operation => (req, res, owner, confirmOwner) => controlRoute(currentPolicy, io, (cfg, input) => {
    if (!input || !required.every(key => Object.hasOwn(input, key)) ||
        Object.keys(input).some(key => !fields.includes(key)) ||
        typeof input.resultVersion !== 'string' || !input.resultVersion ||
        ('step' in input && !Number.isSafeInteger(input.step))) fail(400, 'Нужна точная ссылка на результат');
    return withStateLock(cfg.stateDir, () => withStateLock(join(cfg.stateDir, 'web'), () => {
      const confirmed = confirmOwner();
      if (!confirmed || confirmed.owner !== owner.owner || req.headers.origin !== confirmed.proxyOrigin)
        fail(403, 'Нет доступа');
      return operation(currentPolicy(), input, confirmed.owner);
    }));
  })(req, res);
  return {
    'GET /api/results': (req, res, owner) => controlRoute(currentPolicy, io,
      (cfg, input) => read(cfg, input, owner), fields)(req, res),
    'GET /api/results/image': controlRoute(currentPolicy, {
      ...io,
      sendJson(res, status, { bytes, type }) {
        res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" });
        res.end(bytes);
      },
    }, image, [...required, 'index']),
    'POST /api/results/accept': write(acceptResult),
    'POST /api/results/discuss': write((cfg, input) => {
      const card = exactResult(cfg, input);
      if (!canDiscuss(card)) fail(409, 'Результат недоступен для обсуждения');
      const title = ('Замечания · ' + card.title + (input.step ? ' · Шаг ' + input.step : '')).slice(0, 200);
      const topic = createTopic(input.projectId, title, 'result:' + input.resultVersion);
      if (topic.archived) fail(409, 'Тема в архиве');
      return { projectId: topic.projectId, chatId: topic.chatId };
    }),
  };
}
