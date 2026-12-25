# Проверки Task 3

[Сводка и причины повторов](review.md) · [Журнал плана](../../plans/2026-12-25-combined-release.progress.md)

Каждая ссылка открывает полный лог или очередную часть до 1 МиБ. Для восстановления вывода в исходном порядке декодировать каждую строку JSON как строку и соединить без разделителей. Переводы строк сохранены. Обратная сборка сверена побайтно.

В каждом логе после подготовки стенда записаны ревизия, состояние отслеживаемых файлов, версии, параметры изоляции и фактическая команда. Две суммы с именем файла `-` относятся к исходникам с тестами и к node_modules. Колонка «Входы» показывает начало первой суммы. Значок «–» означает отсутствие счётчика. Счётчики относятся к внешнему TAP. Учебные ошибки внутри проверок не считаются ошибками команды.

| Запуск | Части | Код | Успех / всего | Ошибки / отмены / пропуски / TODO | Входы |
| --- | --- | --- | --- | --- | --- |
| desktop | [1](logs/desktop.log) | 127 | –/– | –/–/–/– | – |
| desktop2 | [1](logs/desktop2.log) | 0 | 6/6 | 0/0/0/0 | e6a204ca3e |
| red | [1](logs/red.log) | 1 | 0/7 | 7/0/0/0 | 0251068643 |
| red2 | [1](logs/red2.log) | 1 | 0/8 | 8/0/0/0 | d8672d6c1a |
| ui | [1](logs/ui.log) | 1 | 8/9 | 1/0/0/0 | 5ba39dee7f |
| access | [1](logs/access.log) | 0 | 2/2 | 0/0/0/0 | 1da8f0ffec |
| capability-red | [1](logs/capability-red.log) | 1 | 0/1 | 1/0/0/0 | 38b50e13a6 |
| counts | [1](logs/counts.log) | 1 | 0/1 | 1/0/0/0 | 38b50e13a6 |
| night | [1](logs/night.log) | 0 | 2/2 | 0/0/0/0 | b9993125fd |
| counts2 | [1](logs/counts2.log) | 1 | 0/1 | 1/0/0/0 | c08812b5af |
| return | [1](logs/return.log) | 1 | 1/2 | 1/0/0/0 | 3dfda622cd |
| counts3 | [1](logs/counts3.log) | 0 | 1/1 | 0/0/0/0 | 7e286dd274 |
| changed-red | [1](logs/changed-red.log) | 1 | 0/1 | 1/0/0/0 | 21f4d66b67 |
| return2 | [1](logs/return2.log) | 0 | 3/3 | 0/0/0/0 | e844401fc4 |
| changed | [1](logs/changed.log) | 0 | 3/3 | 0/0/0/0 | 49c43d2121 |
| probe | [1](logs/probe.log) | 1 | 8/9 | 1/0/0/0 | 49c43d2121 |
| night1 | [1](logs/night1.log) | 1 | 115/116 | 1/0/0/0 | 49c43d2121 |
| probefix | [1](logs/probefix.log) | 0 | 1/1 | 0/0/0/0 | 49c43d2121 |
| night3 | [1](logs/night3.log) | 0 | 70/70 | 0/0/0/0 | 49c43d2121 |
| pgid | [1](logs/pgid.log) | 0 | –/– | –/–/–/– | 49c43d2121 |
| workerfix | [1](logs/workerfix.log) | 0 | 1/1 | 0/0/0/0 | 49c43d2121 |
| schedule | [1](logs/schedule.log) | 0 | 116/116 | 0/0/0/0 | 49c43d2121 |
| barrier-red | [1](logs/barrier-red.log) | 1 | 0/1 | 1/0/0/0 | 63c89fb0d0 |
| probe2 | [1](logs/probe2.log) | 0 | 9/9 | 0/0/0/0 | 49c43d2121 |
| night4 | [1](logs/night4.log) | 0 | 3/3 | 0/0/0/0 | 49c43d2121 |
| transport | [1](logs/transport.log) | 0 | 72/72 | 0/0/0/0 | 842e44c295 |
| barrier | [1](logs/barrier.log) | 0 | 2/2 | 0/0/0/0 | 842e44c295 |
| follow-red | [1](logs/follow-red.log) | 1 | 0/2 | 2/0/0/0 | 6304224cf0 |
| follow | [1](logs/follow.log) | 0 | 2/2 | 0/0/0/0 | b8ddec8bdc |
| rights | [1](logs/rights.log) | 0 | 38/38 | 0/0/0/0 | 842e44c295 |
| ask2 | [1](logs/ask2.log) | 0 | 45/45 | 0/0/0/0 | b8ddec8bdc |
| n1 | [1](logs/n1.log) | 0 | 117/117 | 0/0/0/0 | b8ddec8bdc |
| map | [1](logs/map.log) | 0 | 26/26 | 0/0/0/0 | 49c43d2121 |
| n3 | [1](logs/n3.log) | 0 | 70/70 | 0/0/0/0 | b8ddec8bdc |
| ask6 | [1](logs/ask6.log) | 0 | 2/2 | 0/0/0/0 | b8ddec8bdc |
| suspended-red | [1](logs/suspended-red.log) | 1 | 0/1 | 1/0/0/0 | e9156f0372 |
| n4 | [1](logs/n4.log) | 0 | 3/3 | 0/0/0/0 | e9156f0372 |
| inventory | [1](logs/inventory.log) | 0 | –/– | –/–/–/– | d1274929f6 |
| nprobe | [1](logs/nprobe.log) | 0 | 9/9 | 0/0/0/0 | d1274929f6 |
| card-red | [1](logs/card-red.log) | 1 | 0/1 | 1/0/0/0 | 11f2ed9056 |
| suspended | [1](logs/suspended.log) | 1 | 0/1 | 1/0/0/0 | d1274929f6 |
| ask4 | [1](logs/ask4.log) | 1 | 40/41 | 1/0/0/0 | b8ddec8bdc |
| chat3 | [1](logs/chat3.log) | 0 | 69/69 | 0/0/0/0 | e9156f0372 |
| suspended2 | [1](logs/suspended2.log) | 0 | 1/1 | 0/0/0/0 | 11f2ed9056 |
| legacy-red | [1](logs/legacy-red.log) | 1 | 0/3 | 3/0/0/0 | 962892eb31 |
| old-red | [1](logs/old-red.log) | 1 | 0/1 | 1/0/0/0 | 5ec01d92e4 |
| api | [1](logs/api.log) | 0 | 75/75 | 0/0/0/0 | 11f2ed9056 |
| legacy | [1](logs/legacy.log) | 0 | 3/3 | 0/0/0/0 | 2dc999b135 |
| chat4 | [1](logs/chat4.log) | 1 | 13/14 | 1/0/0/0 | 962892eb31 |
| current | [1](logs/current.log) | 0 | –/– | –/–/–/– | 2dc999b135 |
| plan3 | [1](logs/plan3.log) | 0 | 15/15 | 0/0/0/0 | 2dc999b135 |
| screens-stop | [1](logs/screens-stop.log) | 143 | –/– | –/–/–/– | – |
| chat-fix | [1](logs/chat-fix.log) | 0 | 1/1 | 0/0/0/0 | 2dc999b135 |
| chat-final | [1](logs/chat-final.log) | 0 | 14/14 | 0/0/0/0 | 2dc999b135 |
| releases | [1](logs/releases.log) | 143 | –/– | –/–/–/– | 2dc999b135 |
| release-fix | [1](logs/release-fix.log) | 0 | 33/33 | 0/0/0/0 | 2dc999b135 |
| ask-final | [1](logs/ask-final.log) | 0 | 41/41 | 0/0/0/0 | 2dc999b135 |
| rights-final | [1](logs/rights-final.log) | 0 | 39/39 | 0/0/0/0 | 2dc999b135 |
| releases-final | [1](logs/releases-final.log) | 0 | 264/264 | 0/0/0/0 | 2dc999b135 |
| result6 | [1](logs/result6.log) | 0 | 68/68 | 0/0/0/0 | 2dc999b135 |
| diff | [1](logs/diff.log) | 0 | –/– | –/–/–/– | 2dc999b135 |
| full | [1](logs/full.log) | 1 | 2371/2373 | 2/0/0/0 | 2dc999b135 |
| sc-red | [1](logs/sc-red.log) | 1 | 0/2 | 2/0/0/0 | 2dc999b135 |
| sc-retry | [1](logs/sc-retry.log) | 0 | 2/2 | 0/0/0/0 | c1633c65ac |
| final-inventory | [1](logs/final-inventory.log) | 0 | –/– | –/–/–/– | c1633c65ac |
| sc-git-1 | [1](logs/sc-git-1.log) | 0 | 5/5 | 0/0/0/0 | c1633c65ac |
| readiness | [1](logs/readiness.log) | 0 | –/– | –/–/–/– | c1633c65ac |
| sc-git-2 | [1](logs/sc-git-2.log) | 0 | 5/5 | 0/0/0/0 | c1633c65ac |
| sc-git-3 | [1](logs/sc-git-3.log) | 0 | 5/5 | 0/0/0/0 | c1633c65ac |
| sc-service | [1](logs/sc-service.log) | 0 | 14/14 | 0/0/0/0 | c1633c65ac |
| sc-map | [1](logs/sc-map.log) | 0 | 2/2 | 0/0/0/0 | c1633c65ac |
| diff-final | [1](logs/diff-final.log) | 0 | –/– | –/–/–/– | c1633c65ac |
| full-final | [1](logs/full-final.log) | 0 | 2373/2373 | 0/0/0/0 | c1633c65ac |
| verify | [1](logs/verify.log) | 0 | –/– | –/–/–/– | c1633c65ac |
| run-chat | [1](logs/run-chat.log) | 0 | 6/6 | 0/0/0/0 | c1633c65ac |
| history | [1](logs/history.log) | 0 | 8/8 | 0/0/0/0 | c1633c65ac |
| acceptance | [1](logs/acceptance.log) | 0 | 9/9 | 0/0/0/0 | c1633c65ac |
| nightly | [1](logs/nightly.log) | 1 | –/– | –/–/–/– | c1633c65ac |
| preflight | [1](logs/preflight.log) | 0 | –/– | –/–/–/– | c1633c65ac |
| combined | [1](logs/combined.log) | 0 | 15/15 | 0/0/0/0 | c1633c65ac |
| package-audit | [1](logs/package-audit.log) | 0 | –/– | –/–/–/– | c1633c65ac |
