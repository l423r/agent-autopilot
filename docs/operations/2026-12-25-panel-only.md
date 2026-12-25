# Установка Пульта без включения ночных проверок

[План](../plans/2026-12-25-panel-only.md) · [Журнал допуска](../plans/2026-12-25-panel-only.progress.md) · [Установщик](../../scripts/panel-only-release.mjs) · [Привязка к назначению](../../scripts/operator-release.mjs) · [Переключение](../../scripts/service-pair.mjs)

Только для Task 4 этого плана после успешных Tasks 1–3 и повторной сверки разрешения владельца. Обновляются только agent-autopilot и agent-autopilot-web. Не запускать combined, подготовку окружений, вечерний пилот или другие выкладки. Не менять Docker, Sysbox, регистрации, настройки, паузы и данные. Вопрос о восьми средах остаётся открытым. Дежурный сопровождает операцию из отдельной доверенной сессии root до подтверждения результата.

## Стенд и допуск

В Tasks 1–3 оператор предоставляет закрытые входы и маркер operator-ready в исходном TMPDIR. Применить [процедуру изоляции](../evidence/2026-12-25-combined-task3/retry/environment.log) с отдельными HOME, PID, IPC, сетью без внешнего маршрута, временными монтированиями и Xvfb. До смены TMPDIR сохранить его путь в D. Внутри изоляции установить PANEL_BASE_TEST=1, PANEL_BASE_DIR=$D/panel-base, COMBINED_BASE_DIR=$D/combined-base. Для NIGHTLY_BASE_DIR, RUN_CHAT_BASE_DIR, WORKER_HISTORY_BASE_DIR и RESULT_ACCEPTANCE_BASE_DIR использовать $D/nightly-base. Проверить копии panel-base и исходной panel-base.json в закрытом TMPDIR тестов, опись и все три хеша по [сверке баз](../evidence/2026-12-25-panel-only-task1/inventory.log). Не помещать закрытые входы в Git или логи.

В Task 2 выполнить первую команду. Вторую выполнить в Task 3 последней из шести раздельных репетиций после приёмки, независимого ревью, исправлений и полного набора со всеми условными тестами.

```bash
TZ=UTC node scripts/panel-only-release.mjs preflight --isolated
TZ=UTC node scripts/panel-only-release.mjs rehearse --isolated
```

Сверить коды 0, ready и rehearsed, фактические имена и счётчики TAP, fixture=false, version, versionFrom, previous и versions.previous, versions.next, versions.fallback. Требуется совпадение обоих результатов на итоговых входах. Только после успеха записать в журнал этого плана три хеша и ровно одну строку `Panel-Only-Verified: review full rehearse <version из 64 hex>`. Свидетельство combined не подходит. При изменении входов заново проверить затронутые сценарии, ревью, полный набор и репетиции. Любая ошибка или пропуск останавливает установку.

## До запроса

Оператор из /root/agent-autopilot сверяет проверенный код и реальные условия. Сопоставить результаты с актуальной Task 4 до выполнения установщика.

```bash
git rev-parse HEAD
git ls-remote origin refs/heads/main
systemctl show agent-autopilot agent-autopilot-web -p ExecStart -p FragmentPath -p DropInPaths
systemctl is-active agent-autopilot agent-autopilot-web agent-autopilot-system-curator.timer
node autopilot.mjs workers
node autopilot.mjs status
node autopilot.mjs queue list
```

1. Проверить единственный живой runId, planId из очереди, путь этого плана, Task 4 с типом planner, чистую изолированную копию, совпадение HEAD, origin/main и назначения Git. Подтвердить точные входы, зависимости, Node, ревью, полный лог и версию Task 3. Сверить индекс и исходные правки владельца. Не очищать их.
2. Обе службы должны использовать /var/lib/pult-20261224-git/next, веб-служба с scripts/pult-gate.mjs. [Опись](../evidence/2026-12-25-combined-task1/inventory.log) требует ревизию `6112c3c72aa5ca9304154ff4f312a5026b0b2bf4` и дерево `c8c27d5bbca3a9f57bcab82991ad7e56dd3e03fa1d0548ec429cfc2bd2135938`. [Сборщик](../../scripts/direct-package.mjs) проверяет закрытые версии autopilot.mjs и lib/{decide,notify,prompt}.mjs. Их байты сохраняются. Любое расхождение требует сверки до передачи.
3. Подтвердить pushAfterTask, codexOnly, порт 7690, восстановление Куратора, таймер, доверенный сокет и защищённый вход. Проверить выключенные nightly и evening, исходные регистрации, паузы, очередь, вопросы, чаты, историю и приёмку. Зафиксировать закрытые контрольные суммы и состояние до переключения. Убедиться в наличии места под три дерева и две копии, проверенной независимой резервной копии и возможности возврата. Исключить другие передачи, активные проверки и блокировки. При расхождении остановиться.

