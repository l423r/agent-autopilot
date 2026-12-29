const minute = 60_000;
const day = 24 * 60 * minute;
const storageKey = 'pult-worker-history-v1';
const endpoint = 'api/worker-history?';
const pageSize = 40;
const periods = ['today', 'yesterday', 'week', 'custom'];
const outcomes = {
  ok: 'Успех', running: 'В работе', error: 'Ошибка', interrupted: 'Прервано',
  'needs-decision': 'Ожидает решения', 'needs-solo': 'Ожидает одиночного запуска', limit: 'Исчерпан лимит',
  auth: 'Требуется вход', timeout: 'Истекло время выполнения', unknown: 'Исход неизвестен',
};
const statusStyles = {
  ok: ['✓', 'Успех'], running: ['▶', 'В работе'], error: ['!', 'Ошибка'],
  wait: ['Ⅱ', 'Ожидание'], idle: ['·', 'Простой'], unknown: ['?', 'Нет данных'], disabled: ['×', 'Место отключено'],
};
const deliveryLabels = {
  pending: 'Ожидается', sending: 'Отправляется', sent: 'Доставлено',
  skipped: 'Пропущено', failed: 'Ошибка доставки', unknown: 'Не подтверждена',
};
const shortDate = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', year: 'numeric' });
const axisDay = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const time = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit', timeZoneName: 'shortOffset' });
const fullTime = new Intl.DateTimeFormat('ru', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  second: '2-digit', timeZoneName: 'shortOffset',
});

function element(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

const button = (cls, text) => Object.assign(element('button', cls, text), { type: 'button' });
const workerLabel = number => number ? 'Исполнитель ' + number : 'Исполнитель неизвестен';
const attemptStyle = result => ['error', 'interrupted', 'timeout'].includes(result) ? 'error'
  : ['needs-decision', 'needs-solo', 'auth', 'limit'].includes(result) ? 'wait' : result;
const slotStyle = code => ['busy', 'disabled', 'none-ready'].includes(code)
  ? { busy: 'idle', disabled: 'disabled', 'none-ready': 'idle' }[code]
  : ['unknown', 'stopped', 'down', 'observe'].includes(code) ? 'unknown' : 'wait';

function dateValue(ms) {
  const d = new Date(ms);
  return [String(d.getFullYear()).padStart(4, '0'), String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0')].join('-');
}

function localDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return NaN;
  const [year, month, date] = value.split('-').map(Number);
  const ms = +new Date(year, month - 1, date);
  return dateValue(ms) === value ? ms : NaN;
}

function shiftDays(ms, days) {
  const d = new Date(ms);
  return +new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
}

function customRange(start, end) {
  const from = localDate(start), last = localDate(end);
  const to = shiftDays(last, 1);
  return to > from && to - from <= 31 * day ? { from, to } : null;
}

function selectedRange(state) {
  if (state.period === 'custom') return customRange(state.start, state.end);
  const today = localDate(dateValue(Date.now()));
  const offset = state.period === 'yesterday' ? -1 : 0;
  return { from: shiftDays(today, state.period === 'week' ? -6 : offset),
    to: shiftDays(today, offset + 1) };
}

function restoreState() {
  let stored;
  try { stored = JSON.parse(sessionStorage.getItem(storageKey)); } catch {}
  const state = { period: 'today', project: '', worker: '', result: '', left: null, top: 0, rows: pageSize };
  if (!stored) return state;
  if (periods.includes(stored.period) && (stored.period !== 'custom' || customRange(stored.start, stored.end)))
    Object.assign(state, { period: stored.period, start: stored.start, end: stored.end });
  if (typeof stored.project === 'string') state.project = stored.project.slice(0, 64);
  if (['1', '2', 'unknown'].includes(stored.worker)) state.worker = stored.worker;
  if (Object.hasOwn(outcomes, stored.result)) state.result = stored.result;
  if (Number.isInteger(stored.rows) && stored.rows >= pageSize) state.rows = Math.min(20_000, stored.rows);
  for (const key of ['left', 'top']) if (Number.isFinite(stored[key]) && stored[key] >= 0) state[key] = stored[key];
  return state;
}

function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms > 0 && ms < 1000) return '< 1 с';
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60;
  return [hours && hours + ' ч', minutes && minutes + ' мин', (seconds % 60 || !hours && !minutes)
    ? seconds % 60 + ' с' : ''].filter(Boolean).join(' ');
}

