# Общий выпуск Пульта 25 декабря

[План](../plans/2026-12-25-combined-release.md) · [Журнал допуска](../plans/2026-12-25-combined-release.progress.md) · [Общий установщик](../../scripts/combined-release.mjs) · [Протокол оператора](2026-12-21-release-operator.md)

Документ описывает будущую Task 4. Права на передачу возникают только при действующем разрешении владельца, проверенной рабочей конфигурации и успешных Tasks 1–3. До этого допустим только стенд. Обновляются две службы Пульта. Другие проекты получают только согласованный ночной режим.

## До проверки сборки

Оператор из отдельной доверенной сессии проверяет текущее назначение и версию удалённой ветки. Исполнитель остаётся в изоляции. Для исходной сверки передайте ему только время UTC, результат сравнения версий, хеши и признаки готовности. Не передавайте конфиг, адрес Git, имена пользователей, переписку и данные входа.

```bash
git rev-parse HEAD
git ls-remote origin refs/heads/main
systemctl show agent-autopilot agent-autopilot-web -p ExecStart -p FragmentPath -p DropInPaths
systemctl is-active agent-autopilot agent-autopilot-web agent-autopilot-system-curator.timer
node autopilot.mjs workers
```

Сверить [исходную опись](../evidence/2026-12-25-combined-task1/inventory.log). Обе команды запуска ведут в /var/lib/pult-20261224-git/next, веб-служба использует scripts/pult-gate.mjs. Исходная ревизия пакета `6112c3c72aa5ca9304154ff4f312a5026b0b2bf4`, SHA-256 дерева `c8c27d5bbca3a9f57bcab82991ad7e56dd3e03fa1d0548ec429cfc2bd2135938`. Вариант от 23 декабря с деревом 8ba5d2fc несовместим. При изменении состава или владельца файлов сверить заново базу, код и результаты. Файлы дистрибутива читаются под закрытым каталогом root. Проверяются точные байты, новая копия получает закрытые права.

