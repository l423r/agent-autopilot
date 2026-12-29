# Worktree для всех заданий диспетчера

## Task 1 · 2026-12-29

Старт с чистого 377c31ce84dba07d3f86879030a2baf41e3a4408, предок 0d92561 подтверждён. Отдельной Spec и AGENTS.md в дереве нет. Сверены README и [передача git-stalls](2026-12-28-git-stalls.progress.md), включая b61fd38. Исход внешней операции остаётся неизвестным, повтор запрещён. Проверен путь reserve → assignNext → prepareTask → runIteration → integratePanel → transfer → reconcile → deliver → finishWorkerRun, при рестарте recover и verifyResume.
Риск потери данных до изменения очистки — Git может удалить игнорируемые файлы даже при чистом статусе. После замены каталога или сбоя до подтверждения можно потерять чужую копию, индекс или единственную версию результата. Рано проверяем прерывание с локальными правками, независимым Worktree и закрытыми файлами на временном стенде.

Воспроизведение до очистки — [baseline](../evidence/2026-12-28-worktree-all/baseline.log). На чистом проекте без профиля и отправки cwd совпал с основной папкой. При прерывании с правками владельца сохранились оба индекса, отслеживаемые изменения, новые и игнорируемые файлы и независимая копия. Первая попытка [red](../evidence/2026-12-28-worktree-all/red.log) дополнительно показала EINVAL при синхронизации вывода репортера в /dev/null. Для повторов использован обычный файл. Ошибку экранирования тестового сценария в inputs-red исправили до проверки вложенного tmpBase в inputs-baseline.

Граница задачи — все автоматические назначения диспетчера после импорта очереди. Старый цикл до импорта, ручные операции, права, конфигурацию служб и лимиты не меняли. Для CLI и проверки зависимостей требуется приватное пространство монтирования Linux. Основной каталог и общие ссылки доступны только для чтения, запись для коммита оставлена в objects и собственной регистрации. Это ограничение для доверенного исполнителя. Графический режим со своим непривилегированным пользователем не получает новых прав на рабочую копию. При несовместимой конфигурации запуск прекращается.

Изменения тестового стенда — имитаторы находят служебные файлы по пути сценария, проект по общему каталогу Git. Изменения владельца выполняются извне, между сигналами исполнителя. После убийства процесса без подтверждённого завершения проверяем сохранность коммита в отдельной копии и отсутствие переноса. При потере ответа после открытия канала отправки требуется доказательство результата, слепой повтор запрещён. Для старых снимков проверяется отдельный путь восстановления.

Приёмка с остановкой при ошибках. В red-boundaries воспроизвели запись в проект и запуск при ошибках подготовки, в proof-red — двойную попытку отправки и подмену каталога, в clean-red и tmp-red — утрату файлов при очистке и остатки завершённых запусков. В fixture-red, owner-red, recovery-red, adjacent-red выявлены устаревшие предположения о cwd, доступе к основной копии и судьбе неподтверждённого коммита. После переноса тестовых сигналов на отдельные пути и исправления переменной в имитаторе панели повторили упавшие сценарии. В adjacent-retry обнаружили, что тест частоты обновлений учитывал две новые записи Git как прогресс. Для обеих квитанций проверили факт записи отдельно, исходный предел обновлений прогресса сохранён. Точечный burst прошёл.

Первая приёмка по группам плана — assignments 111/111, git 100/100, recovery 56/58. Два сбоя после SIGKILL проверки оператора (№19, №38). Из-за запрета слепого повтора не сохранялись подтверждённые этапы оператора с пустым diff. Восстановили проверку контрольной точки при остановке оператора с прежними условиями по входам, аренде чтения, отсутствию передачи и внешнего действия. Повтор operator по именам прошёл 6/6 с обоими сбоями. После этой правки отдельно повторяем все группы, ранние результаты не засчитываем.

### Свидетельства Task 1

Запуски из корня с установленными зависимостями, Linux, Node v22.23.3, Git 2.43.0, TMPDIR=/tmp, TZ=UTC, AUTOPILOT_TEST_KIND=targeted, временные проекты и локальные bare-репозитории. Сборка не требуется. В начале каждого полного лога записаны команда node --test, репортеры, HEAD, статус и SHA-256 изменённых исходников и тестов. Значение $name для файла репортера совпадает с именем лога без расширения. Аргумент --test-name-pattern передаётся одной строкой. В конце указан код выхода.

