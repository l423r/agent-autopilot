import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { normalizeModel } from './models.mjs';

// Parses a superpowers-style plan: "### Task N: title" headings with "- [ ]" step checkboxes,
// grouped under optional "## Этап ..." phase headings.

const TASK_RE = /^###\s+Task\s+(\d+)\s*:\s*(.*?)\s*$/;
const PHASE_RE = /^##\s+(Этап\s+[^.:\s]+)/;
const ANY_H2_RE = /^##\s/;
const BOX_RE = /^\s*[-*]\s+\[( |x|X)\]/;
const FENCE_RE = /^\s*(```|~~~)/;
const MODEL_RE = /\s*[·|]\s*model:\s*(light|standard|advanced|haiku|sonnet|opus)\s*$/i;
const LIGHT = '<!-- workload: light -->';
// A marker may grant permission only in the metadata slot. Explicit heavy
// operations veto it even if the planner accidentally marked the task light.
const HEAVY = [
  /\b(?:docker|playwright|puppeteer|chromium|browser|deploy\w*|migrat\w*|full (?:test|suite|build)\w*)/i,
  /\b(?:npm|yarn|pnpm|bun|cargo|dotnet)\s+(?:run\s+)?test\b/i,
  /\b(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:build|compile)|(?:go|cargo|dotnet)\s+build|make|cmake)\b/i,
  /\b(?:pytest|go\s+test\s+\.\/\.\.\.)/i,
  /\bnode\s+--test\b(?![ \t]+[\w/-]+(?:\.[\w-]+)*\.test\.[cm]?js(?=[\s`;&|]|$))/i,
  /\b(?:systemctl|service\s+\S+\s+(?:start|stop|restart|reload))\b/i,
  /\b(?:autopilot\.mjs|dispatcher\.mjs|config\.(?:json|ya?ml|toml|ini)|state(?:-web)?\/|lib\/(?:worker-[\w-]+|queue|runner|accounts|prompt|decide)\.mjs)\b/i,
  /(?:управлени\S*|перезапуст\S*|остановить|запустить|рестарт)\s+(?:рабочи\S*\s+)?(?:служб|сервис)|служебн\S*\s+задач|выполняется одиночно|\[service\]/iu,
  /браузер|миграци|выклад|выложить|депло|все тесты|весь набор тестов|полн\S*\s+(?:набор|прогон|проверк|тест|сборк)/iu,
];
const EDIT = /(?:(?:измени|правь|прави|почини|замени|поменяй|поменя|добавь|добави|создай|созда|напиши|написа|обнови|реализуй|реализова|разработа|удали)(?:ть|те)?|внести|\b(?:implement|edit|modify|update|add|write|fix|refactor|replace|remove|delete))\s+/iu;
const READ_SOURCE = /(?:прочита|изучи|провери|свери|сопостави|сравни|проанализирова|описа)ть\s|\b(?:read|inspect|review|compare|analyze)\s/iu;
const CODE = /\bcode\b|код(?:а|е|ом)?(?:\s|$)|исходник|функци|обработчик|маршрут|компонент|тесты|\bapi\b/iu;
const SOURCE_FILE = /[\w./-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|css|html|vue|sql|rb|php|sh|cs|kt|swift|cpp|hpp|c|h)\b/gi;
const LOCAL_TESTS = /\bnode\s+--(?:test|check)\b|\bgo test\b|\bcaddy\b|(?:запустить|выполнить|прогнать)\s+[^.\n]*тест/iu;

function classifyLines(lines) {
  // A list of explicitly *excluded* tools in shared instructions is common
  // in text-only plans. Do not discard the rest of the line.
  const text = lines.join('\n').replace(/без ((?:[а-яё -]+, )*)браузера(?=[,. ]|$)/giu, 'без $1');
  // Unqualified work on a source path needs a grant. Keep explicit
  // read-only references and separately validated Node checks out of it.
  const parts = text.replace(/\bnode[ \t]+--(?:test|check)(?:[ \t]+[\w./-]+)+/g, '')
    .split(/\n|[.!?;](?=\s)/);
  const files = parts.filter(part => EDIT.test(part) || !READ_SOURCE.test(part))
    .flatMap(part => part.match(SOURCE_FILE) ?? []);
  return {
    heavy: HEAVY.some(re => re.test(text)),
    files,
    development: files.length > 0 || parts.some(part => EDIT.test(part) && CODE.test(part))
      || /реализовать|разработать|рефакторинг|\b(?:implement|refactor)\b/iu.test(text),
    tests: LOCAL_TESTS.test(text),
  };
}