Подтвердить pushAfterTask, codexOnly, порт 7690, восстановление Куратора, таймер, доверенный сокет и защищённый доступ владельца. Сверить [восемь регистраций](../../README.md#ночной-исполнитель-и-утренний-отчёт), ветки, локальные ID подготовленных образов и четыре контрольные суммы PostgreSQL для afan1. Перед выпуском общий режим и прежний вечерний пилот выключены. Конфигурацию, данные и паузы сохранить. Сверить место под пакеты и копии, наличие отдельной проверенной резервной копии и отсутствие незавершённых передач. При отклонении остановиться.

## Подготовка восьми окружений оператором

На 25 декабря в 11:01 UTC регистрации и хеши PostgreSQL сверены, назначено 0 из 8 образов, runtime sysbox-runc отсутствует. Это блокирует рабочую передачу. Подготовка выполняется отдельно от исполнителя. Подготовить комплект можно заранее. Проверку на сервере проводить после коммита Task 3 на точной ревизии для Task 4, до создания запроса. Она не включает ночной режим. Установку системного runtime и изменения Docker согласовать отдельно с администратором хоста. При отсутствии разрешения или готового runtime остановиться. Не перезапускать Docker в рамках передачи Пульта.

### Воспроизводимый комплект

На отдельном сборочном узле зафиксировать для каждого [профиля](../../lib/nightly-profiles.mjs) SHA коммита его ветки, контрольные суммы файлов profile.files, версию инструментов, базовый образ по digest и рецепт сборки. Готовить только кеши зависимостей без рабочих деревьев, ключей, реестров с учётными данными и пользовательских данных. Сохранить рецепты, версии и опись на закрытом носителе оператора. Использовать [требования исполнителя](../../README.md#ночной-исполнитель-и-утренний-отчёт).

| Профили | Состав офлайн-образа |
| --- | --- |
| autopilot, sigaret, svoydev, poe2 | Node 22.23.3, прогретый через npm ci кеш npm для пользователя запуска, Chromium и системные библиотеки. Для Пульта также Git, Caddy, Xvfb, xauth и инструменты тестов. Для sigaret установить tzdata с Europe/Berlin |
| afan1 | Node и кеш npm, собственный Docker с postgres:17-alpine, четыре [закреплённых файла](../parallel-test-pairs.md) в проверяемом коммите |
| afan2 | Python, venv и колёса из pip wheel -r requirements.txt -w /wheels, включая pytest и транзитивные зависимости |
| interview-prep | JDK 21, Maven с заполненным локальным репозиторием backend, внутренний Docker с образами Testcontainers, Node и кеш npm из frontend |
| cpr2 | Обычный пользователь, Node 22.23.3, кеш npm из desktop, Python, Xvfb, xauth и зависимости desktop. Каталог mini-agent из снимка проекта |

У всех образов должна работать команда sleep infinity, каталог /work создаёт исполнитель. Для двух профилей с внутренним Docker точка входа под sysbox-runc должна дождаться собственного docker info перед выполнением команды. Проверить на отдельном узле с тем же runtime и без сети. Сокет хоста и внешние БД запрещены. Не использовать privileged. Для каждой сборки присвоить уникальную метку с номером комплекта, сохранить ID через docker image inspect и архив через docker image save. Например, на сборочном узле BUNDLE обозначает заранее проверенный идентификатор комплекта, в текущем пустом каталоге формируется поставка.

```bash
set -eu
umask 077
: "${BUNDLE:?}"
for p in autopilot sigaret svoydev afan1 afan2 interview-prep cpr2 poe2; do
  tag="pult-nightly-$p:$BUNDLE"
  docker image inspect --format '{{.Id}}' "$tag" > "$p.id"
  docker image save -o "$p.tar" "$tag"
done
sha256sum -- *.tar *.id > SHA256SUMS
sha256sum SHA256SUMS
```

Доставить комплект по закрытому каналу. Сумму самой описи взять независимо из утверждённой записи сборки. На целевом хосте сверить свободное место с объёмом распакованных образов, временных копий и двух резервных копий. Сохранить исходные ID и теги для возврата. Исключить совпадение тегов с действующими. Работать из отдельной доверенной сессии root с локальным Docker по умолчанию. В каталоге поставки выполнить только после проверки разрешения. Если закрытый каталог уже есть, остановиться и сверить прошлую попытку.

```bash
set -eu
umask 077
unset DOCKER_HOST DOCKER_CONFIG
export DOCKER_CONTEXT=default
docker info --format '{{json .Runtimes}}' | grep -F '"sysbox-runc"'
printf '%s  SHA256SUMS\n' "${APPROVED_SHA256:?}" | sha256sum -c -
sha256sum -c --strict SHA256SUMS
for p in autopilot sigaret svoydev afan1 afan2 interview-prep cpr2 poe2; do
  for ext in tar id; do
    grep -Fxq "$(sha256sum "$p.$ext")" SHA256SUMS
  done
  test "$(wc -l < "$p.id")" -eq 1
  grep -Eq '^sha256:[0-9a-f]{64}$' "$p.id"
done
d=/var/lib/agent-autopilot-combined-environments
mkdir -m 700 "$d"
docker image ls --no-trunc --digests > "$d/before.txt"
for p in autopilot sigaret svoydev afan1 afan2 interview-prep cpr2 poe2; do
  docker image load -i "$p.tar"
  test "$(docker image inspect --format '{{.Id}}' "$(cat "$p.id")")" = "$(cat "$p.id")"
done
node --input-type=module - "$d" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const names = 'autopilot sigaret svoydev afan1 afan2 interview-prep cpr2 poe2'.split(' ');
const images = Object.fromEntries(names.map(p => [p, readFileSync(p + '.id', 'utf8').trim()]));
writeFileSync(process.argv[2] + '/images.json', JSON.stringify(images), { mode: 0o600, flag: 'wx' });
JS
cd /root/agent-autopilot
TZ=UTC node scripts/combined-release.mjs prepare-environments --live
```

[Проверка](../../scripts/combined-environments.mjs) читает закреплённые ID из закрытого images.json, сверяет восемь регистраций, ветки, образы и runtime. Для каждого проекта последовательно создаёт чистую копию коммита и одноразовый контейнер штатного [исполнителя](../../lib/nightly-runner.mjs) без сети и загрузки образов. Выполняет только подготовку профиля и проверки инструментов, для afan1 дополнительно сверяет четыре суммы и изоляцию запущенной тестовой БД. При ошибке, включая ошибку очистки, допуск отсутствует. Успех требует код 0, prepared, count=8 и version из Task 3. Сохранить environment и закрытый ready.json. Проверка не доказывает прохождение ночных наборов.

Повторно сверить environment при ready и waiting. При изменении регистраций, конфигурации, runtime, образов, кода или вершины любой ветки подготовить новое свидетельство и актуализировать затронутые проверки. Единственное допустимое продвижение при переключении — подтверждённый коммит документов самой Task 4. Исходный config.json остаётся без правок до остановки служб и проверки резервной копии. Образы и включение записываются вместе. Если подготовка устарела до передачи, сохранить закрытый каталог целиком в архиве оператора, заново сверить комплект и подготовить новый каталог. При claimed или неопределённом исходе не заменять каталог и не повторять внешние действия.

## Стенд и свидетельство Task 3

Использовать отдельные HOME, TMPDIR, состояние, локальные репозитории и порты. Для точной репетиции оператор предоставляет в закрытом COMBINED_BASE_DIR четыре файла autopilot.mjs, lib/decide.mjs, lib/notify.mjs, lib/prompt.mjs от 24 декабря. Каталог 0700, файлы 0600, без ссылок, вне Git. Отсутствие переменной включает только испытание обезличенной копии с проверкой описи. Явно заданная неполная копия отклоняется. Для исторических репетиций требуются те же имена из комплекта 23 декабря с деревом 8ba5d2fc. Передать его закрытый каталог через NIGHTLY_BASE_DIR, RUN_CHAT_BASE_DIR, WORKER_HISTORY_BASE_DIR и RESULT_ACCEPTANCE_BASE_DIR. Для условных проверок прежней панели PANEL_BASE_DIR относится к ещё более раннему дереву 2b2465b3 из [отдельной описи](../../scripts/panel-base.mjs). Для PANEL_BASE_TEST=1 нужны также TMPDIR/panel-base и TMPDIR/panel-base.json с исходной описью. Не смешивать версии. Не оставлять закрытые файлы в общедоступном временном каталоге. При отсутствии входов явно указать, какие проверки не зарегистрировались.

```bash
TZ=UTC node scripts/combined-release.mjs preflight --isolated
TZ=UTC node scripts/combined-release.mjs rehearse --isolated
```

Сверить код 0, ready и rehearsed, одинаковые version, versionFrom, previous и versions, все имена и счётчики TAP. Для точной копии требуются fixture=false и versions.previous=previous. В стенде с fixture=true хеши трёх каталогов относятся к синтетическим данным. Не переносить их в подтверждение рабочей установки.

Только после независимого ревью, обязательного полного набора и всех раздельных репетиций на итоговых входах записать в журнал общего плана одну строку `Combined-Release-Verified: review full rehearse <version из 64 hex>`. Сохранить хеши трёх точных деревьев. При изменениях повторить затронутые проверки и ревью. Сведения из дневной проверки не дают права на выпуск.

## Однократная передача Task 4

1. До изменений исполнитель активной Task 4 создаёт закрытый запрос в исходном TMPDIR ровно один раз.

```bash
(umask 077; set -C; printf '%s %s\n' "$AUTOPILOT_RUN_ID" "$(git rev-parse HEAD)" > "$TMPDIR/release-request")
```

2. Дежурный root в отдельной доверенной сессии из /root/agent-autopilot повторяет исходную сверку. Требуются единственный живой runId, совпадающий planId этого плана, Task 4 с типом planner, чистое дерево задания, совпадение HEAD и удалённой main, исходный индекс и неизменные правки владельца. Сверить доверенный код оператора с проверенным коммитом до запуска. Не брать команды и пути из запроса. Для активного назначения указать полученный из диспетчера runId.

```bash
export AUTOPILOT_RELEASE_RUN='<runId активной Task 4>'
node scripts/combined-release.mjs preflight --live
```

3. Только при ready, правильном runId, совпадении environment с prepared, совпадении version, fixture=false и всех трёх хешей с Task 3 выполнить один раз

```bash
node scripts/combined-release.mjs handoff --live
```

Защита state-web/release-<runId>.json переходит в claimed до внешнего действия. Квитанция и манифест хранятся в /var/lib/agent-autopilot-combined. При пропаже ответа, claimed, requested или неизвестной фазе разрешена только сверка тем же runId. Не повторять передачу и не удалять защиту.

```bash
node scripts/combined-release.mjs status --live
```

4. Исполнитель ждёт release-result.json до 15 минут. Сверить waiting, id, runId, planId, head и version с назначением и квитанцией. При отсутствии подтверждения оставить задачу открытой. При waiting фиксируется только получение запроса. Указать unconfirmed в отчётах до фактической проверки. Передача требует одного прямого коммита с отметками только Task 4, дополнением журнала и восемью непустыми документами docs/<имя>-result.md для combined-release, run-chat, worker-history, chat-questions, result-acceptance, plan-redesign, opendesign-all, nightly-all. Приложить ссылки на уже сохранённые доказательства. Исходные семь планов и их журналы остаются прежними. Доставку проверяет диспетчер.
5. Дежурный остаётся на связи вне задания до итогового статуса. Внешняя служба agent-autopilot-combined.service проверяет доставку и её подтверждение на удалённой ветке, освобождение исполнителей и чатов, блокирует новые назначения, сохраняет состояние и конфигурацию, включает ночной режим и запускает пару через zzzzzzz-combined.conf. До проверки доступ ограничен. После завершения назначения дежурный снимает переменную и проверяет результат отдельно.

```bash
unset AUTOPILOT_RELEASE_RUN
node scripts/combined-release.mjs status --live
systemctl is-active agent-autopilot agent-autopilot-web
systemctl show agent-autopilot agent-autopilot-web -p ExecStart -p FragmentPath -p DropInPaths
node autopilot.mjs status
node autopilot.mjs queue list
```

Пока идёт ожидание, повторять только status. При applied сверить ID, версию, active=versions.next, backup, хеши обеих служб, авторизацию, [Пульт](https://141-11-228-55.sslip.io/pult/) и сценарии Task 2 без изменения пользовательских данных. Сверить очереди, паузы, старые и новые записи, восемь профилей, отключённый пилот и ближайшие 03:00 Europe/Moscow. Приложить независимое подтверждение с UTC к материалам выпуска после переключения. До него не утверждать факт установки или выполнения ночи.

## Возврат

При refused сверить прежние службы и причину до любых действий. Если запуск новой пары сорвался, дождаться автоматического возврата. Для возврата после подтверждённого applied при неизменной конфигурации оператор выполняет однократно первую команду и затем проверяет статус.

```bash
node scripts/combined-release.mjs rollback --live
node scripts/combined-release.mjs status --live
```

Сверить rolled-back, installId и отдельный id в rollback-receipt.json, active=versions.fallback, обе службы, доступ, исходный конфиг, backup и при ручном возврате return-backup. Fallback сохраняет прежний код с защитой тем запуска, закрытых данных прогресса и групповых задач. Проверить паузы, новые записи, вложения, историю и приёмку. Не заменять актуальные данные старыми снимками. При rollback-failed или расхождении сохранить блокировку, оба комплекта и журнал для разбора оператором.

При отказе до переключения или подтверждённом возврате исходные регистрации должны совпасть побайтово, включая отсутствие image до подготовки. Для возврата служб файлы образов и доступность runtime не требуются. Сверить docker image ls --no-trunc --digests с before.txt и docker ps -a --no-trunc. Только после проверки отсутствия зависимых контейнеров и других потребителей можно снять новые уникальные метки комплекта через docker image rm "pult-nightly-$p:$BUNDLE" по одной. Не удалять по ID, не использовать force или prune. Системные изменения runtime возвращает администратор по отдельной процедуре с сохранённой конфигурацией Docker. При неопределённой фазе сохранить всё до сверки.
