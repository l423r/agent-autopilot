// Projects the autopilot can work on, their plans, the active plan (<stateDir>/active.json) and
// switch requests from the panel (<stateDir>/switch.json, applied by the daemon between tasks).
// Paths planPath/progressPath/plansDir are relative to projectDir, as in config.json.
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, readdirSync, unlinkSync, statSync, existsSync } from 'node:fs';
import { join, resolve, basename, dirname, relative, isAbsolute } from 'node:path';
import { planView, parsePlan } from './plan.mjs';
import { initialState } from './decide.mjs';
import { loadState, saveState, loadWorkerState, requireLegacyState } from './state.mjs';
import { promotePlan, registerPlan, updateWorkerState } from './worker-state.mjs';
import { withStateLock, writeJsonAtomic } from './state-files.mjs';
import { planIdFor } from './plan-id.mjs';
export { planIdFor };
import { loadQueue, saveQueue, enqueue } from './queue.mjs';

export function listProjects(cfg) {
  if (!Array.isArray(cfg.projects)) {
    return [{ name: basename(cfg.projectDir), projectDir: cfg.projectDir, plansDir: dirname(cfg.planPath), progressPath: cfg.progressPath }];
  }
  return cfg.projects.map(p => ({ ...p, name: p.name ?? basename(p.projectDir ?? '') }));
}

