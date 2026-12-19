# Обновление сверки Git на сервере

Выпуск однократный. Ключ квитанции совпадает с полным хешем коммита. Рабочий пакет основан на current из квитанции 1a5faa4d-cd60-4f90-a966-3baa928916f5. Исходные SHA-256 перечислены в [манифесте](plans/2026-12-19-parallel-policy-recovery.sha256.json). Из коммита берутся только lib/worker-git.mjs, lib/queue.mjs и lib/dispatcher.mjs. Пульт остаётся на прежнем пакете, активный чат не прерывается.

## Подготовка

Выполнять из внешней сессии оператора. При существующем каталоге выпуска пропустить prepare и проверить имеющуюся квитанцию. Не перезаписывать пакет и резервную копию.

```bash
cd /root/agent-autopilot
V=3346f114a0a552d11257b45f432a90715c6ce5e3
R=/var/lib/agent-autopilot-git-reconcile/$V
node scripts/git-reconcile-release.mjs prepare "$V"
git diff --check
TMPDIR=/var/tmp TZ=UTC npm test
F=$(mktemp -d /var/tmp/gitfix-fixture-XXXXXX)
mkdir "$F/test"
cp test/parallel-runner.test.mjs "$F/test/"
ln -s "$R/package/lib" "$F/lib"
ln -s "$R/package/autopilot.mjs" "$F/autopilot.mjs"
systemd-run --unit=agent-git-rehearse-$(date +%s) --wait --collect --pipe -p WorkingDirectory=/root/agent-autopilot -E TMPDIR=/var/tmp -E TZ=UTC /usr/bin/node --test --test-name-pattern='owner|dirty|partial' "$F/test/parallel-runner.test.mjs"
```

Дождаться успешной полной проверки и репетиции с локальным origin. Проверить manifest.json и отсутствие изменений скрипта выпуска относительно V. Поставить на общую паузу в пульте, дождаться завершения всех запусков и подтверждения требуемой отправки последнего запуска каждого из двух планов. При активной отправке, блокировке либо неясном результате остановиться для сверки. Планировщик выполняет передачу вне запуска исполнителя.

## Выпуск и проверка

```bash
node autopilot.mjs workers
node autopilot.mjs status
systemctl show agent-autopilot agent-autopilot-web -p MainPID -p ExecStart
systemd-run --unit=agent-git-release-${V:0:10} --wait --collect --pipe -p WorkingDirectory=/root/agent-autopilot /usr/bin/node scripts/git-reconcile-release.mjs apply "$V"
cat "$R/receipt.json"
systemctl is-active agent-autopilot agent-autopilot-web
systemctl show agent-autopilot agent-autopilot-web -p MainPID -p ExecStart
cat state-web/daemon.lock
node autopilot.mjs workers
node autopilot.mjs status
TMPDIR=/var/tmp TZ=UTC node --test --test-name-pattern='owner|dirty|partial' "$F/test/parallel-runner.test.mjs"
```

Скрипт сверяет оба пакета и сохраняет состояние в before.json до включения 95-git-reconcile.conf. Сопоставить confirmed, loaded, PID и lock, неизменный PID пульта, SHA-256 файлов и хеш компактного JSON манифеста. Сравнить очередь, планы, решения и запуски с before.json. Возобновить после приёмки. Не подменять живое состояние копией.

## Откат

При ошибке перезапуска скрипт пытается вернуть исходную службу. Проверить статус rolled-back и фактическую команду процесса. При отсутствии квитанции проверить журнал внешнего unit, drop-in и оба PID. Не повторять apply. Для ручного отката подтверждённой версии при общей паузе, отсутствии активных запусков и блокировок выполнить один раз

```bash
node scripts/git-reconcile-release.mjs rollback "$V"
cat "$R/rollback.json"
```

Повторить серверные проверки, сверяя исходный путь и исходные SHA-256. При расхождении сохранить паузу до разбора. Пакеты и квитанции оставить для диагностики.
