import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as curator from '../../scripts/system-curator-release.mjs';
import * as shell from '../../scripts/unified-shell-release.mjs';

// Pin the public bases and local host adapters BEFORE computing either manifest.
// Both isolated assignments commit these same bytes. The executor is built by
// the recovery CLI itself and never patched after the directory exchange.
export async function cliPackages({ home, dir, old, pkg }) {
  const source = join(home, 'source'), units = join(home, 'units'), shellDir = join(home, 'shell');
  const put = (file, data) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, data, { mode: 0o600 });
  };
  put(join(units, curator.worker), curator.unitFor(dir));
  put(join(home, 'active'), 'previous');
  const properties = { ActiveState: 'inactive', LoadState: 'loaded', MainPID: '0',
    FragmentPath: join(units, curator.worker), DropInPaths: '', UnitFileState: 'enabled', NeedDaemonReload: 'no' };
  const page = shell.build().manifest;
  for (const file of Object.keys({ ...pkg.inputs, ...page.inputs })) {
    let code = readFileSync(file, 'utf8');
    if (['scripts/curator-recovery.mjs', 'scripts/unified-shell-release.mjs', 'scripts/system-curator-release.mjs'].includes(file)) {
      code = code.replace("'/root/agent-autopilot'", "join(dirname(process.cwd()), 'pilot')")
        .replace("'/var/lib/agent-autopilot-system-curator'", JSON.stringify(dir))
        .replace("'/var/lib/agent-autopilot-unified-shell'", JSON.stringify(shellDir));
    }
    if (file === 'scripts/system-curator-release.mjs') {
      code = code.replace("'/etc/systemd/system'", JSON.stringify(units))
        .replaceAll("join(checkout, 'state-web')", "join(dirname(checkout), 'state')")
        .replace(/const installed = \{[\s\S]*?\n\};/, 'const installed = ' + JSON.stringify(old) + ';')
        .replace("gitSync(root, ['show', revision", "gitSync(" + JSON.stringify(process.cwd()) + ", ['show', revision")
        .replace(/function checkBases\(previous\) \{[\s\S]*?\n\}/, `function checkBases(previous) {
          const hashes = { git: tree(installed.git), web: tree(installed.web) };
          check(same(hashes, installed.hashes) && (!previous || previous === hashes.git), 'base-changed');
          return hashes;
        }`)
        .replace("r.versions['previous-web'] === bases.web", "r.versions['previous-web'] === installed.hashes.web")
        .replace(/const system = .*;/, `const system = (action, name) => {
          check(action === 'start' && name === worker, 'unexpected-service');
          writeAtomic(dirname(journal), 'start', status(journal).id);
        };`)
        .replace(/const property = .*;/, `const property = (unit, key) =>
          key === 'MainPID' && root === join(journal, 'executor') ? String(process.pid) : (${JSON.stringify(properties)})[key];`)
        .replace(/function liveHost\(dir\) \{[\s\S]*?\n\}/, "function liveHost() { return { cfg: json(join(checkout, 'config.json')) }; }")
        .replace(/export function stageProxy\(dir, host\) \{[\s\S]*?\n\}/,
          "export function stageProxy(dir) { writeAtomic(dir, 'proxy.json', '{}'); }")
        .replace(/export function serviceAdapter\(dir, host\) \{[\s\S]*?\n\}/, `export function serviceAdapter(dir, { cfg }) {
          const home = dirname(journal), timer = join(home, 'timer');
          return { cfg, idle: () => true,
            check(key) { check(bytes(join(home, 'active')).toString() === key, 'wrong-service'); },
            stop() { writeAtomic(home, 'active', 'stopped'); },
            start(key) { writeAtomic(home, 'active', key); },
            enable() { writeAtomic(home, 'timer', 'active'); },
            disable() { rmSync(timer, { force: true }); },
            timerActive: () => existsSync(timer) };
        }`);
      assert.doesNotMatch(code, /\/usr\/bin\/systemctl|function liveHost\(dir\)|\/etc\/systemd\/system'/);
    }
    if (file === 'scripts/unified-shell-release.mjs') {
      code = code.replaceAll("join(root, 'state-web')", "join(dirname(root), 'state')")
        .replace('const { owner, authorization } = loginAccount(cfg);', '')
        .replace(/async probe\(hash\) \{[\s\S]*?    authorize\(manifest\)/, `async probe(hash) {
      check(sha(regular(join(next, 'web/index.html'))) === hash, 'wrong-interface');
    },
    runtime(hash) {
      verifyBase(installed, hash);
      check(regular(join(dirname(installed), 'timer')).toString() === 'active', 'timer-failed');
      return regular(join(dirname(installed), 'active')).toString();
    },
    authorize(manifest)`);
      assert.doesNotMatch(code, /\/usr\/bin\/systemctl|\/etc\/caddy/);
    }
    put(join(source, file), code);
  }
  const operator = await import(join(source, 'scripts/system-curator-release.mjs'));
  const { build } = await import(join(source, 'scripts/unified-shell-release.mjs'));
  return { source, shellDir, manifest: { inputs: operator.inputs(), version: operator.version() }, page: build().manifest };
}

export function launch(home, repo, script, mode, runId) {
  const child = spawn(process.execPath, [script, mode, '--live'], {
    cwd: repo, timeout: 30000, killSignal: 'SIGKILL',
    env: { HOME: home, TMPDIR: home, PATH: process.env.PATH, TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'file', AUTOPILOT_RELEASE_RUN: runId },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, exit, async result(error) {
    const { code, signal } = await exit;
    assert.equal(signal, null, script + ' ' + mode);
    assert.equal(code, error ? 1 : 0, script + ' ' + mode + ' ' + stderr);
    assert.equal(stderr, error ? error + '\n' : '');
    if (error) return assert.equal(stdout, '');
    const data = JSON.parse(stdout);
    assert.equal(stdout, JSON.stringify(data) + '\n');
    return data;
  } };
}
