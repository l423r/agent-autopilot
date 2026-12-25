# Проверки Task 3

[Сводка и причины повторов](review.md) · [Журнал плана](../../../plans/2026-12-25-combined-release.progress.md)

Каждая ссылка открывает полный лог или очередную часть до 1 МиБ. Для восстановления вывода в исходном порядке декодировать каждую строку JSON как строку и соединить без разделителей. Переводы строк сохранены. Обратная сборка сверена побайтно.

В каждом логе после подготовки стенда записаны ревизия, состояние отслеживаемых файлов, версии, параметры изоляции и фактическая команда. Две суммы с именем файла `-` относятся к исходникам с тестами и к node_modules. Колонка «Входы» показывает начало первой суммы. Значок «–» означает отсутствие счётчика. Счётчики относятся к внешнему TAP. Учебные ошибки внутри проверок не считаются ошибками команды.

| Запуск | Части | Код | Успех / всего | Ошибки / отмены / пропуски / TODO | Входы |
| --- | --- | --- | --- | --- | --- |
| probe | [1](logs/probe.log) | 1 | –/– | –/–/–/– | c1633c65ac |
| probe2 | [1](logs/probe2.log) | 0 | –/– | –/–/–/– | c1633c65ac |
| exact | [1](logs/exact.log) | 1 | 10/11 | 1/0/0/0 | c1633c65ac |
| panel-red | [1](logs/panel-red.log) | 1 | 0/1 | 1/0/0/0 | c1633c65ac |
| panel-probe | [1](logs/panel-probe.log) | 1 | 0/1 | 1/0/0/0 | b4d4c5828e |
| panel1 | [1](logs/panel1.log) | 0 | 1/1 | 0/0/0/0 | 33d859cfbc |
| prefix-red | [1](logs/prefix-red.log) | 1 | –/– | –/–/–/– | 33d859cfbc |
| exact-final | [1](logs/exact-final.log) | 0 | 11/11 | 0/0/0/0 | 33d859cfbc |
| prefix-green | [1](logs/prefix-green.log) | 0 | –/– | –/–/–/– | 57ce08cbc7 |
| panel2 | [1](logs/panel2.log) | 0 | 1/1 | 0/0/0/0 | 57ce08cbc7 |
| eleven | [1](logs/eleven.log) | 0 | 11/11 | 0/0/0/0 | 57ce08cbc7 |
| routes | [1](logs/routes.log) | 0 | 4/4 | 0/0/0/0 | 57ce08cbc7 |
| packages | [1](logs/packages.log) | 0 | 38/38 | 0/0/0/0 | 57ce08cbc7 |
| chat1 | [1](logs/chat1.log) | 0 | 72/72 | 0/0/0/0 | 57ce08cbc7 |
| chat2 | [1](logs/chat2.log) | 0 | 75/75 | 0/0/0/0 | 57ce08cbc7 |
| chat3 | [1](logs/chat3.log) | 0 | 69/69 | 0/0/0/0 | 57ce08cbc7 |
| chat4 | [1](logs/chat4.log) | 0 | 14/14 | 0/0/0/0 | 57ce08cbc7 |
| targets | [1](logs/targets.log) | 0 | –/– | –/–/–/– | 57ce08cbc7 |
| diff | [1](logs/diff.log) | 0 | –/– | –/–/–/– | 57ce08cbc7 |
| full | [1](logs/full.log) | 1 | 2382/2384 | 2/0/0/0 | 57ce08cbc7 |
| readiness | [1](logs/readiness.log) | 0 | –/– | –/–/–/– | 57ce08cbc7 |
| slow-red | [1](logs/slow-red.log) | 1 | 0/1 | 1/0/0/0 | b2133af2df |
| slow-green | [1](logs/slow-green.log) | 1 | 0/1 | 1/0/0/0 | 77ca839c47 |
| tracing | [1](logs/tracing.log) | 0 | 1/1 | 0/0/0/0 | c6208e7bbd |
| focus-red | [1](logs/focus-red.log) | 1 | 0/1 | 1/0/0/0 | 3ec126a4fb |
| focus-green | [1](logs/focus-green.log) | 0 | 1/1 | 0/0/0/0 | 49e65ee609 |
| pdf | [1](logs/pdf.log) | 0 | 1/1 | 0/0/0/0 | 6f0e371fc3 |
| map | [1](logs/map.log) | 0 | 26/26 | 0/0/0/0 | 6f0e371fc3 |
| reports | [1](logs/reports.log) | 0 | 11/11 | 0/0/0/0 | 6f0e371fc3 |
| plan | [1](logs/plan.log) | 0 | 57/57 | 0/0/0/0 | 6f0e371fc3 |
| decisions | [1](logs/decisions.log) | 0 | 15/15 | 0/0/0/0 | 6f0e371fc3 |
| inventory | [1](logs/inventory.log) | 0 | –/– | –/–/–/– | 6f0e371fc3 |
| required | [1](logs/required.log) | 0 | 11/11 | 0/0/0/0 | 6f0e371fc3 |
| repeat1 | [1](logs/repeat1.log) | 0 | 72/72 | 0/0/0/0 | 6f0e371fc3 |
| repeat2 | [1](logs/repeat2.log) | 0 | 75/75 | 0/0/0/0 | 6f0e371fc3 |
| repeat3 | [1](logs/repeat3.log) | 0 | 69/69 | 0/0/0/0 | 6f0e371fc3 |
| repeat4 | [1](logs/repeat4.log) | 0 | 14/14 | 0/0/0/0 | 6f0e371fc3 |
| final-targets | [1](logs/final-targets.log) | 0 | –/– | –/–/–/– | 6f0e371fc3 |
| diff2 | [1](logs/diff2.log) | 0 | –/– | –/–/–/– | 6f0e371fc3 |
| full2 | [1](logs/full2.log) | 0 | 2384/2384 | 0/0/0/0 | 6f0e371fc3 |
| coverage | [1](logs/coverage.log) | 0 | –/– | –/–/–/– | 6f0e371fc3 |
| run-chat | [1](logs/run-chat.log) | 0 | 6/6 | 0/0/0/0 | 6f0e371fc3 |
| worker-history | [1](logs/worker-history.log) | 0 | 8/8 | 0/0/0/0 | 6f0e371fc3 |
| result-acceptance | [1](logs/result-acceptance.log) | 0 | 9/9 | 0/0/0/0 | 6f0e371fc3 |
| nightly | [1](logs/nightly.log) | 0 | 5/5 | 0/0/0/0 | 6f0e371fc3 |
| preflight | [1](logs/preflight.log) | 0 | –/– | –/–/–/– | 6f0e371fc3 |
| combined | [1](logs/combined.log) | 0 | 15/15 | 0/0/0/0 | 6f0e371fc3 |
| package-audit | [1](logs/package-audit.log) | 0 | –/– | –/–/–/– | 6f0e371fc3 |
| manifests | [1](logs/manifests.log) | 0 | –/– | –/–/–/– | 6f0e371fc3 |

[Повторное ревью после падения PDF](final-review.md) · [Условия запуска](environment.log) · [Имена и повторы](full-coverage.log) · [Опись новых снимков](final-screens.log)

Итоговый допуск относится к строкам с входами 6f0e371fc3. При запуске карты внешний наблюдатель завершился с кодом 143. Независимая группа процессов продолжала работу. Дождались её завершения и сверили полные логи каждой отдельной команды, коды и имена. Не было повторного запуска одновременно с работающей проверкой.

[Проверка пакетов](logs/package-audit.log) сравнивает итоговый JSON каждой команды с манифестом, проверяет TAP и находит каждое имя в общем наборе. В проверке подмены общей сборки используется также учебная копия. Её строка внутри TAP не определяет версию для установки. Ночной CLI возвращает хеши previous и next без отдельного fallback, так как при откате запускает previous. [Манифесты](logs/manifests.log) содержат хеши входов и итоговые версии. Закрытые файлы не сохранялись.
