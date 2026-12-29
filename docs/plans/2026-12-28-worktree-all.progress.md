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
