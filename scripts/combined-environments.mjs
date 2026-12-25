import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { profileFor, reviewedCommands } from '../lib/nightly-profiles.mjs';
import { checkout as snapshot, countSuite, open as startBox } from '../lib/nightly-runner.mjs';
import { isolatedPostgres, isolatedPostgresFiles } from '../lib/test-postgres-guard.mjs';
import { gitSync } from '../lib/worker-resources.mjs';
import { activate } from './nightly-release.mjs';
import { check, checkout, json, safe, sha } from './system-curator-release.mjs';

const folder = '/var/lib/agent-autopilot-combined-environments';
const host = {
  docker: args => execFileSync('docker', args, { stdio: 'pipe', encoding: 'utf8', timeout: 15000,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC' } }).trim(),
  revision({ projectDir }, profile) {
    check(realpathSync(projectDir) === projectDir &&
      gitSync(projectDir, ['rev-parse', '--show-toplevel']).trim() === projectDir, 'missing-profile');
    return gitSync(projectDir, ['rev-parse', '--verify', profile.branch + '^{commit}']).trim();
  },
  probe: probeEnvironment,
};

// Use the real runner's clean checkout, offline container and ordered preparation.
// Do not run review, test suites or modify the queue during provisioning.
export async function probeEnvironment(project, profile, revision, open = startBox) {
  const dir = mkdtempSync(join(tmpdir(), 'combined-probe-'));
  try {
    const git = snapshot(dir, { projectDir: project.projectDir, revision });
    check(git('rev-parse', 'HEAD') === revision && !git('status', '--porcelain') &&
      profile.files.every(file => realpathSync(join(dir, file)) === join(dir, file)) &&
      reviewedCommands(dir, profile), 'unreviewed-profile');
    const db = project.testPostgres;
    if (profile.database) check(isolatedPostgresFiles(dir, db), 'invalid-database');
    const box = await open({ profile, dir, token: randomUUID(), image: project.nightly.image });
    try {
      const run = async step => {
        const result = await box.run(step);
        check(result.code === 0, 'preparation-failed');
        return result.output;
      };
      for (const step of profile.prepare) await run(step);
      if (profile.database) {
        const stdout = await run({ cwd: '.', command: 'docker container inspect sits-pg-test' });
        check(isolatedPostgres(dir, db, () => ({ status: 0, stdout })), 'invalid-database');
      }
      const extra = {
        autopilot: 'git --version && caddy version && chromium --version && command -v xvfb-run',
        afan2: '.venv/bin/python -m pytest --version',
        'interview-prep': 'mvn -o -B test-compile && docker image ls -q | grep .',
        cpr2: `node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a<22||(a===22&&b<23)?1:0)" && xvfb-run -a true`,
      }[profile.name];
      if (extra) await run({ cwd: profile.name === 'interview-prep' ? 'backend' : '.', command: extra });
      if (profile.probe) {
        const output = await run(profile.probe);
        check(countSuite(profile.probe.format, output) > 0 &&
          /^ok \d+ - live X11 handoff isolates input,/m.test(output) &&
          /^ok \d+ - each assigned graphical worker gets a private/m.test(output), 'preparation-failed');
      }
    } finally { await box.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function inspect(cfg, images, version, io, delivery) {
  check(cfg.projects?.length === 8 && new Set(cfg.projects.map(p => p.projectDir)).size === 8 &&
    Object.keys(images).length === 8, 'missing-profile');
  const projects = cfg.projects.map(p => {
    const profile = profileFor(p);
    check(profile && Object.hasOwn(images, profile.name) && !p.evening?.enabled, 'missing-profile');
    const image = images[profile.name];
    check(!p.nightly?.image || p.nightly.image === image, 'environment-changed');
    return { ...p, nightly: { ...p.nightly, image } };
  });
  activate({ ...cfg, projects });
  const runtimes = JSON.parse(io.docker(['info', '--format', '{{json .Runtimes}}']));
  check(runtimes?.['sysbox-runc'], 'missing-runtime');
  const entries = projects.map(project => {
    const profile = profileFor(project), image = project.nightly.image;
    check(io.docker(['image', 'inspect', '--format', '{{.Id}}', image]) === image, 'missing-image');
    let revision = io.revision(project, profile);
    check(/^[0-9a-f]{40}$/.test(revision), 'missing-profile');
    // confirmed() has verified the one documentation-only delivery after Task 4.
    if (delivery && project.projectDir === checkout) {
      check(profile.name === 'autopilot' && revision === delivery.commit, 'environment-changed');
      revision = delivery.head;
    }
    return { name: profile.name, branch: profile.branch, revision, image };
  });
  return { projects, proof: { version, config: sha(JSON.stringify(cfg)),
    runtime: sha(JSON.stringify(runtimes['sysbox-runc'])), entries } };
}

export async function prepareEnvironments(cfg, images, version, io = host) {
  const { projects, proof } = inspect(cfg, images, version, io);
  for (const [i, project] of projects.entries())
    await io.probe(project, profileFor(project), proof.entries[i].revision);
  check(same(proof, inspect(cfg, images, version, io).proof), 'environment-changed');
  return proof;
}

export function verifyEnvironments(cfg, images, version, ready, io = host, delivery) {
  const { projects, proof } = inspect(cfg, images, version, io, delivery);
  check(same(ready, proof), 'environment-changed');
  return { projects, id: sha(JSON.stringify(proof)) };
}

function operatorImages(cfg) {
  safe(folder, true, 0o077);
  check(cfg.projects?.some(p => p.projectDir === checkout && profileFor(p)?.name === 'autopilot'), 'missing-profile');
  return json(join(folder, 'images.json'));
}

export async function prepareLive(cfg, version) {
  const images = operatorImages(cfg);
  const proof = await prepareEnvironments(cfg, images, version);
  const { id } = verifyEnvironments(json(join(checkout, 'config.json')), operatorImages(cfg), version, proof);
  writeFileSync(join(folder, 'ready.json'), JSON.stringify(proof) + '\n', { mode: 0o600, flag: 'wx', flush: true });
  return { phase: 'prepared', version, environment: id, count: proof.entries.length };
}

export function environment(cfg, version, delivery) {
  return verifyEnvironments(cfg, operatorImages(cfg), version, json(join(folder, 'ready.json')), host, delivery);
}
