# Отдельный выпуск Пульта для защиты повтора

[План](../plans/2026-12-29-pult-retry-owner.md) · [оператор](../../scripts/pult-retry-owner-release.mjs) · [испытания](../../test/pult-retry-owner-release.test.mjs)

Разрешение от 29 декабря относится к проверке владельца в agent-autopilot-web.service на одном хосте. Срок и точную версию перепроверяет дежурный. Изменять диспетчер, каталог предшественника, монтирование trio, вход, группы, Caddy, настройки и очередь запрещено. Не повторять pult-speed и внешние действия для проверки. Не закрывать решение Worktree. Живые команды разрешены только на этапе Task 4 отдельному оператору хоста.

## Состав и репетиция

В изолированном дереве с историей Git, Node 22.23.3, зависимостями lock-файла, Caddy и коротким TMPDIR использовать [закрытые входы Worktree](2026-12-29-worktree-release.md#подготовка-проверяемых-файлов). Сохранить исходный каталог задания в WORKTREE_INPUTS перед сменой TMPDIR. PRIVATE — закрытый каталог на стенде. Сборка требует новый путь. Для Task 2 использовать отдельные mount, PID, IPC и сеть только с loopback, временные данные и локальные bare upstream.

```bash
umask 077
export PULT_RETRY_OUTPUT="$PRIVATE/release"
TZ=UTC node scripts/pult-retry-owner-release.mjs prepare --isolated
TZ=UTC node scripts/pult-retry-owner-release.mjs rehearse --isolated
```

Сверить версию, SHA-256 обоих деревьев и модуля с [описью](../evidence/2026-12-29-pult-retry-owner/inventory.log). Здесь next обозначает веб-состав с одной заменой. Пакет диспетчера Worktree имеет отдельный next с 17 заменами. Содержимое previous совпадает. Запускать веб-службу по прежней команде из /var/lib/agent-autopilot-panel-only/next с прежним --import и очисткой сокета в ExecStartPre. Единственный новый drop-in zzzzzzzz-pult-retry-owner.conf задаёт BindReadOnlyPaths для lib/worker-controls.mjs. Он сохраняется при перезапуске службы. Само монтирование trio действует до перезагрузки хоста. При его отсутствии прекратить выпуск. Эта процедура не восстанавливает trio.

Сопоставить веб-PID в systemd и web/server.pid, прежний путь web/server.mjs и видимые файлы через /proc/PID/root, флаг ro и inode источников. На хосте и в процессе диспетчера должен остаться исходный модуль. Условия webReady и previous [оператора Worktree](../../scripts/worktree-release.mjs) остаются применимы после завершения выпуска Пульта. При дальнейшей проверке Worktree заново закрепить новый PID веб-службы и проверить её монтирование в дополнение к webReady. При смене любого проверенного входа повторить затронутые испытания, ревью и полный набор до допуска.

Перед допуском выполнить общую [сверку Cycle Time](2026-12-29-worktree-release.md#сверка-cycle-time). В репозитории допускается точный прежний `autopilot.mjs` либо доказанное сочетание тех же правок уведомлений с `stats --plan-times`. Не менять файлы владельца. Веб-пакет по-прежнему заменяет только `lib/worker-controls.mjs`. Для новой версии оператора нужны новая опись с ws, репетиции, независимое ревью и полный прогон. При расхождении снимка до или после передачи остановиться.

Запрос от 31 декабря из прежнего назначения не повторять. До новой передачи сверить отсутствие прежней заявки и квитанции у оператора, новое активное назначение Task 4 и его разрешение. При неопределённом исходе использовать только status исходного запроса.

## Подготовка на хосте после независимого ревью и полного прогона

Только дежурный root в отдельном сеансе вне служб. Если этот выпуск уже передавали или исход неизвестен, использовать только status с прежним runId. Не создавать каталог повторно. Сверить окно обслуживания без новых записей, отсутствие конкурирующего выпуска, запас места и инодов, текущие PID, InvocationID, состояние входа, владельца, главы main и origin/main, локальные изменения и монтирования обеих служб. Заранее сохранить отдельный защищённый резерв состояния, очереди, решений, истории, чатов, конфигурации, журналов, прежней установки, drop-in и unit-файлов. Проверить чтение и пробное восстановление копии. Не останавливать диспетчер.

PACKAGE указывает на принятый пакет prepare, REPO на репозиторий хоста, HEAD_SHA на подтверждённую ревизию назначения Task 4. Сверить их независимо от исполнителя. Взять утверждённые байты оператора и ws, сохранить структуру каталогов. Архив ниже передаётся по трубе локально. Сверить хеши всех файлов с принятым составом до запуска.

```bash
set -eu
umask 077
D=/var/lib/agent-autopilot-pult-retry-owner
mkdir -m 700 "$D" "$D/operator"
cp -a "$PACKAGE/previous" "$PACKAGE/next" "$PACKAGE/manifest.json" "$D/"
git -C "$REPO" archive "$HEAD_SHA" lib scripts web/system-curator.caddy | tar --no-same-permissions -xf - -C "$D/operator"
mkdir -m 700 "$D/operator/node_modules"
cp -a "$D/next/node_modules/ws" "$D/operator/node_modules/"
cd "$D/operator"
export AUTOPILOT_RELEASE_RUN='<runId активной Task 4 из закрытого состояния диспетчера>'
node scripts/pult-retry-owner-release.mjs identity --live
```

Дежурный сверяет identity с ревью и хостом. В D разместить принадлежащие root обычные файлы 0600 без ссылок. Не передавать их в Git. Подготовить approval.json только по действующему разрешению владельца на эту версию и автоматический возврат в случае ошибки.

| Поля approval.json | Содержание |
| --- | --- |
| runId, head, version, previous, next, config, operator, environment | Строки identity без изменений. Окружение включает хост, runtime, исходные unit-файлы, Caddy и запущенный диспетчер |
| owner, unit, expires | true, agent-autopilot-web.service, срок в миллисекундах Unix |
| checks | Объект со значением true для каждой проверенной позиции ownerEdits, state, restore, mounts, drill, login, pairs, coverage |
| review | fresh и approved равны true, session содержит UUID независимого ревьюера, at означает время одобрения в миллисекундах Unix, log содержит SHA-256 review.log |
| full | command равна `TZ=UTC npm test`, started и ended в миллисекундах Unix строго после ревью, exit равен 0, tests содержит число тестов, log содержит SHA-256 полного full.tap |
| rehearsal, backup | SHA-256 rehearsal.log и backup.log с подтверждением обоих составов и пробного восстановления |

Использовать один исходный TAP со всеми именами, без склейки прогонов. До подтверждения coverage сопоставить список и кратности с ожидаемыми, включая условные проверки. Клиент оператора дополнительно сверяет обязательные имена, счётчики и отсутствие ошибок, пропусков, отмен и TODO. Если ревизия ко времени Task 4 изменилась, отдельно сверить diff, идентичность проверенных байтов и подтверждение ревьюера для передаваемого состава. Не переносить допуск на изменённые входы.

## Приём и сверка

Только в активном задании Task 4 до каких-либо правок создать один закрытый маркер. Он содержит только назначение и SHA.

```bash
(umask 077; set -C; printf '%s %s\n' "$AUTOPILOT_RUN_ID" "$(git rev-parse HEAD)" > "$TMPDIR/release-request")
```

Из D/operator только дежурный выполняет предварительную проверку.

```bash
node scripts/pult-retry-owner-release.mjs preflight --live
```

Только при коде 0, ready и совпадении всех идентификаторов передать **один раз**.

```bash
node scripts/pult-retry-owner-release.mjs handoff --live
```

Запись claimed в state-web/release-&lt;runId&gt;.json и waiting в D/receipt.json предшествует запуску отдельного agent-autopilot-pult-retry-owner-operator.service. Исполнитель сверяет phase, id, runId, planId, head и version в закрытом release-result.json. При waiting завершить передающее назначение штатно на исходном HEAD без изменений и коммита. Отметки Task 4 возможны только после последующей проверки установки. При потере связи или уже принятом запросе выполнить только сверку с тем же AUTOPILOT_RELEASE_RUN.

```bash
node scripts/pult-retry-owner-release.mjs status --live
```

Не вызывать execute вручную. До выхода группы задания, освобождения чатов и проверок перехода нет. Под защитой policyGuard и временного block оператор повторно проверит условия, остановит только веб-службу, сохранит дополнительный резерв D/backup со сверкой восстановления, добавит свой drop-in и запустит Пульт. При ошибке переключения выполняется автоматический возврат. Прерывание switching приводит к возврату. Служебная блокировка снимается после записи конечной фазы. Отдельная пауза владельца сохраняется.

Для applied сверить id, runId, head, version, active равное next, backup, историю фаз, health.pid, invocation, dispatcher, module, hostModule, dispatcherModule, trio и login. Проверить обе службы и фактические хеши в отдельных пространствах имён.

```bash
systemctl is-active agent-autopilot-web agent-autopilot
base=/var/lib/agent-autopilot-panel-only/next
web=$(systemctl show agent-autopilot-web -p MainPID --value)
daemon=$(systemctl show agent-autopilot -p MainPID --value)
sha256sum "$base/lib/worker-controls.mjs" "/proc/$web/root$base/lib/worker-controls.mjs" "/proc/$daemon/root$base/lib/worker-controls.mjs"
sha256sum "$base/web/index.html" "/proc/$web/root$base/web/index.html"
```

Сопоставить защищённый вход, доступность Пульта, очередь, решения и историю до и после. При claimed, waiting, draining, switching, return-requested, rolling-back и pending-unlock использовать только status. При refused, rollback-failed или неподтверждённой фазе сохранить квитанцию, блокировки и данные для разбора. Не отправлять запрос повторно.

## Отдельный возврат после applied

Только с новым действующим разрешением, после исключения активных заданий, чатов, проверок и сохранения свежего резерва. В D/rollback.json с правами 0600 указать owner равный true, прежние id, runId, version и expires в миллисекундах Unix. Сохранить исходные доказательства и пакет. Дежурный вызывает возврат один раз.

```bash
node scripts/pult-retry-owner-release.mjs rollback --live
node scripts/pult-retry-owner-release.mjs status --live
```

Сверить D/install-receipt.json, D/return/backup, rollbackId и rolled-back с active равным previous. Удаляется только совпадающий собственный drop-in. Проверить прежний модуль во всех трёх представлениях, новый PID Пульта, неизменность диспетчера, trio, вход и свежие данные. Не заменять текущую очередь резервной копией. Возврат снимает защиту повтора, поэтому дальнейший выпуск Worktree снова требует устранения замечания.
