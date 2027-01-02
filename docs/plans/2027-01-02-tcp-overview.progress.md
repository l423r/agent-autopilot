# Прямой запрос Обзора при выпуске Пульта

### Task 1 · причина ранней проверки

- 2027-01-01 23:19 UTC. Риск остановки и ошибочного отката веб-службы при исправном медленном Обзоре. По [плану](2027-01-02-tcp-overview.md) preflight не дошёл до ready, status absent, handoff не выполнялся. На хосте ответ владельцу за 7752 мс, tcp-overview TimeoutError за 8003 мс, отдельно прямые HTTP 200 без systemCurator за 9855, 7934 и 8939 мс. В этом задании только изолированный стенд.
- Стартовый HEAD 9be2babaf8ba6eba3d40c28a700dd6ba8631f9c2 чистый. От базы 54cbae3e167dbe738bc273bc1853bc6738ebe95e отличаются лишь этот план и [запись Пульта](2026-12-29-pult-retry-owner.progress.md#task-4--сверка-передачи-1-января-2027-года). AGENTS.md, отдельной Spec и прежнего журнала задачи нет. Сверены README, [итоги Обзора](../overview-release-result.md), [совместимость](../cycle-compat-result.md), обе инструкции, планы и журналы, включая [подготовку](2027-01-01-overview-release.progress.md#task-2--подготовка-и-пакеты) и [замечание Worktree](2026-12-29-worktree-release.progress.md#блокирующее-замечание--гостевой-повтор). Прежний запрос не повторять.
- 23:20 UTC. [Готовность](../evidence/2027-01-02-tcp-overview/task1-ready.log), код 0. Исходный TMPDIR сохранён в WORKTREE_INPUTS. operator-ready уже присутствовал при проверке с ожиданием до 120 с. Сверены 15/15 входов, Node v22.23.3, lock и node_modules, Caddy 2.6.2, Git 2.43.0 и требуемые предки в истории из 617 коммитов. Запуск через stand, reap.py, ready, log, testlog из [стенда Обзора](../evidence/2027-01-01-overview-release/task1-stand.log) со сверкой SHA-256 и заменой пути каталога логов. Закрытые mount, PID, IPC и сеть только с loopback, временные /tmp, /run, /dev/shm, HOME, setsid, короткий TMPDIR=/tmp, локальные bare upstream, GIT_ALLOW_PROTOCOL=file и GIT_CONFIG_NOSYSTEM=1. Сборки приложения нет.
- Все запуски тестов ниже через TZ=UTC node --test с AUTOPILOT_TEST_KIND=targeted, --test-concurrency=1 --test-reporter=tap --test-reporter-destination=stdout --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" --test-reporter-destination=/tmp/progress.spec. Полные команды, точные шаблоны, имена тестов, время UTC, код возврата, HEAD, SHA-256 разницы git diff HEAD -- scripts test и шести файлов указаны в каждом логе. WORKTREE_INPUTS в команде обозначает исходный TMPDIR.

### Task 1 · воспроизведение и исправление

- 23:21 UTC. [Первый тест](../evidence/2027-01-02-tcp-overview/task1-red.log) web probe accepts slow TCP overview alone and after slow owner overview, 0/1, код 1. Настоящие probeAccess → checkAccess и fetch на loopback с временным портом. Первые семь GET успешны. На восьмом GET прямой сервер отправил начало JSON, оставшееся тело задержано на 13 с. Прежний таймер прервал чтение за 8098 мс от начала прохода. Запросов после восьмого нет.
- [Обработчик Обзора](../../web/server.mjs) вызывает [overviewAsync](../../lib/overview.mjs) в обоих случаях. Он собирает состояние, каталог, очередь, ресурсы, чаты и отчёты. Владелец дополнительно получает данные Куратора. Прежде только ownerGet задавал 20 с. Теперь [checkAccess](../../scripts/system-curator-release.mjs) назначает один сигнал на заголовки и тело каждому из двух GET Обзора только для [оператора Пульта](../../scripts/pult-retry-owner-release.mjs). Обе веб-версии имеют один и тот же прокси и используют ключ next, включая проверку возврата. Остальные вызовы и политики доступа сохранены. [Точный повтор и смежный тест](../evidence/2027-01-02-tcp-overview/task1-green.log) 23:21–23:22 UTC, 2/2, код 0.
- У дочернего probe прежние 90 с против суммы 2 × 20 + 10 × 8 = 120 с. После двух полных бюджетов на остальное остаётся до 50 с с учётом запуска. До него отдельно до 30 с на готовность PID и сокета, шаг 200 мс. systemctl до 120 с за вызов, Git и compatible до 15 с за вызов, systemd-run --no-block до 30 с. Опрос waiting каждые 2 с, keepAlive CLI раз в 60 с поддерживает цикл событий. Эти пределы не ограничивают весь выпуск. В [transferTask4 и advance](../../scripts/worktree-release.mjs) во время проверки удерживается блокировка каталога оператора. Снимок для Обзора берёт другую блокировку состояния. Вызовы validate и health происходят за пределами её критических секций, 10 с flock относятся только к захвату. Цикла ожиданий нет.
- 23:23 UTC. [Красные проверки допуска и диагностики](../evidence/2027-01-02-tcp-overview/task1-red-approval.log), 0/3, код 1. Оба оператора принимали TAP без нового результата, безопасного преобразования ошибки probeMessage ещё не было. После исправления [точный повтор и соседние проверки](../evidence/2027-01-02-tcp-overview/task1-green-approval.log), 6/6, код 0. Имена берутся из тех же проверенных байтов TAP. В диагностике только фиксированные метки этапов и общего таймаута, посторонний stderr подавлен. Проверено значение 90000 мс и срабатывание системного таймаута на дочернем процессе с тестовым сокращением до 250 мс.
- 23:24 UTC. [Загрузка обоих операторов](../evidence/2027-01-02-tcp-overview/task1-composition.log) с ws и отказ на [предыдущем полном TAP](../evidence/2027-01-01-overview-release/full.tap) 2904/2904, 1/1, код 0. [Отказы обоих маршрутов и переходы](../evidence/2027-01-02-tcp-overview/task1-faults.log), 2/2, код 0. Для зависания заголовков, тела и позднего окончания тела 20-секундный сигнал сокращён в тесте до 250 мс. Отдельно проверены обрыв, 401/403/500/503, редирект, неверный JSON, поля владельца, подмена пользователя, утечка systemCurator и доступ к журналу. Отказы 503 каждого маршрута до смены блокируют переход, после смены вызывают один возврат и проверку previous. При сбое возврата сохраняется защита. Обновлены инструкции [Пульта](../operations/2026-12-29-pult-retry-owner.md#сколько-ждать-проверки-обзора) и [Worktree](../operations/2026-12-29-worktree-release.md#сверка-cycle-time).

### Task 1 · итоговая проверка

- 2027-01-01 23:25:37–23:32:48 UTC. `TZ=UTC node --test test/system-curator-release.test.mjs test/pult-retry-owner-release.test.mjs test/worktree-release.test.mjs` с указанными выше репортёрами и одним тестовым процессом. [Единый лог и все имена](../evidence/2027-01-02-tcp-overview/task1-release.log), SHA-256 `507348b2164fe749c5fe7d44bb93e7a86b2236b5cb169d20dc43c1d9a7035e6a`. Код 0, 91/91, Пульт 11, Куратор 43, Worktree 37. Ошибок, пропусков, отмен и TODO нет. Проверены Caddy, холодные запуски на обеих парах, подмена пользователя, оба варианта CLI с защитой локальных правок, отказ при изменении привязок, потеря подтверждения, блокировки и возврат. Диагностики двух рабочих пакетов совпали с [предыдущей проверкой](../evidence/2027-01-01-overview-release/task1-release.log).
- Быстрый проход 37 мс. При задержке 13 с только у владельца 13103 мс, только у TCP 13039 мс, у обоих 26041 мс. В последнем случае интервалы для запросов 5 и 8 составили 13004 и 13007 мс, для прочих по 2–3 мс на стенде. Сверены порядок, заголовки идентификации и лимиты всех 12 GET без повторов. В обычном checkAccess все 12 по 8000 мс.
- 23:32:57 UTC. [Сверка TAP и хешей](../evidence/2027-01-02-tcp-overview/task1-verification.log), оба кода 0. Для проверки имён взяты позиции 1855–1863, 2228–2270, 2844–2879 прежнего полного TAP и три новых имени. Порядок и кратности совпали. В конце лога сохранены два исходника сверки в JSON.

### Передача в Task 2

Проверен HEAD `9be2babaf8ba6eba3d40c28a700dd6ba8631f9c2` с рабочими изменениями в scripts/{system-curator,pult-retry-owner,worktree}-release.mjs и test/{pult-retry-owner,worktree}-release.test.mjs. SHA-256 `git diff HEAD -- scripts test` равен `f61a961cc8fc46b8b2fe0c51cce23b953c89adfd49c6cffd0b176bda5fd25d38`. В коммит также входят две инструкции, логи, журнал и две отметки Task 1. Временные составы с ws по итоговому тесту Пульта 139 файлов, SHA-256 `cc48724b69cc2e79c9667dd85bcad815105d9bda1b8ebceae6fd68b7a43b91cd`, Worktree 138 файлов, SHA-256 `056ac1d988d3dc2c649027e8bd09670c43cd91bdc2fc0d4ae2f8e97ddfe2fa59`.

В новом полном TAP после web probe allows a 13 second owner overview and keeps every other deadline ожидаются по одному разу `web probe accepts slow TCP overview alone and after slow owner overview` и `web probe enforces the process deadline and reports only safe stages`. Перед operator requires live owner approval, matching version, fresh review and complete full TAP добавлен один `both current operators load with pinned ws and reject the previous overview TAP`. При неизменном остальном наборе ожидаются 2907 тестов.

Открытых вопросов по Task 1 нет. В Task 2 заново сверить входы, пакеты и описи, отдельно провести репетиции Пульта 11/11 на каждой паре, фактические замеры probe с 13 + 13 с, отказом TCP за пределом и при утечке, проверки прав и интерфейса. Независимое ревью и единый полный прогон закреплены за Task 3. Выпуск, повтор передачи, доступ к общим службам и изменения на рабочем хосте не выполнялись.

- 2027-01-01 23:33:27 UTC Task 1: сделано — оба запроса Обзора получили по 20 с при общем пределе 90 с, исключён допуск со старым TAP, прошли 91/91 целевых тестов.

- Для сохранения конечного пробела в выводе Chromium после git diff --cached --check лог готовности записан построчно в JSON. Восстановление через объединение декодированных строк без разделителей проверено побайтно. SHA-256 исходных байтов d59661d41068ae99fd65110263de0d2f88aac60eb156404c0c3319f79deff4a5.

### Task 2 · стенд и составы

- 2027-01-01 23:34 UTC. Исходный HEAD `7f1cdc9a6077c3063a8a44056b29c41a19d7b0b9` чистый. SHA-256 разницы scripts и test с 9be2bab и [лога 91/91](../evidence/2027-01-02-tcp-overview/task1-release.log) совпали с Task 1. От 54cbae3 вне docs изменены только три скрипта выпуска и два теста. Проверка нужна до выпуска из-за риска остановки веб-службы, неверного возврата и повтора без прав. AGENTS.md и отдельной Spec нет. Сверены README, [итоги Обзора](../overview-release-result.md), [совместимость](../cycle-compat-result.md), планы, журналы [проверки Обзора](2027-01-01-overview-release.progress.md#task-2--подготовка-и-пакеты), [Пульта](2026-12-29-pult-retry-owner.progress.md#task-3--итоговая-проверка-31-декабря-на-45f9b3b), [Worktree](2026-12-29-worktree-release.progress.md#блокирующее-замечание--гостевой-повтор) и обе инструкции.
- 23:35 UTC. [Готовность](../evidence/2027-01-02-tcp-overview/task2-ready.log), код 0. Исходный TMPDIR сохранён в WORKTREE_INPUTS, operator-ready на месте при ожидании до 120 с. Сверены 15/15 входов, Node 22.23.3, lock и node_modules, Caddy 2.6.2, Chromium 156, Git 2.43.0 и предки среди 618 коммитов. Стенд из [предыдущей проверки](../evidence/2027-01-01-overview-release/task2-stand.log) со сверкой SHA-256 исходников. Отдельные mount, PID, IPC и сеть без внешнего маршрута, loopback, временные /tmp, /run, /dev/shm, HOME, setsid, TMPDIR=/tmp, локальные bare upstream, GIT_ALLOW_PROTOCOL=file и GIT_CONFIG_NOSYSTEM=1. Отдельной сборки приложения нет. Тесты через TZ=UTC node --test с AUTOPILOT_TEST_KIND=targeted, --test-concurrency=1, репортёрами tap и AUTOPILOT_TEST_PROGRESS_REPORTER. Команды, UTC до мс, код, HEAD, хеши разницы и файлов в логах.
- 23:35:17–23:35:39 UTC. Написан временный тест `operator probe sequential owner and TCP 13000 ms`. На базе из `git archive 54cbae3 lib scripts web/system-curator.caddy` с ws и umask 077 [получен ожидаемый отказ](../evidence/2027-01-02-tcp-overview/task2-red.log), 0/1, код 1. После успешного Обзора владельца за 13 с checkAccess оборвал восьмой GET, прямой Обзор, на 21129 − 13129 = 8000 мс. В приложении требуемое исправление уже внесено в Task 1.
- 23:36:00–23:36:22 UTC. В отдельных каталогах 0700 с WORKTREE_OUTPUT и PULT_RETRY_OUTPUT последовательно `TZ=UTC node scripts/worktree-release.mjs prepare --isolated` — [Worktree](../evidence/2027-01-02-tcp-overview/task2-worktree.log), `TZ=UTC node scripts/pult-retry-owner-release.mjs prepare --isolated` — [Пульт](../evidence/2027-01-02-tcp-overview/task2-pult.log). [Опись и импорт](../evidence/2027-01-02-tcp-overview/task2-inventory.log) и [сравнение с 1 января](../evidence/2027-01-02-tcp-overview/task2-delta.log). Все четыре кода 0. Манифесты полностью совпали с 45f9b3b, previous 4160c5db общий, 328 файлов. Worktree next 3d185ef3, 332 файла и 17/17 модулей из a71befb0, версия d5c6a4c0. Веб-next 0cae5791, 328 файлов с одной заменой lib/worker-controls.mjs, версия 48315b26. Во всех пакетах 0400 и CLI d9649ea6. Операторы с ws из next совпали со сводкой Task 1, 138 и 139 файлов. Изменились только scripts/{pult-retry-owner,system-curator,worktree}-release.mjs.
- 23:36:22–23:36:49 UTC. На операторе из описи [точный повтор](../evidence/2027-01-02-tcp-overview/task2-green.log) `TZ=UTC node --test --test-name-pattern='^operator probe sequential owner and TCP 13000 ms$' budget.test.mjs`, 1/1, код 0. Пройдены 12 GET за 26153 мс, включая обе задержки по 13 с.

### Task 2 · однократная передача и возврат

- 23:36:49–23:38:51 и 23:38:58–23:41:01 UTC. Отдельно `TZ=UTC node scripts/pult-retry-owner-release.mjs rehearse --isolated` дважды на новых данных. Команда сама проходит обе пары за каждый запуск. [Первый](../evidence/2027-01-02-tcp-overview/task2-cold1.log) и [второй](../evidence/2027-01-02-tcp-overview/task2-cold2.log) по 11/11, фаза rehearsed. [Проверка первого](../evidence/2027-01-02-tcp-overview/task2-first.log) и [сверка имён и состояний обоих](../evidence/2027-01-02-tcp-overview/task2-cycles.log). Все четыре кода 0. На каждом диспетчере previous → next → next → previous, в каждом прогоне восемь разных PID Пульта. Модуль d9f9b5b2 → 3c61dbf4 → 3c61dbf4 → d9f9b5b2, вне Пульта и у диспетчера d9f9b5b2. Сверены trio, ro и inode, unit, Caddy, доступ, очередь, чаты, история и резерв.
- В [тесте потери ответа](../../test/pult-retry-owner-release.test.mjs#L369) одна передача, status waiting, вторая передача отклонена. До выхода задания и освобождения чата переключение исключено. После этого один запуск next и applied. В [проверках отказов](../../test/pult-retry-owner-release.test.mjs#L626) отказ до смены блокирует её, после смены выполняется один возврат и проверка previous. При провале проверки возврата защита остаётся. Управление systemd имитировалось, процессы веб-сервера и диспетчера запускались локально.

### Task 2 · отказ при позднем теле ответа

- 23:41:10–23:42:10 UTC. [Первая проверка через Caddy](../evidence/2027-01-02-tcp-overview/task2-probe-previous.log) `TZ=UTC node --test --test-name-pattern='^cold probe with dispatcher previous$' cold.test.mjs`, 0/1, код 1. После удачного прохода 13 + 13 с при задержке остатка тела TCP на 21 с оператор дошёл до 12 запросов вместо отказа на восьмом. Остановил приёмку. До проверки утечки и возврата в этом тесте дело не дошло, вторую пару ещё не запускал.
- 23:42–23:43 UTC. `TZ=UTC node --expose-gc gc.mjs` — [контроль](../evidence/2027-01-02-tcp-overview/task2-gc.log), `TZ=UTC node --expose-gc gcprobe.mjs` — [воспроизведение через probeAccess](../evidence/2027-01-02-tcp-overview/task2-gcprobe.log), коды диагностики 0. На Node 22.23.3 при принудительной сборке мусора после получения заголовков в probeAccess число обработчиков отмены fetch на сигнале упало с одного до нуля. Сигнал сработал, но позднее тело принято через 1064 мс при тестовом лимите 700 мс. Без сборки мусора отказ на 699 мс. Встроенный в Node Undici связывает внешний сигнал и AbortController запроса через WeakRef.
- 23:43:45–23:44:04 UTC. Расширил [регрессионный тест](../../test/pult-retry-owner-release.test.mjs#L625) для транспорта, утратившего обработчик отмены после начала ответа. `TZ=UTC node --test --test-name-pattern='^web probe rejects incomplete, invalid and untrusted overview responses$' test/pult-retry-owner-release.test.mjs` — [0/1](../evidence/2027-01-02-tcp-overview/task2-body-red.log), код 1, Missing expected rejection. В [checkAccess](../../scripts/system-curator-release.mjs#L562) только для обоих GET Обзора оператора Пульта тот же AbortSignal теперь управляет и чтением потока тела. Второго таймера нет. [Точный повтор](../evidence/2027-01-02-tcp-overview/task2-body-green.log) 1/1, код 0. Оба поздних тела отклонены. Имя теста и количество результатов сохранены.
- После правки исходные репетиции и описи операторов в зачёт не идут. Проверяемый индекс кода `git write-tree` — `edf9339c893c4dfad17fa3c268df3ccecf40a208`, HEAD 7f1cdc9 с изменениями scripts/system-curator-release.mjs и test/pult-retry-owner-release.test.mjs. SHA-256 `git diff HEAD -- scripts test` равен `e4dae94d22a4c37f87f475fa74d4ce869784aef0f9ef2d8ac98eb66c086994e7`. Дальше только результаты на этой версии.
- 23:44:33–23:45:12 UTC. В новых закрытых каталогах повторены обе команды prepare --isolated, [Worktree](../evidence/2027-01-02-tcp-overview/task2-final-worktree.log) и [Пульт](../evidence/2027-01-02-tcp-overview/task2-final-pult.log). [Импорт и опись из индекса](../evidence/2027-01-02-tcp-overview/task2-final-inventory.log), [повтор с принудительной сборкой мусора](../evidence/2027-01-02-tcp-overview/task2-final-gcprobe.log) и [сравнение](../evidence/2027-01-02-tcp-overview/task2-final-delta.log). Все пять кодов 0. На восьмом GET теперь TimeoutError через 700 и 701 мс. Все поля обоих манифестов и рабочие пакеты прежние. В операторах относительно 7f1cdc9 изменился только scripts/system-curator-release.mjs. Новые SHA-256 с ws для Worktree `07d460999320c253d2bdc4ea005516beb3deeb68a8834559ecf1055f1e9adc43` и Пульта `1bb35466613c19fd80c39851d78717b2983c61e993d206bc6a40741b2d94883b`.

### Task 2 · фактический probe после исправления

- 23:45:12–23:47:51 UTC. `TZ=UTC node --test --test-name-pattern='^cold probe with dispatcher previous$' cold.test.mjs` — [точный повтор](../evidence/2027-01-02-tcp-overview/task2-final-probe-previous.log) 1/1. Отдельно с `--test-name-pattern='^cold probe with dispatcher next$'` — [новая пара](../evidence/2027-01-02-tcp-overview/task2-final-probe-next.log) 1/1. [Повтор operator probe sequential owner and TCP 13000 ms](../evidence/2027-01-02-tcp-overview/task2-final-green.log) 1/1 за 26184 мс и [сверка замеров и имён](../evidence/2027-01-02-tcp-overview/task2-final-probes.log). Все четыре кода 0.
- Реальные Caddy, диспетчер и веб-процесс. Временный загрузчик открывает внутренний probe из описи Пульта, подставляет локальные пути и адреса. В каждом отдельном процессе действует предел 90000 мс, без ускорения таймеров. Стенд задерживает заголовки ответа владельцу и остаток тела прямого ответа на 13 с последовательно в одном проходе. Отдельные процессы моделируют задержку только TCP на 21 с и добавление systemCurator в прямой ответ после проверки, что сервер действительно скрыл поле. В обоих отрицательных случаях ожидаемый код дочернего процесса 1, метка web-probe-tcp-overview и ровно 8 запросов. При успехе выполнены все 12 GET, recoveryEnabled=true у владельца, прямой журнал вернул 403.

| Диспетчер | До смены | Владелец и TCP, интервалы | Процесс при 13 + 13 с | Отсечка TCP и весь процесс | Отказ при утечке | После возврата | Весь цикл |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| previous | 2162 | 13097 и 13044 | 26730 | 20005 и 20525 | 542 | 679 | 55059 |
| next | 2220 | 13100 и 13036 | 26626 | 20003 и 20513 | 560 | 670 | 55499 |

Время в мс. Весь цикл включает старт тестового диспетчера, смену веб-процессов, пять проверок и возврат. На каждом замере сверены идентичность процессов, монтирования, планы, решения, очередь, история запусков, непустой каталог чатов и текст сообщения. В этом тесте веб-процессы переключает стенд. Автоматический возврат проверяет отдельная репетиция оператора.

### Task 2 · повтор регрессий и репетиций на итоговых байтах

- 2027-01-01 23:47:58–23:54:59 UTC. Изменился общий checkAccess. После целевых повторов заново выполнен `TZ=UTC node --test test/system-curator-release.test.mjs test/pult-retry-owner-release.test.mjs test/worktree-release.test.mjs`. [Единый лог 91/91](../evidence/2027-01-02-tcp-overview/task2-final-release.log), SHA-256 `91f63e0274c63e38f5e5fe13ec7f600dda7ded7f5e2843e753966f4c386647d9`. [Сверка имён и хешей](../evidence/2027-01-02-tcp-overview/task2-final-release-check.log). Оба кода 0. Пройдены 11 тестов Пульта, 43 Куратора и 37 Worktree. Проверены оба поздних тела без обработчика fetch, защита от старого TAP, Cycle Time и локальных подмен. В тесте загрузки с ws получены те же хеши операторов 07d46099 и 1bb35466.
- 23:55:07–23:57:11 и 23:57:17–23:59:19 UTC. Заново отдельно `TZ=UTC node scripts/pult-retry-owner-release.mjs rehearse --isolated` с новыми данными в каждом запуске. [Первая репетиция](../evidence/2027-01-02-tcp-overview/task2-final-cold1.log) и [вторая](../evidence/2027-01-02-tcp-overview/task2-final-cold2.log) по 11/11, обе rehearsed. [Проверка первой](../evidence/2027-01-02-tcp-overview/task2-final-first.log), [общая сверка имён и состояний](../evidence/2027-01-02-tcp-overview/task2-final-cycles.log). Все четыре кода 0. Повторно подтверждены однократная передача, сохранение waiting при потере ответа, запрет повтора, один возврат при ошибке, блокировка при неподтверждённом возврате. На каждой паре previous → next → next → previous, в каждом прогоне восемь веб-PID, верные модуль и trio в процессе, прежний модуль снаружи и в диспетчере. В обоих запусках проверены отказы при потере обработчика отмены на обоих маршрутах.

### Task 2 · права и интерфейс

- 2027-01-01 23:59:32 – 2027-01-02 00:00:06 UTC. На каждой паре отдельно `TZ=UTC node --test --test-name-pattern='^only the owner can retry an external failure (before commit|after archival)$' test/git-stalls.test.mjs`, исходный файл без изменений. [Прежний диспетчер](../evidence/2027-01-02-tcp-overview/task2-final-previous.log) и [новый](../evidence/2027-01-02-tcp-overview/task2-final-next.log) по 2/2. [Сверка имён и всех 12 ответов](../evidence/2027-01-02-tcp-overview/task2-final-rights.log), все три кода 0. Остановки с externalHold создавал CLI Worktree next, так как previous ещё не ставит этот флаг. Проверены heartbeat, блокировка и идентичность выбранного диспетчера. Загрузчик подтвердил импорт lib/worker-controls.mjs из веб-next, SHA-256 3c61dbf4. В обоих сценариях гостю 403 без изменений, владельцу 200 с одним halted → idle и ростом версии на 1, повтору 409 без изменений. Запуски, список очереди и число внешних операций сохранены. Отказ телефону проверен в исправленном модуле, старый телефонный обработчик диспетчера вне веб-выпуска.
- 00:00:14–00:00:53 UTC. `BROWSER=1 TZ=UTC node --test --test-name-pattern='^owner login, status, history, queue and CLI with dispatcher (previous|next)$' visual.test.mjs`, [обе пары](../evidence/2027-01-02-tcp-overview/task2-final-visual-online.log), 2/2, код 0. Отдельный профиль Chromium, локальный интерфейс dummy без внешнего маршрута. До входа 401, после 200 с точным хешем trio. В обоих CLI status и queue list дали одинаковые четыре позиции, код 0. Раскрытие «Выполнено (1)» добавило четвёртую видимую запись. Сверены идентификатор успешного запуска и сохранность чатов и очереди после возврата.
- Открыл через view_image каждую из 16 картинок. На обеих ширинах читаются «Проверка отчёта», «Открыть очередь», номера 2–4 и «Успех» в истории. На телефоне нижняя часть последней карточки очереди продолжается ниже видимой области. На компьютере видны четыре проекта и кнопки управления очередью. Горизонтальной прокрутки и ошибок страницы нет. Остановка и пауза новых задач на Обзоре соответствуют состоянию стенда.

| Диспетчер и экран | После входа | Статус | Очередь | История |
| --- | --- | --- | --- | --- |
| previous · 390×844 | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-previous-390-login.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-previous-390-status.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-previous-390-queue.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-previous-390-history.png) |
| previous · 1440×900 | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-previous-1440-login.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-previous-1440-status.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-previous-1440-queue.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-previous-1440-history.png) |
| next · 390×844 | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-next-390-login.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-next-390-status.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-next-390-queue.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-next-390-history.png) |
| next · 1440×900 | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-next-1440-login.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-next-1440-status.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-next-1440-queue.png) | [PNG](../evidence/2027-01-02-tcp-overview/task2-final-next-1440-history.png) |

### Передача в Task 3

- 2027-01-02 00:01 UTC. [Повторная опись](../evidence/2027-01-02-tcp-overview/task2-final-after.log) и [сверка TAP, пакетов и снимков](../evidence/2027-01-02-tcp-overview/task2-final-checked.log), оба кода 0. Пакеты, манифесты, CLI, ws и обе копии операторов совпали до и после. Во всех зачётных TAP совпали имена и количества, ноль ошибок, отмен, пропусков и TODO. `python3 "$TMPDIR/pack.py"` вернул 0 при проверке 54 артефактов. Полные исходники стенда и сверок в [task2-stand.log](../evidence/2027-01-02-tcp-overview/task2-stand.log), SHA-256 `e75e8302ad19c73348544e8fa6f113f3bd3486abc94cc702fbc01c308ca58e52`. Строки JSON содержат name, sha256 и text. Восстановление в исходном TMPDIR, case/stand и final/stand указывают на изолированный корень проекта. В task2-ready.log и task2-probe-previous.log для сохранения концевых пробелов объединить декодированные JSON-строки без разделителей. SHA-256 восстановленных байтов `9234355677f806b4f20669168367c0cf246fa946d138f13d2cd53391b7ca6ed7` и `0f610476c9375f71673d70724ead20a2acc748d3261fcc6878005cc78672acd5`. Остальные логи сохранены напрямую.
- Проверены HEAD `7f1cdc9a6077c3063a8a44056b29c41a19d7b0b9` и указанные выше правки оператора и теста. Дополнительно в коммит входят только две отметки Task 2, продолжение журнала и доказательства task2-*. Для rehearsal.log взять результаты task2-final-* обеих репетиций, probe на каждой паре, прав и интерфейса со сверками. При ревью от 54cbae3 учесть изменение чтения тела и новые хеши операторов 07d46099 и 1bb35466. Прежние описи 056ac1d9 и cc48724b не подтверждают итоговую версию. Имена в полном наборе не изменились относительно сводки Task 1, ожидаются 2907 при неизменном остальном составе. Независимое ревью новой сессии и единый полный набор закреплены за Task 3.
- Открытых вопросов по стенду нет. Передачи на хост, установки и изменений общих служб не было. Прежний запрос не повторять. Подтверждение Пульта и замечание Worktree остаются в исходных планах.

- 2027-01-02 00:01:55 UTC Task 2: сделано — исправлено прерывание позднего тела Обзора, подтверждены 91/91, две репетиции 11/11, возврат, права 2/2 на каждой паре и 16 снимков.

### Task 3 · независимое ревью

- 2027-01-02 00:03 UTC. Новая сессия ревьюера `01a2d3b4-be5f-7150-bf8e-309ba11e8de0`, чистый HEAD `ba8151ab0581eb9c94b5012152b3e789869eb8bf`, база `54cbae3e167dbe738bc273bc1853bc6738ebe95e`. Ранний цикл нужен из-за риска остановки веб-службы, неверного возврата и гостевого повтора. Сверены README, [результат Обзора](../overview-release-result.md), [совместимость](../cycle-compat-result.md), оба исходных плана и журналы [Пульта](2026-12-29-pult-retry-owner.progress.md#task-4--сверка-передачи-1-января-2027-года) и [Worktree](2026-12-29-worktree-release.progress.md#блокирующее-замечание--гостевой-повтор), обе инструкции и [порядок полного набора](2027-01-01-overview-release.progress.md#task-3--независимое-ревью). Отдельной Spec и AGENTS.md нет. За пределами docs изменены только три скрипта выпуска и два теста. SHA-256 `git diff 54cbae3 HEAD -- scripts test` равен `af791ea051ce65a55a471c1305041008cb13d9beb85b9147975be9ecb3101c7a`. Разница с 7f1cdc9 и хеши шести файлов совпали с итогом Task 2.
- [Подробности](../evidence/2027-01-02-tcp-overview/task3-details.log) содержат команды, фильтры, исходники стенда и полные логи с кодами в записях JSON с name, bytes, sha256 и text. В WORKTREE_INPUTS сохранён исходный TMPDIR, operator-ready присутствовал при ожидании до 120 с. Сверены 15/15 входов, Node v22.23.3, lock и node_modules, Git 2.43.0 и 619 коммитов, Caddy 2.6.2, Chromium 156. Шесть пакетов X11 совпали с SHA-512 Ubuntu и предыдущей описью. Копия HEAD с историей в каталоге задания, локальные bare upstream, GIT_ALLOW_PROTOCOL=file, GIT_CONFIG_NOSYSTEM=1, отдельные mount, PID, IPC и сеть без внешнего маршрута, временные HOME, /tmp и /var/tmp, три CPU. Сборки приложения нет.
- 00:04:45–00:05:12 UTC. Отдельно `TZ=UTC node scripts/worktree-release.mjs prepare --isolated` и `TZ=UTC node scripts/pult-retry-owner-release.mjs prepare --isolated` с разными закрытыми каталогами, оба кода 0. Повторный импорт и сравнение audit.log, repeat.log, final-audit.log, все коды 0. Оба manifest, CLI d9649ea6, 17/17 и 1/1 модулей, ws и хеши операторов 07d46099 и 1bb35466 совпали с task2-final-after.log. Из 447d2d7 и трёх локальных строк восстановлен CLI 15021e52.
- 00:05:03 UTC. Написан тест состава `python3 verify.py old`. Ожидаемый код 1, запись red. Прежний TAP содержит 2904 результата. Не хватает ровно `web probe accepts slow TCP overview alone and after slow owner overview`, `web probe enforces the process deadline and reports only safe stages` и `both current operators load with pinned ws and reject the previous overview TAP`. До запуска закреплены позиции 8, 9 и 70 [итогового TAP 91/91](../evidence/2027-01-02-tcp-overview/task2-final-release.log), остальные имена и кратности сверены с предыдущим полным набором.
- С 00:05:22 UTC. `TZ=UTC node --test --test-concurrency=1 --test-name-pattern=… test/desktop-e2e.test.mjs test/pult-retry-owner-release.test.mjs test/worktree-release.test.mjs`, AUTOPILOT_TEST_KIND=targeted, TAP и репортёр задания. Точный фильтр всех 21 имён в pattern и логах. В target.log оба теста X11 упали до готовности D-Bus. После 12 успешных результатов процесс завершился с кодом 143 без итога, источник сигнала не установлен. Остались без результата три проверки подмены CLI и четыре проверки допуска и TAP. В uid.log воспроизведён отказ D-Bus при umask 0077 из-за недоступного временному UID passwd. С umask 0022 внутри изоляции D-Bus доступен. Опись panel-base.json также помещена рядом с panel-base в короткий TMPDIR для условного теста. Закрытые каталоги 0700, входы 0600.
- 00:08:23–00:11:30 UTC. Повтор again.log, 20/21, код 1. В `two live desktops keep separate Node progress through a failed test, reconnect and targeted retry` пропал индикатор ошибки. Копия репортёра из временной распаковки получала 0600. Проверка чтения тем же способом под временным UID в copy-red вернула 1. Новая копия того же HEAD с исходными правами всех файлов, репортёр 0644, copy-green вернул 0. Перепроверены входы и обе описи. Смена прав файлов копии затрагивала всю выборку. 00:11:38–00:14:49 UTC, final-target.log, 21/21, код 0. Имена в checked совпали с выборкой из ожидаемого набора. Пройдены два рабочих стола, допуск обоих операторов, пять web probe, девять проверок Cycle Time, состав с ws и проверки разбора TAP.
- 00:15:08.154 UTC. Первое одобрение, first/review.log. [Итог ревью](../evidence/2027-01-02-tcp-overview/review.log) и [репетиции](../evidence/2027-01-02-tcp-overview/rehearsal.log). Блокеров нет. Обе веб-версии используют тот же прокси. У GET 5 и 8 по одному сигналу на 20 с до конца тела даже при потере обработчика fetch. У прочих десяти прежние 8 с. После двух полных бюджетов из общих 90 с остаётся до 50 с с учётом запуска. Сумма индивидуальных пределов 120 с, возможен общий таймаут. Сверены challenge, права, безопасные метки этапов, снимок и повторная проверка исходников, границы блокировок, однократная передача, защита при неудачном возврате. Обе репетиции 11/11, права 2/2 на каждой паре, ответы 403, 200 и 409. В обоих циклах с Caddy пройдены 13 + 13 с, на 21 с и при утечке отказ на восьмом запросе. Проверены хеши 16 PNG, через view_image выборочно просмотрены очередь next 390 и история previous 1440. Видны позиции 2–4 и успешная проверка отчёта. Управление systemd имитировалось.

### Task 3 · полный набор и передача

- Для каждого запуска одна команда `AUTOPILOT_TEST_KIND=full TZ=UTC npm test -- --test-reporter=tap --test-reporter-destination=stdout --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" --test-reporter-destination=/tmp/progress.spec`. 00:15:09.554–01:23:00.251 UTC. [Первый полный лог](../evidence/2027-01-02-tcp-overview/task3-first-full.log#L15867), код 1, 2906/2907. Все имена на месте, отмен, пропусков и TODO нет. Только `200 KB renders under 200 ms` занял 210,35 мс при пределе 200 мс. С базой совпали web/markdown.mjs, тест и фикстура. 01:23:36–01:23:42 UTC. На тех же входах `TZ=UTC node --test --test-name-pattern='^(200 KB renders under 200 ms|pathological input renders fast)$' test/web-markdown.test.mjs` с обоими репортёрами и одним процессом, markdown.log, 2/2, код 0. Точная причина разброса времени не установлена. Порог, код и условия не менялись.
- 01:24:20.890 UTC. После точечного повтора заново сверены разница, проверенные файлы, ревью, репетиции и результаты, recheck.log, код 0. Итоговое одобрение at 1798853060890. 01:24:22.257–02:32:03.948 UTC. [Единый итоговый TAP](../evidence/2027-01-02-tcp-overview/full.tap), код 0, 2907/2907, верхний уровень 2882, вложенные 25, условные 11/11, новые 3/3. Имена, кратности, порядок и счётчики совпали. Ошибок, пропусков, отмен и TODO нет. Только владелец с задержкой 13 с — 13082 мс, только TCP — 13032 мс, оба — 26031 мс. Опись окружения и файлов до ревью, до и после каждого запуска совпала, SHA-256 `8d43fa544155775e0a4262d8b9546d0297858cbc5eb33a292ae660c451667971`.
- 02:32 UTC. `python3 verify.py npm.log`, `python3 pack.py`, `TZ=UTC node accept.mjs` и восстановление по [inventory.log](../evidence/2027-01-02-tcp-overview/inventory.log) завершились с кодом 0. Обе authorize приняли материалы на стенде с имитацией разрешения и резерва, отвергли старый счётчик, совпадение времён и неверный хеш репетиции. SHA-256 описи `9d83d2990b0275dd3e3f011f1c55073b3b245115f09c6c13b40e688917468adb`. Для оператора review.log и full.tap использовать напрямую. У rehearsal.log декодировать каждую JSON-строку и соединить без разделителей. Ожидаются 62040 байт, SHA-256 `88da770679f2a3103478d1d258a7ad67de5be79e05b3954863b65582f30dfe57`. В пустом каталоге побайтно сверены три доказательства и весь поток npm с префиксом из task3-details.log.

Для Task 4 проверен чистый ba8151a. Рабочие изменения ограничены шестью доказательствами, двумя отметками Task 3 и дополнением журнала. Установки, обращения к общим службам и повторной передачи не было. Прошлый запрос не повторять. Сверка статуса, нового назначения и состава, разрешение, резерв с пробным восстановлением, квитанция и фактическая версия остаются в исходном плане Пульта. Старый телефонный обработчик диспетчера вне веб-выпуска. Замечание по гостевому повтору, отдельное ревью и полный набор Worktree остаются открытыми.

- 2027-01-02 02:34:04 UTC Task 3: сделано — независимое ревью без блокеров, единый полный прогон 2907/2907, доказательства восстановлены и проверены обоими операторами на стенде.

### Task 4 · фактический итог

```report-result
{
  "version": 1,
  "planId": "d11f3a86fd3580529957eb6479970a50953f647865878a006f33ed5c6e017ba5",
  "at": "2027-01-02T02:38:50Z",
  "results": [
    {
      "key": "overview-deadlines",
      "text": "Оба запроса Обзора получили по 20 с на соединение и весь ответ при общем пределе 90 с."
    },
    {
      "key": "operator-evidence",
      "text": "Подготовлены проверенные составы операторов, доказательства и порядок допуска к выпуску Пульта."
    }
  ],
  "checks": [
    {
      "text": "Целевые регрессии выпуска 91/91",
      "status": "passed"
    },
    {
      "text": "Две репетиции выпуска и возврата по 11/11",
      "status": "passed"
    },
    {
      "text": "Оба медленных маршрута прошли вместе, превышение лимита и утечка отклонены на обеих парах",
      "status": "passed"
    },
    {
      "text": "Права гостя и владельца, устаревший повтор, по 2/2 на каждой паре",
      "status": "passed"
    },
    {
      "text": "Вход, статус, очередь и история при 390 и 1440 px на обеих парах",
      "status": "passed"
    },
    {
      "text": "Независимое ревью точной версии без блокеров",
      "status": "passed"
    },
    {
      "text": "Первый полный прогон 2906/2907, превышен порог времени рендеринга Markdown",
      "status": "failed"
    },
    {
      "text": "Точный повтор двух проверок Markdown 2/2",
      "status": "passed"
    },
    {
      "text": "Итоговый полный прогон после сверки и повторного одобрения 2907/2907",
      "status": "passed"
    },
    {
      "text": "Установка и возврат на рабочем хосте",
      "status": "skipped"
    }
  ],
  "findings": [
    "Общий предел 90 с может исчерпаться раньше суммы индивидуальных пределов 120 с.",
    "Отклонение времени рендеринга Markdown в первом полном прогоне ушло при точечном и общем повторе без правок. Причина разброса не установлена.",
    "Репетиции изолированы. Для рабочего хоста отсутствуют квитанция и сверка фактических версий.",
    "Ревью Worktree на фактически работающей паре и полный прогон этого выпуска ещё открыты."
  ],
  "nextSteps": [
    "Сверить статус исходных запросов Пульта без повторной передачи.",
    "После подтверждения допуска, точного состава и пробного восстановления резерва выполнить исходную Task 4 Пульта и сверить квитанцию и фактическую версию.",
    "После подтверждения Пульта провести собственные независимое ревью и полный прогон Worktree на точном составе, затем отдельно проверить его выпуск."
  ],
  "links": [
    {
      "text": "Измерения и порядок передачи",
      "href": "docs/tcp-overview-result.md"
    },
    {
      "text": "Опись версий и доказательств",
      "href": "docs/evidence/2027-01-02-tcp-overview/inventory.log"
    },
    {
      "text": "Независимое ревью",
      "href": "docs/evidence/2027-01-02-tcp-overview/review.log"
    },
    {
      "text": "Полный TAP 2907/2907",
      "href": "docs/evidence/2027-01-02-tcp-overview/full.tap"
    },
    {
      "text": "Репетиции обеих пар",
      "href": "docs/evidence/2027-01-02-tcp-overview/rehearsal.log"
    },
    {
      "text": "Проверка прав на обеих парах",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-rights.log"
    },
    {
      "text": "Визуальная проверка обеих пар",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-visual-online.log"
    },
    {
      "text": "После входа, 390 px, стенд с новым диспетчером",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-next-390-login.png"
    },
    {
      "text": "Статус, 390 px, стенд с новым диспетчером",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-next-390-status.png"
    },
    {
      "text": "Очередь, 390 px, стенд с новым диспетчером",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-next-390-queue.png"
    },
    {
      "text": "История, 390 px, стенд с новым диспетчером",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-next-390-history.png"
    },
    {
      "text": "После входа, 1440 px, стенд с новым диспетчером",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-next-1440-login.png"
    },
    {
      "text": "Статус, 1440 px, стенд с новым диспетчером",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-next-1440-status.png"
    },
    {
      "text": "Очередь, 1440 px, стенд с новым диспетчером",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-next-1440-queue.png"
    },
    {
      "text": "История, 1440 px, стенд с новым диспетчером",
      "href": "docs/evidence/2027-01-02-tcp-overview/task2-final-next-1440-history.png"
    }
  ],
  "deployments": [
    {
      "environment": "prod",
      "version": "48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be",
      "status": "unconfirmed",
      "at": "2027-01-02T02:38:50Z",
      "evidence": []
    },
    {
      "environment": "prod",
      "version": "d5c6a4c066f82e6089b0822a51c55f8f73608b0d38b78c0ed884b14d576596ba",
      "status": "unconfirmed",
      "at": "2027-01-02T02:38:50Z",
      "evidence": []
    }
  ],
  "client": {
    "results": [
      "Проверка выпуска Пульта выдержала два последовательных медленных ответа Обзора.",
      "На стенде проверены права доступа и восстановление прежней версии. Итоговый прогон прошёл 2907 из 2907 тестов."
    ],
    "nextSteps": [
      "Уточнить статус прежнего запроса и подтвердить работающую версию Пульта по итогам выпуска.",
      "После подтверждения Пульта отдельно проверить выпуск диспетчера."
    ]
  },
  "visuals": [
    {
      "page": "После входа",
      "width": 390,
      "build": "48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be",
      "after": 7
    },
    {
      "page": "Статус",
      "width": 390,
      "build": "48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be",
      "after": 8
    },
    {
      "page": "Очередь",
      "width": 390,
      "build": "48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be",
      "after": 9
    },
    {
      "page": "История",
      "width": 390,
      "build": "48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be",
      "after": 10
    },
    {
      "page": "После входа",
      "width": 1440,
      "build": "48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be",
      "after": 11
    },
    {
      "page": "Статус",
      "width": 1440,
      "build": "48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be",
      "after": 12
    },
    {
      "page": "Очередь",
      "width": 1440,
      "build": "48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be",
      "after": 13
    },
    {
      "page": "История",
      "width": 1440,
      "build": "48315b266d8beff23c7c70aad1ae8b252546988bc1308346192aa3cc3e0a84be",
      "after": 14
    }
  ]
}
```

### Task 4 · проверка артефактов и передача

- Стартовый HEAD `3b5779b749c141c86891687ddf6d700114fe5672` чистый. От проверенной ревизии `ba8151ab0581eb9c94b5012152b3e789869eb8bf` отличаются только документы и доказательства Task 3. Сверены README, результаты Обзора и Cycle Time, планы, журналы и инструкции обоих выпусков. AGENTS.md и отдельной Spec нет.
- Проверки артефактов через `TZ=UTC node --input-type=module - document` и `TZ=UTC node --input-type=module - report` сначала вернули 1 с ожидаемыми ошибками об отсутствии документа и блока для плана соответственно. Общая проверка на итоговых артефактах сверила байты доказательств, хронологию, TAP, разбор блока штатным парсером, ссылки и PNG. [Команда, лог и код](../evidence/2027-01-02-tcp-overview/task4-validation.log)
- В этом задании добавлены только [документ передачи](../tcp-overview-result.md), итоговый блок, лог проверки артефактов и две отметки Task 4. Исходники, зависимости, тестовая команда и составы из описи Task 3 совпадают. Новый прогон приложения не назначен. В итоговый блок включены восемь проверенных снимков веб-пакета на паре с новым диспетчером. [Матрица всех 16 снимков](#task-2--права-и-интерфейс)
- Дальше дежурный сверяет прежние запросы Пульта только по статусу и допускает исходную Task 4 при наличии нового назначения и действующего разрешения. Открыты хостовый резерв с пробным восстановлением, квитанция и фактическая версия Пульта. Затем открыты новое независимое ревью и полный набор Worktree, а также сверка его отдельного выпуска. Команды передачи, установка и возврат в этой задаче не выполнялись.

- 2027-01-02 02:39:22 UTC Task 4: сделано — переданы отчёт об операторе, проверенные доказательства и порядок допуска Пульта и Worktree. Рабочие выкладки не подтверждены.
