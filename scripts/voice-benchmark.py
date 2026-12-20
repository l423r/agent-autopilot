"""Linux. From repo root: python3 scripts/voice-benchmark.py irina.onnx /path/tiny /path/base
Requires piper-tts, ffmpeg and one installation directory per model. Only metrics go to stdout.
"""
import io
import os
import random
import re
import subprocess
import sys
import threading
import time
import wave
import zlib
from array import array
from pathlib import Path

phrases = [
    'Проверь пожалуйста фотографии машины перед отправкой. В пятницу мы будем работать дома. Не забудь поставить дату и номер заявки. Сохрани изменения в новом чате.',
    'Вчера я открыл отчёт на телефоне. Теперь мне нужно исправить название проекта. Сначала покажи список документов и дождись моего ответа. Не удаляй старые файлы.',
    'Мы договорились встретиться в субботу утром у входа в магазин. Если будет дождь, позвони мне заранее. Я возьму с собой ключи от склада.',
    'На первой странице у нас две кнопки. Сделай буквы немного крупнее и проверь как это выглядит на маленьком экране. Можно ли вернуть старую версию?',
]


def synthesize(text):
    speech = subprocess.check_output([sys.executable, '-m', 'piper', '-m', sys.argv[1],
                                      '--noise-scale', '0.3', '--noise-w-scale', '0.3', '-f', '-'],
                                     input=text.encode())
    pcm = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-ar', '16000',
                                   '-ac', '1', '-f', 's16le', 'pipe:1'], input=speech)
    assert len(pcm) <= 480000, 'phrase longer than 15 s'
    return pcm.ljust(480000, b'\0')


def wav(pcm):
    data = io.BytesIO()
    with wave.open(data, 'wb') as out:
        out.setparams((1, 2, 16000, 0, 'NONE', ''))
        out.writeframes(pcm)
    return data.getvalue()


def words(text):
    return re.findall(r'\w+', text.lower().replace('ё', 'е'))


def errors(ref, hyp):
    row = list(range(len(hyp) + 1))
    for i, a in enumerate(ref):
        prev, row = row, [i + 1]
        for j, b in enumerate(hyp):
            row.append(min(prev[j] + (a != b), row[-1] + 1, prev[j + 1] + 1))
    return row[-1]


node = """
import { readFileSync } from 'node:fs';
import { transcribe } from './web/voice.mjs';
process.stdout.write(await transcribe(readFileSync(0), 'audio/wav', { dir: process.argv[1] }));
"""


def measure(path, audio):
    # wait4 includes terminated descendants. Keep the synthetic worker outside the measured process.
    with os.fdopen(os.memfd_create('sample'), 'w+b') as data, os.fdopen(os.memfd_create('result'), 'w+b') as out:
        data.write(audio)
        data.seek(0)
        start = time.monotonic()
        child = subprocess.Popen(['node', '--input-type=module', '-e', node, str(path.resolve())],
                                 stdin=data, stdout=out)
        _, status, usage = os.wait4(child.pid, 0)
        child.returncode = os.waitstatus_to_exitcode(status)
        elapsed = time.monotonic() - start
        assert child.returncode == 0
        out.seek(0)
        return words(out.read().decode()), elapsed, usage


# Repeated local compression models a CPU-bound background task.
jobs = 0


def worker():
    global jobs
    payload = random.Random(12).randbytes(65536)
    while True:
        zlib.compress(payload)
        jobs += 1


chunks = [synthesize(p) for p in phrases]
clean = chunks[0]
samples = array('h', clean)
rng = random.Random(19)
quiet = array('h', (int(x * 0.04) for x in samples)).tobytes()
noise = array('h', (max(-32768, min(32767, x + rng.randint(-900, 900))) for x in samples)).tobytes()
cases = [('silence', bytes(len(clean)), ''), ('quiet', quiet, phrases[0]), ('noise', noise, phrases[0]),
         ('clean', clean, phrases[0]), ('clean', b''.join(chunks), ' '.join(phrases)),
         ('clean', b''.join(chunks * 2), ' '.join(phrases * 2))]
threading.Thread(target=worker, daemon=True).start()
start = time.monotonic()
time.sleep(5)
baseline = jobs / (time.monotonic() - start)
print(f'baseline jobs/s {baseline:.1f}')
print('model case seconds errors/words WER latency_s peak_MiB cpu_s cpu_% jobs/s')
for arg in sys.argv[2:]:
    path = Path(arg)
    for name, pcm, text in cases:
        data = wav(pcm)
        before = jobs
        hyp, elapsed, usage = measure(path, data)
        throughput = (jobs - before) / elapsed
        cpu = usage.ru_utime + usage.ru_stime
        ref = words(text)
        count = errors(ref, hyp)
        wer = f'{100 * count / len(ref):.1f}%' if ref else '-'
        print(path.name, name, len(pcm) // 32000, f'{count}/{len(ref)}', wer, f'{elapsed:.2f}',
              f'{usage.ru_maxrss / 1024:.1f}', f'{cpu:.2f}', f'{100 * cpu / elapsed:.1f}', f'{throughput:.1f}', flush=True)
        assert (not ref and not hyp) or (ref and set(hyp) & set(ref))
