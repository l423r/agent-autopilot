import { spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_VOICE = 12 << 20;
const rate = 16000;
const maxPCM = 120 * rate * 2;
const unavailable = 'Распознавание речи недоступно';
const unsupported = 'Неверный формат записи';
const tooLong = 'Запись длиннее двух минут';
const failure = (status, message) => Object.assign(new Error(message), { status });
export const cancelled = () => failure(409, 'Распознавание отменено');

export function voiceFormat(mime = '') {
  switch (mime.split(';')[0].trim().toLowerCase()) {
    case 'audio/webm': return 'matroska';
    case 'audio/ogg': return 'ogg';
    case 'audio/mp4': return 'mov';
    case 'audio/wav': return 'wav';
    default: throw failure(415, unsupported);
  }
}

// No intermediate files, shell, inherited service credentials or stderr logs.
// Wait for close even after SIGKILL before the queue may start another child.
function run(args, input, { signal, timeout, decode = false }) {
  if (signal?.aborted) throw cancelled();
  return new Promise((resolve, reject) => {
    const child = spawn('setpriv', [
      '--pdeathsig', 'KILL', '--no-new-privs', 'nice', '-n', '15',
      'prlimit', '--core=0', '--as=1073741824', '--cpu=' + (decode ? 10 : 120), '--', ...args,
    ], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' },
    });
    let error, bytes = 0;
    const chunks = [];
    function stop(reason) {
      error ??= reason;
      child.kill('SIGKILL');
    }
    const abort = () => stop(cancelled());
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop(failure(504, 'Превышено время распознавания')), timeout);
    child.on('error', () => { error ??= failure(503, unavailable); });
    child.stdin.on('error', () => {}); // EPIPE on rejection or cancellation
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > (decode ? maxPCM : 65536)) stop(decode ? failure(413, tooLong) : failure(503, unavailable));
      else chunks.push(chunk);
    });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else if (decode && code !== null && code !== 127 && (code !== 0 || !bytes)) reject(failure(415, unsupported));
      else if (code !== 0) reject(failure(503, unavailable));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(input);
  });
}

// whisper-cli expects a seekable WAV header, even on stdin.
function wav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // linear PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length + 36, 4);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function transcribe(audio, mime, { dir = '/opt/agent-autopilot-voice', signal, timeout = 150000 } = {}) {
  if (audio.length > MAX_VOICE) throw failure(413, 'Запись больше 12 МиБ');
  const format = voiceFormat(mime);
  // Force the container. Never auto-detect a playlist or follow external data references.
  const pcm = await run(['ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-threads', '1',
    '-filter_threads', '1', '-protocol_whitelist', 'pipe', '-f', format,
    '-codec_whitelist', 'opus,vorbis,aac,pcm_s16le,pcm_f32le', '-i', 'pipe:0',
    '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1'],
  audio, { signal, timeout: 15000, decode: true });
  // Suppress hallucinations on silence, including codec rounding noise.
  if (!new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2).some(sample => Math.abs(sample) > 32)) return '';
  const cli = join(dir, 'whisper-cli');
  const model = join(dir, 'model.bin');
  try {
    if (realpathSync(dir) !== dir || ![cli, model].every(file => {
      const stat = lstatSync(file);
      return stat.isFile() && stat.nlink === 1 && stat.size > 0;
    })) throw new Error();
  } catch { throw failure(503, unavailable); }
  // With -f - the CLI suppresses segment callbacks unless -of differs from -.
  // No output format flags: only the callback writes to stdout.
  const output = await run([cli, '-m', model, '-l', 'ru', '-t', '1', '-ng', '-nt', '-np', '-of', 'unused',
    '-bs', '1', '-bo', '1', '-nf', '-f', '-'], wav(pcm), { signal, timeout });
  return output.toString().trim();
}
