// The dispatcher owns the registry and the listener. Neither the browser nor
// the graphical uid can choose an endpoint or write a registry entry.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { desktopControl } from './desktop-control.mjs';
import { processIdentity } from './pidfile.mjs';
import { planIdFor } from './plan-id.mjs';
import { writeJsonAtomic } from './state-files.mjs';
import { loadWorkerState } from './worker-state.mjs';
import { isolatedTree } from './worker-budget.mjs';
import { isolationProof } from './recovery-resume.mjs';

export function graphicalTask(cfg, run, control = false) {
  return cfg.desktop?.enabled === true && run && cfg.desktop.tasks?.some(t =>
    t.projectDir === run.projectDir && t.planPath === run.planPath && t.taskId === run.taskId
    && (!control || t.control === true));
}

function current(cfg, state, run) {
  const p = state.plans[run.planId];
  return run.finishedAt === null && !run.pushProcess && run.pushStatus === 'pending'
    && p.status === 'running' && p.currentTask === run.taskId
    && ['projectDir', 'planPath', 'progressPath'].every(k => p[k] === run[k])
    && (cfg.projects ?? [cfg]).some(project => project.projectDir === p.projectDir)
    && realpathSync(p.projectDir) === p.projectDir && planIdFor(run) === run.planId;
}

const registry = cfg => join(cfg.stateDir, 'desktop');
const manifest = run => run.runId + '.json';
const socketPath = (cfg, generation) => join(registry(cfg), generation + '.sock');

function live(owner, uid) {
  if (!owner || owner.pid !== owner.pgid || owner.pid <= 1) return false;
  const status = readFileSync('/proc/' + owner.pid + '/status', 'utf8');
  const actual = processIdentity(owner.pid);
  return actual?.pgid === owner.pid && actual.bootId === owner.bootId && actual.startTime === owner.startTime
    && !/^State:\s+[ZX]/m.test(status) && /^NoNewPrivs:\s+1$/m.test(status)
    && /^Groups:\s*$/m.test(status) && /^Uid:\s+(.+)$/m.exec(status)?.[1].split(/\s+/).every(id => Number(id) === uid);
}

function privateDirectory(dir) {
  const stat = lstatSync(dir);
  return stat.isDirectory() && stat.uid === 0 && !(stat.mode & 0o077);
}

// Resolve from validated state on every use. The socket name is derived only
// from a server-generated generation, never a request parameter or host:port.
export function desktopOf(cfg, state, run) {
  try {
    if (!graphicalTask(cfg, run) || !current(cfg, state, run) || !privateDirectory(registry(cfg))) return null;
    const d = JSON.parse(readFileSync(join(registry(cfg), manifest(run)), 'utf8'));
    if (!['projectDir', 'planId', 'runId', 'taskId'].every(k => d[k] === run[k])
      || !Number.isSafeInteger(d.uid) || d.uid < 1000000
      || ![d.id, d.generation].every(s => typeof s === 'string' && /^[a-f0-9-]{36}$/.test(s))
      || !live(run.process, d.uid) || !['pid', 'pgid', 'bootId', 'startTime'].every(k => d.process[k] === run.process[k])
      || d.services.length !== 3 || !d.services.every(p => live(p, d.uid))) return null;
    const socket = socketPath(cfg, d.generation);
    const stat = lstatSync(socket);
    if (!stat.isSocket() || stat.uid !== 0 || stat.ino !== d.inode) return null;
    const control = join(registry(cfg), d.generation + '.ctl');
    const endpoint = graphicalTask(cfg, run, true) ? lstatSync(control, { throwIfNoEntry: false }) : null;
    return { id: d.id, generation: d.generation, socket, startedAt: d.startedAt, uid: d.uid, testProgressDir: '/var/tmp/ap-screen-' + d.uid + '/tmp',
      control: endpoint?.isSocket() && endpoint.uid === 0 && endpoint.ino === d.controlInode ? control : null };
  } catch { return null; }
}

// The private mount namespace gives this temporary uid a passwd entry and
// isolates X11's filesystem sockets. Separate network namespaces also isolate
// abstract sockets and prevent access to the panel's unauthenticated loopback.
const isolate = `
  mount --bind "$1/passwd" /etc/passwd
  mount --bind "$1/group" /etc/group
  mount --bind "$1/tmp" /tmp
  uid=$2
  shift 2
  exec setpriv --reuid="$uid" --regid="$uid" --clear-groups --no-new-privs --pdeathsig=KILL "$@"
`;

