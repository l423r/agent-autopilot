const route = 'api/reports/visual';
const labels = { before: 'До', after: 'После' };
const percent = number => (100 * number) + '%';
const clamp = number => Math.max(0, Math.min(1, number));

function pointOn(event, surface, rotation) {
  const box = surface.getBoundingClientRect();
  const u = clamp((event.clientX - box.left) / box.width);
  const v = clamp((event.clientY - box.top) / box.height);
  const [x, y] = [[u, v], [v, 1 - u], [1 - u, 1 - v], [1 - v, u]][rotation];
  return { x, y };
}

function area(a, b) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

export function visualViewer({ api, el, reportButton: button, reportEvidence, chatLink }) {
  const modal = document.getElementById('visual-dialog');
  const content = document.getElementById('visual-content');
  const desktop = matchMedia('(min-width: 900px) and (pointer: fine)');
  const drafts = new Map();
  let active;
  let observer;

  function draftFor(group) {
    const key = active.scope.reportId + ':' + group.id;
    if (!drafts.has(key)) drafts.set(key, {
      mode: 'side', side: group.after ? 'after' : 'before', zoom: 1, rotation: 0,
      text: '', tool: 'point', position: 50, cursor: { x: .5, y: .5 },
    });
    return drafts.get(key);
  }

  function runButton(text, handler, pressed) {
    const control = button(text, handler);
    if (pressed !== undefined) control.setAttribute('aria-pressed', String(pressed));
    return control;
  }

  function imageFor(group, side) {
    const session = active;
    const image = el('img');
    image.alt = labels[side] + ' · ' + group.page;
    image.draggable = false;
    image.src = route + '/image?' + new URLSearchParams({ ...active.scope, group: group.id, side });
    image.onerror = () => {
      if (session !== active || !session.groups.includes(group) || !group[side]) return;
      group[side] = false;
      group.imageError = true;
      if (session.group === group.id) renderGroup();
    };
    return image;
  }

  function marker(note, pending = false, id) {
    const node = el('span', 'visual-marker' + (note.w ? ' area' : '') + (pending ? ' pending' : ''));
    node.style.left = percent(note.x);
    node.style.top = percent(note.y);
    if (note.w) {
      node.style.width = percent(note.w);
      node.style.height = percent(note.h);
    }
    node.setAttribute('aria-hidden', 'true');
    if (id) node.dataset.noteId = id;
    return node;
  }

  function selectLayout(group, draft, target, instructions, refresh) {
    const side = draft.side;
    const scroller = el('div', 'visual-pan');
    scroller.tabIndex = 0;
    scroller.setAttribute('aria-label', 'Просмотр снимка');
    const extent = el('div', 'visual-extent');
    const surface = el('div', 'visual-surface');
    const image = imageFor(group, side);
    surface.append(image);
    extent.append(surface);
    scroller.append(extent);
    target.append(scroller);
    group.notes.filter(entry => entry.note.side === side).forEach(({ note, id }) => surface.append(marker(note, false, id)));
    const paint = () => {
      surface.querySelectorAll('.pending').forEach(node => node.remove());
      if (draft.selection) surface.append(marker(draft.selection, true));
      else if (draft.anchor) surface.append(marker(draft.anchor, true));
      if (draft.marking && surface === document.activeElement) surface.append(marker(draft.cursor, true));
    };

    const resize = () => {
      if (!image.naturalWidth) return;
      const swapped = draft.rotation % 2 !== 0;
      const rotatedWidth = swapped ? image.naturalHeight : image.naturalWidth;
      const factor = Math.min(scroller.clientWidth / rotatedWidth, 1) * draft.zoom;
      const w = image.naturalWidth * factor;
      const h = image.naturalHeight * factor;
      extent.style.width = (swapped ? h : w) + 'px';
      extent.style.height = (swapped ? w : h) + 'px';
      surface.style.width = w + 'px';
      surface.style.height = h + 'px';
      surface.style.transform = 'translate(-50%, -50%) rotate(' + (90 * draft.rotation) + 'deg)';
    };
    image.onload = resize;
    observer = new ResizeObserver(resize);
    observer.observe(scroller);

    if (draft.marking) {
      surface.classList.add('marking');
      surface.tabIndex = 0;
      surface.setAttribute('role', 'group');
      surface.setAttribute('aria-label', 'Снимок для разметки');
      surface.setAttribute('aria-describedby', instructions.id);
      function pick(point) {
        if (draft.tool === 'point') draft.selection = point;
        else if (!draft.anchor) {
          draft.anchor = point;
          draft.selection = null;
        } else {
          const rectangle = area(draft.anchor, point);
          if (!rectangle.w || !rectangle.h) return;
          draft.selection = rectangle;
          draft.anchor = null;
        }
        paint();
        refresh();
      }
      surface.addEventListener('click', event => pick(pointOn(event, surface, draft.rotation)));
      surface.addEventListener('focus', paint);
      surface.addEventListener('blur', paint);
      surface.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          pick(draft.cursor);
        }
        const vectors = { ArrowUp: [0, -.02], ArrowDown: [0, .02], ArrowLeft: [-.02, 0], ArrowRight: [.02, 0] };
        if (vectors[event.key]) {
          event.preventDefault();
          const [u, v] = vectors[event.key];
          const [x, y] = [[u, v], [v, -u], [-u, -v], [-v, u]][draft.rotation];
          draft.cursor = { x: clamp(draft.cursor.x + x), y: clamp(draft.cursor.y + y) };
          paint();
        }
      });
      paint();
    }
  }

  function comparison(group, draft, target, slider) {
    target.classList.add('visual-compare', slider ? 'visual-wipe' : 'visual-pair');
    for (const side of ['before', 'after']) {
      const frame = el('figure');
      frame.append(imageFor(group, side), el('figcaption', '', labels[side]));
      target.append(frame);
    }
    if (!slider) return;
    const range = el('input');
    range.type = 'range';
    range.min = 0;
    range.max = 100;
    range.step = 5;
    range.value = draft.position;
    range.setAttribute('aria-label', 'Граница сравнения');
    const update = () => {
      draft.position = Number(range.value);
      target.style.setProperty('--divide', percent(draft.position / 100));
    };
    range.oninput = update;
    update();
    target.after(range);
  }

  function renderGroup() {
    observer?.disconnect();
    const group = active.groups.find(item => item.id === active.group);
    const panel = active.panel;
    if (!group || !panel) return;
    const focused = panel.contains(document.activeElement) && document.activeElement;
    const focusText = focused?.textContent;
    const draft = draftFor(group);
    if (!group[draft.side]) {
      draft.side = group.after ? 'after' : 'before';
      draft.selection = null;
    }
    const header = el('div', 'visual-meta');
    const state = group.decision ? (group.decision.status === 'changes' ? 'Нужны изменения' : 'Снимок принят')
      : group.after ? 'Ожидает проверки' : 'Нет снимка после изменений';
    header.append(el('strong', '', [state, group.width + ' px', group.build].join(' · ')));
    if (group.demo) header.append(reportEvidence(group.demo, 'Открыть демо'));
    else header.append(el('span', 'meta', 'Ссылка на демо не подтверждена'));
    const paired = group.before && group.after;
    const available = group.before || group.after;
    if (!paired) header.append(el('span', 'meta', available ? 'Одиночный снимок' : 'Снимки недоступны'));
    if (group.imageError) header.append(runButton('Повторить загрузку', () => load(active)));

    const shot = el('div', 'visual-shot');
    const controls = el('div', 'visual-controls');
    const instructions = el('p', 'meta');
    instructions.id = 'visual-help';
    const feedback = el('p', 'meta visual-feedback');
    feedback.setAttribute('role', 'status');
    feedback.textContent = draft.message ?? '';
    panel.replaceChildren(header);
    if (available) panel.append(controls, shot);
    const editor = el('div', 'visual-editor');
    let save;
    const refresh = () => { if (save) save.disabled = !draft.selection || !draft.text.trim() || Boolean(active.pending); };

    const layout = desktop.matches && paired && !draft.marking && !draft.inspect ? draft.mode : 'single';
    function change(next) {
      Object.assign(draft, next);
      renderGroup();
    }
    if (available) {
      if (desktop.matches && paired) {
        controls.append(...[['side', 'Рядом'], ['wipe', 'Ползунок']].map(([mode, label]) =>
          runButton(label, () => change({ mode, marking: false, intent: null, inspect: false }), layout === mode)));
      }
      controls.append(runButton('Разметка', () => change({
        marking: !draft.marking, intent: draft.marking ? null : draft.intent,
      }), Boolean(draft.marking)));
      if (layout === 'single') {
        if (paired) controls.append(...Object.entries(labels).map(([side, label]) =>
          runButton(label, () => change({ side, selection: null, anchor: null }), draft.side === side)));
        const smaller = runButton('Уменьшить', () => change({ zoom: Math.max(1, draft.zoom - .25) }));
        const larger = runButton('Увеличить', () => change({ zoom: Math.min(3, draft.zoom + .25) }));
        smaller.disabled = draft.zoom === 1;
        larger.disabled = draft.zoom === 3;
        controls.append(smaller, larger, runButton('Повернуть', () => change({ rotation: (draft.rotation + 1) % 4 })));
        selectLayout(group, draft, shot, instructions, refresh);
      } else comparison(group, draft, shot, layout === 'wipe');
    }
    if (available && draft.marking) {
      instructions.textContent = draft.tool === 'point'
        ? 'Укажите точку касанием или стрелками и Enter.'
        : 'Укажите два угла области касаниями или стрелками и Enter.';
      const tools = el('div', 'visual-controls');
      tools.append(...[['point', 'Точка'], ['area', 'Область']].map(([tool, title]) =>
        runButton(title, () => change({ tool, selection: null, anchor: null }), draft.tool === tool)));
      const label = el('label', '', 'Комментарий');
      const text = el('textarea');
      text.rows = 2;
      text.maxLength = 2000;
      text.value = draft.text;
      text.oninput = () => { draft.text = text.value; refresh(); };
      label.append(text);
      const requestChanges = draft.intent === 'changes' && !group.decision;
      save = runButton(requestChanges ? 'На доработку' : 'Сохранить замечание',
        () => submit(group, draft, requestChanges ? 'changes' : 'note'));
      refresh();
      editor.append(label, save);
      controls.after(tools, instructions);
      panel.append(editor);
    }
    panel.append(feedback);
    if (group.decision) {
      const actions = el('div', 'visual-decision visual-controls');
      const changed = group.decision.status === 'changes';
      actions.append(el('strong', changed ? 'changes' : 'accepted', changed ? 'На доработке' : 'Принято'));
      if (group.decision.chatId) {
        const link = chatLink({ projectId: active.scope.projectId, chatId: group.decision.chatId }, 'Открыть тему');
        link.addEventListener('click', event => { if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) modal.close(); });
        actions.append(link);
      } else if (group.decision.topicTrashed) {
        actions.append(el('span', 'meta', 'Тема в корзине'));
      } else if (changed) {
        actions.append(runButton('Повторить создание темы', () => {
          const entry = group.notes.find(note => note.id === group.decision.id);
          if (entry) submit(group, draft, 'changes', entry);
        }));
      }
      panel.append(actions);
    } else if (available && draft.intent !== 'changes') {
      const actions = el('div', 'visual-decision visual-controls');
      if (group.after) actions.append(runButton('Принять', () => submit(group, draft, 'accept')));
      actions.append(runButton('На доработку', () => {
        change({ intent: 'changes', marking: true });
        panel.querySelector('.visual-surface')?.focus({ preventScroll: true });
      }));
      panel.append(actions);
    }
    if (group.notes.length) {
      const history = el('div', 'visual-history');
      history.append(el('h3', '', 'Замечания'));
      const list = el('ul');
      for (const { id, note, at } of group.notes) {
        const item = el('li');
        const context = labels[note.side] + ' · ' + new Date(at).toLocaleString('ru-RU');
        item.append(el('p', '', note.text), el('p', 'meta', context));
        if (group[note.side]) item.append(runButton('Показать на снимке', async () => {
          change({ side: note.side, marking: false, intent: null, inspect: true, zoom: 1, rotation: 0 });
          const surface = panel.querySelector('.visual-surface');
          await surface?.querySelector('img')?.decode().catch(() => {});
          requestAnimationFrame(() => {
            surface?.querySelector('.visual-marker[data-note-id="' + id + '"]')?.scrollIntoView({ block: 'center', inline: 'center' });
            surface?.focus({ preventScroll: true });
          });
        }));
        list.append(item);
      }
      history.append(list);
      panel.append(history);
    }
    if (focusText) [...panel.querySelectorAll('button')].find(node => node.textContent === focusText)?.focus({ preventScroll: true });
  }

  async function submit(group, draft, action, resume) {
    const session = active;
    if (session.pending) return;
    const note = resume?.note ?? (action === 'accept' ? undefined
      : { side: draft.side, ...draft.selection, text: draft.text });
    const previous = draft.retry;
    const retry = previous?.action === action && previous.version === group.version
      && JSON.stringify(previous.note) === JSON.stringify(note);
    const requestId = resume?.id ?? (retry ? previous.requestId : crypto.randomUUID());
    draft.retry = { action, note, version: group.version, requestId };
    session.pending = true;
    const feedback = session.panel.querySelector('.visual-feedback');
    feedback.textContent = action === 'note' ? 'Сохраняю замечание…' : 'Записываю решение…';
    session.panel.querySelectorAll('button, textarea').forEach(button => { button.disabled = true; });
    try {
      Object.assign(group, await api(route, { ...session.scope, group: group.id, version: group.version, action, note, requestId }));
      Object.assign(draft, { retry: null, intent: null, message: action === 'note' ? 'Замечание сохранено.' : '' });
      if (!resume && note) Object.assign(draft, { selection: null, anchor: null, text: '' });
      if (action === 'changes' && !resume) draft.marking = false;
    } catch (error) {
      draft.message = error.message;
      if (error.status === 409) {
        try {
          const fresh = await api(route + '?' + new URLSearchParams(session.scope));
          const updated = fresh.groups.find(item => item.id === group.id);
          if (updated) Object.assign(group, updated);
        } catch { /* The entered comment remains in the editor. */ }
      }
    } finally {
      session.pending = false;
      if (active === session) {
        renderGroup();
        if (action !== 'note') {
          const target = session.panel.querySelector('.visual-decision a, .visual-decision strong, .visual-feedback');
          if (target) {
            target.tabIndex = target.matches('a') ? 0 : -1;
            target.focus();
          }
        }
      }
    }
  }

  async function load(session) {
    const loading = el('p', 'meta', 'Загружаю снимки…');
    loading.setAttribute('role', 'status');
    content.replaceChildren(loading);
    try {
      const { groups } = await api(route + '?' + new URLSearchParams(session.scope));
      if (session !== active) return;
      if (!groups.length) {
        content.replaceChildren(el('p', 'meta', 'В отчёте нет снимков для приёмки.'));
        return;
      }
      session.groups = groups;
      if (!groups.some(group => group.id === session.group)) session.group = groups[0].id;
      if (session.fromTopic) {
        const group = groups.find(item => item.id === session.group);
        const remark = group.notes.find(note => note.id === group.decision?.id);
        if (remark && group[remark.note.side]) {
          const draft = draftFor(group);
          if (!draft.selection && !draft.text) Object.assign(draft,
            { side: remark.note.side, inspect: true, marking: false, zoom: 1, rotation: 0 });
        }
      }
      session.panel = el('div', 'visual-detail');
      const select = el('select');
      for (const { id, page, width, build } of groups)
        select.append(new Option([page, width + ' px', build].join(' · '), id));
      select.value = session.group;
      select.onchange = () => {
        session.group = select.value;
        renderGroup();
      };
      const label = el('label', '', 'Страница и ширина');
      label.append(select);
      content.replaceChildren(label, session.panel);
      renderGroup();
    } catch (error) {
      if (session === active) content.replaceChildren(el('p', 'bad', error.message),
        button('Повторить загрузку', () => load(session)));
    }
  }

  desktop.addEventListener('change', () => { if (modal.open && active?.groups) renderGroup(); });
  modal.addEventListener('close', () => {
    if (!modal.open) {
      observer?.disconnect();
      active = null;
    }
  });
  return (scope, group) => {
    if (!modal.open) modal.showModal();
    active = { scope, group, fromTopic: Boolean(group) };
    load(active);
  };
}
