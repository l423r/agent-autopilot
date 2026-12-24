// Project durable dispatcher receipts into the private owner channel. No
// command, plan title, log, remote URL or decision text is a message source.
import { attentionText } from './memory-sources.mjs';
import { gitRecoveryEnabled } from './system-curator-recovery.mjs';
import { projectByDir } from './projects.mjs';

const results = {
  disabled: 'Автовосстановление Git отключено. Сверьте HEAD и удалённую ветку вручную.',
  queued: 'Ветки синхронизированы. Задача возвращена в очередь.',
  attempts: 'Исчерпаны попытки или изменился их счётчик. Сверьте историю запусков перед ручным повтором.',
  manual: 'Автоповтор запрещён. Проверьте решения и внешние действия перед ручной сверкой.',
  repeat: 'Повторная блокировка. Сверьте историю Git и последний запуск вручную.',
  changed: 'Сверка не подтверждена. Сравните план, HEAD и удалённую ветку перед повтором.',
  proof: 'Нет доказательств синхронизации. Сверьте HEAD, историю upstream и квитанции переноса.',
  rejected: 'Сервер отклонил отправку. Проверьте права на запись и правила ветки.',
  network: 'Нет связи с сервером. Проверьте сеть и удалённую ветку перед сверкой.',
  unknown: 'Исход отправки неизвестен. Сверьте SHA на сервере до повторной отправки.',
};

export function gitOutcomes(cfg, workers, now, { overview = false } = {}) {
  const events = [];
  for (const run of Object.values(workers?.runs ?? {})) {
    const d = run.gitRecovery;
    let result = d?.phase === 'blocked' ? d.reason : d?.resume;
    if (!d) {
      if (workers.blocks[run.planId] !== run.runId || run.blocker !== 'ahead') continue;
      // Current configuration is not an event. Never journal or notify it.
      if (!gitRecoveryEnabled(cfg) && overview) result = 'disabled';
      else if (gitRecoveryEnabled(cfg) && !run.reports.ahead) result = 'proof';
    }
    const at = Date.parse(d ? d.resumeAt ?? d.at : run.finishedAt);
    if (!Object.hasOwn(results, result) || at > now || now - at >= 7 * 86400_000) continue;
    const { planId, taskId, planPath, projectDir } = run;
    const target = workers.plans[planId];
    if (target.projectDir !== projectDir || target.planPath !== planPath) continue;
    const project = attentionText(projectByDir(cfg, projectDir)?.name, cfg);
    const plan = attentionText(planPath, cfg);
    if (!project || !plan || !plan.endsWith('.md')) continue;
    const href = '#' + new URLSearchParams({ tab: 'plan', project, plan, planId, task: taskId });
    events.push({ id: run.runId, entry: { at, action: 'git-recovery', reason: 'ahead', result,
      project, planId, taskId, href, message: 'Локальная ветка опережала upstream. ' + results[result] } });
  }
  return events.sort((a, b) => a.entry.at - b.entry.at);
}

export function gitNotice(cfg, entry) {
  const { project, taskId, at, result, message, href } = entry;
  let link;
  try {
    const url = new URL(cfg.webPublicUrl);
    url.username = url.password = url.search = '';
    url.hash = href;
    if (['http:', 'https:'].includes(url.protocol) && !/[,;]/.test(url.href)
        && ![cfg.ntfyCommandToken, cfg.ntfyToken, cfg.ntfyTopic].some(value => value && url.href.includes(value)))
      link = url.href;
  } catch { /* The journal still provides the relative link. */ }
  return { title: 'Системный Куратор · Git', tags: result === 'queued' ? 'white_check_mark' : 'warning',
    message: project + ' · ' + taskId + ' · ' + new Date(at).toISOString() + '\n' + message + (link ? '' : '\n' + href),
    ...(link && { actions: [{ label: 'К задаче', url: link }] }) };
}