export function withoutWorkload(markdown) {
  return markdown.replace(/^(###[ \t]+Task[ \t]+\d+[ \t]*:.*\r?\n)<!-- workload: light -->(?:\r?\n|$)/gm, '$1');
}

const MANUAL_RE = /\s*\[manual\]\s*/i;
const PLANNER_RE = /\s*\[planner\]\s*/i;
// The autopilot cannot restart itself; "agent-autopilot-web" etc. are different units.
const SELF_RESTART_RE = /systemctl\s+restart\b[^\n]*\bagent-autopilot(?![-\w])/i;

// One pass over the lines; each task keeps the line indices of its step boxes so that
// tickStep numbers steps exactly as parsePlan counts them.
function scan(markdown) {
  const tasks = [];
  const shared = [];
  const warnings = [];
  let phase = null;
  let current = null;
  let inFence = false;

  const lines = markdown.split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (current && current.kind === 'planner' && SELF_RESTART_RE.test(line)) {
      current.kind = 'user';
      warnings.push(`${current.id}: [planner] с рестартом agent-autopilot — задача переведена в [manual]`);
    }
    const task = !inFence && line.match(TASK_RE);
    if (!inFence && ANY_H2_RE.test(line)) current = null;
    if (!task) (current?.lines ?? shared).push(line);
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (task) {
      // "· model: x" may sit on either side of "[manual]", so strip it before and after.
      let title = task[2];
      let model = null;
      const takeModel = () => {
        const m = title.match(MODEL_RE);
        if (m) {
          model = normalizeModel(m[1].toLowerCase());
          title = title.slice(0, m.index);
        }
      };
      takeModel();
      // Marks count only outside `...` spans: odd split segments are code and stay as text.
      const outside = (fn) => title.split(/(`[^`]*`)/).map((seg, i) => (i % 2 ? seg : fn(seg)));
      const manual = outside(s => MANUAL_RE.test(s)).some(r => r === true);
      const planner = !manual && outside(s => PLANNER_RE.test(s)).some(r => r === true);
      title = title.split(/(`[^`]*`)/)
        .map((seg, i) => (i % 2 ? seg : seg.replace(MANUAL_RE, ' ').replace(PLANNER_RE, ' ')))
        .join('').trim();
      if (!model) takeModel();
      current = {
        id: `Task ${task[1]}`,
        title: title.trim(),
        model,
        phase,
        kind: manual ? 'user' : planner ? 'planner' : 'auto',
        marked: lines[li + 1] === LIGHT,
        sharedOffset: shared.length,
        lines: [line],
        boxes: 0,
        checked: 0,
        boxLines: [],
      };
      tasks.push(current);
      continue;
    }
    if (ANY_H2_RE.test(line)) {
      const ph = line.match(PHASE_RE);
      phase = ph ? ph[1] : null;
      current = null;
      continue;
    }
    const box = current && line.match(BOX_RE);
    if (box) {
      current.boxes += 1;
      current.boxLines.push(li);
      if (box[1] !== ' ') current.checked += 1;
    }
  }
  const common = classifyLines(shared);
  for (const task of tasks) {
    const local = classifyLines(task.lines);
    task.heavy = task.kind !== 'auto' || common.heavy || local.heavy;
    task.files = [...common.files, ...local.files];
    task.tests = common.tests || local.tests;
    task.workload = task.marked && !task.heavy && !common.development && !local.development ? 'light' : 'solo';
  }
  return { tasks, warnings, shared };
}

// Use the very same boundaries as checkbox parsing, including fenced examples.
// Keep metadata, shared requirements and the task distinct in the digest.
export function taskScope(markdown, taskId, originalBoxes) {
  const { tasks, shared } = scan(markdown);
  const task = tasks.find(t => t.id === taskId);
  if (!task || new Set(tasks.map(t => t.id)).size !== tasks.length) return null;
  // A running task may tick its own boxes before the process exits. Only
  // those characters can differ when rechecking its original grant.
  const lines = markdown.split(/\r?\n/);
  const boxes = task.boxLines.map(i => lines[i].match(BOX_RE)[1]).join('');
  if (originalBoxes != null) {
    if (originalBoxes.length !== boxes.length) return null;
    task.boxLines.forEach((line, i) => {
      lines[line] = lines[line].replace(BOX_RE, match => match.slice(0, -2) + originalBoxes[i] + ']');
    });
    return taskScope(lines.join('\n'), taskId);
  }
  if (task.boxes === task.checked) return null;
  const hash = createHash('sha256').update(JSON.stringify([shared, task.sharedOffset, task.lines])).digest('hex');
  const text = [...shared, ...task.lines].join('\n');
  // Explicit requirements can restrict a grant, never add to it.
  const checks = [...text.matchAll(/\bnode[ \t]+--(?:test|check)\b[^`\n;&|]*/g)]
    .map(([command]) => command.trim().replace(/[ \t]+/g, ' '));
  if (/\bcaddy\b/i.test(text)) checks.push('caddy:isolated');
  const ports = [...text.matchAll(/(?:localhost:|127\.0\.0\.1:|0\.0\.0\.0:|\[::1\]:|--port[= ]|порт[ауе]?\s+)(\d{1,5})\b/giu)]
    .map(([, port]) => Number(port)).filter(Boolean);
  // Local suites and browsers can share a host. Live operations cannot.
  const requiresSolo = input => task.kind !== 'auto' || /\b(?:docker|systemctl|deploy\w*|migrat\w*|reboot|shutdown)\b|\[service\]|выполняется одиночно|выкладк|выложить|депло|миграци|(?:перезапуст|остановить|запустить)\S*\s+(?:рабочи\S*\s+)?(?:служб|сервис)/iu.test(input);
  const exclusive = requiresSolo(text);
  // Only an approved project may use the narrower check. Raw Docker commands
  // and deployment requirements remain exclusive even in a test task.
  const testDatabase = /\bnode scripts\/test-db\.mjs\b/.test(text)
    && !requiresSolo(text.replace(/тестовый Docker(?=[.,;]|\s+и\s|$)/giu, '')
      .replace(/миграции тестовой БД/giu, ''));
  return { hash, boxes, exclusive, testDatabase, workload: task.workload, heavy: task.heavy, tests: task.tests, files: task.files, checks, ports };
}

export function parsePlan(markdown) {
  const { tasks, warnings } = scan(markdown);
  return {
    tasks: tasks.map((t, i) => ({
      id: t.id,
      title: t.title,
      model: t.model,
      workload: t.workload,
      phase: t.phase,
      kind: t.kind,
      manual: t.kind === 'user',
      boxes: t.boxes,
      checked: t.checked,
      done: t.checked === t.boxes,
      lastInPhase: i === tasks.length - 1 || tasks[i + 1].phase !== t.phase,
    })),
    warnings,
  };
}

// A transferred plan can only tick previously open steps of this task.
// Keep other tasks, fenced examples, line endings and all prose byte-identical.
export function onlyTaskTicks(before, after, taskId) {
  const task = scan(before).tasks.find(t => t.id === taskId);
  if (!task) return false;
  const lines = before.split(/(\r?\n)/);
  const updated = after.split(/(\r?\n)/);
  for (const index of task.boxLines) {
    const i = index * 2;
    if (lines[i] === updated[i]) continue;
    if (lines[i].match(BOX_RE)[1] !== ' ') return false;
    const mark = updated[i]?.match(BOX_RE)?.[1];
    if (mark !== 'x' && mark !== 'X') return false;
    lines[i] = lines[i].replace(BOX_RE, match => match.slice(0, -2) + mark + ']');
  }
  return lines.join('') === after;
}

// Reuse the scanner so a fenced example or a checked step is never a target.
export function clarifyOpenStep(markdown, taskId, note) {
  const { tasks } = scan(markdown);
  const task = tasks.find(t => t.boxes > t.checked);
  if (task?.id !== taskId || task.kind !== 'auto' || new Set(tasks.map(t => t.id)).size !== tasks.length
    || !note || /[\r\n]/.test(note)) return null;
  const parts = markdown.split(/(\r?\n)/);
  const line = task.boxLines.find(i => parts[i * 2].match(BOX_RE)[1] === ' ');
  const before = parts[line * 2];
  if (before.includes(note)) return null;
  const after = before + (/[.!?…]\s*$/.test(before) ? ' ' : '. ') + note;
  parts[line * 2] = after;
  return { markdown: parts.join(''), diff: '-' + before + '\n+' + after };
}

// Ticks step `step` (1-based, numbered as parsePlan counts boxes) of a [manual] task.
// Only "[ ]" -> "[x]" in that line changes; line endings and all other bytes stay as they were.
export function tickStep(markdown, taskId, step) {
  const task = scan(markdown).tasks.find(t => t.id === taskId);
  if (!task) return { error: 'no-task' };
  if (task.kind !== 'user') return { error: 'not-manual' };
  if (!Number.isInteger(step) || step < 1 || step > task.boxes) return { error: 'no-step' };
  // Odd parts are the line separators, so line i is parts[2 * i].
  const parts = markdown.split(/(\r?\n)/);
  const at = 2 * task.boxLines[step - 1];
  const box = parts[at].match(BOX_RE);
  if (box[1] !== ' ') return { error: 'already' };
  parts[at] = parts[at].replace(/^(\s*[-*]\s+\[) \]/, '$1x]');
  return { markdown: parts.join(''), taskDone: task.checked + 1 === task.boxes };
}

// Steps of a task as the panel shows them: n is the same number tickStep takes.
export function taskSteps(markdown, taskId) {
  const task = scan(markdown).tasks.find(t => t.id === taskId);
  if (!task) return [];
  const lines = markdown.split(/\r?\n/);
  return task.boxLines.map((li, i) => {
    const m = lines[li].match(/^\s*[-*]\s+\[( |x|X)\]\s*(.*)$/);
    return { n: i + 1, text: m[2].trim(), done: m[1] !== ' ' };
  });
}

// Each task's own text: from its heading up to the next task or phase heading (same cut as the panel).
const TASK_HEAD = /^#{2,4}\s+Task\s+(\d+)\b/;
export function taskBodies(markdown) {
  const bodies = new Map();
  let id = null;
  let lines = [];
  const flush = () => { if (id) bodies.set(id, lines.join('\n').trim()); };
  for (const line of withoutWorkload(markdown).split(/\r?\n/)) {
    const m = line.match(TASK_HEAD);
    if (m) { flush(); id = `Task ${m[1]}`; lines = []; continue; }
    if (/^#{1,2}\s/.test(line) || /^---\s*$/.test(line)) { flush(); id = null; lines = []; continue; }
    if (id) lines.push(line);
  }
  flush();
  return bodies;
}

export function nextTask(plan) {
  return plan.tasks.find(t => !t.done) ?? null;
}

export function allDone(plan) {
  return plan.tasks.every(t => t.done);
}

export function planTitle(markdown, path) {
  const heading = markdown.match(/^#[ \t]+(.+)$/m)?.[1].trim();
  return heading ? heading.replace(/\s+— план реализации$/, '') : basename(path, '.md');
}

// Only this exact generated tail is automatic. Extra instructions, commands
// and repeats stay with the ordinary executor, even in a marked plan.
export const nightlyMarker = '<!-- nightly: v1 -->';
const dayStep = '- [ ] Проверить целевые и смежные сценарии, права, переходы и данные. Для интерфейса открыть каждый PNG через view_image. Записать дневные результаты и ссылки на логи в report-result.';
const nightlyTail = `
${nightlyMarker}

### Task 2: Проверка результата по свидетельствам группы
- [ ] Ожидается сверка дневных проверок по итоговой версии группы.

### Task 3: Независимое ревью и полный прогон
- [ ] Ожидается общая проверка в 03:00 МСК. Свежий ревьюер в новой сессии проверяет общую разницу ветки. После исправлений повторить ревью и выполнить один полный набор.

### Task 4: Финальный артефакт
<!-- report: v1 -->
- [ ] Ожидается автоматический отчёт по плану со ссылкой на общую проверку.
`;

export function groupedPlan(day) {
  const { tasks } = parsePlan(day);
  if (tasks.length !== 1 || tasks[0].id !== 'Task 1' || tasks[0].kind !== 'auto'
      || !tasks[0].boxes || day.includes(nightlyMarker)) throw Error('syntax');
  return day.trimEnd() + '\n' + dayStep + nightlyTail;
}

export function isGroupedPlan(markdown) {
  if (!markdown.endsWith(nightlyTail)) return false;
  const { tasks } = parsePlan(markdown);
  return tasks.length === 4 && tasks[0].id === 'Task 1' && tasks[0].kind === 'auto';
}

// Rendering only. A second commit of automatic ticks would change the very
// revision that the review attests. Never use projected text for Git writes.
export function planView(markdown, plan) {
  const group = plan?.group;
  if (!group?.jobId || !isGroupedPlan(markdown)
      || group.planVersion !== createHash('sha256').update(markdown).digest('hex')) return markdown;
  const verified = markdown.slice(0, -nightlyTail.length) + nightlyTail
    .replace('- [ ] Ожидается сверка', '- [x] Завершена сверка')
    .replace(/- \[ \] Ожидается общая.*/, '- [x] Общая разница прошла независимое ревью и полный прогон.');
  return group.reportId ? verified.replace('- [ ] Ожидается автоматический', '- [x] Подготовлен автоматический') : verified;
}
