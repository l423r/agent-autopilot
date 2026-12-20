import { join } from 'node:path';
import { readLocalFile } from '../lib/memory-store.mjs';
import { availability } from './reports.mjs';
import { deploymentsFor, reportEnvironment } from '../lib/report-data.mjs';
import { projectReports } from '../lib/report-events.mjs';
import { releaseCommand, releaseStatus } from './release-operations.mjs';
import { controlRoute, projectFor } from './control.mjs';

// Read local refs only. Do not follow gitdir redirects or invoke project code.
function development(root) {
  const read = name => readLocalFile(join(root, '.git', name), 4 * 1024 * 1024)?.toString().trim();
  try {
    let version = read('HEAD');
    if (version?.startsWith('ref: ')) {
      const ref = version.slice(5);
      if (!/^refs\/heads\/[\w./-]+$/.test(ref) || ref.includes('..')) return null;
      version = read(ref) ?? read('packed-refs')?.split('\n').find(line => line.endsWith(' ' + ref))?.split(' ')[0];
    }
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(version))
      return { source: 'Git HEAD', at: new Date().toISOString(), version };
  } catch { /* Missing or unsafe refs are not release evidence. */ }
  return null;
}

async function readReleases(cfg, { projectId }) {
  const project = projectFor(cfg, projectId);
  const all = projectReports(cfg, project.projectDir);
  const latest = availability(project, all, all.flatMap(r => r.data?.deployments ?? []));
  const reports = all.map(({ id, status, data, completedAt, importedAt }) => ({
    id, status, title: data?.plan.title, at: completedAt ?? data?.result?.at ?? importedAt,
    changes: data?.result?.results.map(r => r.text) ?? [],
    checks: data?.result?.checks ?? [],
    deployments: deploymentsFor(data, [{ deployments: latest }]).map(({ environment, version, status, at }) =>
      ({ environment: reportEnvironment(environment), version, status, at })),
  })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { projectId, development: development(project.projectDir), reports,
    ...await releaseStatus(cfg, projectId, project) };
}

export function releaseRoutes(currentPolicy, io) {
  return {
    'POST /api/control/releases': controlRoute(currentPolicy, io, (cfg, body) => releaseCommand(cfg, body, currentPolicy)),
    'GET /api/control/releases': controlRoute(currentPolicy, io, readReleases, ['projectId']),
  };
}
