"""Run one local test group. Keep partial TAP on disk and guard descendant RSS on Linux."""
import hashlib
import os
from pathlib import Path
import platform
import shlex
import signal
import subprocess
import sys
import time

MiB = 1024 ** 2

def available():
    for line in Path('/proc/meminfo').read_text().splitlines():
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) * 1024
    raise RuntimeError('No memory sample')

def descendants(pid, seen):
    root = Path('/proc') / str(pid)
    if pid in seen:
        return
    try:
        seen[pid] = int((root / 'statm').read_text().split()[1]) * os.sysconf('SC_PAGE_SIZE')
        for thread in (root / 'task').iterdir():
            for child in (thread / 'children').read_text().split():
                descendants(int(child), seen)
    except ProcessLookupError:
        pass
    except FileNotFoundError:
        pass

def output(*args):
    return subprocess.check_output(args, text=True).strip()

key, *tests = sys.argv[1:]
log = Path(__file__).with_name(key + '.log')
parallelism = min(2, max(1, int(os.environ.get('TEST_FILES', '1'))))
command = ['node', '--test', f'--test-concurrency={parallelism}', '--test-reporter=tap', '--test-reporter-destination=stdout',
           '--test-reporter=' + os.environ['AUTOPILOT_TEST_PROGRESS_REPORTER'],
           '--test-reporter-destination=' + os.environ['TMPDIR'] + '/' + key + '.spec', *tests]
reserve = 2048 * MiB
limit = min(3584 * MiB, available() - reserve)
if limit < 1024 * MiB:
    sys.exit('Insufficient memory')
with log.open('x', encoding='utf8') as stream:
    def record(*args):
        print(*args, file=stream, flush=True)
    record(time.strftime('%FT%TZ', time.gmtime()), output('git', 'rev-parse', 'HEAD'), output('node', '-v'),
           platform.system(), platform.machine(), 'TZ=UTC AUTOPILOT_TEST_KIND=targeted')
    record(shlex.join(command).replace(os.environ['TMPDIR'], '$TMPDIR'))
    record('limit_bytes', limit, 'reserve_bytes', reserve)
    files = set(output('git', 'diff', '--name-only', 'HEAD', '--', 'lib', 'web', 'scripts', 'test').splitlines())
    files.update(output('git', 'ls-files', '--others', '--exclude-standard', '--', 'lib', 'web', 'scripts', 'test').splitlines())
    for name in sorted(files | {str(Path(__file__).relative_to(Path.cwd()))}):
        record(hashlib.sha256(Path(name).read_bytes()).hexdigest(), name)
    proc = subprocess.Popen(command, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
    peak = 0
    stopped = False
    while proc.poll() is None:
        tree = {}
        descendants(proc.pid, tree)
        rss = sum(tree.values())
        if rss > peak:
            peak = rss
            with log.with_suffix('.rss.log').open('a') as samples:
                print(time.strftime('%FT%TZ', time.gmtime()), peak, file=samples)
        if peak >= limit or available() < reserve:
            stopped = True
            for pid in reversed(tree):
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            proc.wait()
            break
        time.sleep(0.1)
    code = 125 if stopped else proc.returncode
    record('peak_rss_bytes', peak, 'memory_stop', stopped, 'exit', code)
data = log.read_text()
if any(line.rstrip() != line for line in data.splitlines()):
    import json
    log.write_text(''.join((json.dumps(s, ensure_ascii=False) if s.rstrip() != s else s) + '\n' for s in data.splitlines()))
print('\n'.join(line for line in data.splitlines() if line.startswith('not ok ')))
print('\n'.join(data.splitlines()[-10:]))
sys.exit(code)