function periodQuery({ from, to }) {
  return new URLSearchParams({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });
}

async function readHistory(read, range) {
  const params = periodQuery(range);
  for (let retry = 0; ; retry++) {
    params.delete('cursor');
    try {
      const first = await read(endpoint + params);
      let cursor = first.nextCursor;
      while (cursor) {
        params.set('cursor', cursor);
        const page = await read(endpoint + params);
        first.attempts.push(...page.attempts);
        for (const [i, worker] of first.workers.entries()) worker.intervals.push(...page.workers[i].intervals);
        cursor = page.nextCursor;
      }
      return first;
    } catch (error) {
      if (error.status !== 410 || retry) throw error;
    }
  }
}

async function readCpu(read, range, previous) {
  const through = Math.min(range.to, Math.floor(Date.now() / minute) * minute);
  if (previous?.through >= through || through <= range.from) return previous ?? { points: [], through };
  // The collector flushes on its next sample after a minute boundary.
  const from = Math.max(range.from, (previous?.through ?? range.from) - 2 * minute);
  const points = (previous?.points ?? []).filter(point => point.at < from);
  let at = from;
  while (at < through) {
    const params = periodQuery({ from: at, to: through });
    params.set('view', 'cpu');
    const page = await read(endpoint + params);
    points.push(...page.points);
    if (page.nextFrom == null) break;
    at = page.nextFrom;
  }
  return { points, through };
}

function readJournal(data, state) {
  const attempts = data.attempts.filter(row => (!state.project || row.projectId === state.project)
    && (!state.worker || String(row.workerNumber ?? 'unknown') === state.worker)
    && (!state.result || row.result === state.result));
  const slots = data.workers.map(w => w.intervals.map(row => ({ ...row, workerNumber: w.workerNumber,
    key: 'slot-' + w.workerNumber + '-' + row.startMs, style: slotStyle(row.code),
    title: row.reason ?? 'Место занято' })));
  const runs = attempts.map(row => ({ ...row, key: 'run-' + row.runId, style: attemptStyle(row.result),
    title: row.taskTitle }));
  const items = state.project || state.result ? runs.slice()
    : runs.concat(slots.flat().filter(row => row.code !== 'busy' && (!state.worker || +state.worker === row.workerNumber)));
  items.sort((a, b) => b.startMs - a.startMs || a.key.localeCompare(b.key));
  return { slots, runs, items };
}

function safeLink(value, kind) {
  if (typeof value !== 'string') return null;
  if (kind === 'task' && value.startsWith('#')) {
    return new URLSearchParams(value.slice(1)).get('tab') === 'plan' ? value : null;
  }
  if (kind === 'journal' && value.startsWith('api/run-chat/journal?') && !/[\\\s]/.test(value)) return value;
  return null;
}

function statusText(row) {
  return row.runId ? outcomes[row.result] : row.title;
}

