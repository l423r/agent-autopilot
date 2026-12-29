import { streamFrames } from './desktop-frames.mjs';
import { controlButtons } from './desktop-controls.mjs';
import { desktopPointer, openCommands } from './desktop-input.mjs';

const api = new URL('../', import.meta.url).href.replace(/\/$/, '');
const time = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });
const plural = new Intl.PluralRules('ru');
const duration = ms => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
};
const target = card => api + '/' + card.id + '/' + card.generation;
const webSocket = url => url.replace(/^http/, 'ws');
const keyOf = card => card.id ?? card.runKey;
const hasVideo = card => card.available && card.id && card.generation;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action, className) {
  const node = element('button', text, className);
  node.type = 'button';
  node.onclick = action;
  return node;
}

function compactIcon(node, path) {
  const label = node.getAttribute('aria-label') ?? node.textContent;
  node.title = label;
  node.setAttribute('aria-label', label);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('viewBox', '0 0 24 24');
  const shape = document.createElementNS(svg.namespaceURI, 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  node.replaceChildren(svg, element('span', node.textContent));
  node.classList.add('desktop-icon');
}

async function get(url, options = {}) {
  const response = await fetch(url, { cache: 'no-store', ...options });
  if (!response.ok) throw Object.assign(new Error('Рабочий стол недоступен'), { status: response.status });
  return response;
}
function journalUrl(path) {
  return api + path.slice('/api/desktop'.length);
}

function showProgress(shell, progress) {
  const focusedJournal = shell.contains(document.activeElement) && document.activeElement.href;
  const content = element('div');
  if (progress) {
    const { counts, elapsedMs, stale, total, kind, firstFailure } = progress;
    const complete = Object.values(counts).reduce((sum, n) => sum + n, 0);
    const errors = {
      one: 'ошибка', few: 'ошибки', many: 'ошибок', other: 'ошибки',
    }[plural.select(counts.failed)];
    content.append(
      element('strong', kind === 'full' ? 'Полная проверка' : 'Целевая проверка'),
      element('div', (total === undefined ? 'Завершено ' + complete : 'Завершено ' + complete + ' из ' + total)
        + ' · ' + duration(elapsedMs) + (stale ? ' · Данные устарели' : '')),
      element('div', 'Пройдено ' + counts.passed + ' · ' + counts.failed + ' ' + errors
        + ' · Отменено ' + counts.cancelled + ' · Пропущено ' + counts.skipped
        + (counts.todo ? ' · TODO ' + counts.todo : '')),
    );
    if (firstFailure) {
      const row = element('div', 'Первая ошибка · ' + firstFailure.name + ' ');
      if (firstFailure.journal) {
        const link = element('a', 'Фрагмент журнала');
        link.href = journalUrl(firstFailure.journal);
        row.append(link);
      }
      content.append(row);
    }
  } else content.textContent = 'Данных о прогонах пока нет';
  shell.replaceChildren(content);
  const journal = content.querySelector('a');
  if (focusedJournal && journal?.href === focusedJournal) journal.focus({ preventScroll: true });
}

function keyboard(send, hide) {
  const pane = element('div', '', 'desktop-keyboard');
  const field = element('input');
  field.type = 'text';
  field.maxLength = 2048;
  field.setAttribute('aria-label', 'Текст для удалённого экрана');
  field.placeholder = 'Текст для удалённого экрана';
  const actions = element('div', '', 'desktop-keys');
  const keys = element('div', '', 'desktop-letter-rows');
  const mods = new Set();
  let latin = false, shift = false, numeric = false, pasteRequest = 0;
  function input(key, down) { send('input', { key, down }); }
  function tap(key) {
    for (const mod of mods) input(mod, true);
    input(key, true);
    input(key, false);
    for (const mod of [...mods].reverse()) input(mod, false);
    clearModifiers();
  }
  function clearModifiers() {
    mods.clear();
    for (const node of actions.querySelectorAll('[aria-pressed]')) node.setAttribute('aria-pressed', 'false');
  }
  for (const [label, key] of [
    ['Esc', 'Escape'], ['Tab', 'Tab'], ['Ctrl', 'Control_L'], ['Alt', 'Alt_L'],
    ['←', 'Left'], ['↑', 'Up'], ['↓', 'Down'], ['→', 'Right'], ['Enter', 'Return'],
  ]) {
    const modifier = key === 'Control_L' || key === 'Alt_L';
    const node = button(label, () => {
      if (!modifier) return tap(key);
      if (mods.has(key)) mods.delete(key);
      else mods.add(key);
      node.setAttribute('aria-pressed', mods.has(key));
    });
    if (modifier) node.setAttribute('aria-pressed', 'false');
    actions.append(node);
  }
  function enter(text = field.value) {
    if (!text || /[\u0000-\u001f\u007f]/.test(text)) return;
    clearModifiers();
    send('paste', { text });
    field.value = '';
  }
  actions.append(button('Ввести текст', () => enter(), 'desktop-primary'),
    button('Вставить', async () => {
      const request = ++pasteRequest;
      try {
        const text = await navigator.clipboard.readText();
        if (request === pasteRequest) enter(text.slice(0, 2048));
      } catch {
        if (request !== pasteRequest) return;
        field.placeholder = 'Вставьте текст в поле';
        field.focus();
      }
    }), button('Скрыть клавиатуру', hide));
  field.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); enter(); }
  });
  function letters() {
    const rows = numeric ? ['1234567890', '@#№%&*()-', ',.!?/:_+'] : latin
      ? ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'] : ['йцукенгшщзхъ', 'фывапролджэ', 'ячсмитьбюё'];
    keys.replaceChildren(...rows.map((row, i) => {
      const line = element('div', '', 'desktop-keys');
      if (i === 2) line.append(button('⇧', () => { shift = !shift; letters(); }));
      for (const letter of row) {
        const key = shift ? letter.toUpperCase() : letter;
        line.append(button(key, () => {
          if (mods.size && /^[a-z0-9]$/i.test(key)) tap(key);
          else field.value = (field.value + key).slice(0, 2048);
          if (shift) { shift = false; letters(); }
        }));
      }
      if (i === 2) line.append(button('⌫', () => {
        if (field.value) field.value = Array.from(field.value).slice(0, -1).join('');
        else tap('BackSpace');
      }));
      return line;
    }));
    const last = element('div', '', 'desktop-keys');
    last.append(button(numeric ? 'АБВ' : '123', () => { numeric = !numeric; letters(); }),
      button(latin ? 'EN' : 'RU', () => { latin = !latin; numeric = false; letters(); }),
      button('Пробел', () => { field.value = (field.value + ' ').slice(0, 2048); }, 'desktop-space'));
    keys.append(last);
  }
  letters();
  pane.append(field, actions, keys);
  pane.hidden = true;
  return { pane, show(visible) {
    pane.hidden = !visible;
    if (visible) field.focus({ preventScroll: true });
    else { pasteRequest++; field.value = ''; clearModifiers(); }
  } };
}

