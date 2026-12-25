// Reviewed commands only. Project registration selects a profile, never a shell fragment.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const step = (command, cwd = '.', format) => ({ command, cwd, format });
const node = () => step('node -e "process.exit(parseInt(process.versions.node) < 22 ? 1 : 0)"');
const ci = (cwd = '.') => step('npm ci --offline', cwd);
const npm = (cwd = '.') => step('npm test', cwd, 'tap');
const standard = {
  files: ['package.json', 'package-lock.json'], prepare: [node(), ci()], suites: [npm()],
};
// Digests cover the ordered package scripts used by the profile. A new
// test command must be reviewed before its output can count as full coverage.
const scripts = {
  autopilot: ['5d050d2de477eca6d4c2868c485475d26582b963ec304961c710cdc3f0bcbee8', 'test'],
  afan1: ['7571d848f2ddfb109527f091df99c56da41066844aa883551241ba19a117a6ff', 'test'],
  svoydev: ['3f74b136378bbc0ad095aeed68e83421771eb35ab9d7e2ec7f971fae1a4c846f', 'test'],
  sigaret: ['aab3793ebf1c868e88cfd670a695c746d807212c8a343729021c32654f8939ae', 'test', 'test:icons', 'test:e2e'],
  cpr2: ['8fb90515b23b412ff15fc48e92ec5059a233a047184a3a4c6f60c9af3764d999', 'verify:all', 'build'],
};

export function reviewedCommands(dir, profile) {
  const file = profile.files.find(name => name.endsWith('package.json'));
  if (!file) return true;
  try {
    const path = join(dir, file);
    if (realpathSync(path) !== path) return false;
    const { scripts = {} } = JSON.parse(readFileSync(path));
    if (profile.name === 'interview-prep')
      return /^npm run build && node --test tests\/\*\.test\.mjs$/.test(scripts.test) &&
        /^tsc [\w .-]+ && vite build$/.test(scripts.build);
    if (!profile.scripts) return true;
    const [hash, ...names] = profile.scripts;
    return names.every(name => !scripts['pre' + name] && !scripts['post' + name]) &&
      fingerprint(JSON.stringify(names.map(name => scripts[name]))) === hash;
  } catch { return false; }
}

const profiles = {
  autopilot: {
    ...standard,
    // desktop-session chooses a random UID and GID over the whole interval.
    prepare: [...standard.prepare, step(`for map in /proc/self/uid_map /proc/self/gid_map; do awk 'BEGIN { n=1000000 } $1<=n && $1+$3>n { n=$1+$3 } END { exit (n<2000000000) }' "$map" || exit 1; done`)],
    probe: step('node --test --test-concurrency=1 test/desktop-session.test.mjs test/desktop-e2e.test.mjs', '.', 'tap'),
  },
  sigaret: {
    ...standard, zone: 'Europe/Berlin',
    prepare: [...standard.prepare, step('test -x /usr/bin/chromium')],
    suites: [step('npm test -- --runInBand', '.', 'jest'), step('npm run test:icons', '.', 'tap'),
      step('npm run test:e2e', '.', 'browser')],
  },
  svoydev: standard,
  afan1: {
    ...standard, branch: 'refs/heads/docs/customer-tz-task2',
    database: { name: 'sits-pg-test', port: 55432 },
    files: [...standard.files, 'scripts/test-db.mjs', 'test/helpers.mjs', 'test/deploy.test.mjs', 'deploy/backup.sh'],
    prepare: [...standard.prepare, step('docker info >/dev/null'), step('node scripts/test-db.mjs')],
  },
  afan2: {
    files: ['requirements.txt'],
    prepare: [step('python3 -m venv .venv'), step('.venv/bin/python -m pip install --no-index --find-links=/wheels -r requirements.txt')],
    suites: [step('.venv/bin/python -m pytest tests', '.', 'pytest')],
  },
  'interview-prep': {
    files: ['backend/pom.xml', 'frontend/package.json', 'frontend/package-lock.json'],
    prepare: [node(), step('docker info >/dev/null'), step('mvn -version | grep -E "Java version: 21[.]"'), ci('frontend')],
    suites: [step('mvn test', 'backend', 'maven'), npm('frontend')],
  },
  cpr2: {
    files: ['desktop/package.json', 'desktop/package-lock.json', 'desktop/tests.py', 'desktop/journey.cjs'],
    prepare: [node(), step('test -d mini-agent && test "$(id -u)" != 0 && python3 --version'), ci('desktop')],
    suites: [step('xvfb-run -a npm run verify:all', 'desktop', 'desktop')],
  },
  poe2: {
    ...standard, prepare: [...standard.prepare, step('test -x /usr/bin/chromium')],
    suites: [step('node --test test/*.test.mjs', '.', 'tap')],
  },
};

export const fingerprint = data => createHash('sha256').update(data).digest('hex');
export const pinnedImage = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);

export function profileFor(project) {
  const name = project.nightly?.profile ?? project.name;
  if (typeof name !== 'string' || !Object.hasOwn(profiles, name)) return null;
  const profile = { name, scripts: scripts[name], branch: 'refs/heads/main', zone: 'UTC', ...profiles[name] };
  if (project.nightly?.branch !== undefined && profile.branch !== project.nightly.branch) return null;
  return structuredClone(profile);
}

export function bindProfiles(cfg) {
  if (!cfg.nightly?.enabled) return cfg;
  return { ...cfg, managedNightly: true, projects: (cfg.projects ?? []).map(project => {
    const p = profileFor(project);
    if (!p) return project;
    const image = project.nightly?.image;
    const digest = fingerprint(JSON.stringify([p, p.database && project.testPostgres]));
    return { ...project, nightly: { ...project.nightly, branch: p.branch, command: p.name + '-' + digest,
      environment: pinnedImage(image) ? image : 'missing-image' } };
  }) };
}