// Only a continuous binding to the same canonical directory survives a display name change.
// Keep detached IDs for an explicit rebind via projects[].projectId, never by name.
export function chatProjects(cfg, dir) {
  return withStateLock(dir, () => {
    let previous = [];
    try { previous = JSON.parse(readFileSync(join(dir, 'projects.json'), 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (!Array.isArray(previous) || previous.some(p => typeof p?.projectId !== 'string'
      || p.projectId === 'general' || !isAbsolute(p.projectDir) || typeof p.active !== 'boolean')
      || new Set(previous.map(p => p.projectId)).size !== previous.length) throw new Error('Invalid project registry');

    const projects = [];
    for (const p of Array.isArray(cfg.projects) ? cfg.projects : [cfg]) {
      if (typeof p.projectDir !== 'string' || !isAbsolute(p.projectDir)) continue;
      let projectDir;
      try {
        projectDir = realpathSync(p.projectDir);
        if (!statSync(projectDir).isDirectory()) continue;
      } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
        throw err;
      }
      const binding = p.projectId === undefined
        ? previous.find(b => b.active && b.projectDir === projectDir)
        : previous.find(b => b.projectId === p.projectId);
      if (p.projectId !== undefined && !binding) throw new Error('Unknown projectId');
      const projectId = binding?.projectId ?? randomUUID();
      if (projects.some(b => b.projectId === projectId || b.projectDir === projectDir))
        throw new Error('Duplicate chat project');
      projects.push({ projectId, name: p.name ?? basename(p.projectDir), projectDir });
    }

    const next = new Map(previous.map(p => [p.projectId, { ...p, active: false }]));
    for (const { projectId, projectDir } of projects) next.set(projectId, { projectId, projectDir, active: true });
    const bindings = [...next.values()];
    if (JSON.stringify(bindings) !== JSON.stringify(previous)) writeJsonAtomic(dir, 'projects.json', bindings);
    return projects;
  });
}

// Why a projects[] entry from config.json cannot be used, or null if it can.
export function projectError(project) {
  if (typeof project.projectDir !== 'string') return 'Нет projectDir';
  if (typeof project.plansDir !== 'string') return 'Нет plansDir';
  const dir = resolve(project.projectDir, project.plansDir);
  try {
    if (!statSync(dir).isDirectory()) return `Не папка: ${dir}`;
  } catch {
    return `Нет папки ${dir}`;
  }
  return null;
}

// The projects[] entry for a project folder; entries without projectDir are skipped.
export function projectByDir(cfg, projectDir) {
  return listProjects(cfg).find(p => typeof p.projectDir === 'string' && resolve(p.projectDir) === resolve(projectDir));
}

export function progressPathFor(project, planPath) {
  return project.progressPath ?? planPath.replace(/\.md$/, '.progress.md');
}

export function listPlanPaths(project) {
  let names;
  try {
    names = readdirSync(resolve(project.projectDir, project.plansDir), { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const journal = project.progressPath && resolve(project.projectDir, project.progressPath);
  return names
    .filter(d => d.isFile() && d.name.endsWith('.md') && !d.name.endsWith('.progress.md'))
    .map(d => join(project.plansDir, d.name))
    .filter(planPath => resolve(project.projectDir, planPath) !== journal)
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

export function listPlans(project, workers, { read = readFileSync, parse = parsePlan } = {}) {
  return listPlanPaths(project).map(planPath => {
    const markdown = read(resolve(project.projectDir, planPath), 'utf8');
    const { tasks } = parse(planView(markdown, workers?.plans[planIdFor({ ...project, planPath })]));
    const done = tasks.filter(t => t.done).length;
    return { planPath, progressPath: progressPathFor(project, planPath), done, total: tasks.length, finished: tasks.length > 0 && done === tasks.length };
  });
}

export function findPlan(cfg, projectName, planPath, source) {
  const project = listProjects(cfg).find(p => p.name === projectName);
  if (!project || projectError(project) || typeof planPath !== 'string') return null;
  const from = resolve(project.projectDir);
  const wanted = relative(from, resolve(from, planPath));
  const plan = listPlans(project, undefined, source).find(p => relative(from, resolve(from, p.planPath)) === wanted);
  return plan ? { project, plan } : null;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

const pickTarget = ({ projectDir, planPath, progressPath }) => ({ projectDir, planPath, progressPath });

export function effectiveConfig(cfg, workers = cfg.stateDir && loadWorkerState(cfg.stateDir)) {
  if (workers) return { ...cfg, ...pickTarget(workers.plans[workers.primaryPlanId]) };
  const active = cfg.stateDir && readJson(join(cfg.stateDir, 'active.json'));
  if (!active || typeof active.projectDir !== 'string' || typeof active.planPath !== 'string') return { ...cfg };
  const target = pickTarget(active);
  if (typeof target.progressPath !== 'string') {
    // active.json written by hand: the journal follows the project's rule, as in the panel.
    target.progressPath = progressPathFor(projectByDir(cfg, target.projectDir) ?? {}, target.planPath);
  }
  return { ...cfg, ...target };
}

export function requestSwitch(stateDir, target) {
  withStateLock(stateDir, () => writeJsonAtomic(stateDir, 'switch.json', pickTarget(target)));
}

export function takeSwitch(stateDir) {
  // Claim by rename first, so a request written while we read is never lost.
  const claimed = join(stateDir, `.switch.json.${process.pid}.taken`);
  try {
    renameSync(join(stateDir, 'switch.json'), claimed);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const target = readJson(claimed);
  unlinkSync(claimed);
  return target && typeof target.projectDir === 'string' && typeof target.planPath === 'string' ? target : null;
}

export const planKey = t => `${resolve(t.projectDir)}::${t.planPath}`;

// With `from` (the plan being left), its attempts are kept in attemptsByPlan and the target's
// own attempts come back, so returning to a plan does not reset its counters. A counter that
// reached maxAttempts (the plan had halted) does not come back: a switch is a fresh start, not halted again.
export function applySwitch(stateDir, target, from = null, maxAttempts = Infinity) {
  withStateLock(stateDir, () => {
    requireLegacyState(stateDir);
    writeJsonAtomic(stateDir, 'active.json', pickTarget(target));
    let kept = {};
    if (from) {
      const s = loadState(stateDir);
      const { [planKey(target)]: saved = {}, ...byPlan } = { ...s.attemptsByPlan, [planKey(from)]: s.attempts };
      for (const k of Object.keys(byPlan)) if (!Object.keys(byPlan[k] ?? {}).length) delete byPlan[k];
      const attempts = Object.fromEntries(Object.entries(saved).filter(([, n]) => n < maxAttempts));
      kept = { attempts, attemptsByPlan: byPlan };
    }
    saveState(stateDir, { ...initialState(), ...kept, status: 'idle', reason: `Переключено на ${basename(target.planPath)}`, updatedAt: new Date().toISOString() });
  });
}

// switch.json = «поставить план первым»: only when there is a queue; without queue.json nothing changes.
export function queueSwitch(stateDir, target, expectedVersion = null) {
  withStateLock(stateDir, () => {
    if (loadWorkerState(stateDir)) {
      return updateWorkerState(stateDir, expectedVersion, 'queue', s => {
        const p = registerPlan(s, { ...target,
          progressPath: target.progressPath ?? progressPathFor({}, target.planPath) });
        promotePlan(s, p);
        return p;
      });
    }
    const { items, error, version } = loadQueue(stateDir);
    if (error || (!version && !existsSync(join(stateDir, 'queue.json')))) return;
    saveQueue(stateDir, enqueue(items, target, { front: true }), version);
  });
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Service block for the planner about the projects named as `@name` in a chat message; null if none.
// activeCfg is effectiveConfig(cfg) plus the daemon's `status`.
export function mentionContext(text, projects, activeCfg) {
  const lines = projects
    .filter(p => new RegExp(`(^|\\s)@${escapeRe(p.name)}(?=$|[\\s.,:;!?])`, 'i').test(text))
    .map(project => {
      const error = projectError(project);
      if (error) return `- @${project.name}: ошибка в config.json: ${error}`;
      const active = resolve(project.projectDir) === resolve(activeCfg.projectDir);
      let planPath = activeCfg.planPath;
      let progressPath = activeCfg.progressPath;
      if (!active) {
        const plans = listPlans(project);
        const plan = plans.find(p => !p.finished) ?? plans[0];
        planPath = plan?.planPath ?? 'нет';
        progressPath = plan?.progressPath ?? 'нет';
      }
      const autopilot = active ? `активен (${activeCfg.status})` : 'не активен';
      return `- @${project.name}: projectDir=${project.projectDir}, план=${planPath}, прогресс=${progressPath}, автопилот: ${autopilot}`;
    });
  return lines.length ? ['[Проекты из сообщения]', ...lines].join('\n') : null;
}
