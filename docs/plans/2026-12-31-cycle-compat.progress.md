- 2026-12-31 15:02 UTC Task 1: ранняя проверка нужна из-за риска потери правок владельца и смены веб-службы. Работа в изолированном дереве f6823794d13025a7e2d3abe725f6225e24b1db50, исходный статус чистый, база 54b03716 — родитель. Установка здесь не выполняется.

### Task 1 · происхождение изменения

- 2026-12-31 15:04 UTC. AGENTS.md и отдельной Spec нет. Сверены README, оба исходных плана, инструкции, [передача Пульта и открытая Task 4](2026-12-29-pult-retry-owner.progress.md#передача-в-task-4), [замечание Worktree](2026-12-29-worktree-release.progress.md#блокирующее-замечание--гостевой-повтор). За пределами docs разница HEAD с 45f9b3b пуста. [Проверка среды](../evidence/2026-12-31-cycle-compat/task1-ready.log), код 0. Маркер готовности уже на месте. 15/15 входов по описи [стенда](../evidence/2026-12-29-pult-retry-owner/t3-45f9b3b/ready.log) проверены через installedBase, previousFixture для nightly и combined, panel-base.json и две контрольные суммы Worktree. SHA-256 lock и node_modules совпали. Исходный TMPDIR сохранён в WORKTREE_INPUTS. Частные mount/PID/IPC/net, loopback, временные HOME и TMPDIR, локальные bare upstream, данные оператора остаются на стенде.
- 15:05 UTC. [Красный тест](../evidence/2026-12-31-cycle-compat/task1-red.log), код 1, 0/2. Обе проверки Task 4 accepts the exact predecessor and only its Cycle Time combination for … успешно прошли с previous и упали с owner-changed на сравнении файлов в verifyTask4Source:489 после нового снимка. Команда и оба имени в логе. При подготовке команды исправлен формат времени date с ms на ns до запуска Node.
- Родитель 447d2d7fb3894304baa29823d3610d8c48c4ec93 — d585315e1887d399a7c33f0459f90ca867fa8835. git merge-base --is-ancestor 447d2d7 HEAD вернул 0. В git show 447d2d7 -- autopilot.mjs две области stats --plan-times, blob 82ccacefd23bd08d9e5669f2dd1b93727e662c4a → edc8dc639d7f90e65ee47de4c0a36e5ac58e7972, последний совпал с HEAD по идентификатору и байтам. combineEdits на этих двух версиях и проверенном previous дал ровно d9649ea60f73ac26f2eecfe45180186e3c6ce083e6898fa7023677f5010d1e92 → 15021e52d1d61a3762abcde60077baf90568923ee8b4cb4cef0e87b8af8eb188. Три локальные строки уведомлений 207, 313 и 329 сохранены, previous и next содержат прежний файл. Хеш хоста взят из плана, обращений к хосту не было.

### Task 1 · допуск и защита от гонок

- 2026-12-31 15:08 UTC. [Первый целевой повтор](../evidence/2026-12-31-cycle-compat/task1-focused1.log) через `TZ=UTC node --test --test-name-pattern=… test/worktree-release.test.mjs`, 8/8, код 0. Оба исходных отказа исправлены. Покрыты обе версии на обоих пакетах, неверный предок, подмена blob, лишний байт, изменение уведомлений и всех трёх файлов lib, индекс, ownerV1, sources, назначение upstream и замены до и после handoff.
- 15:09 UTC. [Дополнительный красный тест](../evidence/2026-12-31-cycle-compat/task1-race-red.log) `TZ=UTC node --test --test-name-pattern='^Task 4 rejects a CLI swap during source verification$' test/worktree-release.test.mjs`, 0/1, код 1. При замене между двумя разрешёнными версиями во время чтения описи не было ожидаемого отказа. Причина — снимок читался только до обхода деревьев оператора. В общей процедуре добавлена повторная сверка dirty, ownerV1, индекса и четырёх файлов после обхода. Предыдущий результат в итоговый зачёт не включён.
- 15:11 UTC. [Повтор упавшего и смежных имён](../evidence/2026-12-31-cycle-compat/task1-focused2.log), `TZ=UTC node --test --test-name-pattern=… test/worktree-release.test.mjs`, 9/9, код 0. В том числе Task 4 rejects a CLI swap during source verification и оба Task 4 rejects a swap between allowed CLI files … without stopping a service. Все девять имён, порядок и счётчики совпали с ожидаемыми. Полные выражения выбора, команды, времена, SHA-256 исходников и TAP сохранены в логах.
- 15:11 UTC. [Повторная побайтная проверка](../evidence/2026-12-31-cycle-compat/task1-origin.log), код 0. Без combineEdits, только в памяти, перенесены два блока `git diff -U0 447d2d7^ 447d2d7 -- autopilot.mjs` со строк 861 и 776. Воспроизведены точные байты HEAD из родителя и ожидаемый хеш из previous. Вне трёх неизменных локальных строк результат совпал с HEAD побайтно.

### Итоговая проверка и передача в Task 2

- 2026-12-31 15:11:22–15:15:51 UTC. `TZ=UTC node --test test/worktree-release.test.mjs test/pult-retry-owner-release.test.mjs` — [42/42, код 0](../evidence/2026-12-31-cycle-compat/task1-release.log). Все 33 имени [прошлой описи](../evidence/2026-12-29-pult-retry-owner/t3-45f9b3b/release.log) и 9 новых на позициях 13–21 совпали с ожиданием, включая кратность. Пройдены cold web processes use only the private mount, enforce owner access and return to previous, stand starts original command and candidate on isolated guarded state, verifies backup and returns и сценарии передачи, отказа, отката. На стенде проверены запреты гостю и телефону, вход, повтор владельцем, сохранность очереди, истории и локальных файлов. В обоих пакетах прежний CLI, изменения ограничены штатными 17 модулями Worktree и одним модулем Пульта соответственно.
- 15:15:57–15:15:59 UTC. Отдельно `TZ=UTC node --test test/plan-times.test.mjs` — [18/18, код 0](../evidence/2026-12-31-cycle-compat/task1-plan-times.log). Все 4 plan clock, 13 plan history и plan times CLI compares 7 and 30 days, filters one configured project and leaves snapshots untouched совпали с [описью 45f9b3b](../evidence/2026-12-29-pult-retry-owner/t3-45f9b3b/full.log). Оба итоговых запуска с AUTOPILOT_TEST_KIND=targeted, concurrency 1, TAP и дополнительным репортёром. В каждом fail, cancelled, skipped и todo равны 0. Все восемь логов проверены побайтно, UTF-8 без NUL, каждый меньше 1 МиБ.
- Проверен HEAD `f6823794d13025a7e2d3abe725f6225e24b1db50` с изменениями в [общем операторе](../../scripts/worktree-release.mjs) и [тесте](../../test/worktree-release.test.mjs). SHA-256 `git diff HEAD -- scripts test` равен `08afbecdb13a230651c3750f38295f1ff967fc7af22b374bb28a48e532afba68`. SHA-256 оператора `e9940221a45efbeb80f571cbcfb7f72a9aa2fb52c722a3d40782b985ad74a011`. Сборка приложения не требуется. Остальное — [инструкции Worktree](../operations/2026-12-29-worktree-release.md#сверка-cycle-time) и [Пульта](../operations/2026-12-29-pult-retry-owner.md), этот план, журнал и логи. Исходные планы и их отметки сохранены.
- Task 2 предстоит получить новую опись обоих операторов с ws и проверить фактический протокол выхода задания без правок. Тест передачи моделирует result=ok, commit=head, pushStatus=skipped, поведение установленного диспетчера ещё не подтверждено. Репетиции и визуальная проверка относятся к Task 2, независимое ревью и единый полный набор — к Task 3. Допуск 45f9b3b на новый оператор не переносится. Прежний запрос Пульта не повторять. Установки, обращения к службам хоста и передачи выпуска здесь не было.

- 2026-12-31 15:16 UTC Task 1: сделано — доказано происхождение Cycle Time, оба оператора принимают только точные варианты и отклоняют подмену при повторной сверке.
- 15:16 UTC. Проверка ссылок и границ Task 1, `git diff --cached --check` и `node "$AUTOPILOT_TRANSFER_CHECK" --check-index` вернули 0. Отмечены только два пункта Task 1.

### Task 2 · стенд и составы

- 2026-12-31 15:17 UTC. Чистый HEAD `2248605bc8a451ed6ccf175dbc6454ba8990b6fb`, база 54b0371 в истории. Ранний цикл нужен из-за смены веб-службы, прав повтора и риска потерять локальные изменения или повторить внешнюю операцию. Сверены Task 1, README, планы и журналы [Пульта](2026-12-29-pult-retry-owner.progress.md#передача-в-task-4) и [Worktree](2026-12-29-worktree-release.progress.md#блокирующее-замечание--гостевой-повтор), обе инструкции [Пульта](../operations/2026-12-29-pult-retry-owner.md) и [Worktree](../operations/2026-12-29-worktree-release.md). AGENTS.md и отдельной Spec нет. От 45f9b3b вне docs отличаются только scripts/worktree-release.mjs и test/worktree-release.test.mjs. Исходные планы, прежний запрос и хост не трогал.
- 15:18 UTC. [Готовность, код 0](../evidence/2026-12-31-cycle-compat/task2-ready.log). operator-ready уже был. Сохранён исходный TMPDIR в WORKTREE_INPUTS. Проверено 15/15 входов через installedBase, panel-base.json, обе previousFixture и два SHA-256 Worktree. Git 2.43.0, история 607 коммитов, Node 22.23.3, lock и node_modules совпали с [описью стенда](../evidence/2026-12-29-pult-retry-owner/t3-45f9b3b/ready.log), Caddy 2.6.2, Chromium 156. Отдельные mount, PID, IPC и сеть только с loopback, временные HOME и /tmp, локальные bare upstream, GIT_ALLOW_PROTOCOL=file. Только тестовые состояния. Тесты Node с AUTOPILOT_TEST_KIND=targeted, concurrency 1, TAP и дополнительным репортёром. Приложение не пересобиралось.
- 15:18–15:20 UTC. Разные новые закрытые каталоги. `TZ=UTC node scripts/worktree-release.mjs prepare --isolated` — [Worktree](../evidence/2026-12-31-cycle-compat/task2-worktree.log), отдельно `TZ=UTC node scripts/pult-retry-owner-release.mjs prepare --isolated` — [Пульт](../evidence/2026-12-31-cycle-compat/task2-pult.log). [Полная опись и импорт обеих отдельных копий](../evidence/2026-12-31-cycle-compat/task2-inventory.log). Три кода 0. Все поля manifest, включая runtime, зависимости и модули, совпали с 45f9b3b. Previous общий, 328 файлов, `4160c5db87d5e6d3895a280e03494b065b21f3bea515ab2ae1aaf8925dc4f5a0`. У Worktree next 332 файла, 17/17 замен и добавлений из a71befb0, версия `d5c6a4c066f82e6089b0822a51c55f8f73608b0d38b78c0ed884b14d576596ba`. У Пульта next 328 файлов, изменён только lib/worker-controls.mjs, версия `48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be`. Файлы пакетов 0400. CLI во всех четырёх деревьях прежний, без Cycle Time.
- По digest оператора с ws из соответствующего next получены Worktree 138 файлов `4472a6f797b88090d67910777de31c336b4defa6e1244892f849fb393600a870` и Пульт 139 файлов `8c8ea306d5fb6998c3c8bfa655e68684bcf20baf575a683864bbf1325c29df28`. Отличие составов — web/system-curator.caddy. Старую опись оператора и допуск не применять.

### Task 2 · выход и последующая фиксация

- 15:21 UTC. Временный тест `installed dispatcher Task 4 accepts waiting without edits then records the result separately` запустил previous/autopilot.mjs once из проверенного пакета с изолированной копией плана Пульта, локальным bare upstream и четырьмя правками, включая комбинацию 15021e52. Тестовый проект на потомке HEAD содержит нужные исходники и план, без установки зависимостей проекта. Использованы настоящие reserve, runIteration, integratePanel, reconcile, finishWorkerRun, transfer, verifyTask4Source и advance. Вместо модели — локальный исполнитель. Резерв, управление службами и разрешение в этой проверке моделируются, доставка через локальную фикстуру parallel. Поля завершения не подставлялись.
- `TZ=UTC BAD_EXIT=1 node --test protocol.test.mjs` — [красный контроль](../evidence/2026-12-31-cycle-compat/task2-protocol-red.log), 0/1, код 1. Выход исполнителя 1 после waiting дал error вместо ok при совпадающем HEAD и skipped. Оператор записал refused до остановки. Изменён только исход выхода тестового исполнителя. Повтор с фильтром точного имени — [1/1](../evidence/2026-12-31-cycle-compat/task2-protocol.log), отдельно с FOLLOWUP=1 — [1/1](../evidence/2026-12-31-cycle-compat/task2-followup.log), коды 0.

### Task 2 · холодные окружения

- 15:22 UTC. `TZ=UTC node scripts/pult-retry-owner-release.mjs rehearse --isolated` — [первая попытка](../evidence/2026-12-31-cycle-compat/task2-rehearse1.log), код 1, 5/6. Упал только cold web processes use only the private mount, enforce owner access and return to previous до запуска пары. В halted() взята processIdentity процесса теста. [Проверка снимка](../../lib/worker-snapshot.mjs#L500) требует положительный pgid. При setsid снаружи пространства PID внутри был [pgid 0, код 1](../evidence/2026-12-31-cycle-compat/task2-pgid-before.log). Добавлен setsid -fw внутри после unshare, [pgid 8, код 0](../evidence/2026-12-31-cycle-compat/task2-pgid-after.log). Приложение и тест не менялись.
- 15:23 UTC. `TZ=UTC node --test --test-name-pattern=… test/pult-retry-owner-release.test.mjs` — [упавший и два смежных теста](../evidence/2026-12-31-cycle-compat/task2-focused.log), 3/3, код 0. Фильтр и все имена в логе. Проверены холодный цикл, отказ при старте и адаптер веб-службы.
- 15:23:51–15:26:08 UTC. `TZ=UTC node scripts/pult-retry-owner-release.mjs rehearse --isolated` в двух новых окружениях. [Первый прогон](../evidence/2026-12-31-cycle-compat/task2-cold1.log) 6/6 и [второй](../evidence/2026-12-31-cycle-compat/task2-cold2.log) 6/6, коды 0, фаза rehearsed. В каждом проверены восемь разных веб-процессов, с каждым диспетчером previous → next → next → previous. Видимый веб-процессу хеш модуля d9f9b5b2 → 3c61dbf4 → 3c61dbf4 → d9f9b5b2, хост стенда и диспетчер видят d9f9b5b2. Проверены флаг ro, inode, trio, unit через systemd-analyze, вход Caddy, чтение чатов, очередь, история, резерв и возврат. Отказ при подменах, утрате подтверждения и повторной передаче, ожидание выхода задания и освобождения чата, откат при отказе старта проверены с имитацией управления systemd. Потеря ответа оставляет waiting для сверки через status.

### Task 2 · права и интерфейс

- 15:26–15:27 UTC. `TZ=UTC node --test --test-name-pattern='^only the owner can retry an external failure (before commit|after archival)$' test/git-stalls.test.mjs` через раздельные копии [стенда проверки прав](../evidence/2026-12-29-pult-retry-owner/t2-stand.log). Обе остановки создаёт Worktree next, поскольку previous ещё не ставит externalHold. Перед HTTP-запросами проверены heartbeat, daemon.lock и идентичность выбранного диспетчера на этом состоянии. Файл git-stalls неизменён. Фактический импорт web/server.mjs и байты worker-controls проверены через resolve и load.
- [Красный контроль previous](../evidence/2026-12-31-cycle-compat/task2-red.log), 0/2, код 1. В обоих случаях гость получил 200, halted → idle, версия выросла на 1. Та же выборка с веб-next — [прежний диспетчер](../evidence/2026-12-31-cycle-compat/task2-previous.log) 2/2 и [будущий](../evidence/2026-12-31-cycle-compat/task2-next.log) 2/2, коды 0. Оба имени выполнены по разу на каждой паре. Гостю 403 без изменения снимка, владельцу 200 с единственным переходом halted → idle и ростом версии на 1, повтору 409 без изменений. Очередь, запуски и число внешних вызовов сохранены. Прямая проверка телефона относится к исправленному модулю. Старый телефонный обработчик диспетчера в веб-пакет не входит.
- [Сверка имён и состояний](../evidence/2026-12-31-cycle-compat/task2-check-pairs.log), код 0. Первый раз мой разборщик ошибочно считал externalHold и unfinished взаимоисключающими. [Логика очереди](../../lib/queue.mjs#L577) и [исходный прогон](../evidence/2026-12-29-pult-retry-owner/t2-pair-previous-retry.log) подтверждают externalHold в обоих случаях и дополнительный unfinished после архива. Исправлена проверка полей в разборщике. Повторно проверены все 12 ответов из двух TAP, исходные тесты и ожидания HTTP сохранены.
- 15:27–15:30 UTC. [Начальный запуск Chromium](../evidence/2026-12-31-cycle-compat/task2-ui.log) завершился до итогов, код 1. PID 1 с setsid -fw прерывал ожидание при выходе усыновлённого потомка. [Минимальный пример](../evidence/2026-12-31-cycle-compat/task2-wait-before.log) вернул 1, [с ожиданием главного процесса и сбором потомков](../evidence/2026-12-31-cycle-compat/task2-wait-after.log) — 0. Для браузера использован пустой каталог с диска задания как /tmp, свободно 26 ГиБ. [Повтор обоих имён](../evidence/2026-12-31-cycle-compat/task2-ui-retry.log) 0/2, код 1. Локатор ожидал видимость первого элемента внутри штатно свёрнутого раздела «Выполнено». Добавлена проверка трёх видимых карточек и всех четырёх после раскрытия. [Следующий повтор](../evidence/2026-12-31-cycle-compat/task2-visual.log) 0/2, код 1. Chromium на одном loopback сообщил [navigator.onLine=false](../evidence/2026-12-31-cycle-compat/task2-offline.log), код 1. Статус корректно отключил управление. Воссоздана сеть браузера по Task 3 Пульта с локальным dummy без внешнего маршрута, [onLine=true](../evidence/2026-12-31-cycle-compat/task2-online.log), код 0. Подмены ответов и поведения браузера не было.
- 15:30:06–15:30:47 UTC. `TZ=UTC node --test --test-name-pattern='^owner login, status, history, queue and CLI with dispatcher (previous|next)$' visual.test.mjs` — [2/2, код 0](../evidence/2026-12-31-cycle-compat/task2-visual-online.log). Без входа 401, после HTTP-аутентификации владельца 200 и точный хеш trio. Снимки входа показывают открывшийся Обзор. Оба CLI status и queue list вернули 0 с одинаковыми четырьмя строками очереди. Непустой каталог чатов, текст сообщения, история запусков и очередь сохранены при previous → next → previous.

Все 16 итоговых PNG открыты через view_image. На 390×844 читаются заголовки, ссылки, кнопки и номера 2–4, журнал показывает успешную «Проверку отчёта» над нижним меню. На 1440×900 слева видны четыре проекта, у карточек доступны команды. На Обзоре «Автопилот остановлен» и пауза новых задач соответствуют защите стенда от запуска. Обе пары показали одинаковую компоновку без горизонтальной прокрутки.

| Диспетчер и ширина | Вход | Статус | Очередь | История |
| --- | --- | --- | --- | --- |
| previous · 390 px | [PNG](../evidence/2026-12-31-cycle-compat/task2-previous-390-login.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-previous-390-status.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-previous-390-queue.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-previous-390-history.png) |
| previous · 1440 px | [PNG](../evidence/2026-12-31-cycle-compat/task2-previous-1440-login.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-previous-1440-status.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-previous-1440-queue.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-previous-1440-history.png) |
| next · 390 px | [PNG](../evidence/2026-12-31-cycle-compat/task2-next-390-login.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-next-390-status.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-next-390-queue.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-next-390-history.png) |
| next · 1440 px | [PNG](../evidence/2026-12-31-cycle-compat/task2-next-1440-login.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-next-1440-status.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-next-1440-queue.png) | [PNG](../evidence/2026-12-31-cycle-compat/task2-next-1440-history.png) |

### Итог Task 2 и передача в Task 3

- 15:31–15:32 UTC. После настройки группы процессов повторены `TZ=UTC node --test --test-name-pattern=… protocol.test.mjs` — [выход без правок](../evidence/2026-12-31-cycle-compat/task2-exit-final.log) 1/1 и отдельно с FOLLOWUP=1 [фиксация Пульта](../evidence/2026-12-31-cycle-compat/task2-followup-final.log) 1/1. Дополнительно `TZ=UTC FOLLOWUP=1 node --test wt.test.mjs` — [передача Worktree прежним диспетчером и запись результата будущим](../evidence/2026-12-31-cycle-compat/task2-wt-followup.log) 1/1. Коды 0. Для последнего случая только в тестовом проекте использован фрагмент плана с Task 4, поскольку реальная Task 3 Worktree открыта.
- В обоих случаях готовность → однократная запись claimed и waiting → проверка всех шести полей квитанции. Пока исполнитель работал, advance оставался в waiting. После выхода без правок и нового коммита получены finishedAt, result=ok, commit=revision=head, pushStatus=skipped, без delivery и blocker. План, журнал, локальные правки, ветка и upstream не менялись. [Общий оператор](../../scripts/worktree-release.mjs#L376) принял этот результат, повторно сверил снимок, дождался освобождения ресурсов. Только после applied и сверки status следующее назначение записало план и журнал одним коммитом с result=ok, pushStatus=sent, delivery.phase=confirmed в локальном bare. Второй передачи не было.
- **Условие продолжения.** Открытые галочки расходуют попытку даже при ok. При запасе попыток прежний диспетчер записывает sleeping, waitReason=retry, nextAttemptAt. На стенде retryMinutes=0.01 и maxAttempts=2. `TZ=UTC node --test last.test.mjs` — [последняя попытка, 1/1](../evidence/2026-12-31-cycle-compat/task2-last.log), код 0. При maxAttempts=1 получены applied на стенде и halted без следующего назначения. Проверить остаток попыток и паузы перед передачей. При исчерпании требуется штатное возобновление после сверки, без новой передачи. Диспетчер сам не проверяет applied для закрытия галочек. Следующему исполнителю нужна проверка status именно исходного запроса, идентичности версии и фактического состояния служб. При waiting, неясном результате или отсутствии доказательств завершать установку нельзя.
- 15:31 UTC. `TZ=UTC node --test test/plan-times.test.mjs` — [18/18](../evidence/2026-12-31-cycle-compat/task2-plan-times.log), включая plan times CLI compares 7 and 30 days, filters one configured project and leaves snapshots untouched. `TZ=UTC node --test --test-name-pattern=… test/control-access.test.mjs` — [3/3](../evidence/2026-12-31-cycle-compat/task2-access.log), оба маршрута Caddy, отказ гостю по старому адресу, номера прежней очереди. Коды 0. В каждом зачётном TAP fail, cancelled, skipped и todo равны 0.
- 15:32 UTC. [Повторная опись](../evidence/2026-12-31-cycle-compat/task2-after.log) и [сверка TAP, имён, кратностей, снимков и хешей](../evidence/2026-12-31-cycle-compat/task2-verified.log) вернули 0. Пакеты и оба оператора с ws неизменны. [Исходники проверок стенда](../evidence/2026-12-31-cycle-compat/task2-stand.log) приложены для ревью. [Опись логов](../evidence/2026-12-31-cycle-compat/task2-files.log) содержит SHA-256 и размер после распаковки. Для перечисленных файлов декодировать каждую строку как строку JSON и соединить без разделителей. Проверено побайтовое восстановление. Только в отрицательном task2-red.log скрыт идентификатор загрузки машины, исходный хеш отдельно в описи. Остальные два файла описи и стенда — обычный текст. Все логи UTF-8 без NUL до 1 МиБ, PNG без права исполнения до 4 МиБ.
- Проверен HEAD `2248605bc8a451ed6ccf175dbc6454ba8990b6fb` без правок кода, тестов проекта и зависимостей. Рабочие изменения ограничены этим планом, дополнением журнала и доказательствами task2-*. Следующий этап — независимое ревью новой сессией и после одобрения один полный прогон по Task 3. Для rehearsal.log взять оба холодных запуска, результаты прав, выхода и отдельной фиксации из описи выше. Условные проверки и прежний допуск не переносились. На хосте не проверялись запас попыток, разрешение, резерв, отсутствие предыдущей передачи и состояние служб. Старый запрос не повторять. Живых операций, выкладки и отправки в удалённые репозитории не было.

- 2026-12-31 15:33 UTC Task 2: сделано — проверены оба пакета и оператора, выход и отдельная фиксация результата, две холодные репетиции, права, возврат, CLI и 16 снимков.

### Task 3 · независимое ревью и единый полный набор

- 2026-12-31 15:34 UTC. Чистый HEAD `445b80cd7e545fa301105c5db775dcb3f61f035d`, база `54b03716af63162c616084648e3810f50dda8b69`. Срочный цикл нужен из-за смены службы, ограничения прав и риска потери правок владельца. Сверены README, Task 1–2, [передача Пульта и остановка Task 4](2026-12-29-pult-retry-owner.progress.md#передача-в-task-4), [замечание Worktree](2026-12-29-worktree-release.progress.md#блокирующее-замечание--гостевой-повтор), оба исходных плана и инструкции [Пульта](../operations/2026-12-29-pult-retry-owner.md) и [Worktree](../operations/2026-12-29-worktree-release.md). AGENTS.md и отдельной Spec нет. От 45f9b3b вне docs изменены только общий оператор и его тест. От 2248605 вне docs разницы нет.
- 15:36–15:37 UTC. [Подробные логи и исходники проверок](../evidence/2026-12-31-cycle-compat/task3-details.log) содержат отдельные записи JSON с именем, размером, SHA-256 и полным текстом. В audit.log проверены 15/15 входов, operator-ready получен, `TZ=UTC node scripts/worktree-release.mjs prepare --isolated` и отдельно `TZ=UTC node scripts/pult-retry-owner-release.mjs prepare --isolated` вернули 0. Повторный импорт и сравнение описи вернули 0. Хеши всех модулей, previous, обоих next и операторов с ws совпали с Task 2. Независимо восстановлен CLI 15021e52 из blob 447d2d7 и трёх локальных строк. В обоих пакетах CLI d9649ea6.
- 15:37 UTC. Отрицательный контроль проверки артефакта `python3 verify.py old` дал код 1. В [предыдущем TAP](../evidence/2026-12-29-pult-retry-owner/t3-45f9b3b/full.log) отсутствуют ровно девять новых имён. Лог red. Опись построена до общего запуска из 2892 прежних результатов и позиций 13–21 [целевой проверки](../evidence/2026-12-31-cycle-compat/task1-release.log).
- 15:37:54–15:41:27 UTC. `TZ=UTC node --test --test-concurrency=1 --test-name-pattern=… test/desktop-e2e.test.mjs test/worktree-release.test.mjs` с TAP и репортёром targeted. Первый процесс прерван с кодом 143 после трёх успешных результатов, без итога, восемь не подтверждены. Источник сигнала не установлен. Лог target.log исключён из зачёта. Проверены завершение процесса, свободное место, чистота дерева и готовность всех входов. В свежих временных каталогах повторена вся связанная выборка с точным фильтром и наблюдением до выхода. Лог again.log, 11/11, код 0. Прошли two live desktops keep separate Node progress through a failed test, reconnect and targeted retry, live X11 handoff isolates input, survives disconnect and cleans both desktops и все девять Task 4 accepts/rejects. Точные команды и имена в логах.
- 15:41:38 UTC. [Ревью](../evidence/2026-12-31-cycle-compat/review.log) в новой сессии `01a2ccbd-089b-7013-b980-c83a00bed41b`, at 1798731698701. Состав одобрен без замечаний для полного набора. Проверены 33 лога Task 2, 16 хешей PNG, выборочно просмотрены очередь 390 и история 1440. [Репетиции](../evidence/2026-12-31-cycle-compat/rehearsal.log) 6/6 дважды, права 2/2 на каждой паре, гость 403, владелец 200 один переход, повтор 409. Проверены отказ при подменах, утрате ответа и повторе, возврат, ожидание выхода, поля результата и последующее отдельное назначение. Прежний телефонный обработчик диспетчера вне веб-выпуска.
- 15:41:50.955–16:49:59.780 UTC. Один `AUTOPILOT_TEST_KIND=full TZ=UTC npm test -- --test-reporter=tap --test-reporter-destination=stdout --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" --test-reporter-destination=/tmp/progress.spec`. [Исходный full.tap](../evidence/2026-12-31-cycle-compat/full.tap), код 0. Из 2901 прошли 2901, включая 25 вложенных, 11 условных и 9 новых. Имена, кратности и порядок совпали. Ошибок, пропусков, отмен и TODO нет. Node 22.23.3, lock, Caddy, Chromium, X11, три CPU, локальные bare upstream, отдельные mount/PID/IPC и сеть без внешнего маршрута. Точные параметры в [описи](../evidence/2026-12-31-cycle-compat/inventory.log). Контрольная сумма описи среды и файлов 3edf46fb одинакова перед ревью, перед прогоном и после него. Рабочих изменений проверяемых файлов и сборки приложения нет.
- 16:50–16:51 UTC. При упаковке исправлена вспомогательная проверка заголовка TAP. Комментарии с учебным TAP ошибочно считались заголовками, отдельная строка заголовка ровно одна. Исходный поток сохранён. Для переноса концевых пробелов rehearsal.log записан строками JSON. Декодировать каждую и соединить без разделителей, SHA-256 восстановленного файла `3d837278e1d7fecb7d1b6fcb6bd4f87d8c224a3c3f3ef05b94d303893c63f7a4`. В инструкции восстановления исправлена граница чтения строки full.log. Повтор по inventory.log в пустом каталоге и cmp для трёх файлов вернули 0. Непосредственно использовать review.log и full.tap. Запись npm-prefix в task3-details.log вместе с full.tap побайтно восстанавливает весь вывод npm. Проверки check-tap.py и `TZ=UTC node accept.mjs` вернули 0. Обе authorize приняли доказательства с тестовым разрешением и резервом, отклонили старый счётчик, совпадение времён и неверный хеш репетиции. SHA-256 inventory.log `276776428229b5f0e9aa3190967e1a796a7aa31a32c507d76cdf9ce9aae8b438`.

### Передача в Task 4 плана совместимости

Проверен 445b80c. Рабочая разница ограничена двумя отметками Task 3, дополнением этого журнала и пятью текстовыми доказательствами. Изменений исходных планов, передачи и установки нет. Для отчёта использовать опись и её порядок восстановления. На хосте остаются сверка прежнего запроса без повтора, нового назначения и запаса попыток, полномочий, неизменности состава, реальных служб и пробного восстановления резерва. При ожидании или потере ответа только статус исходного запроса. Для фиксации нужен подтверждённый applied. Решение и собственное ревью Worktree остаются открытыми.

- 2026-12-31 16:52 UTC Task 3: сделано — независимое ревью одобрило состав, единый полный прогон 2901/2901, доказательства проверены обоими операторами на стенде.

### Task 4 · фактический итог

```report-result
{
  "version": 1,
  "planId": "1f0c4e6b9ba784ae3641d7fcf7b5bab7439637a4a3ad3863ae2e3f306d9b6788",
  "at": "2026-12-31T16:57:00Z",
  "results": [
    {
      "key": "cycle-time-source-compatibility",
      "text": "Оба оператора выпуска проверяют точное сочетание Cycle Time с сохранёнными локальными правками."
    },
    {
      "key": "pult-operator-handoff-guide",
      "text": "Подготовлены опись доказательств и порядок приёмки, однократной передачи и возврата для оператора Пульта."
    }
  ],
  "checks": [
    {
      "text": "Независимое ревью точного состава",
      "status": "passed"
    },
    {
      "text": "Единый полный прогон 2901/2901, включая 11 условных и 9 новых проверок",
      "status": "passed"
    },
    {
      "text": "Две холодные репетиции по 6/6, права и сохранность данных на обеих парах",
      "status": "passed"
    },
    {
      "text": "Итоговый артефакт, ссылки, SHA-256 и восстановление доказательств",
      "status": "passed"
    },
    {
      "text": "Готовность и установка на рабочем хосте по исходному плану Пульта",
      "status": "skipped"
    }
  ],
  "findings": [
    "Отдельная фиксация результата требует подтверждённого applied. Открытые шаги могут исчерпать запас попыток.",
    "Прежний телефонный обработчик диспетчера вне веб-выпуска. Замечание по гостевому повтору и отдельная приёмка Worktree остаются открытыми."
  ],
  "nextSteps": [
    "В исходной задаче Пульта сверить статус прежнего запроса, новое назначение, разрешение, хост и пробное восстановление резерва.",
    "Передать новый запрос один раз при ready и подтвердить applied после выхода. Затем продолжить отдельную приёмку Worktree."
  ],
  "links": [
    {
      "text": "Инструкция для оператора Пульта",
      "href": "docs/cycle-compat-result.md"
    },
    {
      "text": "Проверенная опись и порядок восстановления",
      "href": "docs/evidence/2026-12-31-cycle-compat/inventory.log"
    },
    {
      "text": "Независимое ревью",
      "href": "docs/evidence/2026-12-31-cycle-compat/review.log"
    },
    {
      "text": "Исходный полный TAP",
      "href": "docs/evidence/2026-12-31-cycle-compat/full.tap"
    },
    {
      "text": "Репетиции обеих пар служб",
      "href": "docs/evidence/2026-12-31-cycle-compat/rehearsal.log"
    }
  ],
  "deployments": [],
  "client": {
    "results": [
      "Совместимость обновления с расчётом сроков и сохранение действующих настроек проверены.",
      "На стенде проверены права на повтор задач, возврат к предыдущей версии и сохранность данных."
    ],
    "nextSteps": [
      "Проверить резерв и установить обновление в согласованное окно.",
      "Подтвердить работу Пульта, доступ владельца и сохранность истории после установки."
    ]
  }
}
```

### Task 4 · проверка и передача

- 2026-12-31 16:57 UTC. Чистый исходный HEAD `7d72a77ffe67748d34afae1b4487e2fc293bcc1e`. Сверены README, оба исходных плана с журналами, обе инструкции, исходники операторов и правила отчёта. Дополнительной Spec и AGENTS.md в дереве нет. Рабочие изменения ограничены [артефактом](../cycle-compat-result.md), журналом, двумя галочками Task 4 и логом локальной проверки.
- [Лог локальной приёмки](../evidence/2026-12-31-cycle-compat/task4-check.log). Первый целевой тест упал на отсутствии артефакта, повтор 1/1, код 0. Отрицательный контроль отчёта сначала получил `unavailable` из-за относительного пути в тесте. Исправлен вызов парсера на абсолютный путь, как в Пульте. Повторный красный тест зафиксировал отсутствие `report-result`, после добавления блока 1/1, код 0. Итоговая проверка артефакта, плана и регрессий отчётов — 28/28, код 0. В логе сохранены точные команды, выпускные хеши и вывод.
- Сверены SHA-256 исходных логов и восстановленных байтов, имена и порядок 2901 результата, в том числе 11 условных и девять новых, код 0 исходного прогона. Хеши исполняемых файлов проекта, Node и зависимостей совпали с описью ревизии `445b80cd7e545fa301105c5db775dcb3f61f035d`. Независимое ревью и полный набор выполнены в Task 3. Task 4 меняет только документы, поэтому проверяет артефакты и чтение отчёта. Новый полный прогон и новая визуальная приёмка в этой задаче не требуются.
- Оператору исходной Task 4 Пульта передана [памятка](../cycle-compat-result.md#порядок-для-оператора-исходной-task-4-пульта). На хосте остаются сверка прежнего запроса, нового активного назначения и остатка попыток, полномочий, служб, резерва с пробным восстановлением, identity и preflight. Требуется отдельное подтверждение applied после выхода. Исходная задача Пульта остаётся открытой. Собственное ревью и решение по Worktree остаются в его плане. Живых команд, передачи запроса, изменения служб и выкладки в этой задаче не было.

- 2026-12-31 16:57 UTC Task 4: сделано — передана памятка оператору Пульта, сверены доказательства и записан итоговый блок отчёта.