function svgElement(tag, attributes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function cpuPlot(points, from, to) {
  const plot = svgElement('svg', { viewBox: '0 0 1000 100', preserveAspectRatio: 'none',
    role: 'img', 'aria-label': 'Общий CPU сервера · среднее и пик в процентах' });
  for (const field of ['peak', 'average']) {
    let path = '', last = -Infinity;
    for (const point of points) {
      const x = (point.at - from) / (to - from) * 1000;
      const end = Math.min(1000, x + minute / (to - from) * 1000);
      const y = 100 - point[field];
      path += (point.at === last + minute ? 'L' : 'M') + x.toFixed(3) + ',' + y + 'H' + end.toFixed(3);
      last = point.at;
    }
    plot.append(svgElement('path', { d: path, class: 'history-cpu-' + field, 'vector-effect': 'non-scaling-stroke' }));
  }
  return plot;
}

function markAppearance(node, row) {
  node.dataset.historyKey = row.key;
  node.dataset.kind = row.style;
  node.title = row.title + ' · ' + (row.runId ? outcomes[row.result] + ' · ' : '') + duration(row.durationMs);
}

function drawChart(data, journal, cpu, range, open) {
  const { from, to } = range;
  const percent = ms => (ms - from) / (to - from) * 100;
  const labelTime = to - from > 30 * 60 * minute ? axisDay : time;
  const axis = element('div', 'history-axis');
  const chart = element('div', 'history-chart-inner');
  const grids = element('div', 'history-guides');
  const start = localDate(dateValue(from));
  const elapsed = to - from;
  const step = (elapsed < 26 * 60 * minute ? 3 : elapsed < 72 * 60 * minute ? 12 : 24) * 60 * minute;
  const advance = elapsed <= 2 * day ? at => at + step
    : at => shiftDays(at, Math.max(1, Math.ceil(elapsed / (day * 8))));
  for (let at = start; at < to; at = advance(at)) {
    if (at < from || percent(at) > 95) continue;
    const label = element('span', null, labelTime.format(at));
    const guide = element('span');
    label.style.left = guide.style.left = percent(at) + '%';
    axis.append(label);
    grids.append(guide);
  }
  chart.append(axis, grids);
  const moment = Date.now();
  if (moment >= from && moment < to) {
    const marker = element('span', 'history-now');
    marker.dataset.historyNow = '';
    const left = percent(moment);
    marker.style.left = left + '%';
    if (left < 4 || left > 96) marker.classList.add(left < 4 ? 'near-start' : 'near-end');
    marker.append(element('span', null, 'Сейчас'));
    chart.append(marker);
  }

  const allowed = new Set(journal.items.map(row => row.key));
  for (const [worker, slots] of [...data.workers.map((worker, i) => [worker, journal.slots[i]]), [null, []]]) {
    const rows = journal.runs.filter(row => row.workerNumber === (worker?.workerNumber ?? null));
    if (!worker && !rows.length) continue;
    const track = element('div', 'history-track');
    const heading = element('div', 'history-track-title', workerLabel(worker?.workerNumber));
    if (worker) {
      heading.append(element('strong', null, worker.loadLabel),
        element('span', 'history-meta', worker.coverageMs ? 'Наблюдение ' + duration(worker.coverageMs) : 'Нет наблюдения'));
    }
    const plot = element('div', 'history-track-plot');
    const lanes = rows.reduce((count, row) => Math.max(count, (row.lane ?? 0) + 1), 1);
    plot.style.setProperty('--lanes', lanes);
    const paint = (row, slot) => {
      const width = Math.min(100, percent(row.endMs)) - Math.max(0, percent(row.startMs));
      if (width <= 0) return;
      const interactive = allowed.has(row.key) && width >= 0.6;
      const mark = interactive ? button('history-mark') : element('span', 'history-mark');
      if (slot) mark.classList.add('history-slot');
      markAppearance(mark, row);
      mark.style.left = Math.max(0, percent(row.startMs)) + '%';
      mark.style.width = width + '%';
      if (slot && row.code === 'busy') mark.dataset.busy = '';
      if (!slot) mark.style.setProperty('--lane', row.lane ?? 0);
      if (interactive) {
        mark.setAttribute('aria-label', row.title + (row.runId ? ' · ' + outcomes[row.result] : ''));
        mark.addEventListener('click', () => open(row, mark));
      } else mark.setAttribute('aria-hidden', 'true');
      if (width >= 1.5 && row.code !== 'busy')
        mark.append(element('span', null, statusStyles[row.style][0] + (width > 11 ? ' ' + row.title : '')));
      plot.append(mark);
    };
    for (const row of slots) paint(row, true);
    for (const row of rows) paint(row, false);
    track.append(heading, plot);
    chart.append(track);
  }

  const cpuTrack = element('div', 'history-track history-cpu');
  const cpuTitle = element('div', 'history-track-title', 'CPU сервера');
  cpuTitle.append(element('span', 'history-meta', 'Общий'),
    element('span', 'history-cpu-key average', 'Среднее'),
    element('span', 'history-cpu-key peak', 'Пик'));
  const cpuBody = element('div', 'history-cpu-plot');
  const labels = element('div', 'history-cpu-scale');
  labels.append(element('span', null, '100'), element('span', null, '50'), element('span', null, '0'));
  cpuBody.append(labels);
  if (cpu.points.length) cpuBody.append(cpuPlot(cpu.points, from, to));
  else cpuBody.append(element('span', 'history-cpu-empty history-meta', 'За этот период замеров CPU нет'));
  cpuTrack.append(cpuTitle, cpuBody);
  chart.append(cpuTrack);
  return chart;
}

function journalRow(row, open) {
  const item = element('li');
  const trigger = button('history-event');
  markAppearance(trigger, row);
  const date = element('time', 'history-event-time', fullTime.format(row.startMs));
  date.dateTime = new Date(row.startMs).toISOString();
  const badge = element('span', 'history-badge', statusStyles[row.style][0] + ' ' + statusText(row));
  const title = element('strong', 'history-event-title', row.runId ? row.title : workerLabel(row.workerNumber));
  const detail = element('span', 'history-meta', row.runId
    ? [row.project, workerLabel(row.workerNumber), duration(row.durationMs)].filter(Boolean).join(' · ')
    : duration(row.durationMs));
  trigger.append(date, badge, title, detail);
  trigger.addEventListener('click', () => open(row, trigger));
  item.append(trigger);
  return item;
}

function cardContent(row, navigate, close) {
  const content = element('div');
  const fields = element('dl', 'history-card-fields');
  const at = ms => Number.isFinite(ms) ? fullTime.format(ms) : '—';
  const fact = (name, value) => fields.append(element('dt', null, name), element('dd', null, value ?? '—'));
  if (row.runId) {
    content.append(element('h3', null, row.title));
    fact('Проект', row.project);
    fact('План', row.planTitle);
    fact('Задача', row.taskId);
  }
  fact('Исполнитель', workerLabel(row.workerNumber));
  if (row.runId) {
    fact('Модель', row.model);
    fact('Попытка', row.attempt + (row.retry ? ' · повтор' : ''));
  }
  const start = row.runId ? Date.parse(row.startedAt) : row.startMs;
  const end = row.runId ? Date.parse(row.finishedAt) : row.endMs;
  fact('Начало', at(start));
  fact('Конец', row.result === 'running' ? 'В работе' : at(end));
  fact('Длительность', duration(Number.isFinite(end) ? end - start : row.endMs - start));
  if (row.runId) {
    fact('Итог попытки', outcomes[row.result]);
    if (row.summary) fact('Подробности', row.summary);
    fact('Итог задачи', row.taskDone === true ? 'Завершена' : row.taskDone === false ? 'Не завершена' : 'Не подтверждён');
    fact('Доставка', deliveryLabels[row.pushStatus]);
  }
  fact('Причина', row.reason ?? (row.runId ? null : row.title));
  content.append(fields);
  const links = element('div', 'history-card-links');
  for (const [kind, title] of [['task', 'К задаче'], ['journal', 'Журнал запуска']]) {
    const href = safeLink(row.links?.[kind], kind);
    if (!href) continue;
    const link = element('a', 'overview-button', title);
    if (kind === 'task') {
      link.href = location.search + href;
      link.addEventListener('click', event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button) return;
        event.preventDefault();
        close();
        navigate(href);
      });
    } else {
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener';
    }
    links.append(link);
  }
  if (links.childElementCount) content.append(links);
  return content;
}

