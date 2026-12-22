# Совместимость выпуска пульта с историей исполнителей

Продолжение разрешённого выпуска Куратора, мониторинга и интерфейса. Только стенд с временными HOME, stateDir, bare Git, поддельными процессами и systemd. Не устанавливать на сервер из этого плана. Сохранить правки владельца, закрытые задачи и старые подтверждения. Журнал docs/plans/2026-12-22-release-history.progress.md. Сверить AGENTS.md и docs/operations/2026-12-21-release-operator.md.

### Task 1: Собрать согласованные пакеты после изменения диспетчера · model: advanced

- [x] Сверить подтверждённое завершение release-compatibility, release-host и server-metrics. По запросу 25613117-f4a6-49a7-82b6-5113ecc5851b оператор подтвердил remote-mismatch до handoff, status --live с этим ID дал absent, квитанции нет. Не повторять старый запрос. После 2be3a91 воспроизвести incompatible-git через TZ=UTC node --input-type=module - < docs/evidence/2026-12-21-server-metrics-task6/check.mjs. Сравнить пять модулей lib из git diff --name-only 2c43742 2be3a91 с базой, составом next, executor и оператором.
- [x] Добавить регрессию и согласовать версии модулей в пакетах с учётом истории, сохранив контроль входов, установленной базы, квитанций и отката. Не ослаблять проверки и не выдавать предыдущие хеши за новые. Сохранить совместимость старого состояния очереди, активных запусков и отката. Не расширять маршруты или права. TZ=UTC node --test test/{worker-history-state,system-curator-release,unified-shell-release,git-isolation-release}.test.mjs — 0 ошибок, подмена модуля и устаревшие подтверждения отклонены.

### Task 2: Проверка результата · model: advanced

- [ ] На стенде воспроизвести старую очередь без номеров, два занятых места, повтор, паузу владельца, незавершённую отправку и смену HEAD. Проверить отказ до handoff при расхождении Git, единственный запрос при совпадении, ожидание завершения чата и отправки, последовательную установку и обратный откат без потери очереди, чатов и локальных изменений. TZ=UTC node --test test/{parallel-runner,system-curator-release,unified-shell-release}.test.mjs — код 0.
- [ ] Проверить на стенде владельца, обычного пользователя и гостя по матрице прав из планов Куратора и оболочки, отсутствие доступа к чужим чатам и управлению. Повторить визуальные проверки мониторинга и Markdown из планов server-metrics и unified-shell при 390 и 1440 px, открыть каждый PNG инструментом `view_image`. Без наложений и горизонтального сдвига, таблица отрисована.

### Task 3: Независимое ревью и итоговые тесты · model: advanced

- [ ] Свежий ревьюер в новой сессии проверяет diff, состав обоих пакетов и оператора, права, сохранность данных, границы доверия и откат. Исправить замечания, повторить затронутые проверки и ревью.
- [ ] На окончательном состоянии после исправлений выполнить TZ=UTC npm test для каждой отличающейся сборки по Task 4 release-compatibility с временным HOME, X11 и сетевым интерфейсом. Затем node scripts/system-curator-release.mjs rehearse --isolated и node scripts/unified-shell-release.mjs rehearse --isolated. Требуются код 0, ноль ошибок и отмен, разбор пропусков. При изменениях повторить проверки.
- [ ] По образцу Task 6 server-metrics обновить docs/release-compatibility-result.md и дописать в соответствующие журналы Куратора и оболочки только недостающие System-Curator-Verified и Unified-Shell-Verified для фактически проверенных версий с протоколами. Проверить входы по индексу командой TZ=UTC node --input-type=module - --index < docs/evidence/2026-12-21-server-metrics-task6/check.mjs, ожидается код 0. Не менять задачи исходных планов.

### Task 4: Финальный артефакт · model: standard
<!-- report: v1 -->
- [ ] Выполнить TZ=UTC node --input-type=module - < docs/evidence/2026-12-21-server-metrics-task6/check.mjs по HEAD, код 0, обе версии имеют ровно по одному подтверждению, неизвестная отклоняется. Сохранить docs/release-history-result.md с версиями, доказательствами, порядком установки через новую Task 8 Куратора и затем оболочки, условиями остановки и отката. При несовпадении не завершать.
- [ ] Записать в журнал фактический JSON-блок `report-result` с version: 1, planId, at в UTC, results [{key, text}] с устойчивыми ключами, checks [{text, status}], findings, nextSteps, links [{text, href}], deployments [{environment, version, status, at в UTC, evidence со ссылками}], краткими client.results и client.nextSteps без внутренних данных. Для каждой версии и среды требовать подтверждения выкладки, ошибки и отката. Без доказательств указывать unconfirmed или пустой массив deployments. Стенд не подтверждает установку.
