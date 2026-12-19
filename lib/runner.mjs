// Runs one autopilot iteration: a fresh `claude -p` or `codex exec` on one task, with a timeout and a log file.
import { decisionInstructions, decisionQuestion, soloInstructions } from './step-progress.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { closeSync, createWriteStream, mkdirSync, openSync, readSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pidRecord, livePid } from './pidfile.mjs';
import { codexModelFor, claudeModelFor } from './models.mjs';
import { runTmpDir, RUN_TMP_BASE } from './tmpclean.mjs';
import { lastCodexLimitEvent } from './codex-limits.mjs';

const OUTPUT_TAIL_BYTES = 64 * 1024;
const STEP_REPORT_BYTES = 64 * 1024;
const STEP_REPORT_POLL_MS = 250;
const KILL_GRACE_MS = 10_000;

export function buildPrompt(template, task, cfg) {
  const values = { taskId: task.id, taskTitle: task.title, planPath: cfg.planPath, progressPath: cfg.progressPath };
  return template.replace(/\{\{(\w+)\}\}/g, (m, key) => values[key] ?? m);
}

// executor 'codex' runs `codex exec --json` with the mark's model from cfg.codexModels. Each process gets
// only its own account variable: codex no CLAUDE_CONFIG_DIR, claude no CODEX_HOME, even if the daemon has one.
export function runIteration({ task, cfg, stateDir, logDir, executor = 'claude', claudeBin = 'claude', codexBin = 'codex', timeoutMs, env = {}, prompt = '', model = null, onOutput = () => {}, onStepReport, allowDecision = false, allowSolo = false }) {
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const log = createWriteStream(join(logDir, `iter-${stamp}-${task.id.replace(/\s+/g, '')}.log`));
  const pidFile = join(stateDir, 'child.pid');

  const codex = executor === 'codex';
  if (allowDecision) prompt += decisionInstructions;
  if (allowSolo) prompt += soloInstructions;
  const args = codex ? codexArgs(cfg, prompt, codexModelFor(model, cfg)) : [
    '-p', prompt,
    '--permission-mode', 'dontAsk',
    '--settings', join(cfg.autopilotDir, 'claude-settings.json'),
    '--output-format', 'json',
    ...(model ? ['--model', claudeModelFor(model)] : []),
  ];
  const tmpDir = runTmpDir(cfg.tmpBase ?? RUN_TMP_BASE, stamp, task.id);
  const reportPath = onStepReport || allowDecision || allowSolo ? resolve(tmpDir, 'steps.jsonl') : undefined;
  let reportFd;
  if (reportPath) {
    try { reportFd = openSync(reportPath, 'wx+', 0o600); }
    catch { log.write('Не удалось открыть файл промежуточных отчётов.\n'); }
  }
  const closeReport = () => {
    if (reportFd === undefined) return;
    try { closeSync(reportFd); }
    catch { log.write('Не удалось закрыть файл промежуточных отчётов.\n'); }
    reportFd = undefined;
  };
  let child;
  try {
    child = spawn(codex ? codexBin : claudeBin, args, {
      cwd: cfg.projectDir,
      env: { ...process.env, ...env, [codex ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: undefined,
        TMPDIR: tmpDir, AUTOPILOT_STEP_REPORT: reportFd === undefined ? undefined : reportPath },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // own process group, so a timeout kills everything claude started
    });
  } catch (err) {
    closeReport();
    rmSync(tmpDir, { recursive: true, force: true });
    log.end();
    throw err;
  }
  let pidWritten = false;
  let setupError = null;
  // Claude's normal JSON result is buffered until exit. A private append-only
  // side channel delivers the same live events for both executors.
  let question;
  let needsSolo = false;
  const readReports = reportFd === undefined ? null : stepReportReader(reportFd, event => {
    if (allowDecision && event?.type === 'needs-decision') question ??= decisionQuestion(event);
    else if (allowSolo && event?.type === 'needs-solo' && Object.keys(event).length === 1) needsSolo = true;
    else onStepReport?.(event);
  });
  const collectReports = (drain = false) => {
    if (reportFd === undefined || setupError) return;
    try {
      let bytesRead;
      do { bytesRead = readReports(); } while (drain && bytesRead === STEP_REPORT_BYTES);
    } catch {
      clearInterval(reportTimer);
      closeReport();
      log.write('Промежуточные отчёты недоступны до конца попытки.\n');
    }
  };
  const reportTimer = readReports && setInterval(collectReports, STEP_REPORT_POLL_MS);

  let output = '';
  const collect = chunk => {
    log.write(chunk);
    output = (output + chunk.toString()).slice(-OUTPUT_TAIL_BYTES);
    onOutput();
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  // Keep the last genuine stdout snapshot independently of the bounded output
  // tail. stderr and application item payloads are not telemetry sources.
  let codexLimitEvent = null;
  if (codex) createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    if (!line.includes('"rate_limits"')) return;
    try { codexLimitEvent = lastCodexLimitEvent([JSON.parse(line)]) ?? codexLimitEvent; } catch { /* partial/non-JSON line */ }
  });

  let timedOut = false;
  let killTimer;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(child.pid, 'SIGTERM');
    killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS);
    killTimer.unref();
  }, timeoutMs);

  return new Promise((resolve, reject) => {
    const finish = exitCode => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearInterval(reportTimer);
      // A leader may handle SIGTERM and exit successfully while descendants survive.
      // Stop the remaining group before deleting TMPDIR or allowing once to exit.
      if (child.pid) killGroup(child.pid, 'SIGKILL');
      try {
        if (readReports) {
          collectReports(true);
          closeReport();
        }
        rmSync(tmpDir, { recursive: true, force: true });
        if (pidWritten) rmSync(pidFile, { force: true });
        log.end(() => setupError ? reject(setupError) : resolve({ exitCode, output, timedOut, ...(question && { question }), ...(needsSolo && { needsSolo }), ...(codex && { codexLimitEvent }) }));
      } catch (err) {
        log.end(() => reject(err));
      }
    };
    child.on('error', err => {
      collect(Buffer.from(`spawn error: ${err.message}\n`));
    });
    child.on('close', code => finish(timedOut ? null : code));
    try {
      if (child.pid) {
        writeFileSync(pidFile, pidRecord(child.pid));
        pidWritten = true;
      }
    } catch (err) {
      setupError = err;
      killGroup(child.pid, 'SIGKILL');
      // Wait for close before removing TMPDIR, just as for a timeout.
    }
  });
}

