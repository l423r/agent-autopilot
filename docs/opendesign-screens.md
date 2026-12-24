# Пульт · карта экранов

[Открыть локальный макет](design/pult-all/index.html) · [Правила и навигация](design/pult-all/DESIGN.md) · [Проверки](evidence/opendesign-all/checks.log)

Срез `2481c12` от 24 декабря 2026 года. [Оболочка и ссылки](../web/index.html#L1470), [маршруты и вход](../web/server.mjs#L321), [второе окно](../web/desktop-view.html), [служба рабочего стола](../web/desktop.mjs), [правила Пульта](../README.md#пульт-в-браузере). Все адреса отсчитываются от `/pult/`. P, F, T, C, R, G обозначают проект, файл плана, задачу, тему, отчёт и группу снимков. Для параметров с Id нужен идентификатор объекта, для project — имя.

В таблицах У означает вошедшего пользователя, П — участника с доступом к выбранному проекту и конкретному действию, В — подтверждённого владельца Пульта. Н и Д — наблюдатель и владелец рабочего стола по отдельному списку прав. Доступ к управлению проверяется повторно. При отсутствии прав скрывать закрытые данные и не подставлять соседний объект.

Каждая ссылка «Макет» открывает общий адаптивный HTML по якорю. В колонке «Сравнение» слева ПК 1440×900, справа телефон 390×844. Верхняя пара — исходные экраны на стенде, нижняя — эталоны. Тест указывает подходящее место для проверки сценария в следующих этапах. Фактически выполненные проверки перечислены отдельно в журнале.

## Обзор

| Вход | Роль | Главное действие | Проблема | Макет ПК и телефона | Тест | Сравнение |
|---|---|---|---|---|---|---|
| / или #tab=overview | У | Выбрать следующий шаг | Внимание теряется между очередью и ресурсами | [Обзор](design/pult-all/index.html#overview) | [overview-navigation](../test/overview-navigation.test.mjs) | [ПК и телефон](evidence/opendesign-all/overview.png) |
| Фильтр / поиск | У | Сузить выборку | Смена фильтра похожа на запуск проекта | [Проекты](design/pult-all/index.html#projects) | [unified-shell](../test/unified-shell.test.mjs) | [ПК и телефон](evidence/opendesign-all/projects.png) |
| Меню оболочки | У | Перейти к идеям или лимитам | Сброс беседы соседствует с навигацией | [Быстрые действия](design/pult-all/index.html#menu) | [unified-shell](../test/unified-shell.test.mjs) | [ПК и телефон](evidence/opendesign-all/menu.png) |
| Обзор → Куратор | П | Выбрать объект наблюдения | Фильтр и адрес настройки могут различаться | [Выбор проекта](design/pult-all/index.html#choose) | [overview-curator](../test/overview-curator.test.mjs) | [ПК и телефон](evidence/opendesign-all/choose.png) |
| Куратор → план | П | Включить или остановить наблюдение | Неясно, какой план будет затронут | [Куратор проекта](design/pult-all/index.html#curator) | [overview-curator](../test/overview-curator.test.mjs) | [ПК и телефон](evidence/opendesign-all/curator.png) |
| Карточка владельца | В | Проверить наблюдение и журнал | Сигнал может устареть, общая пауза независима | [Системный Куратор](design/pult-all/index.html#monitor) | [system-curator-e2e](../test/system-curator-e2e.test.mjs) | [ПК и телефон](evidence/opendesign-all/monitor.png) |
| Вопрос из Обзора, Плана или Статуса | В | Выбрать ответ либо отложить | Обсуждение и согласие легко спутать | [Выбор для каталога](design/pult-all/index.html#decision) | [decision-ui](../test/decision-ui.test.mjs) | [ПК и телефон](evidence/opendesign-all/decision.png) |

## План

| Вход | Роль | Главное действие | Проблема | Макет ПК и телефона | Тест | Сравнение |
|---|---|---|---|---|---|---|
| #tab=plan | П | Найти открытый план | Глобальная очередь отвлекает от проекта | [Планы проекта](design/pult-all/index.html#plans) | [project-workspace](../test/project-workspace.test.mjs) | [ПК и телефон](evidence/opendesign-all/plans.png) |
| #tab=plan&project=P&plan=F&task=T | П | Открыть текущую задачу | Технический текст скрывает цель и прогресс | [Каталог весны](design/pult-all/index.html#plan) | [overview-navigation](../test/overview-navigation.test.mjs) | [ПК и телефон](evidence/opendesign-all/plan.png) |
| План + step=1 | П | Отметить один проверенный шаг | Общее подтверждение теряет второй шаг | [Проверка каталога](design/pult-all/index.html#manual) | [unified-shell](../test/unified-shell.test.mjs) | [ПК и телефон](evidence/opendesign-all/manual.png) |
| Удалённый план или неверная ссылка | У | Вернуться к проектам | Похожее название не гарантирует совпадение | [План недоступен](design/pult-all/index.html#missing) | [overview-navigation](../test/overview-navigation.test.mjs) | [ПК и телефон](evidence/opendesign-all/missing.png) |

## Чат

| Вход | Роль | Главное действие | Проблема | Макет ПК и телефона | Тест | Сравнение |
|---|---|---|---|---|---|---|
| #tab=chat или ?projectId=P&chatId=C | П | Отправить черновик | Контекст, фото и клавиатура конкурируют за место | [Каталог весны](design/pult-all/index.html#chat) | [unified-chat](../test/unified-chat.test.mjs) | [ПК и телефон](evidence/opendesign-all/chat.png) |
| Чат → ожидание | П | Сверить позицию или отменить | Обрыв связи создаёт риск повторной отправки | [Очередь сообщений](design/pult-all/index.html#messages) | [chat-queue-ui](../test/chat-queue-ui.test.mjs) | [ПК и телефон](evidence/opendesign-all/messages.png) |
| Микрофон → расшифровка | П | Сверить и вставить текст | Очистка может изменить смысл | [Диктовка](design/pult-all/index.html#voice) | [chat-voice-ui](../test/chat-voice-ui.test.mjs) | [ПК и телефон](evidence/opendesign-all/voice.png) |
| Чат → поиск и архив | У | Открыть тему с черновиком | На телефоне теряется принадлежность проекту | [Темы](design/pult-all/index.html#topics) | [project-workspace](../test/project-workspace.test.mjs) | [ПК и телефон](evidence/opendesign-all/topics.png) |
| Темы → Новый чат | У | Выбрать проект и создать тему | Пустое название выглядит как ошибка | [Новый чат](design/pult-all/index.html#new) | [chat-topic-create](../test/chat-topic-create.test.mjs) | [ПК и телефон](evidence/opendesign-all/new.png) |
| Меню чата | П | Перейти к продолжению или архиву | Разные последствия операций не видны сразу | [Действия темы](design/pult-all/index.html#topic) | [project-workspace](../test/project-workspace.test.mjs) | [ПК и телефон](evidence/opendesign-all/topic.png) |
| Действия → Переименовать | П | Сохранить имя | Две темы могут называться одинаково | [Название темы](design/pult-all/index.html#rename) | [project-workspace](../test/project-workspace.test.mjs) | [ПК и телефон](evidence/opendesign-all/rename.png) |
| Действия → Продолжить | П | Проверить сводку | Можно ожидать переноса всей истории | [Продолжение беседы](design/pult-all/index.html#continue) | [chat-continue](../test/chat-continue.test.mjs) | [ПК и телефон](evidence/opendesign-all/continue.png) |
| Удалить / Очистить / Новый разговор | П | Уточнить последствия и подтвердить | Очистка создаёт новую тему, архив остаётся | [Удаление чата](design/pult-all/index.html#remove) | [chat-trash](../test/chat-trash.test.mjs) | [ПК и телефон](evidence/opendesign-all/remove.png) |
| Темы → Корзина | П | Восстановить до срока | Срок хранения неочевиден | [Корзина](design/pult-all/index.html#trash) | [project-workspace](../test/project-workspace.test.mjs) | [ПК и телефон](evidence/opendesign-all/trash.png) |
| Чат → План проекта | П | Открыть план, отчёт или материалы | Боковая панель закрывает разговор | [Материалы проекта](design/pult-all/index.html#workspace) | [project-workspace](../test/project-workspace.test.mjs) | [ПК и телефон](evidence/opendesign-all/workspace.png) |
| Чат → Память | П | Проверить источник и статус | Предложение можно принять за действующее правило | [Память проекта](design/pult-all/index.html#memory) | [memory-api](../test/memory-api.test.mjs) | [ПК и телефон](evidence/opendesign-all/memory.png) |
| Сообщение → В память / редактор | П | Сохранить формулировку | Правка, замена и подтверждение различаются | [Предложение в память](design/pult-all/index.html#suggest) | [project-workspace](../test/project-workspace.test.mjs) | [ПК и телефон](evidence/opendesign-all/suggest.png) |
| Память → копия JSON | П | Сверить область до замены | Теряются текущие редакции | [Восстановление памяти](design/pult-all/index.html#backup) | [memory-api](../test/memory-api.test.mjs) | [ПК и телефон](evidence/opendesign-all/backup.png) |
| Память → Предпросмотр импорта | П | Отобрать источники и сравнить изменения | Публикация в Git требует отдельного согласия | [Импорт правил](design/pult-all/index.html#import) | [memory-import](../test/memory-import.test.mjs) | [ПК и телефон](evidence/opendesign-all/import.png) |
| Меню / проект → Идеи | У | Отфильтровать заметки | Личные и проектные источники легко смешать | [Входящие идеи](design/pult-all/index.html#ideas) | [ideas](../test/ideas.test.mjs) | [ПК и телефон](evidence/opendesign-all/ideas.png) |
| Черновик, фото, голос или сообщение | У | Сохранить идею в выбранный проект | Похожее предложение уже может существовать | [Новая идея](design/pult-all/index.html#idea) | [ideas](../test/ideas.test.mjs) | [ПК и телефон](evidence/opendesign-all/idea.png) |
| Идея → карточка | П | Сверить источники или объединить идеи | При объединении важно сохранить происхождение | [Сезонные подборки](design/pult-all/index.html#detail) | [ideas](../test/ideas.test.mjs) | [ПК и телефон](evidence/opendesign-all/detail.png) |
| Идея → Черновик → изменения | П | Сравнить шаги и подтвердить постановку | Сохранение и постановка могут завершиться отдельно | [Черновик плана](design/pult-all/index.html#draft) | [ideas](../test/ideas.test.mjs) | [ПК и телефон](evidence/opendesign-all/draft.png) |
| Материалы → Релизы | П | Сравнить версии сред | Отчёт не гарантирует доступность сервера | [Релизы](design/pult-all/index.html#releases) | [release-center](../test/release-center.test.mjs) | [ПК и телефон](evidence/opendesign-all/releases.png) |
| Релизы → выкладка / откат | П | Подтвердить точное изменение | При потере связи опасно повторять операцию | [Проверка выкладки](design/pult-all/index.html#release) | [release-center](../test/release-center.test.mjs) | [ПК и телефон](evidence/opendesign-all/release.png) |

## Статус

| Вход | Роль | Главное действие | Проблема | Макет ПК и телефона | Тест | Сравнение |
|---|---|---|---|---|---|---|
| #tab=status | У | Проверить занятость и причины ожидания | Простой, сбой и вопрос смешаны | [Исполнители](design/pult-all/index.html#status) | [web-workers](../test/web-workers.test.mjs) | [ПК и телефон](evidence/opendesign-all/status.png) |
| #tab=status&target=queue | П | Открыть план или изменить очередь | Фильтр скрывает исходные позиции | [Очередь исполнителей](design/pult-all/index.html#queue) | [overview-navigation](../test/overview-navigation.test.mjs) | [ПК и телефон](evidence/opendesign-all/queue.png) |
| Статус → Допуск | П | Сверить условия назначения | Смена допуска влияет на другие проекты | [Допуск исполнителей](design/pult-all/index.html#settings) | [web-workers](../test/web-workers.test.mjs) | [ПК и телефон](evidence/opendesign-all/settings.png) |
| Статус → статистика | У | Проверить повторы и длительность | Сырые строки тяжело сравнивать | [Статистика запусков](design/pult-all/index.html#stats) | [web-now](../test/web-now.test.mjs) | [ПК и телефон](evidence/opendesign-all/stats.png) |
| #tab=overview&resources=1 | У | Открыть графики и вернуться | Ресурсы общие при любом фильтре | [Ресурсы сервера](design/pult-all/index.html#resources) | [server-metrics-ui](../test/server-metrics-ui.test.mjs) | [ПК и телефон](evidence/opendesign-all/resources.png) |
| #tab=limits | У | Оценить остаток и сброс | Израсходовано легко принять за остаток | [Лимиты](design/pult-all/index.html#limits) | [unified-shell](../test/unified-shell.test.mjs) | [ПК и телефон](evidence/opendesign-all/limits.png) |

## Отчёты

| Вход | Роль | Главное действие | Проблема | Макет ПК и телефона | Тест | Сравнение |
|---|---|---|---|---|---|---|
| #tab=reports&project=P | П | Выбрать период и планы | Старый импорт и новый цикл выглядят одинаково | [Результаты проекта](design/pult-all/index.html#reports) | [web-reports-ui](../test/web-reports-ui.test.mjs) | [ПК и телефон](evidence/opendesign-all/reports.png) |
| Отчёты → Ночные проверки | П/В | Открыть сбой и этапы | Пропуск и успех имеют разные последствия | [Ночная проверка](design/pult-all/index.html#nightly) | [nightly-release](../test/nightly-release.test.mjs) | [ПК и телефон](evidence/opendesign-all/nightly.png) |
| #report=R | П | Проверить результат и доступность | Завершение разработки ещё не подтверждает выпуск | [Поиск по каталогу](design/pult-all/index.html#report) | [web-reports-flow](../test/web-reports-flow.test.mjs) | [ПК и телефон](evidence/opendesign-all/report.png) |
| Отчёт → подробности | П | Открыть оригинал материала | Нет файла или потерян контекст версии | [Снимки и ссылки](design/pult-all/index.html#materials) | [web-reports-ui](../test/web-reports-ui.test.mjs) | [ПК и телефон](evidence/opendesign-all/materials.png) |
| #report=R&visual=G | П | Сравнить снимки и отметить область | Решение относится лишь к выбранной сборке и ширине | [Визуальная приёмка](design/pult-all/index.html#visual) | [visual-acceptance](../test/visual-acceptance.test.mjs) | [ПК и телефон](evidence/opendesign-all/visual.png) |
| Отчёт / выборка → PDF | П | Отредактировать клиентскую копию | Служебные сведения нельзя включать в документ | [PDF для заказчика](design/pult-all/index.html#pdf) | [report-pdf](../test/report-pdf.test.mjs) | [ПК и телефон](evidence/opendesign-all/pdf.png) |
| Редактор → Предпросмотр | П | Увеличить страницу и скачать | После правки нужен новый просмотр | [Предпросмотр PDF](design/pult-all/index.html#print) | [web-reports-flow](../test/web-reports-flow.test.mjs) | [ПК и телефон](evidence/opendesign-all/print.png) |

## Рабочий стол

| Вход | Роль | Главное действие | Проблема | Макет ПК и телефона | Тест | Сравнение |
|---|---|---|---|---|---|---|
| #tab=desktop при включённой службе | Н | Выбрать доступный запуск | Отсутствие экрана можно спутать с обрывом | [Рабочие столы](design/pult-all/index.html#desktop) | [desktop-access](../test/desktop-access.test.mjs) | [ПК и телефон](evidence/opendesign-all/desktop.png) |
| api/desktop/view | Н | Выбрать один из двух экранов | В отдельном окне нет навигации Пульта | [Наблюдение](design/pult-all/index.html#standalone) | [desktop-e2e](../test/desktop-e2e.test.mjs) | [ПК и телефон](evidence/opendesign-all/standalone.png) |
| Один запуск → просмотр | Н/Д | Изменить масштаб или запросить управление | Право наблюдения не даёт права ввода | [Просмотр экрана](design/pult-all/index.html#watch) | [desktop-e2e](../test/desktop-e2e.test.mjs) | [ПК и телефон](evidence/opendesign-all/watch.png) |
| После подтверждения сервера | Д | Вернуть управление агенту | Пауза и перехват различаются | [Управление экраном](design/pult-all/index.html#control) | [desktop-control](../test/desktop-control.test.mjs) | [ПК и телефон](evidence/opendesign-all/control.png) |
| Управление → Клавиатура | Д | Ввести текст и вернуться к экрану | Клавиатура закрывает выход | [Клавиатура](design/pult-all/index.html#keys) | [desktop-e2e](../test/desktop-e2e.test.mjs) | [ПК и телефон](evidence/opendesign-all/keys.png) |

## Состояния и переходы внутри экранов

Для вложенных состояний действуют права, снимок входа и размеры родительской строки. Единый порядок для запросов — загрузка с именем объекта, данные или пустой список с доступным действием, при сбое время последнего успешного чтения и «Повторить». До сверки отключить изменения. Не воспроизводить POST автоматически. При закрытии вернуть фокус, прокрутку, фильтры, раскрытые детали и черновик. Не передавать на соседний проект выбранные вложения.

- **Обзор и План.** Сохранить поиск, сворачивание панели, все проекты, последние результаты и разные паузы. Условные карточки включают вопрос, отложенные ответы, ручной шаг, внешнее действие, обращение Куратора и техническую остановку. Старый вопрос без типа требует уточнения. У сбоя видны причина, повтор или сверка, отсутствие квитанции и исчерпание попыток. Для плана сохранить «Запустить» с подтверждением, управление общей очередью, обсуждение, фокус шага, таблицы и журнал. В адресе возможны projectId, planId, decision, decisionId, answer и fromReport. Закрытое решение показывает «Уже решено», устаревшее требует обновления. Проверять [выбор и права](../test/decision-api.test.mjs), [возврат из чата](../test/decision-chat.test.mjs), [типы ожидания](../test/plan-attention.test.mjs).
- **Чат.** Ссылка на проект `#tab=chat&project=P`, точная ссылка на сообщение через messageId в строке запроса. При потере темы показать недоступность. Сохранить предыдущие страницы, ветку до сообщения, закрепление, архив, поиск, срок корзины, новую тему после очистки, показатель окна и сжатие. В потоке доступны стоп и [уточнение](../test/chat-steer-ui.test.mjs), при занятости — обсуждение без изменений, ожидание, отмена, восстановление и сверка. Ошибка отправки сохраняет текст и миниатюры. Диктовка охватывает разрешение микрофона, запись, распознавание, отмену, спорные слова, исходную версию и отмену вставки. Код и таблицы прокручиваются внутри [сообщения](../test/web-markdown.test.mjs).
- **Материалы.** У личной идеи сначала назначить проект. Сохранить назначение тегов, дубли, архив, слияние, разбор, сравнение изменений и отдельную квитанцию очереди. В памяти различать общие предпочтения, проект, источник, исправление, замену, удаление, историю редакций, выбор импорта и отдельное подтверждение Git. Показать устаревший источник, конфликт версии и восстановление повреждённой копии. Куратор отображает расписание, замечания и остановку. В релизах сохранить просмотр без процедуры, занятую среду, журнал, ошибку и проверку восстановления.
- **Статус.** `target=question` с planId и task переводит к вопросу. Сохранить «Сейчас», выполненные шаги, общую и индивидуальные паузы, старую очередь, продолжение, снятие с подтверждением, перенос, сверку конфликта и причины недопуска. У ресурсов различать нет данных, устаревший замер, графики и прогноз без достаточной истории. Лимиты остаются подразделом Статуса. Вкладка без связи не посылает команды.
- **Отчёты.** Неделя, месяц и всё время, список планов, история, устаревший отчёт, импорт, ожидание сборки, ошибка и повтор. Ночная проверка различает ожидание, запуск, лимит, пропуск, пустую ветку, ошибку и успех. Ссылка на журнал только при разрешении. У конкретной версии отдельно показывать готовность, подтверждённую среду, ошибку, откат, неизвестность и приёмку. В [просмотрщике](../web/visual-view.mjs) сохранить пару, один снимок, сравнение, масштаб, поворот, точку, область, замечание, обсуждение и конфликт решения. Для PDF только проверенные клиентские поля и явно выбранные изображения. Не включать переписку и данные памяти.
- **Рабочий стол.** [Две поверхности](../web/desktop-view.mjs) разделяют выбор одного или двух запусков, ожидание кадра, пустой список, отсутствие дисплея, режим без видео, снимок, поворот, масштаб, журнал и полноэкранный выход. Сохранить ожидание остановки, паузу без права ввода, перехват, курсор, касание, перетаскивание, вставку, возврат, разрыв и повторное подключение в режиме просмотра.

## Прямые ссылки и файлы

Проверено в обеих ширинах на тестовом префиксе. Неизвестный tab без темы открывает Обзор, старый адрес плана по имени и пути без planId открывает задачу, исчезнувший файл показывает «План не найден» и возврат к проектам. #tab=limits выбирает Статус в меню. Адрес с answer открывает диалог решения. Из #report переход к исходному плану и обратно сохраняет отчёт. При наличии пары projectId и chatId запасной экран — соответствующая тема. Произвольные HTTP-пути вне таблицы маршрутов возвращают 404.

Файловые ссылки используют штатный просмотр браузера или скачивание. Вход и возврат показаны у соответствующего родителя. Отдельной страницы приложения для сырого JSON, изображения, текста или PDF нет.

| Родитель и роль | Относительные пути | Действие и недоступность | Проверка |
|---|---|---|---|
| Чат, П | uploads/… с адресом темы | Открыть фото или показать пропажу | [Область темы](../test/chat-scope.test.mjs) |
| Память и идея, П | api/memory/export, api/ideas/image, api/ideas/commit | Скачать копию, открыть изображение или коммит только этой идеи | [Память](../test/memory-api.test.mjs), [идеи](../test/ideas.test.mjs) |
| Куратор и ночная проверка, В | api/system-curator/journal, api/reports/nightly-log | Прочитать журнал, при отказе оставить карточку | [Контроль](../test/system-curator-e2e.test.mjs), [ночной режим](../test/nightly-release.test.mjs) |
| Отчёт, П | api/reports/image, api/reports/visual/image, api/reports/pdf | Открыть оригинал или проверенный PDF, при смене версии повторить просмотр | [Отчёты](../test/web-reports-flow.test.mjs) |
| Рабочий стол, Д | api/desktop/test-journal/…, api/desktop/…/…/journal и snapshot | Показать журнал или сохранить кадр разрешённой попытки, при разрыве закрыть ввод | [Сеанс](../test/desktop-e2e.test.mjs) |

## Граница текущей реализации

[План](plans/2026-12-23-plan-redesign.progress.md) содержит разделение причин ожидания, новая вёрстка ещё впереди. [Ночные проверки](plans/2026-12-23-nightly-all.progress.md) дошли до этапа 3, утренний блок уже есть. У [истории исполнителей](plans/2026-12-22-worker-history.progress.md) пока запись мест и причин. [Вопросы чата](plans/2026-12-22-chat-questions.md) и [вопрос работающему агенту](plans/2026-12-21-ask-running-agent.md) ещё не реализованы. [Приёмка результата](result-acceptance.md) определяет данные карточки. Визуальная приёмка отдельного снимка уже доступна. Концепции для этих зависимостей нужно сверять с их фактической версией перед переносом. Наличие макета не подтверждает наличие маршрута или разрешения.

## Дополнительные состояния

Для этих вариантов верхняя пара показывает исходный раздел, из которого открывается состояние или к которому относится концепция. Нижняя пара показывает отдельный макет. Для концепций тест относится к существующим данным или соседнему сценарию. Собственные испытания интерфейса потребуются после реализации зависимости.

| Переход | Роль | Главное действие | Проблема | Макет ПК и телефона | Тест | Сравнение |
|---|---|---|---|---|---|---|
| [status](design/pult-all/index.html#status) | У | Открыть причину автоматического повтора | Сбой попадает в очередь ответов | [Сбой Доставки](design/pult-all/index.html#auto) | [plan-attention](../test/plan-attention.test.mjs) | [ПК и телефон](evidence/opendesign-all/auto.png) |
| [manual](design/pult-all/index.html#manual) | В | Проверить вход и отдельно подтвердить | Просмотр не завершает шаг | [Внешнее действие](design/pult-all/index.html#external) | [plan-attention](../test/plan-attention.test.mjs) | [ПК и телефон](evidence/opendesign-all/external.png) |
| [plans](design/pult-all/index.html#plans) | П | Подтвердить смену порядка | Затрагивает другие проекты | [Запуск плана](design/pult-all/index.html#launch) | [control-e2e](../test/control-e2e.test.mjs) | [ПК и телефон](evidence/opendesign-all/launch.png) |
| [queue](design/pult-all/index.html#queue) | П | Оставить или убрать позицию | Снятие путают с удалением файла | [Снятие с очереди](design/pult-all/index.html#exclude) | [overview-navigation](../test/overview-navigation.test.mjs) | [ПК и телефон](evidence/opendesign-all/exclude.png) |
| [chat](design/pult-all/index.html#chat) | В | Вернуться к исходному решению | Переписка не закрывает вопрос | [Обсуждение](design/pult-all/index.html#discussion) | [decision-chat](../test/decision-chat.test.mjs) | [ПК и телефон](evidence/opendesign-all/discussion.png) |
| [chat](design/pult-all/index.html#chat) | П | Выбрать ветку или источник | Нужно сохранить границу копирования | [Меню сообщения](design/pult-all/index.html#message) | [chat-branch](../test/chat-branch.test.mjs) | [ПК и телефон](evidence/opendesign-all/message.png) |
| [chat](design/pult-all/index.html#chat) | П | Проверить файл и вернуться к вводу | При переходе теряется адресат | [Вложения](design/pult-all/index.html#attach) | [chat-scope](../test/chat-scope.test.mjs) | [ПК и телефон](evidence/opendesign-all/attach.png) |
| [chat](design/pult-all/index.html#chat) | П | Уточнить или остановить | Ответ уже мог завершиться | [Поток](design/pult-all/index.html#stream) | [chat-steer-ui](../test/chat-steer-ui.test.mjs) | [ПК и телефон](evidence/opendesign-all/stream.png) |
| [memory](design/pult-all/index.html#memory) | П | Подтвердить или исправить | Версия источника меняется | [Карточка правила](design/pult-all/index.html#rule) | [memory-api](../test/memory-api.test.mjs) | [ПК и телефон](evidence/opendesign-all/rule.png) |
| [import](design/pult-all/index.html#import) | П | Подтвердить публикацию | Локальная и опубликованная версии различаются | [Разница Git](design/pult-all/index.html#publish) | [project-workspace](../test/project-workspace.test.mjs) | [ПК и телефон](evidence/opendesign-all/publish.png) |
| [detail](design/pult-all/index.html#detail) | П | Сверить источник | Сходство текста не доказывает тождество | [Слияние идей](design/pult-all/index.html#merge) | [ideas](../test/ideas.test.mjs) | [ПК и телефон](evidence/opendesign-all/merge.png) |
| [draft](design/pult-all/index.html#draft) | П | Согласовать сохранение | Старая версия требует повторного просмотра | [Разница плана](design/pult-all/index.html#diff) | [ideas](../test/ideas.test.mjs) | [ПК и телефон](evidence/opendesign-all/diff.png) |
| [release](design/pult-all/index.html#release) | П | Проверить исходную версию и подтвердить | Нужна проверка восстановления | [Откат](design/pult-all/index.html#rollback) | [release-center](../test/release-center.test.mjs) | [ПК и телефон](evidence/opendesign-all/rollback.png) |
| [releases](design/pult-all/index.html#releases) | П | Сверить среду | Повтор команды может вызвать дубль | [Нет квитанции](design/pult-all/index.html#unknown) | [release-center](../test/release-center.test.mjs) | [ПК и телефон](evidence/opendesign-all/unknown.png) |
| [nightly](design/pult-all/index.html#nightly) | В | Найти этап и вернуться | У разных журналов разный доступ | [Чтение журнала](design/pult-all/index.html#journal) | [system-curator-e2e](../test/system-curator-e2e.test.mjs) | [ПК и телефон](evidence/opendesign-all/journal.png) |
| [stats](design/pult-all/index.html#stats) | У | Выбрать попытку | Одно место обслуживает разные планы | [История · концепция](design/pult-all/index.html#history) | [worker-history-state](../test/worker-history-state.test.mjs) | [ПК и телефон](evidence/opendesign-all/history.png) |
| [status](design/pult-all/index.html#status) | П | Спросить по журналу | Вопрос и поручение различаются | [Вопрос агенту · концепция](design/pult-all/index.html#ask) | [web-now](../test/web-now.test.mjs) | [ПК и телефон](evidence/opendesign-all/ask.png) |
| [chat](design/pult-all/index.html#chat) | П | Ответить на вопрос в теме | Не смешивать с решением владельца | [Варианты в чате · концепция](design/pult-all/index.html#options) | [unified-chat](../test/unified-chat.test.mjs) | [ПК и телефон](evidence/opendesign-all/options.png) |
| [report](design/pult-all/index.html#report) | В | Проверить версию | Решение по снимку не закрывает весь результат | [Приёмка · концепция](design/pult-all/index.html#accept) | [report-data](../test/report-data.test.mjs) | [ПК и телефон](evidence/opendesign-all/accept.png) |
| [reports](design/pult-all/index.html#reports) | П | Выбрать завершённый план | Старый итог может отсутствовать | [Импорт отчёта](design/pult-all/index.html#old) | [report-events](../test/report-events.test.mjs) | [ПК и телефон](evidence/opendesign-all/old.png) |
| [materials](design/pult-all/index.html#materials) | П | Открыть оригинал и вернуться | Источник может исчезнуть | [Увеличение](design/pult-all/index.html#zoom) | [web-reports-ui](../test/web-reports-ui.test.mjs) | [ПК и телефон](evidence/opendesign-all/zoom.png) |
| [visual](design/pult-all/index.html#visual) | П | Указать точку или область | Координаты зависят от поворота | [Замечание](design/pult-all/index.html#note) | [visual-acceptance](../test/visual-acceptance.test.mjs) | [ПК и телефон](evidence/opendesign-all/note.png) |
| [watch](design/pult-all/index.html#watch) | Д | Дождаться подтверждения | Ввод до остановки недопустим | [Перехват](design/pult-all/index.html#take) | [desktop-control](../test/desktop-control.test.mjs) | [ПК и телефон](evidence/opendesign-all/take.png) |
| [standalone](design/pult-all/index.html#standalone) | Д | Вернуться в просмотр | Нельзя автоматически восстановить ввод | [Разрыв](design/pult-all/index.html#disconnect) | [desktop-e2e](../test/desktop-e2e.test.mjs) | [ПК и телефон](evidence/opendesign-all/disconnect.png) |

## Сравнение на двух ширинах

- [Обзор](evidence/opendesign-all/overview.png) и [решение](evidence/opendesign-all/decision.png). На ПК вопрос перенесён из правой колонки над работой. На телефоне причина, варианты и кнопка ответа видны до нижнего меню. [Автоповтор](evidence/opendesign-all/auto.png) подписан отдельно.
- [План](evidence/opendesign-all/plan.png). Вместо перехода от общего списка к служебной разметке видны цель, прогресс и открытый шаг. Название проекта остаётся у вопроса при фильтре «Все проекты».
- [Чат](evidence/opendesign-all/chat.png) и [память](evidence/opendesign-all/memory.png). Выбор материалов вынесен из узкой третьей колонки. На телефоне у редактора оставлены кнопки фото, диктовки и отправки. Проверка источника отделена от подтверждения.
- [Статус](evidence/opendesign-all/status.png) и [очередь](evidence/opendesign-all/queue.png). Загрузка и назначение показаны до настроек. Снятие и пауза раскрываются по запросу. Номера относятся ко всей очереди.
- [Результат](evidence/opendesign-all/report.png), [снимки](evidence/opendesign-all/visual.png) и [PDF](evidence/opendesign-all/print.png). От разработки до выпуска видна разница версий. Крупный просмотр вынесен отдельно от пары миниатюр. Предпросмотр содержит только демонстрационный клиентский текст.
- [Управление](evidence/opendesign-all/control.png) и [клавиатура](evidence/opendesign-all/keys.png). Возврат агенту расположен над полем ввода. На старых экранах чёрная область — тестовый холст без видеопотока. В прототипе иллюстрация каталога заменяет кадр. Рабочие сессии не использовались.

[Студия на сервере](http://127.0.0.1:7456/) · [pult-all](http://127.0.0.1:7456/api/projects/pult-all/raw/index.html) · [исходный pult-plan](http://127.0.0.1:7456/api/projects/pult-plan/raw/index.html). Адреса студии локальные и требуют штатного доступа. Для просмотра вне студии скачайте [HTML из репозитория](design/pult-all/index.html) и откройте в браузере. В шапке «Экраны» находятся все 74 макета и варианты состояния. Подтверждения и серверные операции демонстрационные.

В Chromium 156 проверены 74 сцены × 2 ширины × 4 состояния. Минимальный размер цели 44 px с учётом активных подписей полей выбора. Минимальный измеренный контраст видимого текста интерфейса 5,96 к 1. У абзацев ограничение 65ch, измеренная ширина строк до 40,9 em. Все основные действия видны, доступны с клавиатуры и не перекрыты навигацией. Измерения относятся к HTML макетов в исходном масштабе, без содержимого снимков. Полный процесс разработки и проверка прав остаются в последующих задачах.
