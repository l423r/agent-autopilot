const environments = new Map([['demo', 'Демо'], ['prod', 'Прод']]);
const labels = { confirmed: 'Подтверждена в отчёте', 'rolled-back': 'Откачена', failed: 'Ошибка',
  unconfirmed: 'Нет подтверждения', passed: 'Пройдена', skipped: 'Пропущена' };
const stages = {
  prepared: 'Подготовка', deploying: 'Выкладка', verifying: 'Проверка сервера', verified: 'Выкладка проверена',
  'rolling-back': 'Откат', 'checking-recovery': 'Проверка восстановления', restored: 'Восстановление проверено',
  failed: 'Ошибка', unknown: 'Нет подтверждения',
};
const time = at => new Date(at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
const endpoint = 'api/control/releases';

export function releaseViewer({ projectId, name }, { el, api, action, dialog, modal }) {
  const body = el('div', 'releases');
  body.tabIndex = -1;
  body.setAttribute('aria-live', 'polite');
  dialog('Релизы · ' + name, [body]);
  modal.querySelector('#workspace-dialog-actions button').textContent = 'Закрыть';
  const note = text => el('p', 'curator-hint', text);
  const refresh = async () => {
    if (body.contains(document.activeElement)) body.focus();
    body.replaceChildren(note('Загружаю версии…'));
    try {
      const data = await api(endpoint + '?' + new URLSearchParams({ projectId }));
      if (body.isConnected && modal.open) render(data);
    } catch (error) {
      body.replaceChildren(el('p', 'bad', error.message), action('Повторить', refresh));
    }
  };

  async function submit(command) {
    if (body.contains(document.activeElement)) body.focus();
    body.replaceChildren(note('Сверяю состояние среды…'));
    try {
      await api(endpoint, { projectId, ...command });
      if (body.isConnected && modal.open) await refresh();
    } catch (error) {
      // The server may have received the request. Only reload, never replay.
      body.replaceChildren(el('p', 'bad', error.status ? error.message : 'Связь прервалась. Нет подтверждения.'),
        action('Сверить результат', refresh));
    }
  }

  function preview(environment, plan) {
    const rollback = plan.action === 'rollback';
    const title = el('h3', '', environments.get(environment) + ' · ' + (rollback ? 'Откат' : 'Выкладка'));
    const controls = el('div', 'workspace-actions');
    const cancel = action('Отмена', refresh);
    controls.append(cancel, action(rollback ? 'Подтвердить откат' : 'Подтвердить выкладку', () =>
      submit({ environment, action: plan.action, version: plan.version, confirm: true }), true));
    body.replaceChildren(title, note('Сверьте версии и подтвердите изменение только для выбранной среды.'),
      el('strong', 'release-change', plan.from + ' → ' + plan.to),
      el('h3', '', 'Изменения данных'), el('p', '', plan.dataChanges),
      el('h3', '', 'Резервная копия'), el('p', '', plan.backup),
      el('h3', '', 'Путь возврата'), el('p', '', plan.recovery), controls);
    cancel.focus();
    body.parentElement.scrollTop = 0;
  }

  function versionCard(title, verified) {
    const card = el('div', 'memory-card');
    const line = el('div', 'version');
    line.append(el('strong', '', title), verified ? el('code', '', verified.version) : el('span', '', 'Нет подтверждения'));
    card.append(line);
    if (verified) {
      card.append(note(verified.source + ' · ' + time(verified.at)));
      if (typeof verified.healthy === 'boolean')
        card.append(el('p', verified.healthy ? 'ok' : 'bad', verified.healthy ? 'Проверка пройдена' : 'Ошибка проверки'));
    }
    return card;
  }

  function serverCard({ environment, verified, pending, deploy, rollback }) {
    const title = environments.get(environment);
    const card = versionCard(title, verified);
    const controls = el('div', 'workspace-actions');
    if (pending) {
      card.append(note('Среда занята. Сначала проверьте результат операции.'));
      controls.append(action('Сверить результат', () => submit({ environment, action: 'reconcile', id: pending })));
    } else {
      if (deploy) controls.append(action('Выложить на ' + title.toLowerCase(), () => preview(environment, deploy)));
      if (rollback) {
        const revert = action('Откатить ' + title.toLowerCase(), () => preview(environment, rollback));
        revert.classList.add('rollback');
        controls.append(revert);
      } else card.append(note('Откат недоступен'));
    }
    if (controls.childElementCount) card.append(controls);
    return card;
  }

  function history(row) {
    const card = el('div', 'memory-card');
    const latest = row.history.at(-1);
    const title = [environments.get(row.environment), row.action === 'deploy' ? 'Выкладка' : 'Откат',
      row.from + ' → ' + row.to].join(' · ');
    const details = el('details');
    details.append(el('summary', '', 'Ход операции'));
    for (const step of row.history) details.append(note(time(step.at) + ' · ' + stages[step.stage]));
    details.append(note('Копия · ' + row.backup), note('Путь возврата · ' + row.recovery));
    if (row.verified) details.append(note(row.verified.source + ' · ' + row.verified.version));
    card.append(el('strong', '', title), el('p', latest.stage === 'failed' ? 'bad' : '', stages[latest.stage]),
      note(time(latest.at)), details);
    return card;
  }

  function render(data) {
    body.replaceChildren();
    if (data.readOnly) body.append(note('Только просмотр · Нет проверенной процедуры выкладки и отката.'));
    const servers = el('div', 'environment-list');
    servers.append(...data.environments.map(serverCard));
    body.append(versionCard('Разработка', data.development), el('h3', '', 'Состояние сред'),
      note('Сверьте версию на сервере. Ниже отдельно показаны сведения из отчётов.'), servers, action('Обновить', refresh));
    if (data.operations.length) body.append(el('h3', '', 'Операции на сервере'));
    for (const row of data.operations) body.append(history(row));
    body.append(el('h3', '', 'Журнал изменений'));
    if (!data.reports.length) body.append(note('Отчётов пока нет'));
    for (const report of data.reports) {
      const card = el('div', 'memory-card');
      card.append(el('strong', '', report.title || 'Отчёт'), note('Отчёт · ' + time(report.at)));
      if (report.status !== 'ready') card.append(note(report.status === 'pending' ? 'Отчёт готовится' : 'Ошибка отчёта'));
      for (const change of report.changes) card.append(el('p', '', change));
      for (const check of report.checks) card.append(el('p', '', check.text + ' · ' + labels[check.status]));
      if (!report.deployments.length) card.append(note('Выкладка · Нет подтверждения'));
      for (const d of report.deployments)
        card.append(note([environments.get(d.environment) ?? d.environment, d.version, labels[d.status], time(d.at)].join(' · ')));
      body.append(card);
    }
    body.parentElement.scrollTop = 0;
  }
  refresh();
}
