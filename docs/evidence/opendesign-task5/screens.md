# Проверка экранов Пульта

[Карта](../../opendesign-screens.md) · [Сценарии](../../../test/opendesign-all-e2e.test.mjs) · [Прогон](verified.log) · [Размеры и SHA-256](screens.log)

Каждый PNG содержит два снимка из одного сценария. Слева ПК 1440 × 900, справа телефон 390 × 844. Прокрутка показывает текущее действие и рамку клавиатурного фокуса. Для сравнения с эталоном откройте ссылку в первом столбце. В последнем столбце — снимок реализации на тестовых данных.

| Макет | Задача пользователя | Сценарий в TAP | Снимки |
|---|---|---|---|
| [Обзор](../../design/pult-all/index.html#overview) | Выбрать следующий шаг | Обзор | [ПК и телефон](overview.png) |
| [Проекты](../../design/pult-all/index.html#projects) | Сузить выборку | Обзор | [ПК и телефон](projects.png) |
| [Быстрые действия](../../design/pult-all/index.html#menu) | Перейти к идеям или лимитам | Обзор | [ПК и телефон](menu.png) |
| [Выбор проекта](../../design/pult-all/index.html#choose) | Выбрать объект наблюдения | Куратор | [ПК и телефон](choose.png) |
| [Куратор проекта](../../design/pult-all/index.html#curator) | Включить или остановить наблюдение | Куратор | [ПК и телефон](curator.png) |
| [Системный Куратор](../../design/pult-all/index.html#monitor) | Проверить наблюдение и журнал | Куратор | [ПК и телефон](monitor.png) |
| [Выбор для каталога](../../design/pult-all/index.html#decision) | Выбрать ответ либо отложить | Старые ссылки | [ПК и телефон](decision.png) |
| [Планы проекта](../../design/pult-all/index.html#plans) | Найти открытый план | Планы | [ПК и телефон](plans.png) |
| [Каталог весны](../../design/pult-all/index.html#plan) | Открыть текущую задачу | Планы | [ПК и телефон](plan.png) |
| [Проверка каталога](../../design/pult-all/index.html#manual) | Отметить один проверенный шаг | Ручной шаг | [ПК и телефон](manual.png) |
| [План недоступен](../../design/pult-all/index.html#missing) | Вернуться к проектам | Старые ссылки | [ПК и телефон](missing.png) |
| [Каталог весны](../../design/pult-all/index.html#chat) | Отправить черновик | Диктовка и вложения | [ПК и телефон](chat.png) |
| [Очередь сообщений](../../design/pult-all/index.html#messages) | Сверить позицию или отменить | Очередь сообщений | [ПК и телефон](messages.png) |
| [Диктовка](../../design/pult-all/index.html#voice) | Сверить и вставить текст | Диктовка и вложения | [ПК и телефон](voice.png) |
| [Темы](../../design/pult-all/index.html#topics) | Открыть тему с черновиком | Темы | [ПК и телефон](topics.png) |
| [Новый чат](../../design/pult-all/index.html#new) | Выбрать проект и создать тему | Новая тема и корзина | [ПК и телефон](new.png) |
| [Действия темы](../../design/pult-all/index.html#topic) | Перейти к продолжению или архиву | Действия темы | [ПК и телефон](topic.png) |
| [Название темы](../../design/pult-all/index.html#rename) | Сохранить имя | Действия темы | [ПК и телефон](rename.png) |
| [Продолжение беседы](../../design/pult-all/index.html#continue) | Проверить сводку | Действия темы | [ПК и телефон](continue.png) |
| [Удаление чата](../../design/pult-all/index.html#remove) | Уточнить последствия и подтвердить | Действия темы | [ПК и телефон](remove.png) |
| [Корзина](../../design/pult-all/index.html#trash) | Восстановить до срока | Новая тема и корзина | [ПК и телефон](trash.png) |
| [Материалы проекта](../../design/pult-all/index.html#workspace) | Открыть план, отчёт или материалы | Материалы и память | [ПК и телефон](workspace.png) |
| [Память проекта](../../design/pult-all/index.html#memory) | Проверить источник и статус | Материалы и память | [ПК и телефон](memory.png) |
| [Предложение в память](../../design/pult-all/index.html#suggest) | Сохранить формулировку | Материалы и память | [ПК и телефон](suggest.png) |
| [Восстановление памяти](../../design/pult-all/index.html#backup) | Сверить область до замены | Материалы и память | [ПК и телефон](backup.png) |
| [Импорт правил](../../design/pult-all/index.html#import) | Отобрать источники и сравнить изменения | Материалы и память | [ПК и телефон](import.png) |
| [Входящие идеи](../../design/pult-all/index.html#ideas) | Отфильтровать заметки | Идеи | [ПК и телефон](ideas.png) |
| [Новая идея](../../design/pult-all/index.html#idea) | Сохранить идею в выбранный проект | Идеи | [ПК и телефон](idea.png) |
| [Сезонные подборки](../../design/pult-all/index.html#detail) | Сверить источники или объединить идеи | Идеи | [ПК и телефон](detail.png) |
| [Черновик плана](../../design/pult-all/index.html#draft) | Сравнить шаги и подтвердить постановку | Идеи | [ПК и телефон](draft.png) |
| [Релизы](../../design/pult-all/index.html#releases) | Сравнить версии сред | Релизы | [ПК и телефон](releases.png) |
| [Проверка выкладки](../../design/pult-all/index.html#release) | Подтвердить точное изменение | Релизы | [ПК и телефон](release.png) |
| [Исполнители](../../design/pult-all/index.html#status) | Проверить занятость и причины ожидания | Статус | [ПК и телефон](status.png) |
| [Очередь исполнителей](../../design/pult-all/index.html#queue) | Открыть план или изменить очередь | Статус | [ПК и телефон](queue.png) |
| [Допуск исполнителей](../../design/pult-all/index.html#settings) | Сверить условия назначения | Статус | [ПК и телефон](settings.png) |
| [Статистика запусков](../../design/pult-all/index.html#stats) | Проверить повторы и длительность | Статус | [ПК и телефон](stats.png) |
| [Ресурсы сервера](../../design/pult-all/index.html#resources) | Открыть графики и вернуться | Куратор | [ПК и телефон](resources.png) |
| [Лимиты](../../design/pult-all/index.html#limits) | Оценить остаток и сброс | Обзор | [ПК и телефон](limits.png) |
| [Результаты проекта](../../design/pult-all/index.html#reports) | Выбрать период и планы | Список отчётов | [ПК и телефон](reports.png) |
| [Ночная проверка](../../design/pult-all/index.html#nightly) | Открыть сбой и этапы | Список отчётов | [ПК и телефон](nightly.png) |
| [Поиск по каталогу](../../design/pult-all/index.html#report) | Проверить результат и доступность | Отчёт и PDF | [ПК и телефон](report.png) |
| [Снимки и ссылки](../../design/pult-all/index.html#materials) | Открыть оригинал материала | Отчёт и PDF | [ПК и телефон](materials.png) |
| [Визуальная приёмка](../../design/pult-all/index.html#visual) | Сравнить снимки и отметить область | Визуальная приёмка | [ПК и телефон](visual.png) |
| [PDF для заказчика](../../design/pult-all/index.html#pdf) | Отредактировать клиентскую копию | Отчёт и PDF | [ПК и телефон](pdf.png) |
| [Предпросмотр PDF](../../design/pult-all/index.html#print) | Увеличить страницу и скачать | Отчёт и PDF | [ПК и телефон](print.png) |
| [Рабочие столы](../../design/pult-all/index.html#desktop) | Выбрать доступный запуск | Рабочие столы | [ПК и телефон](desktop.png) |
| [Наблюдение](../../design/pult-all/index.html#standalone) | Выбрать один из двух экранов | Рабочие столы | [ПК и телефон](standalone.png) |
| [Просмотр экрана](../../design/pult-all/index.html#watch) | Изменить масштаб или запросить управление | Рабочие столы | [ПК и телефон](watch.png) |
| [Управление экраном](../../design/pult-all/index.html#control) | Вернуть управление агенту | Рабочие столы | [ПК и телефон](control.png) |
| [Клавиатура](../../design/pult-all/index.html#keys) | Ввести текст и вернуться к экрану | Рабочие столы | [ПК и телефон](keys.png) |
| [Сбой Доставки](../../design/pult-all/index.html#auto) | Открыть причину автоматического повтора | Повтор и вопрос агенту | [ПК и телефон](auto.png) |
| [Внешнее действие](../../design/pult-all/index.html#external) | Проверить вход и отдельно подтвердить | Внешнее действие | [ПК и телефон](external.png) |
| [Запуск плана](../../design/pult-all/index.html#launch) | Подтвердить смену порядка | Планы | [ПК и телефон](launch.png) |
| [Снятие с очереди](../../design/pult-all/index.html#exclude) | Оставить или убрать позицию | Снятие | [ПК и телефон](exclude.png) |
| [Обсуждение](../../design/pult-all/index.html#discussion) | Вернуться к исходному решению | Обзор | [ПК и телефон](discussion.png) |
| [Меню сообщения](../../design/pult-all/index.html#message) | Выбрать ветку или источник | Материалы и память | [ПК и телефон](message.png) |
| [Вложения](../../design/pult-all/index.html#attach) | Проверить файл и вернуться к вводу | Диктовка и вложения | [ПК и телефон](attach.png) |
| [Поток](../../design/pult-all/index.html#stream) | Уточнить или остановить | Поток и варианты | [ПК и телефон](stream.png) |
| [Карточка правила](../../design/pult-all/index.html#rule) | Подтвердить или исправить | Материалы и память | [ПК и телефон](rule.png) |
| [Разница Git](../../design/pult-all/index.html#publish) | Подтвердить публикацию | Материалы и память | [ПК и телефон](publish.png) |
| [Слияние идей](../../design/pult-all/index.html#merge) | Сверить источник | Идеи | [ПК и телефон](merge.png) |
| [Разница плана](../../design/pult-all/index.html#diff) | Согласовать сохранение | Идеи | [ПК и телефон](diff.png) |
| [Откат](../../design/pult-all/index.html#rollback) | Проверить исходную версию и подтвердить | Релизы | [ПК и телефон](rollback.png) |
| [Нет квитанции](../../design/pult-all/index.html#unknown) | Сверить среду | Релизы | [ПК и телефон](unknown.png) |
| [Чтение журнала](../../design/pult-all/index.html#journal) | Найти этап и вернуться | Список отчётов | [ПК и телефон](journal.png) |
| [История · концепция](../../design/pult-all/index.html#history) | Выбрать попытку | Статус | [ПК и телефон](history.png) |
| [Вопрос агенту · концепция](../../design/pult-all/index.html#ask) | Спросить по журналу | Повтор и вопрос агенту | [ПК и телефон](ask.png) |
| [Варианты в чате · концепция](../../design/pult-all/index.html#options) | Ответить на вопрос в теме | Поток и варианты | [ПК и телефон](options.png) |
| [Приёмка · концепция](../../design/pult-all/index.html#accept) | Проверить версию | Приёмка результата | [ПК и телефон](accept.png) |
| [Импорт отчёта](../../design/pult-all/index.html#old) | Выбрать завершённый план | Список отчётов | [ПК и телефон](old.png) |
| [Увеличение](../../design/pult-all/index.html#zoom) | Открыть оригинал и вернуться | Приёмка результата | [ПК и телефон](zoom.png) |
| [Замечание](../../design/pult-all/index.html#note) | Указать точку или область | Визуальная приёмка | [ПК и телефон](note.png) |
| [Перехват](../../design/pult-all/index.html#take) | Дождаться подтверждения | Рабочие столы | [ПК и телефон](take.png) |
| [Разрыв](../../design/pult-all/index.html#disconnect) | Вернуться в просмотр | Рабочие столы | [ПК и телефон](disconnect.png) |