function stepReportReader(fd, onReport) {
  const bytes = Buffer.alloc(STEP_REPORT_BYTES);
  const record = Buffer.alloc(STEP_REPORT_BYTES);
  let length = 0;
  let oversized = false;
  return () => {
    const count = readSync(fd, bytes, 0, bytes.length, null);
    let start = 0;
    for (let i = 0; i <= count; i++) {
      if (i !== count && bytes[i] !== 10) continue;
      const size = i - start;
      if (length + size > record.length) oversized = true;
      if (!oversized) length += bytes.copy(record, length, start, i);
      if (i === count) break; // Carry a partial record across reads.
      if (!oversized) {
        let event;
        try { event = JSON.parse(record.toString('utf8', 0, length)); } catch { /* malformed line */ }
        if (event !== undefined) onReport(event);
      }
      length = 0;
      oversized = false;
      start = i + 1;
    }
    return count;
  };
}

function codexArgs(cfg, prompt, m) {
  return [
    'exec', '--json',
    '-C', cfg.projectDir,
    '--dangerously-bypass-approvals-and-sandbox',
    ...(m ? ['-m', m.model] : []),
    ...(m?.effort ? ['-c', `model_reasoning_effort="${m.effort}"`] : []),
    '--', prompt, // after `--`, so a prompt starting with «-» is not read as a flag
  ];
}

// A daemon restarted mid-iteration may leave its claude child running; kill it before starting anew.
export async function killOrphan(stateDir) {
  const pidFile = join(stateDir, 'child.pid');
  const pid = livePid(pidFile);
  if (pid) {
    killGroup(pid, 'SIGTERM');
    const deadline = Date.now() + KILL_GRACE_MS;
    while (isAlive(pid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
    if (isAlive(pid)) killGroup(pid, 'SIGKILL');
  }
  rmSync(pidFile, { force: true });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}