| Полный лог | Прошло / всего | Ошибки | Отмена / пропуск / TODO | Код |
|---|---:|---:|---:|---:|
| [red](../evidence/2026-12-28-worktree-all/red.log) | 1 / 2 | 1 | 0 / 0 / 0 | 1 |
| [baseline](../evidence/2026-12-28-worktree-all/baseline.log) | 1 / 2 | 1 | 0 / 0 / 0 | 1 |
| [red-boundaries](../evidence/2026-12-28-worktree-all/red-boundaries.log) | 0 / 4 | 4 | 0 / 0 / 0 | 1 |
| [first-green](../evidence/2026-12-28-worktree-all/first-green.log) | 6 / 6 | 0 | 0 / 0 / 0 | 0 |
| [fixture-red](../evidence/2026-12-28-worktree-all/fixture-red.log) | 0 / 4 | 4 | 0 / 0 / 0 | 1 |
| [fixture-green](../evidence/2026-12-28-worktree-all/fixture-green.log) | 4 / 4 | 0 | 0 / 0 / 0 | 0 |
| [inputs-red](../evidence/2026-12-28-worktree-all/inputs-red.log) | 0 / 1 | 1 | 0 / 0 / 0 | 1 |
| [inputs-baseline](../evidence/2026-12-28-worktree-all/inputs-baseline.log) | 2 / 3 | 1 | 0 / 0 / 0 | 1 |
| [inputs-green](../evidence/2026-12-28-worktree-all/inputs-green.log) | 3 / 3 | 0 | 0 / 0 / 0 | 0 |
| [proof-red](../evidence/2026-12-28-worktree-all/proof-red.log) | 0 / 2 | 2 | 0 / 0 / 0 | 1 |
| [recovery-red](../evidence/2026-12-28-worktree-all/recovery-red.log) | 2 / 11 | 9 | 0 / 0 / 0 | 1 |
| [proof-green](../evidence/2026-12-28-worktree-all/proof-green.log) | 7 / 7 | 0 | 0 / 0 / 0 | 0 |
| [owner-red](../evidence/2026-12-28-worktree-all/owner-red.log) | 1 / 9 | 8 | 0 / 0 / 0 | 1 |
| [recovery-retry](../evidence/2026-12-28-worktree-all/recovery-retry.log) | 8 / 11 | 3 | 0 / 0 / 0 | 1 |
| [recovery-panel](../evidence/2026-12-28-worktree-all/recovery-panel.log) | 3 / 3 | 0 | 0 / 0 / 0 | 0 |
| [owner-retry](../evidence/2026-12-28-worktree-all/owner-retry.log) | 9 / 9 | 0 | 0 / 0 / 0 | 0 |
| [clean-red](../evidence/2026-12-28-worktree-all/clean-red.log) | 5 / 9 | 4 | 0 / 0 / 0 | 1 |
| [clean-retry](../evidence/2026-12-28-worktree-all/clean-retry.log) | 9 / 9 | 0 | 0 / 0 / 0 | 0 |
| [tmp-red](../evidence/2026-12-28-worktree-all/tmp-red.log) | 0 / 2 | 2 | 0 / 0 / 0 | 1 |
| [tmp-retry](../evidence/2026-12-28-worktree-all/tmp-retry.log) | 9 / 9 | 0 | 0 / 0 / 0 | 0 |
| [adjacent-red](../evidence/2026-12-28-worktree-all/adjacent-red.log) | 1 / 8 | 7 | 0 / 0 / 0 | 1 |
| [assignments](../evidence/2026-12-28-worktree-all/assignments.log) | 111 / 111 | 0 | 0 / 0 / 0 | 0 |
| [adjacent-retry](../evidence/2026-12-28-worktree-all/adjacent-retry.log) | 7 / 8 | 1 | 0 / 0 / 0 | 1 |
| [burst](../evidence/2026-12-28-worktree-all/burst.log) | 1 / 1 | 0 | 0 / 0 / 0 | 0 |
| [adjacent](../evidence/2026-12-28-worktree-all/adjacent.log) | 8 / 8 | 0 | 0 / 0 / 0 | 0 |
| [regressions](../evidence/2026-12-28-worktree-all/regressions.log) | 231 / 231 | 0 | 0 / 0 / 0 | 0 |
| [compat](../evidence/2026-12-28-worktree-all/compat.log) | 6 / 6 | 0 | 0 / 0 / 0 | 0 |
| [git](../evidence/2026-12-28-worktree-all/git.log) | 100 / 100 | 0 | 0 / 0 / 0 | 0 |
| [recovery](../evidence/2026-12-28-worktree-all/recovery.log) | 56 / 58 | 2 | 0 / 0 / 0 | 1 |
| [operator](../evidence/2026-12-28-worktree-all/operator.log) | 6 / 6 | 0 | 0 / 0 / 0 | 0 |
| [adjacent-final](../evidence/2026-12-28-worktree-all/adjacent-final.log) | 8 / 8 | 0 | 0 / 0 / 0 | 0 |
| [compat-final](../evidence/2026-12-28-worktree-all/compat-final.log) | 6 / 6 | 0 | 0 / 0 / 0 | 0 |
| [assignments-final](../evidence/2026-12-28-worktree-all/assignments-final.log) | 111 / 111 | 0 | 0 / 0 / 0 | 0 |
| [regressions-final](../evidence/2026-12-28-worktree-all/regressions-final.log) | 231 / 231 | 0 | 0 / 0 / 0 | 0 |
| [git-final](../evidence/2026-12-28-worktree-all/git-final.log) | 100 / 100 | 0 | 0 / 0 / 0 | 0 |
| [recovery-final](../evidence/2026-12-28-worktree-all/recovery-final.log) | 58 / 58 | 0 | 0 / 0 / 0 | 0 |