## Однократная передача

Только исполнитель активной Task 4 до правок и коммита создаёт один закрытый запрос в исходном TMPDIR. Службы из назначения не запускать.

```bash
(umask 077; set -C; printf '%s %s\n' "$AUTOPILOT_RUN_ID" "$(git rev-parse HEAD)" > "$TMPDIR/release-request")
```

Дежурный берёт runId у диспетчера. Не выполнять команды и не брать пути из запроса.

```bash
export AUTOPILOT_RELEASE_RUN='<runId активной Task 4>'
node scripts/panel-only-release.mjs preflight --live
```

Только при коде 0, ready, верном runId, fixture=false, точном совпадении версии, предшественника и трёх хешей с Task 3 выполнить один раз

```bash
node scripts/panel-only-release.mjs handoff --live
```

До внешнего действия state-web/release-<runId>.json переходит в claimed. Квитанция receipt.json и manifest.json находятся в /var/lib/agent-autopilot-panel-only. При claimed, requested, обрыве связи или неопределённом исходе допустима только сверка с тем же runId. Не повторять запрос, не удалять защиту.

```bash
node scripts/panel-only-release.mjs status --live
```

Исполнитель ждёт release-result.json до 15 минут. Сверить waiting, id, runId, planId, head и version с назначением и квитанцией. Если приём не подтверждён, оставить задачу открытой. При waiting подтверждён только приём. В отчёте указать unconfirmed до фактической проверки. Передать один прямой коммит с отметками только Task 4, дополнением журнала с report-result и непустым docs/panel-only-result.md. Остальные документы и исходники остаются прежними. Доставку подтверждает диспетчер.

## После доставки

Внешний исполнитель agent-autopilot-panel-only.service сверяет единственный коммит, доказательства доставки и удалённую вершину. Ждёт освобождения исполнителей, писателей и чатов, временно закрывает приём работы, повторяет сверку и останавливает пару. Сохраняет backup, проверяет копии конфигурации, очереди, чатов, ручных задач, истории и приёмки. Меняет только команды двух служб через zzzzzzz-panel-only.conf. До открытия доступа проверяет обе службы, Куратора, защищённый вход, данные и неизменность конфигурации.

После завершения назначения дежурный снимает переменную. Во время ожидания повторяет только status.

```bash
unset AUTOPILOT_RELEASE_RUN
node scripts/panel-only-release.mjs status --live
```

При applied сверить id, version, active=versions.next, backup и фактические пути обеих служб.

```bash
systemctl is-active agent-autopilot agent-autopilot-web
systemctl show agent-autopilot agent-autopilot-web -p ExecStart -p FragmentPath -p DropInPaths
node autopilot.mjs status
node autopilot.mjs queue list
```

Без записи данных проверить [вход в Пульт](https://141-11-228-55.sslip.io/pult/) и сценарии Task 2 для владельца, разрешённого пользователя и постороннего. Сверить настройки побайтно, регистрации, паузы, вопросы, историю, чаты и Куратора. Убедиться, что нет новых расписаний и оба режима выключены. Сохранить подтверждение с UTC, версией и результатами вне завершённого назначения. В открытые материалы не включать переписку, закрытые файлы, адрес Git и данные входа.

## Возврат

При refused проверить причину и фактически работающую пару. Во время rolling-back дождаться автоматического возврата. После applied при неизменных настройках и проверенной копии для ручного возврата оператор однократно запускает первую команду и отслеживает вторую.

```bash
node scripts/panel-only-release.mjs rollback --live
node scripts/panel-only-release.mjs status --live
```

Возврат ждёт освобождения писателей и чатов. При неисправности нового API проверяются принадлежность процессов и ответ живой веб-службы либо остановка служб. Сверить rolled-back, installId и отдельный id в rollback-receipt.json, active=versions.fallback, backup и при ручном возврате install-receipt.json и return-backup. Повторить проверки служб, входа, данных и режимов. Fallback сохраняет прежний код с защитой тем запусков, закрытых данных и групповых задач. Не заменять актуальные записи снимком. При rollback-failed или неизвестном результате сохранить блокировку, комплекты, копии и журнал для разбора оператором.
