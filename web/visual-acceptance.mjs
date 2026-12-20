import { join, resolve } from 'node:path';
import { digest, fail, readLocalFile } from '../lib/memory-store.mjs';
import { reportEnvironment } from '../lib/report-data.mjs';
import { projectReports, readReport } from '../lib/report-events.mjs';
import { withStateLock } from '../lib/state-files.mjs';
import { controlRoute, projectFor } from './control.mjs';
import { reportVisualImage, saveVisualReview } from './report-files.mjs';
import { availability } from './reports.mjs';
import { chatRegistry } from './chat-migration.mjs';

const route = '/api/reports/visual';
const scopeFields = ['projectId', 'reportId'];
const sides = ['before', 'after'];
const decisions = ['accept', 'changes'];
const topicKey = (reportId, groupId) => 'visual:' + reportId + ':' + groupId;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const only = (obj, fields) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(k => fields.includes(k));

function source(cfg, { projectId, reportId }) {
  const project = projectFor(cfg, projectId);
  const report = uuid(reportId) && readReport(cfg, reportId);
  if (report?.projectDir !== project.projectDir || report.status !== 'ready') fail(404);
  const groups = (report.data.result?.visuals ?? []).map(visual => {
    const { page, width, build, before, after } = visual;
    const id = digest(JSON.stringify([page, width, build, before, after,
      report.data.visualAssets?.[before], report.data.visualAssets?.[after]]));
    return { ...visual, id };
  });
  return { project, report, groups };
}

function history(cfg, report) {
  const bytes = readLocalFile(resolve(cfg.stateDir, 'reports', report.id, 'visual-review.json'), Infinity);
  if (!bytes) return { schemaVersion: 1, groups: {} };
  const stored = JSON.parse(bytes);
  if (stored?.schemaVersion !== 1 || !only(stored, ['schemaVersion', 'groups']) ||
      !stored.groups || typeof stored.groups !== 'object' || Array.isArray(stored.groups) ||
      Object.entries(stored.groups).some(([id, entries]) => !/^[a-f0-9]{64}$/.test(id) || !Array.isArray(entries)))
    fail(503, 'История визуальной приёмки недоступна');
  return stored;
}

function decisionIn(entries = []) {
  return entries.find(entry => decisions.includes(entry.action));
}

function view(entries = [], topic) {
  const decided = decisionIn(entries);
  return {
    version: entries.length,
    notes: entries.filter(entry => entry.note).map(({ id, at, note }) => ({ id, at, note })),
    decision: decided ? { id: decided.id, status: decided.action, at: decided.at,
      chatId: topic && !topic.trashedAt ? topic.chatId : null,
      ...(topic?.trashedAt && { topicTrashed: true }),
    } : null,
  };
}

function findTopic(cfg, projectId, reportId, groupId) {
  return chatRegistry(join(cfg.stateDir, 'web/chats')).find(topic => topic.projectId === projectId
    && topic.taskKey === topicKey(reportId, groupId));
}

export function visualTopic(cfg, chat) {
  const key = chat.taskKey;
  if (!key?.startsWith('visual:')) return;
  const [, reportId, groupId] = key.split(':');
  try {
    const { report, groups } = source(cfg, { projectId: chat.projectId, reportId });
    const group = groups.find(item => item.id === groupId);
    const decision = group && decisionIn(history(cfg, report).groups[group.id]);
    if (decision?.action === 'changes' && findTopic(cfg, chat.projectId, reportId, groupId)?.chatId === chat.chatId) return {
      reportId, group: group.id, page: group.page, width: group.width, build: group.build, note: decision.note,
    };
  } catch { return { unavailable: true }; }
}

function confirmedDemo(group, releases) {
  if (!group.demo || !releases.some(release => reportEnvironment(release.environment) === 'demo'
    && release.version === group.build && release.status === 'confirmed' && release.evidence.includes(group.demo))) return null;
  try {
    const url = new URL(group.demo);
    return url.username || url.password ? null : url.href;
  } catch { return null; }
}