Итоговые команды с указанными выше репортерами, в каждой группе сверены все имена и счётчики TAP, пропусков, отмен, TODO и ошибок нет.

- `TZ=UTC node --test test/worktree-all.test.mjs test/parallel-runner.test.mjs test/parallel-development.test.mjs` — [111/111](../evidence/2026-12-28-worktree-all/assignments-final.log).
- `TZ=UTC node --test test/git-isolation.test.mjs test/git-stalls.test.mjs test/git-delivery.test.mjs` — [100/100](../evidence/2026-12-28-worktree-all/git-final.log).
- `TZ=UTC node --test test/recovery-resume.test.mjs test/curator-git-proof.test.mjs` — [58/58](../evidence/2026-12-28-worktree-all/recovery-final.log).
- Смежные команды и выборки по именам в заголовках логов — [пульт и прогресс 8/8](../evidence/2026-12-28-worktree-all/adjacent-final.log), [совместимость 6/6](../evidence/2026-12-28-worktree-all/compat-final.log), [состояние, очередь, квоты, Git, очистка и доступ 231/231](../evidence/2026-12-28-worktree-all/regressions-final.log).

- 2026-12-29 02:58 UTC Task 1: сделано — диспетчер изолирует назначения в detached Worktree, хранит неподтверждённую работу и восстанавливает безопасную очистку после подтверждения.

### Передача в Task 2

Проверенная основа 377c31ce84dba07d3f86879030a2baf41e3a4408 с изменениями этого коммита. SHA-256 патча `git diff --cached -- README.md lib test` до коммита — `5374344f4fa8e896e11cf60c4b5f49913b73c7db5f731b37cb3d115aefb57b73`. Во всех шести итоговых запусках совпали SHA-256 всех 21 файла. План, этот журнал и полные логи добавлены в том же коммите. Сверять по runId, reports.checkout, reports.isolation, reports.proof, reports.cleanup и delivery. Права, живая очередь, службы и выкладка не менялись.

Открыто по плану — три сквозных прогона на новых данных в Task 2. Независимое ревью и npm test отнесены к Task 3. До установки проверить возможность unshare и mount в окружении службы без расширения её прав. Открытый внешний исход git-stalls остаётся на отдельной сверке.

## Task 2 · 2026-12-29