export function mountDesktop(root) {
  const request = new AbortController();
  const heading = element('h2', 'Рабочий стол');
  const nav = element('div', '', 'desktop-switch');
  nav.setAttribute('role', 'group');
  nav.setAttribute('aria-label', 'Выбор рабочего стола');
  const status = element('p', 'Подключение…', 'desktop-muted');
  status.setAttribute('role', 'status');
  const list = element('div', '', 'desktop-list');
  const shell = element('div', '', 'desktop-view');
  root.replaceChildren(shell);
  if (root.id !== 'tab-desktop') shell.append(heading);
  const retry = button('Повторить подключение', refresh);
  retry.hidden = true;
  shell.append(nav, status, retry, list);
  const css = new URL('./desktop-view.css', import.meta.url).href;
  if (![...document.querySelectorAll('link[rel="stylesheet"]')].some(link => link.href === css)) {
    const link = element('link');
    Object.assign(link, { rel: 'stylesheet', href: css });
    document.head.append(link);
  }
  let active = true, busy = false, csrf, selected, screens = [], video = true, expanded;
  const cards = new Map();

  function collapse() {
    if (!expanded) return;
    const card = expanded;
    expanded = undefined;
    card.full(false);
    if (document.fullscreenElement === card.node) document.exitFullscreen().catch(() => {});
    card.expandButton.focus({ preventScroll: true });
  }
  function expand(card, native = false) {
    if (expanded && expanded !== card) collapse();
    expanded = card;
    card.full(true);
    if (native) card.node.requestFullscreen?.().then(() =>
      screen.orientation.lock?.('landscape')?.catch(() => {})).catch(() => {});
  }

  function build(card, single) {
    const node = element('article', '', 'desktop-card');
    const header = element('div', '', 'desktop-card-header');
    const number = element('span', String(screens.indexOf(card) + 1).padStart(2, '0'), 'desktop-number');
    number.setAttribute('aria-hidden', 'true');
    if (screens.indexOf(card) === 1) number.dataset.secondary = '';
    const title = element('div');
    const task = element('div', card.taskId, 'desktop-muted desktop-task');
    title.append(element('h3', card.project), task);
    if (card.role) title.append(element('span', card.role === 'owner' ? 'Владелец' : 'Наблюдатель', 'desktop-role'));
    const runtime = element('span', '', 'desktop-muted');
    const leave = button('Выйти', collapse, 'desktop-leave');
    leave.setAttribute('aria-label', 'Выйти из полноэкранного режима');
    leave.hidden = true;
    const mode = element('strong', 'Только просмотр', 'desktop-mode');
    const mark = element('strong', 'Вы управляете', 'desktop-control-mark');
    const paused = element('span', 'Агент на паузе', 'desktop-muted');
    const control = element('div', '', 'desktop-actions desktop-control-actions');
    const toolbar = element('div', '', 'desktop-toolbar');
    const bar = element('div', '', 'desktop-actions');
    const stage = element('div', '', 'desktop-stage');
    const frame = element('canvas');
    const cursor = element('span', '', 'desktop-cursor');
    const frameStatus = element('div', hasVideo(card) && video ? 'Подключение…' : video ? 'Нет рабочего стола' : 'Видео выключено', 'desktop-muted');
    const progress = element('div', '', 'desktop-progress desktop-muted');
    const progressMessage = element('div', '', 'desktop-muted');
    const journal = element('div', '', 'desktop-journal');
    const message = element('div', '', 'desktop-muted');
    message.setAttribute('role', 'status');
    let commands, stopStream, retryAt = 0, lastFrame, visible = false, full = false, closed = false, controlling = false;
    let connectedCommands = false;
    let commandState = { mode: 'view' };
    const send = (action, data) => commands?.send(action, data);
    const controls = single && card.role === 'owner' && video && hasVideo(card);
    const renderButtons = controls ? controlButtons(control, send) : () => {};
    const scale = element('span', '100%', 'desktop-scale');
    scale.setAttribute('aria-label', 'Масштаб');
    const pointer = desktopPointer(stage, frame, cursor, data => send('input', data), value => {
      scale.textContent = Math.round(value * 100) + '%';
    });
    const keypanel = keyboard(send, () => showKeyboard(false));
    function showKeyboard(visible) {
      keypanel.show(visible);
      toolbar.hidden = visible;
      toolbox.hidden = !full || visible;
      if (!visible && full) keys.focus();
    }
    const shot = button('Снимок', async () => {
      try {
        const response = await get(target(card) + '/snapshot', { method: 'POST', headers: { 'X-CSRF-Token': csrf }, signal: request.signal });
        const content = await response.blob();
        if (closed) return;
        const url = URL.createObjectURL(content);
        const link = element('a');
        Object.assign(link, { href: url, download: 'desktop.png' });
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch { message.textContent = 'Снимок недоступен'; }
    });
    const direct = button('Касание', () => selectMode('touch'));
    const touchpad = button('Курсор', () => selectMode('cursor'));
    const grip = button('Перетащить', () => pointer.drag());
    function selectMode(mode) {
      pointer.mode(mode);
      direct.setAttribute('aria-pressed', mode === 'touch');
      touchpad.setAttribute('aria-pressed', mode === 'cursor');
      grip.hidden = mode !== 'cursor' || !controlling;
    }
    const keys = button('Клавиатура', () => showKeyboard(true));
    const zoomOut = button('−', () => pointer.zoom(pointer.scale - .25));
    zoomOut.setAttribute('aria-label', 'Уменьшить');
    const zoomIn = button('+', () => pointer.zoom(pointer.scale + .25));
    zoomIn.setAttribute('aria-label', 'Увеличить');
    const fit = button('Вписать', () => pointer.zoom(1));
    const rotate = button('Повернуть', () => pointer.rotate());
    const expandButton = button('На весь экран', () => expand(item, true));
    compactIcon(shot, 'M3 7h5l2-3h4l2 3h5v13H3z M16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0');
    compactIcon(zoomOut, 'M5 12h14');
    compactIcon(zoomIn, 'M5 12h14 M12 5v14');
    compactIcon(fit, 'M3 8h5V3 M16 3v5h5 M3 16h5v5 M16 21v-5h5');
    compactIcon(rotate, 'M4 10a8 8 0 1 1 2 8 M4 4v6h6');
    compactIcon(expandButton, 'M3 9V3h6 M15 3h6v6 M3 15v6h6 M15 21h6v-6');
    const toolbox = button('Скрыть панель', () => {
      toolbar.hidden = !toolbar.hidden;
      toolbox.textContent = toolbar.hidden ? 'Показать панель' : 'Скрыть панель';
    });
    const reconnect = button('Подключить управление', connectCommands);
    const refreshStatus = button('Обновить статус', () => send('status'));
    shot.hidden = card.role !== 'owner';
    runtime.classList.add('desktop-runtime');
    reconnect.hidden = true;
    header.append(leave, number, title, mode, mark, paused, runtime);
    toolbar.append(touchpad, direct, grip, keys, shot, zoomOut, scale, zoomIn, fit, rotate);
    bar.append(frameStatus, toolbar, expandButton, toolbox);
    if (!hasVideo(card) || !video) { stage.hidden = toolbar.hidden = expandButton.hidden = true; }
    if (hasVideo(card) && video) stage.append(frame, cursor);
    node.append(header, stage, bar, control, reconnect, message, refreshStatus, keypanel.pane, progress, journal);
    function state(next, connected) {
      commandState = next;
      connectedCommands = connected;
      refreshStatus.hidden = !(connected && next.mode === 'view' && next.reason);
      const wasControlling = controlling;
      controlling = !!lastFrame && next.mode === 'control' && Boolean(next.lease && next.pauseId);
      mode.hidden = controlling || !hasVideo(card) || !video;
      mode.textContent = next.mode === 'waiting' ? 'Остановка агента' : next.mode === 'paused' ? 'Ввод отключён' : 'Только просмотр';
      mark.hidden = !controlling;
      paused.hidden = !controlling;
      keys.hidden = touchpad.hidden = direct.hidden = !controlling;
      grip.hidden = !controlling || direct.getAttribute('aria-pressed') === 'true';
      pointer.enable(controlling);
      if (!controlling && !keypanel.pane.hidden) showKeyboard(false);
      if (controls) renderButtons(connected && lastFrame ? next : { mode: 'view', reason: next.reason ?? 'Подключение…' });
      message.textContent = next.mode === 'waiting' ? 'Ожидание остановки агента…' : next.error ?? next.reason
        ?? (next.mode === 'paused' ? 'Агент на паузе' : connected && next.mode === 'view'
          ? 'При перехвате агент остановится. Управлять экраном сможете только вы.' : '');
      if (controlling && !wasControlling && !full) expand(item);
      if (wasControlling && next.mode === 'view' && !next.reason && !next.error && full) collapse();
      control.classList.toggle('desktop-return', controlling);
      (controlling ? header : node).insertBefore(control, controlling ? null : reconnect);
    }
    function connectCommands() {
      if (closed || document.hidden || !controls) return;
      reconnect.hidden = true;
      commands?.close();
      commands = openCommands(webSocket(target(card) + '/commands'), csrf, (next, connected) => {
        state(next, connected);
        reconnect.hidden = connected;
      });
    }
    function updateStream() {
      if (closed || !hasVideo(card) || !video || document.hidden || (!visible && !full) || (expanded && expanded.node !== node)) {
        stopStream?.();
        stopStream = undefined;
        if (lastFrame) {
          lastFrame = undefined;
          if (controlling || commandState.mode === 'waiting') disconnectCommands();
          else state(commandState, connectedCommands);
        }
      } else if (!stopStream && Date.now() >= retryAt) {
        lastFrame = undefined;
        stage.dataset.notice = 'Ожидаем первый кадр…';
        frameStatus.textContent = 'Подключение…';
        stopStream = streamFrames(frame, webSocket(target(card) + '/ws'), result => {
          if (result === 'frame') {
            const first = !lastFrame;
            lastFrame = Date.now();
            if (first && controls) state(commandState, connectedCommands);
            delete stage.dataset.notice;
            frameStatus.textContent = full ? 'Кадр только что' : 'Наблюдение · кадр только что';
          } else {
            stopStream?.();
            stopStream = undefined;
            retryAt = Date.now() + 2000;
            frameStatus.textContent = 'Связь потеряна'
              + (lastFrame ? ' · кадр ' + Math.floor((Date.now() - lastFrame) / 1000) + ' с назад' : '');
            stage.dataset.notice = 'Связь потеряна · ввод отключён';
            lastFrame = undefined;
            if (controlling || commandState.mode === 'waiting') disconnectCommands();
            else state(commandState, connectedCommands);
          }
        });
      }
    }
    function disconnectCommands() {
      commands?.close();
      commands = undefined;
      state({ mode: 'view', reason: controls ? 'Подключение управления закрыто' : undefined }, false);
      reconnect.hidden = !controls;
    }
    const visibility = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; updateStream(); });
    visibility.observe(stage);
    let journalKey;
    function updateJournal(progress) {
      if (!single || card.role !== 'owner' || !hasVideo(card)) return;
      const key = JSON.stringify([progress?.id, progress?.firstFailure]);
      if (journalKey === key) return;
      journalKey = key;
      progressMessage.textContent = '';
      journal.replaceChildren(element('h3', 'Действия агента'), progressMessage);
      get(target(card) + '/journal', { signal: request.signal }).then(response => response.json()).then(({ events }) => {
        if (closed || journalKey !== key) return;
        for (const event of events) journal.append(element('p', time.format(Date.parse(event.at)) + '  ' + event.text));
      }).catch(() => {
        if (!closed && journalKey === key) progressMessage.textContent = 'Журнал недоступен';
      });
    }
    const item = {
      node, expandButton,
      update(next) {
        const startedAt = Date.parse(next.startedAt);
        runtime.textContent = Number.isFinite(startedAt) ? duration(Date.now() - startedAt) : '';
        task.textContent = next.taskId + (next.testProgress?.state === 'running' && !next.testProgress.stale
          ? ' · Выполняет тесты' : ' · Задача в работе');
        const signature = JSON.stringify(next.testProgress ?? null);
        if (signature !== progress.dataset.signature) {
          progress.dataset.signature = signature;
          showProgress(progress, next.testProgress);
          updateJournal(next.testProgress);
        }
        if (stopStream && lastFrame) {
          const age = Math.floor((Date.now() - lastFrame) / 1000);
          frameStatus.textContent = (full ? 'Кадр ' : 'Наблюдение · кадр ') + (age ? age + ' с назад' : 'только что');
        }
        updateStream();
      },
      full(value) {
        full = value;
        node.classList.toggle('desktop-full', value);
        leave.hidden = toolbox.hidden = !value;
        if (value) {
          header.append(frameStatus);
          keypanel.pane.before(toolbar);
        } else {
          bar.prepend(frameStatus, toolbar);
          toolbox.textContent = 'Скрыть панель';
        }
        if (stopStream && lastFrame) {
          const age = Math.floor((Date.now() - lastFrame) / 1000);
          frameStatus.textContent = (value ? 'Кадр ' : 'Наблюдение · кадр ') + (age ? age + ' с назад' : 'только что');
        }
        bar.hidden = value;
        (value ? header : bar).append(toolbox);
        expandButton.hidden = value || !hasVideo(card) || !video;
        if (!value) {
          toolbar.hidden = false;
          keypanel.show(false);
          if (controlling || commandState.mode === 'waiting') disconnectCommands();
        } else leave.focus();
        for (const entry of cards.values()) entry.refreshStream();
      },
      refreshStream: updateStream,
      suspend() {
        stopStream?.();
        stopStream = undefined;
        lastFrame = undefined;
        disconnectCommands();
      },
      close() {
        closed = true;
        keypanel.show(false);
        commands?.close();
        stopStream?.();
        pointer.close();
        visibility.disconnect();
        node.remove();
      },
    };
    selectMode('cursor');
    state({ mode: 'view', reason: controls ? 'Подключение управления…' : undefined }, false);
    toolbox.hidden = true;
    if (controls) connectCommands();
    if (hasVideo(card) && video && card.role !== 'owner' && single)
      message.textContent = 'Доступен просмотр';
    return item;
  }

  function clear() {
    collapse();
    for (const item of cards.values()) item.close();
    cards.clear();
  }
  let topology;
  function redraw(force = false) {
    if (selected && !screens.some(card => keyOf(card) === selected)) selected = undefined;
    const signature = JSON.stringify([selected, video, screens.map(card =>
      [keyOf(card), card.generation, card.project, card.taskId, card.available, card.role])]);
    if (force || topology !== signature) {
      topology = signature;
      clear();
      const options = screens.map(card => [card.project, keyOf(card)]);
      if (screens.length > 1) options.unshift(['Оба экрана', undefined]);
      nav.hidden = !screens.length;
      nav.replaceChildren(...options.map(([label, choice]) => {
        const tab = button(label, () => {
          selected = choice;
          redraw();
          nav.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
        });
        tab.setAttribute('aria-pressed', selected === choice || screens.length === 1);
        return tab;
      }), button(video ? 'Без видео' : 'Включить видео', () => {
        video = !video;
        redraw();
        nav.lastElementChild.focus({ preventScroll: true });
      }));
      for (const card of screens) {
        const key = keyOf(card);
        if (selected && selected !== key) continue;
        const item = build(card, Boolean(selected) || screens.length === 1);
        cards.set(key, item);
        list.append(item.node);
      }
    }
    for (const card of screens) cards.get(keyOf(card))?.update(card);
  }
  async function refresh() {
    if (!active || busy || document.hidden) return;
    busy = true;
    try {
      if (!csrf) ({ csrf } = await (await get(api + '/session', { signal: request.signal })).json());
      ({ screens } = await (await get(api, { signal: request.signal })).json());
      if (!active) return;
      status.textContent = screens.length ? '' : 'Нет доступных рабочих столов';
      status.hidden = retry.hidden = Boolean(screens.length);
      retry.textContent = 'Обновить список';
      redraw();
    } catch (error) {
      if (!active) return;
      if (error.status === 401) csrf = undefined;
      screens = [];
      redraw();
      status.hidden = retry.hidden = false;
      retry.textContent = 'Повторить подключение';
      status.textContent = error.status === 401 || error.status === 403 ? 'Нет доступа к рабочему столу' : 'Связь потеряна. Повторяем подключение…';
    } finally { busy = false; }
  }
  function visibility() {
    if (document.hidden) {
      for (const item of cards.values()) item.suspend();
    } else refresh();
  }
  function fullscreenKeys(event) {
    if (!expanded || event.defaultPrevented || event.isComposing) return;
    if (event.key === 'Escape' && !document.fullscreenElement) return collapse();
    if (event.key !== 'Tab') return;
    const controls = [...expanded.node.querySelectorAll('button:enabled, input:enabled, a[href]')]
      .filter(el => el.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    if (!first || (expanded.node.contains(document.activeElement)
      && document.activeElement !== (event.shiftKey ? first : last))) return;
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
  function fullscreenChanged() {
    if (!document.fullscreenElement && expanded) collapse();
  }
  const timer = setInterval(refresh, 1000);
  document.addEventListener('visibilitychange', visibility);
  const suspend = () => { for (const item of cards.values()) item.suspend(); };
  addEventListener('pagehide', suspend);
  document.addEventListener('fullscreenchange', fullscreenChanged);
  document.addEventListener('keydown', fullscreenKeys);
  refresh();
  return () => {
    active = false;
    request.abort();
    clearInterval(timer);
    document.removeEventListener('visibilitychange', visibility);
    removeEventListener('pagehide', suspend);
    document.removeEventListener('fullscreenchange', fullscreenChanged);
    document.removeEventListener('keydown', fullscreenKeys);
    clear();
    root.replaceChildren();
  };
}

const standalone = document.querySelector('.desktop-page #desktop');
if (standalone) mountDesktop(standalone);
