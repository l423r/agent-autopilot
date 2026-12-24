# Общая ночная проверка

## Task 1 · 23 декабря 2026

Исходный HEAD `fddbde3066b2a994b516d86e23f6923beba0abb0` добавляет план поверх `ca73a55`. В этом дереве нет AGENTS.md, отдельной Spec и предыдущих записей по задаче. Сверены [правила очереди](../../README.md#когда-разрешён-соседний-запуск), [производительность](../autopilot-performance-result.md), [порядок повторов](../test-retries-result.md), [пилот](2026-12-21-evening-regression.md) и [его Task 2](2026-12-21-evening-regression.progress.md#task-2) из `68c196d`, [журнал обновления пульта](2026-12-23-panel-update.progress.md#исправление-по-регрессии). Версия пары `91b5b04f` из `e9a2507` указана на момент планирования. Рабочий сервер не опрашивался. Новых файлов модулей для комплектования прежних сборок нет.

### Проверки на временных репозиториях

Node v22.23.3, Git 2.43.0, TZ=UTC, без сборки. Каждый лог содержит команду, среду, HEAD, рабочие изменения кода, SHA-256, полный TAP и код выхода. Для TDD использован TMPDIR внутри logs, для итоговых команд штатный изолированный TMPDIR задания, где внешние тестовые проекты не вложены в исходники автопилота.

- `node --test test/nightly-schedule.test.mjs` — [0/3, код 1](../evidence/2026-12-23-nightly-task1/core-red.log). У прежнего диспетчера 0 назначений вместо восьми, ночных окон нет. Повторы и отдельные группы ниже запускались через `node --test --test-name-pattern=… test/nightly-schedule.test.mjs` с точными именами для повторов. [3/3, код 0](../evidence/2026-12-23-nightly-task1/core-retry.log).
- [6/9, код 1](../evidence/2026-12-23-nightly-task1/boundaries-red.log) — выявлены обход паузы проекта, новый идентификатор при переносе и повтор занятого снимка. [7/7, код 0](../evidence/2026-12-23-nightly-task1/boundaries-retry.log) после исправлений, включая отмену, лимит и паузы.
- [1/3, код 1](../evidence/2026-12-23-nightly-task1/registration-red.log) — принималась дата без времени и использовался диск другой ветки того же каталога. [6/6, код 0](../evidence/2026-12-23-nightly-task1/registration-retry.log) после привязки ресурсов к выбранной регистрации, проверки времени активации и отсечки.
- [0/1, код 1](../evidence/2026-12-23-nightly-task1/wake-red.log) — снятие паузы не открывало запуск до опроса по таймеру. После разделения проверки расписания и проверки доступности исполнителя [8/8, код 0](../evidence/2026-12-23-nightly-task1/wake-retry.log). Все отказы разобраны, отмен и пропущенных тестов в выборках не было.
- `TZ=UTC node --test test/nightly-schedule.test.mjs test/evening-queue.test.mjs test/worker-state.test.mjs test/queue.test.mjs` — [114/114, код 0](../evidence/2026-12-23-nightly-task1/plan.log), все 16 ночных сценариев и 98 прежних тестов прошли, без отмен и пропусков. Восемь изменённых регистраций получили по одному назначению. При неполном результате первого проекта семь остальных завершились, а база первого не сдвинулась.
- `TZ=UTC node --test --test-concurrency=2 test/worker-budget.test.mjs test/worker-history-state.test.mjs test/parallel-policy.test.mjs test/parallel-runner.test.mjs test/parallel-candidates.test.mjs test/parallel-development.test.mjs test/report-data.test.mjs test/git-plan-intake.test.mjs` — [217/217, код 0](../evidence/2026-12-23-nightly-task1/regressions.log), без отмен, ошибок и пропусков. Отдельная сверка через `TZ=UTC node --input-type=module` подтвердила 10 логов UTF-8 без NUL до 1 МиБ каждый, все имена новых тестов в обязательном прогоне, счётчики TAP и совпадение восьми хешей на диске с обоими итоговыми логами. `git diff --check` прошёл.

### Сводка для Task 2

- Проверены исходники `fddbde3` с изменениями в [планировщике](../../lib/evening-queue.mjs), [диспетчере](../../lib/dispatcher.mjs), [очереди](../../lib/queue.mjs), [состоянии](../../lib/worker-state.mjs), [валидаторе](../../lib/worker-snapshot.mjs), [бюджете](../../lib/worker-budget.mjs), [блокировках](../../lib/worker-resources.mjs) и [новом тесте](../../test/nightly-schedule.test.mjs). Интерфейс, маршруты, права, рабочие настройки и службы не менялись.
- Настройка верхнего уровня `nightly.enabled=true` и `nightly.activatedAt` в формате UTC toISOString() включает расписание для всех `projects`. По умолчанию оно выключено. Ветка берётся из `projects[].nightly.branch` или символического HEAD. Метки `command` и `environment` того же раздела по умолчанию равны `full` и `isolated`. Строки журналов и чатов не исполняются. Единица очереди в `nightly.windows` определяется общим каталогом Git, локальной веткой и отсечкой 03:00 Europe/Moscow. Граница восстанавливается по reflog. При ошибке чтения диспетчер повторяет сбор через минуту. При первой установке догоняет последнее наступившее окно с даты активации, затем восстанавливает пропущенные дни.
- Полный прогон занимает исполнителя эксклюзивно. Пилот по Варшаве диспетчер больше не запускает. Совпадающее ожидающее назначение переносится атомарно с тем же id и сохранённой точкой продолжения. У старой записи остаются снимок, отсечка и прежний статус в `transferred`. Доказанная база берётся только для совпадающих команды и окружения. При переписанной истории проверяется весь снимок.
- Доверенный обработчик `services.runNightly(job, signal)` проверен на тестовых исполнителях. Без него назначения остаются в очереди. Успех требует точной версии, идентификаторов проверки, лога, кода 0, `complete=true` и положительного числа выполненных тестов с подтверждённым полным успехом. Незавершённое активное назначение сохраняет блокировку до подтверждения результата. Подключение профилей и восстановление реального исполнителя остаются за Task 3. Независимое ревью и полный `npm test` относятся к Task 5, активация к Task 6. Открытых вопросов для владельца по Task 1 нет.

- 2026-12-23 18:01:36 UTC Task 1: сделано — добавлено ежедневное назначение по репозиторию и ветке в 03:00 МСК с восстановлением очереди, блокировками и проверкой полноты результата.

## Task 2 · 23 декабря 2026

Проверена ревизия `79ab11b3318fff54066d58d01332d503f3afec3f` с рабочими изменениями в 25 файлах кода, шаблонов, документации и тестов. Исходное дерево чистое. Сверены [сводка Task 1](#сводка-для-task-2), решение по демо `8bb33d9`, [README](../../README.md#дневная-группа-и-общая-проверка), [производительность](../autopilot-performance-result.md), [повторы](../test-retries-result.md), [план пилота](2026-12-21-evening-regression.md) и [его журнал](2026-12-21-evening-regression.progress.md#task-2) для `68c196d`, [журнал обновления](2026-12-23-panel-update.progress.md#исправление-по-регрессии). Отдельной Spec, AGENTS.md и прошлых попыток Task 2 в дереве нет. Данные и процедуры выпуска изолированные, обращения к рабочим службам и выкладок не было.

### Разработка и повторы

[Полные логи](../evidence/2026-12-23-nightly-task2/) содержат время, команду, окружение, HEAD, список и SHA-256 рабочих файлов, TAP и код выхода. Для строк только из пробелов в диагностике TAP каждый пробел записан как `\u0020`. Использованы TZ=UTC и Node v22.23.3. После отказов запускались точные имена через `node --test --test-name-pattern=… test/nightly-gates.test.mjs`, для выпуска через тот же ключ с `test/release-center.test.mjs`. У отказов код 1, у успешных повторов 0.

- `node --test test/nightly-gates.test.mjs` [0/2](../evidence/2026-12-23-nightly-task2/day-red.log) выявил отсутствие группировки при подаче и в идеях. После изменения приёма плана [2/2](../evidence/2026-12-23-nightly-task2/day-retry.log).
- Дневная задача запускала следующий этап без ожидания [0/2](../evidence/2026-12-23-nightly-task2/waiting-red.log). Сравнение шаблона захватило изменяемую дневную галочку [0/2](../evidence/2026-12-23-nightly-task2/waiting-retry.log). После отделения трёх автоматических задач [4/4](../evidence/2026-12-23-nightly-task2/waiting-final.log).
- Исправлена перезапись общего журнала в тестовых данных [0/1](../evidence/2026-12-23-nightly-task2/reports-red.log). Повтор подтвердил приём результата без ревью [0/1](../evidence/2026-12-23-nightly-task2/reports-shared-red.log). После проверки доказательств и связи отдельных отчётов с общим заданием [3/3](../evidence/2026-12-23-nightly-task2/reports-retry.log), [5/5](../evidence/2026-12-23-nightly-task2/day-green.log).
- Порядок ревью, полного набора и повторного зачёта [0/3](../evidence/2026-12-23-nightly-task2/cycle-red.log), затем [4/4](../evidence/2026-12-23-nightly-task2/cycle-retry.log). Допуск демо и прода [0/3](../evidence/2026-12-23-nightly-task2/deploy-red.log), затем [6/6](../evidence/2026-12-23-nightly-task2/deploy-retry.log). В `node --test test/release-center.test.mjs` [6/7](../evidence/2026-12-23-nightly-task2/release-compat.log) прежняя имитация прода v4 не имела свидетельств. Добавлены ревью и результаты именно этой сборки, прежние утверждения сохранены [1/1](../evidence/2026-12-23-nightly-task2/release-retry.log).
- Изменение зависимостей и покрытия, противоречивые счётчики и сбой записи отчёта [1/4](../evidence/2026-12-23-nightly-task2/edges-red.log). При повторе [9/11](../evidence/2026-12-23-nightly-task2/edges-retry.log) событию публикации не хватало связи с задачей. После добавления taskId [3/3](../evidence/2026-12-23-nightly-task2/edges-final.log).
- Параллельные срочные подтверждения и запись причины ранней проверки [0/2](../evidence/2026-12-23-nightly-task2/concurrent-red.log), [8/8](../evidence/2026-12-23-nightly-task2/concurrent-retry.log). Исключение дневного блока из публичного статуса и сверка прогресса исполнителя [0/1](../evidence/2026-12-23-nightly-task2/status-red.log), [4/4](../evidence/2026-12-23-nightly-task2/status-retry.log).
- Промежуточные проверки [64/64](../evidence/2026-12-23-nightly-task2/plan.log), [8/8](../evidence/2026-12-23-nightly-task2/control.log), [267/267](../evidence/2026-12-23-nightly-task2/related.log), [4/4](../evidence/2026-12-23-nightly-task2/templates.log), [122/122](../evidence/2026-12-23-nightly-task2/web.log) повторены после последних изменений. Дополнительные сценарии [0/2](../evidence/2026-12-23-nightly-task2/cutoff-red.log) выявили запоздалую запись результата для коммита до отсечки и счётчик CLI 1/4 вместо 4/4. Перед назначением сверяются только коммиты замороженного диапазона, CLI читает те же отметки, что и пульт. Повтор [4/4](../evidence/2026-12-23-nightly-task2/cutoff-retry.log).

### Итоговые проверки Task 2

Каждая команда завершилась с кодом 0 без ошибок, отмен, пропусков и TODO.

- `TZ=UTC node --test test/nightly-gates.test.mjs test/ideas.test.mjs test/runner.test.mjs` — [66/66](../evidence/2026-12-23-nightly-task2/plan-final.log), включая все 20 [новых сценариев](../../test/nightly-gates.test.mjs). Два плана одной версии получили одно ревью и один полный прогон на тестовом исполнителе, затем два отчёта. Явные повторы сохранены. Демо оставляет ночь в очереди. Неполные и устаревшие доказательства блокируют выпуск.
- `TZ=UTC node --test test/control-access.test.mjs` — [8/8](../evidence/2026-12-23-nightly-task2/control-final.log), включая ограничения доступа, чистый GET и конкурирующие подтверждения.
- `TZ=UTC node --test --test-concurrency=2 test/nightly-schedule.test.mjs test/evening-queue.test.mjs test/worker-state.test.mjs test/queue.test.mjs test/commands.test.mjs test/plan.test.mjs test/projects.test.mjs test/git-plan-intake.test.mjs test/overview.test.mjs test/test-retries.test.mjs test/docs.test.mjs test/report-data.test.mjs test/report-events.test.mjs test/web-reports.test.mjs` — [267/267](../evidence/2026-12-23-nightly-task2/related-final.log).
- `TZ=UTC node --test --test-concurrency=2 test/release-center.test.mjs test/web-chat.test.mjs test/web-workers.test.mjs test/parallel-runner.test.mjs` — [122/122](../evidence/2026-12-23-nightly-task2/web-final.log).
- `TZ=UTC node --test test/cli.test.mjs` — [89/89](../evidence/2026-12-23-nightly-task2/cli-final.log). Дополнительно [4/4 по шаблонам](../evidence/2026-12-23-nightly-task2/templates-final.log) через `node --test --test-name-pattern=… test/cli.test.mjs test/check-batches.test.mjs`.
- При сверке после завершения всех запусков учтены также 14 вложенных тестов CLI. Проверены имена тестов, счётчики TAP, совпадение 25 хешей на диске с каждым из шести итоговых запусков и формат 35 логов UTF-8 без NUL до 1 МиБ каждый. `git diff --check` прошёл.

### Сводка для Task 3

- При `nightly.enabled=true` [приём](../../lib/plan-intake.mjs) одной обычной Task 1 с последней строкой `<!-- nightly: v1 -->` и [предпросмотр идей](../../web/ideas-plan.mjs) формируют дневную задачу и три автоматические. Старые планы и специальные задачи сохраняют команды и порядок. [Очередь](../../lib/queue.mjs) принимает один новый блок report-result этого плана с пройденными проверками, результатами и ссылками в коммите. [Пульт и CLI](../../lib/plan.mjs) показывают завершение по хешу плана и jobId без служебного изменения проверенной ревизии. Последняя отметка появляется после сохранения [отчёта](../../lib/report-events.mjs) с data.verification, jobId и ревизией.
- Для [диспетчера](../../lib/dispatcher.mjs) подключать доверенные `services.nightlyGates` с inspect, review, full. [verifyGroup](../../lib/evening-queue.mjs) связывает общую разницу, базу, новую сессию и [точные входы](../../lib/worker-snapshot.mjs). Для изменений вне Git обновлять метки content, dependencies, coverage и при наличии build в projects[].nightly. Одного старого результата runNightly без ревью недостаточно для группы и прода. Опции previous, separate и stability управляют зачётом. Ранний режим early требует причины migration, permissions, data-loss или services.
- [Процедура выпуска](../../web/release-operations.mjs) повторно проверяет допуск на подтверждении. Для срочного прода используются deploy.urgent, snapshot и procedure.nightlyGates. Для ранее разрешённого демо afan1 нужны точные целевые и смежные проверки, визуальная при изменении интерфейса, готовность отката, сохранение данных и scripts/deploy-compose.sh без аргументов. После обновления обязательны версия, здоровье, smokePassed и dataPreserved. Права не расширялись.
- Профили и установщик остаются в Task 3. [Прежняя сборка](../../scripts/panel-update-release.mjs) исключает локальный lib/prompt.mjs и фиксирует совмещённую версию autopilot.mjs. Оба файла изменены в Task 2. При подготовке нового пакета сверить локальные правки, дневные инструкции и CLI, пересчитать хеши. Данные о версии `91b5b04f` из `e9a2507` относятся ко времени планирования. Визуальная приёмка предусмотрена в Task 4, независимое ревью и полный npm test в Task 5, активация в Task 6. Открытых вопросов для владельца по Task 2 нет.

- 2026-12-23 20:14:38 UTC Task 2: сделано — дневные проверки связаны с общим ночным ревью и полным прогоном, отдельными отчётами планов и условиями допуска демо и прода.

## Task 3 · проверка доступности исходников, 23 декабря 2026

Проверен чистый HEAD `e508bccc45550cdbdc4af406bf87aa726a5c3be5`. Предыдущих попыток Task 3 нет. Отдельная Spec не указана, AGENTS.md в дереве отсутствует. Сверены [сводка Task 2](#сводка-для-task-3), [README](../../README.md#проверки-перед-выпуском), [замеры](../autopilot-performance-result.md), [повторы](../test-retries-result.md), [план пилота](2026-12-21-evening-regression.md) и [его Task 2](2026-12-21-evening-regression.progress.md#task-2) для `68c196d`, [история сборки пульта](2026-12-23-panel-update.progress.md#исправление-по-регрессии).

1. Для [autopilot](../../package.json) подтверждены Node >=20, package-lock.json и `npm test` с TZ=UTC. В изолированном дереве и истории HEAD нет манифестов семи остальных проектов. [Пример регистрации](../../config.example.json) не задаёт реальные профили. В test/fixtures/projects только учебные планы alpha и beta. Для afan1 [защита PostgreSQL](../../lib/test-postgres-guard.mjs) требует сверки файлов запуска и помощника, для проверки восстановления нужны [ещё два файла](../parallel-test-pairs.md). Исходников этих файлов нет. Нельзя подтвердить по инструкциям проектов ветки, команды, локальные TZ и подготовку для sigaret, svoydev, afan1, afan2, interview-prep, cpr2, poe2. Подстановка предполагаемых команд могла бы пропустить обязательные наборы.
2. [Манифест 91b5b04f](../evidence/2026-12-23-panel-update-task2/preflight.log) совпал с `e9a2507` по 118 входам. В HEAD изменились 23 из них. [Комплектование](../../scripts/panel-update-release.mjs) отдельно совмещало два файла и сохраняло ещё два локальных. У всех четырёх отсутствует совпадение с историей по соответствующему пути. В частности, Task 2 затрагивает autopilot.mjs и lib/prompt.mjs. Для точной репетиции нужны изолированные копии этих четырёх файлов проверенной версии или проверенное преобразование для восстановления. [Хеш дерева next 8ba5d2fc](../evidence/2026-12-23-panel-update-task2/manifest-check.log) относится к прежней сборке. Состояние работающих служб не опрашивалось.

<details>
<summary>Проверка состава и SHA-256, команда и полный лог, код 0</summary>

```bash
TZ=UTC node --input-type=module <<'JS'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {privateFiles} from './scripts/panel-base.mjs'
const git = (...args) => execFileSync('git', args, {encoding:'utf8', maxBuffer: 8*1024*1024}).trim()
const sha = data => createHash('sha256').update(data).digest('hex')
console.log(process.version, process.env.TZ, git('rev-parse','HEAD'), 'clean', !git('status','--porcelain'))
const files = git('ls-files').split('\n')
const history = git('rev-list','--objects','HEAD').split('\n')
const names = /(^|\/)(AGENTS\.md|package(-lock)?\.json|requirements[^/]*\.txt|pyproject\.toml|test-db\.mjs|test\/helpers\.mjs|test\/deploy\.test\.mjs|deploy\/backup\.sh|[^/]*\.bundle)$/
console.log('tree', files.filter(p => names.test(p)))
console.log('history', [...new Set(history.map(line => line.slice(41)).filter(p => names.test(p)))])
const pkg = JSON.parse(readFileSync('package.json'))
console.log(pkg.name, pkg.scripts.test, pkg.engines.node)
const prior = JSON.parse(readFileSync('docs/evidence/2026-12-23-panel-update-task2/preflight.log','utf8').split('\n')[0])
const inputs = Object.entries(prior.inputs)
const blob = ref => execFileSync('git',['cat-file','blob',ref])
console.log(prior.version, 'e9a2507 matches', inputs.filter(([p,h])=>sha(blob('e9a2507:'+p))===h).length, '/', inputs.length)
console.log('changed inputs', inputs.filter(([p,h])=>sha(readFileSync(p))!==h).length)
for (const [file, hash] of Object.entries({...privateFiles,...prior.merged})) {
  const versions = history.filter(line => line.slice(41) === file)
  console.log(file, hash.slice(0,8), 'matching blobs', versions.filter(line=>sha(blob(line.slice(0,40)))===hash).length, '/', versions.length)
}
JS
```

```text
v22.23.3 UTC e508bccc45550cdbdc4af406bf87aa726a5c3be5 clean true
tree [ 'package-lock.json', 'package.json' ]
history [ 'package-lock.json', 'package.json' ]
agent-autopilot TZ=UTC node --test >=20
91b5b04ff3ed088d61de27c8677939a23d463f9556c575f688445eb50f7c0909 e9a2507 matches 118 / 118
changed inputs 23
autopilot.mjs 84371303 matching blobs 0 / 49
lib/decide.mjs c4a2fffe matching blobs 0 / 13
lib/notify.mjs 0b54778e matching blobs 0 / 9
lib/prompt.mjs b51908e3 matching blobs 0 / 6
exit 0
```

</details>

Остановка на первом пункте до реализации. TDD, `TZ=UTC node --test test/nightly-runner.test.mjs test/report-data.test.mjs test/worker-budget.test.mjs` и `TZ=UTC node scripts/nightly-release.mjs rehearse --isolated` не запускались. Исполнитель, тест и установщик ещё не созданы. Изменён только журнал. При повторе продолжить с проверки инструкций и манифестов семи проектов, включая обе части interview-prep, desktop cpr2, Python tests afan2 и test/*.test.mjs poe2. Не включать расписание и не переключать службы.

- 2026-12-23 20:17:25 UTC Task 3: НЕ СДЕЛАНО — в изолированном дереве нет исходных данных для доверенных профилей семи проектов и точной репетиции. Нужны изолированные снимки инструкций, веток, зависимостей и тестовой подготовки этих проектов и четыре локальных файла пакета 91b5b04f без секретов.

## Task 3 · повтор 24 декабря 2026

Начальный HEAD `8bfbeb2b36ca4ccae9a39053bc6e1c48106c2390`, чистое изолированное дерево. Прочитаны [итог Task 2](#сводка-для-task-3), [предыдущая остановка и её лог](#task-3--проверка-доступности-исходников-23-декабря-2026), [README](../../README.md#проверки-перед-выпуском), [замеры](../autopilot-performance-result.md), [повторы](../test-retries-result.md), [план](2026-12-21-evening-regression.md) и [журнал пилота](2026-12-21-evening-regression.progress.md#task-2) для `68c196d`, [история установленной пары](2026-12-23-panel-update.progress.md#выпуск-23-декабря-и-граница-проверки) и [оператор](../operations/2026-12-21-release-operator.md). В корне нет AGENTS.md, отдельной Spec у плана нет. После предыдущей попытки в Git уже вошли исправления выпуска `f9dbd3d`. Проверены опубликованные контрольные суммы прежнего пакета и состав тестовых профилей. Закрытые входы остались за пределами коммита.

### Изменения и проверка

[Профили](../../lib/nightly-profiles.mjs), [исполнитель](../../lib/nightly-runner.mjs), [диспетчер](../../lib/dispatcher.mjs), [сохранение результата](../../lib/evening-queue.mjs), [защита PostgreSQL](../../lib/test-postgres-guard.mjs), [данные отчёта](../../lib/report-data.mjs), [маршруты](../../web/reports.mjs), [проверка владельца](../../web/server.mjs), [интерфейс](../../web/index.html), [установщик](../../scripts/nightly-release.mjs), [комплектование](../../scripts/panel-update-release.mjs), [оператор](../../scripts/operator-release.mjs), [переключение пары](../../scripts/service-pair.mjs), [инструкция](../../README.md#ночной-исполнитель-и-утренний-отчёт), [тесты исполнителя](../../test/nightly-runner.test.mjs) и [репетиции](../../test/nightly-release.test.mjs) проверены поверх указанного HEAD. Плюс отметки Task 3, дополнение журнала и [полные логи](../evidence/2026-12-23-nightly-task3/).

Node v22.23.3, Git 2.43.0, TZ=UTC, TMPDIR задания, корень изолированной копии. В начале каждого лога команда, среда, снимок Git и SHA-256 изменённых исходников, в конце код выхода. У TAP с отказом код 1, у зелёных запусков 0. Повторы через `node --test --test-name-pattern=…` с точными именами в соответствующем файле. Концевые пробелы в диагностике убраны.

- Профили, `node --test test/nightly-runner.test.mjs` [0/2](../evidence/2026-12-23-nightly-task3/profiles-red.log) до добавления реестра, [2/2](../evidence/2026-12-23-nightly-task3/profiles-green.log) после. Без исполнителя очередь оставалась в ожидании [0/6](../evidence/2026-12-23-nightly-task3/runner-red.log). В [7/8](../evidence/2026-12-23-nightly-task3/runner-retry.log) вложенный Node унаследовал NODE_TEST_CONTEXT и не запустил фикстуру. После отделения окружения [5/5](../evidence/2026-12-23-nightly-task3/runner-green.log).
- Отчёт и сверка файлов до запуска БД [1/4](../evidence/2026-12-23-nightly-task3/report-red.log) → [10/10](../evidence/2026-12-23-nightly-task3/report-retry.log). Сохранение одобрения на лимите и показ этапов [0/2](../evidence/2026-12-23-nightly-task3/checkpoint-red.log) → [10/10](../evidence/2026-12-23-nightly-task3/checkpoint-green.log). Пропавшая команда и исправление в очереди [1/3](../evidence/2026-12-23-nightly-task3/edges-red.log) → [15/15](../evidence/2026-12-23-nightly-task3/edges-green.log). Пустой TAP и третья попытка на лимите [0/2](../evidence/2026-12-23-nightly-task3/counts-red.log) → [11/11](../evidence/2026-12-23-nightly-task3/counts-green.log).
- `node --test test/nightly-release.test.mjs` [0/3](../evidence/2026-12-23-nightly-task3/release-red.log) до добавления установщика, [3/3](../evidence/2026-12-23-nightly-task3/release-retry.log) с временными службами. Прежний диспетчер не понимает автоматические этапы. При возврате такие планы удерживаются на паузе [0/1](../evidence/2026-12-23-nightly-task3/return-red.log) → [4/4](../evidence/2026-12-23-nightly-task3/return-green.log).
- Первые обязательные проверки [61/61](../evidence/2026-12-23-nightly-task3/plan.log), [8/8](../evidence/2026-12-23-nightly-task3/control.log). В [223/224](../evidence/2026-12-23-nightly-task3/related.log) тест оператора ожидал отказ по индексу, получил более ранний отказ по исходникам. Сверка манифеста выявила семь входов из HEAD вместо изменённых файлов стенда. Изолированная сборка теперь берёт открытые файлы с диска, операторская по-прежнему из Git. [Повтор 1/1](../evidence/2026-12-23-nightly-task3/panel-retry.log). Для локализации отказов в отчёте и плане добавлены проверяемые пути и строки файлов текущего снимка без свободного текста ревьюера [0/2](../evidence/2026-12-23-nightly-task3/location-red.log) → [16/16](../evidence/2026-12-23-nightly-task3/location-retry.log).

### Итог на одних исходниках

- `TZ=UTC node --test test/nightly-runner.test.mjs test/report-data.test.mjs test/worker-budget.test.mjs` — [63/63](../evidence/2026-12-23-nightly-task3/plan-final.log), включая 21 новый сценарий. Проверены восемь профилей, пропуски подготовки, лимит, новое ревью после исправления, исчерпание попыток, изоляция и утренний отчёт.
- `TZ=UTC node --test test/control-access.test.mjs` — [8/8](../evidence/2026-12-23-nightly-task3/control-final.log). Дополнительно в обязательном наборе через тестовый Caddy проверены владелец, гость, подмена заголовка, чужой Origin, GET без изменения состояния и отсутствие POST журнала. Нет выдачи журнала другого проекта.
- `TZ=UTC node --test --test-concurrency=2 test/nightly-schedule.test.mjs test/nightly-gates.test.mjs test/evening-queue.test.mjs test/worker-state.test.mjs test/queue.test.mjs test/parallel-policy.test.mjs test/report-events.test.mjs test/web-reports.test.mjs test/web-reports-ui.test.mjs test/docs.test.mjs test/panel-update-release.test.mjs` — [224/224](../evidence/2026-12-23-nightly-task3/related-final.log).
- `TZ=UTC node scripts/nightly-release.mjs rehearse --isolated` с NIGHTLY_BASE_DIR оператора — [rehearsed 4/4](../evidence/2026-12-23-nightly-task3/rehearse.log). Дерево предыдущей прямой установки `8ba5d2fc`, 123 входа, версия `3998fca848c8cf7167ea30cc0d07d1a1336f95c7f889f606218b275b66e26402`, дерево next `ae6d42ee4714b5cb23be70c97a961749fd256090921a437087475a3c903ff028`. Временные процессы CLI и пульта, ожидание чата, установка, повтор, возврат по запросу и при принудительном сбое готовности, точная конфигурация, очередь и пауза проверены. У всех четырёх команд код 0, ошибок, отмен, пропусков и TODO нет.
- Вспомогательная сверка через Node сначала [ошибочно искала вложенную фикстуру во внешнем TAP](../evidence/2026-12-23-nightly-task3/verify.log). После отбора объявлений тестов по началу строки [код 0](../evidence/2026-12-23-nightly-task3/verify-final.log). Сверены имена, счётчики, 16 хешей на каждом итоговом прогоне, реестр, проверка четырёх входов БД, версия сборки и UTF-8 логов. `git diff --check` прошёл.

### Сводка для Task 4

Проверять путь через `dispatchWorkers` с `nightlyIO` для временных review/open/recover и реальным Git. При явной подстановке старых nightlyGates или runNightly остаётся путь предыдущих тестов. Раздел «Отчёты» обновляет сводку из текущего состояния. Журнал этапов доступен только владельцу через защищённый сокет. Полный вывод остаётся в закрытом каталоге. Без сопоставимой выборки прежнего режима ускорение не установлено. Для испытания сравнения можно задать контрольную выборку в projects[].nightly.before по README.

Реальные проекты и службы не затрагивались. Для стенда применялись тестовые профили и исполнители. Полные наборы восьми рабочих репозиториев и живая модель не запускались. Перед включением оператору нужны проверенные локальные образы с офлайн-зависимостями и отдельным Docker для двух профилей, действующие контрольные суммы тестовой БД и повторная сверка установленной пары. Визуальный маршрут и снимки относятся к Task 4. Независимое ревью, полный npm test и повтор репетиции относятся к Task 5. Активация относится к Task 6. Открытых вопросов по Task 3 нет.

- 2026-12-24 08:23:20 UTC Task 3: сделано — подключены восемь ночных профилей, изолированный исполнитель и утренний отчёт, на стенде проверены установка и возврат пары.

## Task 4 · проверка результата, 24 декабря 2026

Исходный HEAD `910920285d6a4e813aebc91f78a6413a926f3a53`, дерево чистое. Прочитаны сводки Tasks 1–3, [README](../../README.md#ночной-исполнитель-и-утренний-отчёт), [замеры](../autopilot-performance-result.md), [повторы](../test-retries-result.md), [план](2026-12-21-evening-regression.md) и [журнал пилота](2026-12-21-evening-regression.progress.md#task-2) для `68c196d`, [подтверждение установки пульта](2026-12-23-panel-update.progress.md#task-5--24-декабря-2026--подтверждение-прямой-установки). Пакет `91b5b04f` из `e9a2507` относится к прежней установке. В дереве нет AGENTS.md, отдельной Spec и прежних попыток Task 4.

### Сценарий и исправления

- [Новый тест](../../test/nightly-flow.test.mjs) подаёт два плана через intake, выполняет дневные проверки и сохраняет результаты в коммитах временного Git. После потери исполнителя между резервированием и запуском `dispatchWorkers` восстанавливает то же назначение. Одна новая сессия ревью и один полный набор тестового проекта обслужили оба плана. Два отчёта получили одинаковые jobId и ревизию. Повторные тики, в том числе в 21:00 Варшавы, дублей не создали.
- Во вторую ночь реальный тест копии падает на `test/search.test.mjs:4`. Сводка сохраняет обе ночи, успешная граница не сдвигается. После исправления устаревшее подтверждение срочного выпуска отклонено с 409. Новое подтверждение запустило ревью и полный тест, повторный запрос оставил один вызов тестовой процедуры. Временный профиль использует команды poe2 с подставными подготовкой, ревьюером и контейнером. Рабочие проекты, сеть выпуска, модель и службы не использовались.
- В первом запуске тест учитывал [отчёт начальной фикстуры](../evidence/2026-12-23-nightly-task4/flow-initial.log), затем [перезаписывал общий журнал](../evidence/2026-12-23-nightly-task4/flow-retry.log). Отбор по двум planId и добавление блока с проверкой runId дали [1/1](../evidence/2026-12-23-nightly-task4/flow-append.log). В отдельной матрице прав уточнён [неоднозначный заголовок](../evidence/2026-12-23-nightly-task4/auth-initial.log) до «Сводка за период», [1/1](../evidence/2026-12-23-nightly-task4/auth-retry.log).
- В Chromium ссылка открывала текстовый JSON с [шириной 980 вместо 390 px](../evidence/2026-12-23-nightly-task4/ui-red.log). [Пульт](../../web/index.html) теперь запрашивает журнал по той же защищённой ссылке и показывает этапы, полную ревизию и причину в штатном диалоге. «К отчёту» возвращает фокус на ссылку. [Повтор 1/1](../evidence/2026-12-23-nightly-task4/ui-retry.log). При потере доступа запрос отклоняется без показа сведений журнала.
- На первых снимках после [3/3](../evidence/2026-12-23-nightly-task4/plan.log) замечена [служебная метка в тексте задачи](../evidence/2026-12-23-nightly-task4/marker-red.log). Она скрыта в представлении первой задачи и сохранена в файле. На стенде исправлены совпавшие ключи разных результатов и добавлен первый тик до приёма плана. [Повтор 1/1](../evidence/2026-12-23-nightly-task4/marker-retry.log). Все точечные повторы через `node --test --test-name-pattern='^…$' test/nightly-flow.test.mjs` по полному имени, команды в логах. У красных запусков код 1, у зелёных 0.
- Первичная проверка прав [8/8](../evidence/2026-12-23-nightly-task4/control.log). [Смежный запуск восьми файлов](../evidence/2026-12-23-nightly-task4/related.log) прервался после 69 подтверждённых тестов, без кода выхода и итогового TAP. Сохранена вся доступная часть, результат не зачтён. Процесс завершился, причина прерывания неизвестна. Проверены память, диск, Chromium и утилиты PDF. Незавершённый report-data и три файла web-reports запущены первыми после целевого повтора. Все восемь файлов заново проверены в меньших группах с немедленной записью строк лога.

### Проверки на итоговых исходниках

Node v22.23.3, Git 2.43.0, Chromium 156.0.8078.4, Caddy 2.6.2. Корень изолированного дерева, TZ=UTC, TMPDIR задания, исходники без отдельной сборки. Во всех пяти прогонах код 0, ошибок, отмен, пропусков и TODO нет. [Сверка имён TAP, счётчиков, хешей исходников, логов UTF-8, размеров и SHA-256 снимков](../evidence/2026-12-23-nightly-task4/verify.log) через `TZ=UTC node --input-type=module` прошла.

- `NIGHTLY_SCREENSHOTS=1 node --test test/nightly-flow.test.mjs` — [3/3](../evidence/2026-12-23-nightly-task4/plan-final.log). Владелец видит журнал своего проекта. Другой проект получает 404, гость и поддельный заголовок владельца 403, без входа 401. Чужой Origin отклонён, GET сохранил состояние, POST журнала отсутствует, повторная запись связи со старой версией отклонена с 409.
- `node --test test/control-access.test.mjs` — [8/8](../evidence/2026-12-23-nightly-task4/control-final.log).
- `node --test --test-concurrency=2 test/report-data.test.mjs test/web-reports.test.mjs test/web-reports-ui.test.mjs test/web-reports-flow.test.mjs` — [31/31](../evidence/2026-12-23-nightly-task4/reports-final.log).
- `node --test --test-concurrency=2 test/nightly-schedule.test.mjs test/nightly-gates.test.mjs test/nightly-runner.test.mjs` — [57/57](../evidence/2026-12-23-nightly-task4/core-final.log).
- `node --test --test-concurrency=2 test/release-center.test.mjs test/web-markdown.test.mjs test/plan.test.mjs` — [63/63](../evidence/2026-12-23-nightly-task4/web-final.log).

### Визуальная приёмка

Каждый PNG открыт через `view_image`. Текст, место сбоя и кнопка возврата читаются. На телефоне полная ревизия переносится, обрезки и горизонтального переполнения нет. Возврат сохраняет место и раскрытый отчёт, оба кадра совпали с исходными по SHA-256. Из успешной ночи открывается исходный план с четырьмя завершёнными задачами. Проект «Каталог», даты 26 и 27 декабря и версии относятся к тестовому времени и данным.

- 390×844 · [План](../evidence/2026-12-23-nightly-task4/390-plan.png) · [Ожидание](../evidence/2026-12-23-nightly-task4/390-waiting.png) · [Отчёт](../evidence/2026-12-23-nightly-task4/390-report.png) · [Ошибка](../evidence/2026-12-23-nightly-task4/390-error.png) · [Возврат](../evidence/2026-12-23-nightly-task4/390-return.png)
- 1440×900 · [План](../evidence/2026-12-23-nightly-task4/1440-plan.png) · [Ожидание](../evidence/2026-12-23-nightly-task4/1440-waiting.png) · [Отчёт](../evidence/2026-12-23-nightly-task4/1440-report.png) · [Ошибка](../evidence/2026-12-23-nightly-task4/1440-error.png) · [Возврат](../evidence/2026-12-23-nightly-task4/1440-return.png)

### Сводка для Task 5

На `9109202` проверены рабочие изменения в [интерфейсе](../../web/index.html) и [тесте](../../test/nightly-flow.test.mjs). Добавлены [свидетельства](../evidence/2026-12-23-nightly-task4/), отметка Task 4 и это дополнение журнала. Серверные маршруты, права, конфигурация и схема состояния не менялись. Открытых вопросов для владельца нет. Независимое ревью, полный npm test и повтор репетиции на итоговой сборке остаются за Task 5. Ночной режим на сервере не включался, реальных выкладок не было.

- 2026-12-24 09:01:51 UTC Task 4: сделано — проверены две ночи, перезапуск, срочный выпуск и права, исправлен просмотр журнала, приняты десять снимков Chromium.