Исходный HEAD `aa131164c0700b39317ad4f761de8ef9908437e9`, дерево чистое, 0d92561 и Task 1 (53cfd02) в истории. Сверены передача Task 1, [журнал git-stalls](2026-12-28-git-stalls.progress.md), ссылки, [восстановление по README](../../README.md#рабочая-копия-задания-и-место-на-диске), актуальные dispatcher, worker-panel, worker-transfer, worker-git, git-delivery, recovery-resume и queue. Учтены последующие изменения Пульта в aa13116. Отдельной Spec и AGENTS.md в дереве нет.

Добавлен [сквозной тест](../../test/worktree-all-e2e.test.mjs). Из корня, Linux x86_64, Node v22.23.3, Git 2.43.0, Chromium 156.0.8078.4, Caddy 2.6.2, зависимости проекта, без сборки. Каждый тест создаёт временные репозитории. Доставку имитирует локальный fetch в bare upstream. Во всех запусках TZ=UTC, короткий TMPDIR внутри дерева, AUTOPILOT_TEST_KIND=targeted, TAP и репортёр Пульта. Полные команды, хеши, время и коды выхода в логах. Убраны только пробелы в концах строк.

- `TZ=UTC node --test --test-name-pattern='^clean projects deliver successive tasks from distinct detached checkouts$' test/worktree-all-e2e.test.mjs` — [отрицательный контроль](../evidence/2026-12-28-worktree-all/e2e-red.log) 0/1, выход 1. Через registerHooks загружены семь изменённых в Task 1 модулей lib из 377c31ce84dba07d3f86879030a2baf41e3a4408. Рабочий каталог исполнителя совпал с основной папкой временного проекта A. Без подстановки на текущем коде [тот же тест](../evidence/2026-12-28-worktree-all/e2e-green.log) 1/1, выход 0.
- `TZ=UTC node --test test/worktree-all-e2e.test.mjs` — после добавления остальных сценариев [6/6](../evidence/2026-12-28-worktree-all/e2e-matrix.log), выход 0.
- `TZ=UTC node --test test/worktree-all-e2e.test.mjs test/git-isolation-e2e.test.mjs test/curator-git-e2e.test.mjs` — три отдельных прогона на новых данных.

| TMPDIR | Полный TAP | Время | Код | Ошибки / отмены / пропуски / TODO |
| --- | --- | ---: | ---: | --- |
| $PWD/A | [20/20](../evidence/2026-12-28-worktree-all/e2e-series-1.log) | 84,775 с | 0 | 0 / 0 / 0 / 0 |
| $PWD/B | [20/20](../evidence/2026-12-28-worktree-all/e2e-series-2.log) | 84,396 с | 0 | 0 / 0 / 0 / 0 |
| $PWD/C | [20/20](../evidence/2026-12-28-worktree-all/e2e-series-3.log) | 83,809 с | 0 | 0 / 0 / 0 / 0 |

В каждом запуске сверены имена 6 новых сценариев, 9 тестов изоляции Git и 5 проверок Куратора. Сопоставлены регистрации git worktree list --porcelain до, во время и после работы, история родителей, SHA обеих сторон, индекс и содержимое. После остановок verified, checking и finished у изменённого проекта сохранились правки владельца в индексе, на диске и новый файл. Каждая доставка A, A, B прошла один раз. Следующая задача A стартовала от доставленного SHA. После завершения остались только основные деревья. При SIGKILL до переноса новая попытка по resumeOf продолжила исходную копию с разными версиями файла в индексе и на диске, черновиком и журналом.

В модели конфликта руководств АС СИТС владелец изменил два тех же файла до выхода исполнителя. После рестартов сохранились обе версии, побайтно прежний индекс владельца и связь спорной копии с runId. Ветка и upstream A не сдвинулись, отправка прошла только для B. В смежных lost и stalled на четыре принятых коммита пришлось четыре попытки.

- 2026-12-29 04:55 UTC Task 2: сделано — проверен полный цикл двух проектов с конфликтом, восстановлением и очисткой, три отдельных прогона по 20/20.

### Передача в Task 3

Проверен HEAD `aa131164c0700b39317ad4f761de8ef9908437e9` с новым test/worktree-all-e2e.test.mjs, SHA-256 `6f6601713f7a80025d1a5274d98ef1d7357bb21635f3fcf6e8f014ff1774cd9b`. В коммит также включены план, журнал и шесть логов. Реализация и зависимости не менялись. Далее по плану независимое ревью в новой сессии и полный npm test на итоговой версии. Вопросов по стенду нет. Перед установкой остаётся проверка unshare и mount в окружении службы. Исход внешней операции git-stalls по-прежнему требует отдельной сверки. Живые службы, очередь и выкладка не затрагивались.

## Task 3 · 2026-12-29

Исходный HEAD 190ede7aae742abed1837cbeb5670e9a9a86dcc3, дерево чистое. Сверены предок 0d92561, изменения 53cfd02 и 6769b04, последующие изменения Пульта, README, передача Task 2 и [журнал git-stalls](2026-12-28-git-stalls.progress.md). Отдельной Spec и AGENTS.md в дереве нет. Первый независимый ревьюер в новой сессии проверил назначения, перенос, восстановление, доставку и очистку, подтвердил шесть итоговых TAP Task 1 (514 выполнений) и три серии по 20 Task 2. Проверка 190ede7 выявила пять замечаний.

Ранняя проверка перед изменением очистки и пути графического запуска нужна из-за риска потери чужого файла, переноса при работающем процессе и расширения доступа. На локальном стенде [проверка готовности](../evidence/2026-12-28-worktree-all/review-smoke.log) 1/1. [Первая загрузка тестов](../evidence/2026-12-28-worktree-all/review-red.log) не засчитана из-за экранирования shell-переменной. После исправления теста [воспроизведение](../evidence/2026-12-28-worktree-all/review-repro.log) 0/5, код 1. После SIGTERM повторилась отправка, при живом помощнике в отдельной группе изменился HEAD, в момент удаления пропал поздний .env, пустой HOME скрыл пути основной учётки и автора Git, графическое назначение остановилось до регистрации PID.

После SIGTERM и остановки по тайм-ауту открытая отправка остаётся в sending без признака закрытого канала. Сверяем удалённую вершину, повтор при неизвестном исходе исключён. Для обнаружения потомков после setsid проверяем приватное монтирование временного каталога. Графический запуск сверяет назначение по исходному проекту и подтверждённое дерево по регистрации. Сохранили непривилегированный UID и изоляцию Git, протестированы X11 и needs-decision без доступа к окружению владельца. Под обычным CLI передаются путь к настройкам выбранной учётки и параметры автора Git. Вход в живую учётку не выполнялся.

- [Повтор четырёх имён](../evidence/2026-12-28-worktree-all/review-retry1.log) 4/4. [Проверка очистки](../evidence/2026-12-28-worktree-all/review-move-red.log) 0/2 до исправления, выход 1. Перемещаем зарегистрированную копию под отдельное имя перед последней сверкой. При позднем изменении сохраняем дерево, после сбоя между перемещением и удалением проверяем исходную регистрацию и отпечатки ещё раз. [Повтор шести имён](../evidence/2026-12-28-worktree-all/review-retry2.log) 6/6.
- Стенд из корня текущего изолированного дерева, Linux x86_64, CPU 0–2, Node v22.23.3, npm 10.9.9, Git 2.43.0, playwright-core 1.64.1, pngjs 7.0.0, ws 8.23.4, Chromium 156.0.8078.4, Caddy 2.6.2, Xvfb 1440×900. Сборка не требуется. X11-утилиты из пяти пакетов распакованы локально с проверкой SHA-512 из описи Ubuntu и смонтированы только внутри стенда. Изолированы mount, PID с setsid, IPC и сеть без внешнего маршрута. Тестовые HOME=/tmp/home, TMPDIR=/var/tmp размещены внутри дерева, TZ=UTC, GIT_CONFIG_NOSYSTEM=1, GIT_ALLOW_PROTOCOL=file. У исходников внутри стенда отдельные пустые метаданные Git вместо доступа к общей регистрации, тестовые проекты со своей историей и локальным bare upstream. Версия и патч фиксируются из текущего Worktree до запуска. В логах REPORTER обозначает "$AUTOPILOT_TEST_PROGRESS_REPORTER", второй репортёр пишет в /tmp/progress.spec, AUTOPILOT_TEST_KIND=targeted либо full. Строки логов закодированы JSON по одной, их декодирование и конкатенация побайтно восстанавливают полный вывод. Для каждого запуска указаны время UTC, команды, хеши, набор изменённых проверяемых файлов и код выхода.

### Проверки перед повторным ревью

HEAD 190ede7 с изменениями README.md, lib/desktop-session.mjs, lib/git-delivery.mjs, lib/recovery-resume.mjs, lib/runner.mjs, lib/worker-panel.mjs и test/worktree-all.test.mjs. SHA-256 `git diff HEAD -- lib test README.md` равен `80ddc160de20dfc2968c656c416e302152a61ce35bd33ce9058a7362cf8fcdf5` во всех восьми запусках. Код выхода 0, имена тестов и кратности сверены, в каждом TAP fail, cancelled, skipped и todo равны нулю.

- `TZ=UTC node --test --test-name-pattern='^(interrupted transport|detached helper|restart reclaims|late ignored file|primary CLI|graphical assignment)' test/worktree-all.test.mjs` — [6/6](../evidence/2026-12-28-worktree-all/review-r1-corrections.log).
- `TZ=UTC node --test test/desktop-session.test.mjs test/runner.test.mjs test/accounts.test.mjs test/docs.test.mjs test/curator-git-delivery.test.mjs` — [113/113](../evidence/2026-12-28-worktree-all/review-r1-adjacent.log).
- `TZ=UTC node --test test/worktree-all.test.mjs test/parallel-runner.test.mjs test/parallel-development.test.mjs` — [117/117](../evidence/2026-12-28-worktree-all/review-r1-assignments.log).
- `TZ=UTC node --test test/git-isolation.test.mjs test/git-stalls.test.mjs test/git-delivery.test.mjs` — [100/100](../evidence/2026-12-28-worktree-all/review-r1-git.log).
- `TZ=UTC node --test test/recovery-resume.test.mjs test/curator-git-proof.test.mjs` — [58/58](../evidence/2026-12-28-worktree-all/review-r1-recovery.log).
- `TZ=UTC node --test test/worktree-all-e2e.test.mjs test/git-isolation-e2e.test.mjs test/curator-git-e2e.test.mjs` — [20/20](../evidence/2026-12-28-worktree-all/review-r1-e2e-1.log), [20/20](../evidence/2026-12-28-worktree-all/review-r1-e2e-2.log), [20/20](../evidence/2026-12-28-worktree-all/review-r1-e2e-3.log) на новых данных. В каждой серии после остановок verified, checking и finished три доставки A,A,B и ноль оставшихся завершённых копий. Сверены разные исходные и конечные SHA.

В полном npm test есть тесты с зафиксированными старыми версиями файлов. Для них добавлен локальный набор объектов истории от HEAD (569 коммитов) только для чтения в изолированных метаданных, без доступа к основной копии. Сверены SHA и хеш разности внутри и снаружи стенда. Целевые группы Worktree используют свои временные проекты и не зависят от этих объектов. Проверка готовности `TZ=UTC node --test --test-name-pattern='^reconstruct the installed inventory from Git, dependencies and four private checksums$' test/panel-update-release.test.mjs` — [1/1](../evidence/2026-12-28-worktree-all/review-history.log) и после уточнения маски хеширования файлов стенда [1/1](../evidence/2026-12-28-worktree-all/review-pinned.log).

Повторное независимое ревью в новой сессии проверило запуск, восстановление, перенос и удаление, совместимость, гонки, все пять замечаний и 454/454 выполнения в восьми логах, дополнительно 1/1 с входом истории. Блокирующих замечаний нет. К полному прогону допущена разность 80ddc160 при SHA-256 перечня хешей исходников, скриптов, зависимостей по lockfile и тестов `91c1858fd76e8da920ebd54eaad842d636f7c112a5eb27cdb653bad7348d6e7a`. Ожидается 2663 теста по именам и кратностям, включая вложенные. К 2620 из [предыдущего полного TAP](../evidence/2026-12-28-git-stalls/full-final.log) добавились 11 workspace-api, 20 worktree-all, 6 worktree-all-e2e и ещё 6 проверок замечаний. Условные проверки закрытой установки с PANEL_BASE_TEST и NIGHTLY_BASE_DIR планом не назначены.

### Первый полный прогон и исправления

29 декабря 07:31:19–08:29:03 UTC, SHA 190ede7 и разность 80ddc160. `AUTOPILOT_TEST_KIND=full TZ=UTC npm test -- --test-reporter=tap --test-reporter-destination=stdout --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" --test-reporter-destination=/tmp/progress.spec` — [полный лог](../evidence/2026-12-28-worktree-all/review-full1.log), SHA-256 исходного вывода `e47839a3c0bcafb21f8397eec3057669b5bd8a2de7793842aadf3eef84d8d67f`. Код 1, 1..2638, tests 2663, suites 0, pass 2656, fail 7, cancelled 0, skipped 0, todo 0, duration_ms 3459553.535723. Сверены все имена и кратности, незапущенных нет. Приёмку остановили и дождались выхода.

- №762. Имитатор в test/decision-api.test.mjs записывал свидетельство в родительский каталог Worktree вместо каталога сценария. Путь задан относительно __dirname, добавлена проверка отсутствия следов выполнения текста ответа также рядом с обеими копиями.
- №2177 и 2202. Один тест длинного чата зарегистрирован напрямую и через trio-visual. В aa13116 первая страница стала содержать 50 сообщений, что подтверждают [тест рабочего пространства](../../test/workspace-api.test.mjs#L287) и разность web/index.html относительно b61fd38. Теперь проверяем 50 сообщений, нажатие кнопки догрузки и все 60 сообщений, сохраняя проверку черновика и положения.
- №2218 и 2219. Сверены Git и файл страницы. Указанная правка aa13116 — единственное изменение web/index.html с b61fd38, SHA-256 сменился с ec4e4536 на 6da4af63. В trio-visual закрепили точную проверенную версию для файла и HTTP и включили догрузку перед проверкой клавиатуры. Сравнения и 14 эталонов сохранены.
- №2118. До ответа на асинхронный фильтр видны оба проекта. Наличие b не доказывало завершение запроса. В test/system-curator-web.test.mjs сначала проверяем наличие a, затем его удаление из DOM и отображение b.
- №2261. Обработчик последнего запроса Обзора в test/unified-shell.test.mjs не смог разобрать пустой ответ. При возврате фокуса тест мог закрыть сервер и прокси до завершения route.fetch. Добавлено ожидание завершения обработчиков перед выходом, ошибки разбора по-прежнему прерывают проверку. Точную причину пустого ответа и падение №2118 при точечном повторе воспроизвести не удалось.

`TZ=UTC node --test --test-name-pattern='<точные имена в логах>' test/decision-api.test.mjs test/system-curator-web.test.mjs test/trio-chat.test.mjs test/trio-visual.test.mjs test/unified-shell.test.mjs` — [повтор до правки](../evidence/2026-12-28-worktree-all/review-failures.log) 2/6, код 1, [после](../evidence/2026-12-28-worktree-all/review-fixed.log) 6/6, код 0. Для №2218 выборка по имени невозможна, все снимки создают предыдущие сценарии файла в новом каталоге одного процесса. Проверяем минимальную группу trio-visual целиком. Исправления после полного прогона затронули только пять тестовых файлов. Рабочий код, зависимости, эталоны, права и интерфейс неизменны.

### Проверки после исправления тестов

Патч `git diff HEAD -- lib test README.md` на том же HEAD теперь имеет SHA-256 `d6b039d323131df009f685ce3254cbbd0fdf5aa4e5c0363f14526026a0f67cea`. Отдельно сверен исходный состав `git diff HEAD -- lib test/worktree-all.test.mjs README.md`, хеш 80ddc160 без изменений. Все семь упавших имён с учётом повторов исполнены. В успешных проверках код 0, ошибок, отмен, пропусков и TODO нет.

- `TRIO_SCREENS=/tmp/shots TZ=UTC node --test test/trio-visual.test.mjs` — [22/22](../evidence/2026-12-28-worktree-all/review-visual.log). Сверены размеры и хеши 14 пар изображений, в браузере проверены контрольная сумма страницы, догрузка истории, клавиатура и черновик. Глазами просмотрены снимки чата на 390 и 1440 px, 360×800 и 360×460. Поле ввода и отправка видны. На стенде в чате показано сообщение о недоступности обсуждения без входа. Реальные учётки и сервисы не подключались.
- `TZ=UTC node --test test/decision-api.test.mjs test/system-curator-web.test.mjs test/trio-chat.test.mjs test/unified-shell.test.mjs test/workspace-api.test.mjs` — [прерывание после 8 тестов](../evidence/2026-12-28-worktree-all/review-related.log). В 08:35 UTC оболочка завершилась с кодом 143, итог TAP не сформирован. Источник SIGTERM не установлен. Проверены доступность unshare, зависимостей, репортёра, неизменность патча и отсутствие активного запуска. На новом стенде повторена вся прерванная группа, в том числе оставшиеся 42 проверки — [50/50](../evidence/2026-12-28-worktree-all/review-related2.log). Имена точно совпали с пятью файлами.
- `TZ=UTC node --test --test-name-pattern='^(owner can use the monitor on the Overview and guest sees no card|Task 3 · графики используют широкую область и обновляются на телефоне)$' test/system-curator-web.test.mjs test/unified-shell.test.mjs` — три отдельных повтора [2/2](../evidence/2026-12-28-worktree-all/review-repeat-1.log), [2/2](../evidence/2026-12-28-worktree-all/review-repeat-2.log), [2/2](../evidence/2026-12-28-worktree-all/review-repeat-3.log). В каждом исполнены оба имени.

Третий независимый ревьюер в новой сессии проверил все пути Worktree и неизменность патча 80ddc160, сопоставил пять тестовых файлов с семью падениями, перепроверил контрольную сумму страницы, проверки приватности и 14 пар изображений. Девять логов совпали с исходными выводами, 84/84 выполнения после исправлений подтверждены без учёта прерванной попытки. Ослабления тестов и существенных замечаний нет. К повторному полному npm test допущена разность d6b039d3 с суммой перечня хешей 4c5380bf33b1d3a92d9363bc554b012254b203388ff5a8e434837a8633ede281. Перед запуском обе суммы и HEAD перепроверены.

### Итоговый полный прогон и передача в Task 4

29 декабря 2026, 08:41:56–09:40:08 UTC, в той же изолированной среде с историей Git, без фильтров. `AUTOPILOT_TEST_KIND=full TZ=UTC npm test -- --test-reporter=tap --test-reporter-destination=stdout --test-reporter="$AUTOPILOT_TEST_PROGRESS_REPORTER" --test-reporter-destination=/tmp/progress.spec` — [полный итоговый лог](../evidence/2026-12-28-worktree-all/review-full2.log), код 0. SHA-256 исходного вывода `38f7d23365ca3c415b52ec49910ba7c28e4d16f6d03b1d1054939d3e413ad996`. Побайтное восстановление сверено. Все ожидаемые имена и кратности совпали, включая семь прежних падений и 25 вложенных тестов. Результат одного запуска, 58 минут 7,769 с по TAP.

```text
1..2638
# tests 2663
# suites 0
# pass 2663
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 3487768.836012
```

Проверен HEAD `190ede7aae742abed1837cbeb5670e9a9a86dcc3` с патчем `d6b039d323131df009f685ce3254cbbd0fdf5aa4e5c0363f14526026a0f67cea`. Перед запуском и после него перечень хешей 4c5380bf совпал. В коммит включены README, пять модулей lib, шесть тестовых файлов, отметки Task 3, дополнение журнала и полные логи. Для отчёта использовать [матрицу назначений](../evidence/2026-12-28-worktree-all/review-r1-assignments.log), три серии сквозных проверок выше, [результаты восстановления](../evidence/2026-12-28-worktree-all/review-r1-recovery.log) и единственный итоговый TAP.

Установка не проводилась. Живые службы, очередь и права не менялись. До установки проверить unshare, mount и доступ службы к /proc/*/ns/mnt и mountinfo. Недоступность проверки процессов останавливает перенос и очистку. Графический запуск проверен с отдельным UID и needs-decision, без расширения прав на файлы. Состояние реальной учётки и исход внешней операции git-stalls остаются вне стенда. Не повторять операцию с неизвестным результатом. Два нестабильных браузерных сбоя и прерывание отдельного запуска после повторов не наблюдались, точная причина сигнала не установлена.

- 2026-12-29 09:40 UTC Task 3: сделано — устранены пять замечаний независимого ревью, повторное ревью пройдено, полный npm test 2663/2663.