function read(cfg, input) {
  const { project, report, groups } = source(cfg, input);
  const { groups: saved } = history(cfg, report);
  const releases = groups.some(group => group.demo)
    ? availability(project, projectReports(cfg, project.projectDir), report.data.deployments) : [];
  return { groups: groups.map(group => ({
    id: group.id, page: group.page, width: group.width, build: group.build,
    demo: confirmedDemo(group, releases),
    before: Boolean(reportVisualImage(cfg, report, group.before, false)),
    after: Boolean(reportVisualImage(cfg, report, group.after, false)),
    ...view(saved[group.id], decisionIn(saved[group.id])?.action === 'changes'
      ? findTopic(cfg, input.projectId, report.id, group.id) : null),
  })) };
}

function readImage(cfg, input) {
  const { report, groups } = source(cfg, input);
  const group = groups.find(item => item.id === input.group);
  if (!group || !sides.includes(input.side)) fail(404);
  return reportVisualImage(cfg, report, group[input.side]) ?? fail(404);
}

function normalizedNote(note) {
  const coordinate = n => Number.isFinite(n) && n >= 0 && n <= 1;
  if (!only(note, ['side', 'x', 'y', 'w', 'h', 'text']) || !sides.includes(note.side)
    || !coordinate(note.x) || !coordinate(note.y) || typeof note.text !== 'string'
    || !note.text.trim() || note.text.length > 2000 || note.text.includes('\0'))
    fail(400, 'Укажите точку или область и комментарий');
  const { side, x, y, w, h } = note;
  const rectangle = Object.hasOwn(note, 'w') || Object.hasOwn(note, 'h');
  if (rectangle && (!coordinate(w) || !coordinate(h) || w === 0 || h === 0 || x + w > 1 || y + h > 1))
    fail(400, 'Область выходит за границы снимка');
  return { side, x, y, ...(rectangle && { w, h }), text: note.text.trim() };
}

function write(cfg, input, createTopic) {
  if (!only(input, [...scopeFields, 'group', 'version', 'requestId', 'action', 'note']) ||
      !['note', ...decisions].includes(input.action) || !uuid(input.requestId) ||
      !Number.isSafeInteger(input.version) || input.version < 0 ||
      (input.action === 'accept' && Object.hasOwn(input, 'note')))
    fail(400, 'Неверный запрос');
  const { action, projectId } = input;
  const note = action === 'accept' ? undefined : normalizedNote(input.note);
  return withStateLock(cfg.stateDir, () => {
    const { report, groups } = source(cfg, input);
    const group = groups.find(item => item.id === input.group);
    if (!group) fail(404);
    const saved = history(cfg, report);
    const entries = saved.groups[group.id] ?? [];
    function result() {
      let topic;
      if (decisionIn(entries)?.action === 'changes') {
        topic = findTopic(cfg, projectId, report.id, group.id);
        if (!topic && action === 'changes') {
          const title = ('Доработка · ' + group.page + ' · ' + group.build).slice(0, 200);
          topic = createTopic(projectId, title, topicKey(report.id, group.id));
        }
      }
      return view(entries, topic);
    }
    const previous = entries.find(entry => entry.id === input.requestId);
    if (previous) {
      if (previous.action !== action || JSON.stringify(previous.note) !== JSON.stringify(note))
        fail(409, 'Запрос уже использован');
      return result();
    }
    if (input.version !== entries.length) fail(409, 'История изменилась. Обновите приёмку.');
    if (action !== 'note' && decisionIn(entries)) fail(409, 'По этой сборке уже записано решение.');
    if (!reportVisualImage(cfg, report, group[note?.side ?? 'after'])) fail(404, 'Снимок недоступен');
    entries.push({ id: input.requestId, at: new Date().toISOString(), action, note });
    saved.groups[group.id] = entries;
    // Reserve the decision before opening the topic. The same request can
    // finish a failed topic write without changing the saved remark.
    saveVisualReview(cfg, report, saved);
    return result();
  });
}

export function visualRoutes(currentPolicy, io, { createTopic }) {
  return {
    ['GET ' + route]: controlRoute(currentPolicy, io, read, scopeFields),
    ['GET ' + route + '/image']: controlRoute(currentPolicy, {
      ...io,
      sendJson(res, status, { bytes, type }) {
        res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" });
        res.end(bytes);
      },
    }, readImage, [...scopeFields, 'group', 'side']),
    ['POST ' + route]: controlRoute(currentPolicy, io, (cfg, input) => write(cfg, input, createTopic)),
  };
}