function unusedUid() {
  const uid = randomInt(1000000, 2000000000);
  for (const db of ['passwd', 'group']) {
    if (spawnSync('/usr/bin/getent', [db, String(uid)]).status !== 2) throw new Error('Desktop identity unavailable');
  }
  return uid;
}

export async function prepareDesktop(cfg, run, signal) {
  const state = loadWorkerState(cfg.stateDir);
  const assigned = state?.runs[run.runId];
  if (!assigned || assigned.process || !current(cfg, state, assigned) || !graphicalTask(cfg, assigned)
    || ['planId', 'projectDir', 'taskId', 'planPath'].some(k => run[k] !== assigned[k])
    || process.getuid() !== 0) throw new Error('Invalid desktop assignment');
  if (assigned.reports.checkout || run.reports.checkout) {
    const { checkout, isolation } = assigned.reports;
    if (!isolation || cfg.projectDir !== checkout || run.reports.checkout !== checkout
      || isolation !== isolationProof(assigned) || isolation !== isolationProof(run)
      || !isolatedTree(checkout, cfg, assigned.locks)) throw new Error('Invalid desktop assignment');
  } else if (cfg.projectDir !== run.projectDir) throw new Error('Invalid desktop assignment');
  const uid = unusedUid();
  const generation = randomUUID();
  const dir = registry(cfg);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!privateDirectory(dir)) throw new Error('Insecure desktop registry');
  const socket = socketPath(cfg, generation);
  if (Buffer.byteLength(socket) > 107) throw new Error('Desktop socket path too long');
  // Atomic reservation across daemon instances. An orphaned tree prevents reuse.
  const base = '/var/tmp/ap-screen-' + uid;
  mkdirSync(base, { mode: 0o700 });
  const home = join(base, 'home');
  const auth = join(base, 'authority');
  const runtime = join(base, 'run');
  const display = ':' + randomInt(100, 30000);
  const reservation = join(dir, 'display' + display);
  const env = {
    PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, USER: 'screen', LOGNAME: 'screen',
    TMPDIR: join(base, 'tmp'), XDG_RUNTIME_DIR: runtime, XAUTHORITY: auth, DISPLAY: display,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + join(runtime, 'bus'), CHROME_USER_DATA_DIR: join(home, 'chromium'),
  };
  const prefix = ['--mount', '--propagation', 'private', '--net', '--ipc', '/bin/sh', '-ec', isolate, 'screen', base, String(uid)];
  const command = (bin, args) => ['/usr/bin/unshare', [...prefix, bin, ...args]];
  const children = new Set();
  const services = [];
  const controlPath = join(dir, generation + '.ctl');
  let server, control, published, monitor, reserved, closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(monitor);
    signal?.removeEventListener('abort', close);
    control?.close();
    server?.close();
    if (published) rmSync(join(dir, manifest(run)), { force: true });
    for (const child of children) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already stopped */ }
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    if (reserved) rmSync(reservation, { recursive: true, force: true });
  }
  function start(bin, args, stdio = 'ignore') {
    const child = spawn(...command(bin, args), { env, cwd: home, detached: true, stdio });
    children.add(child);
    child.once('error', () => children.delete(child));
    child.once('exit', () => children.delete(child));
    return child;
  }
  async function ready(predicate) {
    for (let i = 0; i < 100; i++) {
      if (signal?.aborted || services.some(c => !children.has(c))) break;
      if (predicate()) return;
      await sleep(30);
    }
    throw new Error('Desktop service unavailable');
  }
  function probe(bin, args) {
    return spawnSync(...command(bin, args), { env, cwd: home, stdio: 'ignore', timeout: 1000 }).status === 0;
  }
  try {
    mkdirSync(reservation, { mode: 0o700 });
    reserved = true;
    for (const path of [home, runtime, env.TMPDIR, env.CHROME_USER_DATA_DIR]) {
      mkdirSync(path, { mode: 0o700 });
      chownSync(path, uid, uid);
    }
    writeFileSync(join(base, 'passwd'), `root:x:0:0::/root:/bin/false\nscreen:x:${uid}:${uid}::${home}:/bin/sh\n`);
    writeFileSync(join(base, 'group'), `root:x:0:\nscreen:x:${uid}:\n`);
    writeFileSync(auth, '', { mode: 0o600 });
    execFileSync('/usr/bin/xauth', ['-f', auth], { input: `add ${display} . ${randomBytes(16).toString('hex')}\n`, stdio: ['pipe', 'ignore', 'ignore'] });
    chownSync(auth, uid, uid);
    chmodSync(base, 0o711);
    services.push(start('Xvfb', [display, '-screen', '0', '1280x720x24', '-nolisten', 'tcp', '-auth', auth, '-noreset', '-extension', 'MIT-SHM']));
    services.push(start('dbus-daemon', ['--session', '--nofork', '--address=' + env.DBUS_SESSION_BUS_ADDRESS]));
    await ready(() => probe('xdpyinfo', []) && lstatSync(join(runtime, 'bus'), { throwIfNoEntry: false })?.isSocket());
    services.push(start(cfg.desktop.windowManager === 'openbox' ? 'openbox' : 'xfwm4', ['--replace']));
    await ready(() => probe('sh', ['-c', 'xprop -root _NET_SUPPORTING_WM_CHECK | grep -q "window id"']));

    if (!probe('x11vnc', ['-norc', '-version'])) throw new Error('Desktop transport unavailable');
    server = createServer(client => {
      client.on('error', () => client.destroy());
      if (!published || closed || children.size >= 11) return client.destroy();
      // inetd uses just the accepted Unix connection, with no TCP listener.
      try {
        start('x11vnc', ['-inetd', '-q', '-norc', '-noremote', '-nocmds', '-nosel', '-viewonly',
          '-noshm', '-nopw', '-once', '-desktop', 'Desktop'], [client, client, 'ignore']);
      } catch { /* the peer disconnected or the transport could not start */ }
      finally { client.destroy(); }
    });
    await new Promise((ok, fail) => {
      server.once('error', fail);
      server.listen(socket, ok);
    });
    // Keep Cyrillic keysyms mapped on this Xvfb while a slow application
    // drains its event queue. A temporary per-key mapping can vanish too soon.
    const cooperative = graphicalTask(cfg, run, true) && probe('xdotool', ['version'])
      && probe('setxkbmap', ['-layout', 'us,ru']);
    if (cooperative) control = await desktopControl({
      path: controlPath, generation, pauseTimeoutMs: cfg.desktop.pauseTimeoutMs,
      current() {
        try {
          const s = loadWorkerState(cfg.stateDir);
          if (!closed && published && desktopOf(cfg, s, s.runs[run.runId])?.generation === generation)
            return { blocked: s.paused || s.pauseAfterTask || s.plans[run.planId].paused };
        } catch { /* fail closed */ }
      },
      inject({ args, text }) {
        if (closed) return Promise.resolve(false);
        return new Promise(resolve => {
          const child = start('xdotool', args, ['pipe', 'ignore', 'ignore']);
          const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
          child.stdin.on('error', () => {});
          child.stdin.end(text);
          child.once('close', code => {
            clearTimeout(timer);
            resolve(code === 0);
          });
        }).catch(() => false);
      },
    });
    signal?.addEventListener('abort', close, { once: true });
    if (signal?.aborted) throw new Error('Desktop cancelled');
    function publish(pid, stream) {
      const currentState = loadWorkerState(cfg.stateDir);
      const worker = currentState.runs[run.runId];
      if (closed || !current(cfg, currentState, worker) || worker.process?.pid !== pid) throw new Error('Unregistered desktop worker');
      control?.bind(pid, stream);
      const record = {
        projectDir: run.projectDir, planId: run.planId, runId: run.runId, taskId: run.taskId, generation,
        id: randomUUID(), uid, process: worker.process, services: services.map(c => processIdentity(c.pid)),
        inode: lstatSync(socket).ino, startedAt: new Date().toISOString(),
        ...(control && { controlInode: lstatSync(controlPath).ino }),
      };
      writeJsonAtomic(dir, manifest(run), record);
      published = true;
      monitor = setInterval(() => {
        try {
          const s = loadWorkerState(cfg.stateDir);
          if (desktopOf(cfg, s, s.runs[run.runId])?.generation === generation) return;
        } catch { /* lost state */ }
        close();
      }, 500);
    }
    return { command, env, publish, close, uid, cooperative };
  } catch (error) {
    close();
    throw error;
  }
}