export function workerHistoryView(api, navigate) {
  const get = suffix => document.getElementById('worker-history-' + suffix);
  let state = restoreState();
  let projectScope;
  const period = get('period'), project = get('project'), worker = get('worker'), result = get('result');
  const dates = get('dates'), scale = get('scale'), chart = get('chart'), journal = get('journal');
  const card = get('card'), body = get('card-body'), status = get('status'), retry = get('retry');
  const scroll = document.querySelector('#tab-worker-history > .scroll');
  const setVisible = (node, visible) => node.classList.toggle('hidden', !visible);
  let range, data, cpu, controller, timer, opener, openedKey, active = false;
  let centerNow = state.left === null;

  get('zone').textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const [value, label] of Object.entries(outcomes)) result.add(new Option(label, value));
  for (const [kind, [symbol, label]] of Object.entries(statusStyles)) {
    const item = element('li', 'history-badge', symbol + ' ' + label);
    item.dataset.kind = kind;
    get('legend').append(item);
  }

  function save() {
    if (projectScope) return;
    try { sessionStorage.setItem(storageKey, JSON.stringify(state)); } catch {}
  }

  function storePosition() {
    if (!active || !data) return;
    state.left = scale.scrollLeft;
    state.top = scroll.scrollTop;
    save();
  }

  function syncControls() {
    period.value = state.period;
    worker.value = state.worker;
    result.value = state.result;
    const window = selectedRange(state);
    dates.elements.start.value = dateValue(window.from);
    dates.elements.end.value = dateValue(shiftDays(window.to, -1));
    get('range').textContent = shortDate.formatRange(window.from, window.to - 1);
    setVisible(dates, state.period === 'custom');
    get('date-error').textContent = '';
  }

  function projects() {
    const names = new Map((data?.attempts ?? []).map(row => [row.projectId, row.project ?? 'Проект']));
    if (state.project && !names.has(state.project)) names.set(state.project, 'Выбранный проект');
    const entries = [['', 'Все проекты'], ...[...names].sort((a, b) => a[1].localeCompare(b[1], 'ru'))];
    if (project.options.length !== entries.length || entries.some(([id, name], i) =>
      project.options[i].value !== id || project.options[i].text !== name)) {
      project.replaceChildren(...entries.map(([id, name]) => new Option(name, id)));
    }
    project.value = state.project;
  }

  const replacement = (container, key) => container.querySelector('button[data-history-key="' + CSS.escape(key) + '"]');

  function open(row, trigger) {
    openedKey = row.key;
    opener = trigger;
    body.replaceChildren(cardContent(row, navigate, () => card.close()));
    card.showModal();
  }

  card.addEventListener('close', () => {
    const container = opener?.classList.contains('history-event') ? journal : chart;
    const target = opener?.isConnected ? opener : openedKey && replacement(container, openedKey);
    if (active) (target ?? scale).focus({ preventScroll: true });
    openedKey = undefined;
    opener = undefined;
  });

  function render() {
    if (!data) return;
    const view = readJournal(data, state);
    const focus = document.activeElement;
    const key = focus?.dataset.historyKey;
    const source = journal.contains(focus) ? journal : chart;
    get('load').textContent = data.loadLabel + ' · проценты учитывают наблюдаемое время';
    const fragment = document.createDocumentFragment();
    for (const row of view.items.slice(0, state.rows)) fragment.append(journalRow(row, open));
    journal.replaceChildren(fragment);
    setVisible(get('more'), view.items.length > state.rows);
    const empty = get('empty');
    empty.textContent = state.project || state.worker || state.result ? 'По выбранным фильтрам записей нет' : 'За этот период записей нет';
    setVisible(empty, !view.items.length);
    chart.replaceChildren(drawChart(data, view, cpu ?? { points: [] }, range, open));
    if (card.open) {
      const row = view.items.find(row => row.key === openedKey);
      if (!row) card.close();
      else {
        const updated = cardContent(row, navigate, () => card.close());
        // Keep links and their focus while only the facts (or duration) change.
        const fields = updated.querySelector('dl');
        body.querySelector('dl').replaceWith(fields);
        const oldLinks = body.querySelector('.history-card-links');
        const newLinks = updated.querySelector('.history-card-links');
        const title = body.querySelector('h3');
        if (title) title.textContent = row.title;
        if (oldLinks?.outerHTML !== newLinks?.outerHTML) {
          if (focus?.closest('.history-card-links')) card.querySelector('button').focus();
          oldLinks?.remove();
          if (newLinks) body.firstElementChild.append(newLinks);
        }
      }
    }
    setVisible(get('data'), true);
    scale.scrollLeft = centerNow ? ((Date.now() - range.from) / (range.to - range.from)) * scale.scrollWidth
      - scale.clientWidth / 2 : state.left;
    centerNow = false;
    scroll.scrollTop = state.top;
    storePosition();
    if (key) (replacement(source, key) ?? (source === journal ? get('reset') : scale)).focus({ preventScroll: true });
  }

  function feedback(text, canRetry = false) {
    status.textContent = text;
    setVisible(retry, canRetry);
  }

  const accessDenied = error => [401, 403, 404].includes(error?.status);

  async function load({ force = false } = {}) {
    if (!active || document.hidden) return;
    if (!force && !navigator.onLine) return disconnect();
    if (controller && !force) return;
    const window = selectedRange(state);
    if (window.from !== range?.from || window.to !== range?.to) {
      data = cpu = undefined;
      range = window;
      projects();
      syncControls();
      setVisible(get('data'), false);
    }
    controller?.abort();
    const request = new AbortController();
    controller = request;
    if (!data) feedback('Загружаю историю…');
    try {
      const read = path => api(path, undefined, AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]));
      const [history, cpuResult] = await Promise.allSettled([readHistory(read, range), readCpu(read, range, cpu)]);
      if (request.signal.aborted) return;
      if (history.status === 'rejected') throw history.reason;
      if (cpuResult.status === 'rejected' && accessDenied(cpuResult.reason)) throw cpuResult.reason;
      data = history.value;
      if (cpuResult.status === 'fulfilled') cpu = cpuResult.value;
      projects();
      render();
      feedback(cpuResult.status === 'rejected' ? 'Связь с архивом CPU потеряна' : '', cpuResult.status === 'rejected');
    } catch (error) {
      if (request.signal.aborted) return;
      if (accessDenied(error)) {
        data = cpu = undefined;
        projects();
        if (card.open) card.close();
        journal.replaceChildren();
        chart.replaceChildren();
        body.replaceChildren();
        setVisible(get('data'), false);
        feedback('История недоступна с текущими правами', true);
      } else {
        feedback(data ? 'Связь потеряна · показаны последние полученные данные' : 'Связь потеряна · история не загружена', true);
      }
    } finally {
      if (controller === request) controller = undefined;
    }
  }

  function changePeriod(next, start, end) {
    Object.assign(state, { period: next, start, end, left: 0, top: 0 });
    state.rows = pageSize;
    syncControls();
    save();
    if (card.open) card.close();
    if (data && range.from === selectedRange(state).from && range.to === selectedRange(state).to) render();
    load({ force: true });
  }

  period.addEventListener('change', () => {
    const window = selectedRange(state);
    changePeriod(period.value, dateValue(window.from), dateValue(shiftDays(window.to, -1)));
  });
  dates.addEventListener('submit', event => {
    event.preventDefault();
    const { start, end } = dates.elements;
    if (!customRange(start.value, end.value)) {
      get('date-error').textContent = 'Укажите даты по порядку, максимум 31 сутки';
      return;
    }
    changePeriod('custom', start.value, end.value);
  });
  for (const [id, delta] of [['prev', -1], ['next', 1]]) {
    get(id).addEventListener('click', () => {
      const window = selectedRange(state);
      const days = Math.round((window.to - window.from) / day);
      const from = shiftDays(window.from, delta * days);
      const end = shiftDays(window.to, delta * days - 1);
      const start = dateValue(from), finish = dateValue(end);
      // A 31-day range may cross a 25-hour day in the destination.
      changePeriod('custom', start, customRange(start, finish) ? finish : dateValue(shiftDays(end, -1)));
    });
  }
  get('now').addEventListener('click', () => {
    centerNow = true;
    changePeriod('today');
  });

  function applyFilters() {
    state.rows = pageSize;
    save();
    render();
  }

  for (const [key, select] of [['project', project], ['worker', worker], ['result', result]]) {
    select.addEventListener('change', () => { state[key] = select.value; applyFilters(); });
  }
  get('reset').addEventListener('click', () => {
    for (const select of [project, worker, result]) select.value = '';
    Object.assign(state, { project: '', worker: '', result: '' });
    applyFilters();
  });
  get('more').addEventListener('click', () => {
    const old = state.rows;
    state.rows += pageSize;
    save();
    render();
    journal.children[old]?.firstElementChild.focus();
  });
  scale.addEventListener('scroll', storePosition);
  scroll.addEventListener('scroll', storePosition);
  retry.addEventListener('click', () => load({ force: true }));
  const resume = () => {
    if (document.hidden) controller?.abort();
    else if (!navigator.onLine) disconnect();
    else load({ force: true });
  };
  const disconnect = () => {
    controller?.abort();
    feedback(data ? 'Связь потеряна · показаны последние полученные данные' : 'Связь потеряна · история не загружена', true);
  };

  return {
    enter(projectId) {
      const scope = /^[a-f0-9-]{36}$/i.test(projectId) ? projectId : null;
      if (active && scope === projectScope) return;
      if (active) this.leave();
      projectScope = scope;
      state = restoreState();
      if (scope) Object.assign(state, { project: scope, worker: '', result: '', rows: pageSize, top: 0 });
      active = true;
      syncControls();
      projects();
      get('back').focus({ preventScroll: true });
      window.addEventListener('online', resume);
      window.addEventListener('offline', disconnect);
      document.addEventListener('visibilitychange', resume);
      timer = setInterval(() => {
        if (Date.now() < (range?.to ?? Infinity) || !data || status.textContent ||
          range.to !== selectedRange(state).to) load();
      }, minute);
      if (data && range.to === selectedRange(state).to) render();
      return load();
    },
    leave() {
      storePosition();
      active = false;
      clearInterval(timer);
      controller?.abort();
      controller = undefined;
      if (card.open) card.close();
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', disconnect);
      document.removeEventListener('visibilitychange', resume);
    },
  };
}
