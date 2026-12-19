// Task 8 only. No installed unit names or working directories are handed to systemctl.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const systemctl = (...args) => execFileSync('/usr/bin/systemctl', args,
  { encoding: 'utf8', timeout: 30000, stdio: 'pipe' }).trim();

export function trialUnits(dir, fake, mock) {
  if (!/^\/var\/tmp\/parallel-transfer-[a-zA-Z0-9]+\/release$/.test(dir) || fake !== join(dir, 'fake-chat'))
    throw new Error('invalid trial directory');
  const folder = mock ? mock.folder : '/run/systemd/system';
  const system = mock ? mock.system : systemctl;
  if (mock) mkdirSync(folder);
  const prefix = 'policy-trial-' + randomUUID();
  const names = new Map([
    ['agent-autopilot.service', prefix + '-daemon.service'],
    ['agent-autopilot-web.service', prefix + '-web.service'],
  ]);
  const paths = [];
  const definition = `[Service]
Type=exec
ExecStart=/bin/false
WorkingDirectory=${dir}
Environment=HOME=${dir}
Environment=AUTOPILOT_CLAUDE=${fake}
Environment=AUTOPILOT_CODEX=${fake}
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=${join(dir, '..')}
IPAddressDeny=any
IPAddressAllow=localhost
TimeoutStopSec=15
RuntimeMaxSec=180
`;
  const remove = () => {
    for (const path of paths) rmSync(path, { recursive: true, force: true });
  };
  try {
    for (const name of names.values()) {
      const file = join(folder, name);
      writeFileSync(file, definition, { flag: 'wx', mode: 0o600 });
      paths.push(file);
      mkdirSync(file + '.d', { mode: 0o700 });
      paths.push(file + '.d');
    }
  } catch (error) { remove(); throw error; }

  const control = (action, logical, ...args) => {
    if (action === 'daemon-reload' && !logical) {
      // Install the adapter's actual drop-ins under the disposable names only.
      const drop = '90-parallel-policy.conf';
      for (const [source, target] of names)
        copyFileSync(join(dir, 'units', source + '.d', drop), join(folder, target + '.d', drop));
      return system('daemon-reload');
    }
    const name = names.get(logical);
    if (!name || !['show', 'start', 'stop'].includes(action)) throw new Error('unknown trial unit or action');
    return system(action, name, ...args);
  };
  async function cleanup() {
    const errors = [];
    for (const name of [...names.values()].reverse()) {
      try {
        await system('stop', name);
        if (Number(await system('show', name, '-pMainPID', '--value')) !== 0) throw new Error('trial still running');
      } catch (error) { errors.push(error); }
    }
    remove();
    await system('daemon-reload');
    if (errors.length) throw new AggregateError(errors, 'temporary unit cleanup failed');
  }
  return { control, cleanup, names: [...names.values()], paths };
}
