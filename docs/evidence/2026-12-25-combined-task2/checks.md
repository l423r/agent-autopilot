# Дневная приёмка семи планов

[Журнал](../../plans/2026-12-25-combined-release.progress.md) · [Условия](environment.log) · [Входы](inputs-verified.log) · [Сверка](verification.log)

Команды выполнены отдельно с TZ=UTC. Повторяющиеся строки доступа ведут на один запуск с одинаковыми входами. Все итоговые команды завершились с кодом 0 без ошибок, пропусков и отмен.

## [2026-12-21-ask-running-agent](../../plans/2026-12-21-ask-running-agent.md)

- [Пройдено 91 из 91](ask1.log) · `node --test test/run-progress.test.mjs test/runner.test.mjs test/worker-state.test.mjs test/overview.test.mjs`
- [Пройдено 44 из 44](ask2.log) · `node --test test/run-chat.test.mjs test/chat-scope.test.mjs test/web-chat.test.mjs`
- [Пройдено 44 из 44](ask3.log) · `node --test test/run-chat-actions.test.mjs test/chat-steer-api.test.mjs test/web-share-image.test.mjs`
- [Пройдено 41 из 41](ask4-verified.log) · `node --test test/run-chat-ui.test.mjs test/overview-navigation.test.mjs test/overview-live.test.mjs test/web-overview.test.mjs`
- [Пройдено 2 из 2](ask6.log) · `node --test test/run-chat-e2e.test.mjs`

## [2026-12-22-worker-history](../../plans/2026-12-22-worker-history.md)

- [Пройдено 14 из 14](history2.log) · `node --test test/worker-history.test.mjs`
- [Пройдено 30 из 30](history3.log) · `node --test test/web-worker-history.test.mjs test/worker-history-cpu.test.mjs test/server-metrics.test.mjs test/web-server-metrics.test.mjs`
- [Пройдено 29 из 29](history4-verified.log) · `node --test test/worker-history-ui.test.mjs test/overview-navigation.test.mjs test/server-metrics-ui.test.mjs`
- [Пройдено 5 из 5](history6.log) · `node --test test/worker-history-e2e.test.mjs`

## [2026-12-22-chat-questions](../../plans/2026-12-22-chat-questions.md)

- [Пройдено 72 из 72](transport-final.log) · `node --test test/chat-steer-transport.test.mjs test/web-markdown.test.mjs`
- [Пройдено 75 из 75](api.log) · `node --test test/chat-steer-api.test.mjs test/chat-scope.test.mjs test/chat-branch.test.mjs test/web-chat.test.mjs`
- [Пройдено 67 из 67](chat3.log) · `node --test test/chat-steer-ui.test.mjs test/unified-chat.test.mjs test/web-markdown.test.mjs`
- [Пройдено 14 из 14](chat4-final.log) · `node --test test/chat-steer-e2e.test.mjs`

## [2026-12-23-result-acceptance](../../plans/2026-12-23-result-acceptance.md)

- [Пройдено 55 из 55](result3.log) · `node --test test/overview-navigation.test.mjs test/web-workers.test.mjs test/web-reports-flow.test.mjs test/unified-shell.test.mjs`
- [Пройдено 31 из 31](result4.log) · `node --test test/result-acceptance-ui.test.mjs test/decision-chat.test.mjs test/unified-chat.test.mjs test/web-reports-ui.test.mjs`
- [Пройдено 67 из 67](result6-verified.log) · `node --test test/result-acceptance*.test.mjs test/decision-e2e.test.mjs test/overview-navigation.test.mjs test/report-pdf.test.mjs`

## [2026-12-23-plan-redesign](../../plans/2026-12-23-plan-redesign.md)

- [Пройдено 60 из 60](plan1.log) · `node --test test/plan-attention.test.mjs test/decision-state.test.mjs test/decision-api.test.mjs test/overview.test.mjs`
- [Пройдено 57 из 57](plan2.log) · `node --test test/decision-ui.test.mjs test/decision-chat.test.mjs test/overview-navigation.test.mjs test/unified-shell.test.mjs`
- [Пройдено 10 из 10](control.log) · `node --test test/control-access.test.mjs`
- [Пройдено 14 из 14](plan3-final.log) · `node --test test/plan-redesign-e2e.test.mjs test/decision-e2e.test.mjs`

## [2026-12-23-opendesign-all](../../plans/2026-12-23-opendesign-all.md)

- [Пройдено 26 из 26](map.log) · `node --test test/opendesign-all-e2e.test.mjs`
- [Пройдено 38 из 38](access.log) · `node --test test/control-access.test.mjs test/decision-api.test.mjs test/chat-scope.test.mjs`

## [2026-12-23-nightly-all](../../plans/2026-12-23-nightly-all.md)

- [Пройдено 115 из 115](night1.log) · `node --test test/nightly-schedule.test.mjs test/evening-queue.test.mjs test/worker-state.test.mjs test/queue.test.mjs`
- [Пройдено 67 из 67](night2.log) · `node --test test/nightly-gates.test.mjs test/ideas.test.mjs test/runner.test.mjs`
- [Пройдено 10 из 10](control.log) · `node --test test/control-access.test.mjs`
- [Пройдено 70 из 70](night3.log) · `node --test test/nightly-runner.test.mjs test/report-data.test.mjs test/worker-budget.test.mjs`
- [Пройдено 3 из 3](night4.log) · `node --test test/nightly-flow.test.mjs`

## Снимки стенда

Все размеры указаны в пикселях. В [галерее OpenDesign](../opendesign-task5/screens.md) приведены 74 пары экранов. [Проверены хеши и соответствие карте](prior-final.log).

### Вопросы чата

- [after-answer-1440](chat/after-answer-1440.png) · 1440 × 900
- [after-answer-390](chat/after-answer-390.png) · 390 × 844
- [after-clarification-1440](chat/after-clarification-1440.png) · 1440 × 900
- [after-clarification-390](chat/after-clarification-390.png) · 390 × 844
- [before-answer-1440](chat/before-answer-1440.png) · 1440 × 900
- [before-answer-390](chat/before-answer-390.png) · 390 × 844
- [before-clarification-1440](chat/before-clarification-1440.png) · 1440 × 900
- [before-clarification-390](chat/before-clarification-390.png) · 390 × 844
- [keyboard-1440](chat/keyboard-1440.png) · 1440 × 480
- [keyboard-390](chat/keyboard-390.png) · 390 × 480
- [rejected-1440](chat/rejected-1440.png) · 1440 × 900
- [rejected-390](chat/rejected-390.png) · 390 × 844

### Спросить агента

- [before-1440](ask/before-1440.png) · 1440 × 900
- [before-360](ask/before-360.png) · 360 × 800
- [before-390](ask/before-390.png) · 390 × 844
- [before-844](ask/before-844.png) · 844 × 390
- [chat-1440](ask/chat-1440.png) · 1440 × 900
- [chat-360](ask/chat-360.png) · 360 × 800
- [chat-390](ask/chat-390.png) · 390 × 844
- [chat-844](ask/chat-844.png) · 844 × 390
- [choice-1440](ask/choice-1440.png) · 1440 × 900
- [choice-360](ask/choice-360.png) · 360 × 800
- [choice-390](ask/choice-390.png) · 390 × 844
- [choice-844](ask/choice-844.png) · 844 × 390
- [error-1440](ask/error-1440.png) · 1440 × 900
- [error-360](ask/error-360.png) · 360 × 800
- [error-390](ask/error-390.png) · 390 × 844
- [error-844](ask/error-844.png) · 844 × 390
- [keyboard-360](ask/keyboard-360.png) · 360 × 460
- [keyboard-390](ask/keyboard-390.png) · 390 × 504
- [retry-1440](ask/retry-1440.png) · 1440 × 900
- [retry-360](ask/retry-360.png) · 360 × 800
- [retry-390](ask/retry-390.png) · 390 × 844
- [retry-844](ask/retry-844.png) · 844 × 390
- [return-1440](ask/return-1440.png) · 1440 × 900
- [return-360](ask/return-360.png) · 360 × 800
- [return-390](ask/return-390.png) · 390 × 844
- [return-844](ask/return-844.png) · 844 × 390
- [upload-1440](ask/upload-1440.png) · 1440 × 900
- [upload-360](ask/upload-360.png) · 360 × 800
- [upload-390](ask/upload-390.png) · 390 × 844
- [upload-844](ask/upload-844.png) · 844 × 390

### История

- [card-1440](history/card-1440.png) · 1440 × 900
- [card-360](history/card-360.png) · 360 × 800
- [card-390](history/card-390.png) · 390 × 844
- [card-768](history/card-768.png) · 768 × 1024
- [filters-1440](history/filters-1440.png) · 1440 × 900
- [filters-360](history/filters-360.png) · 360 × 800
- [filters-390](history/filters-390.png) · 390 × 844
- [filters-768](history/filters-768.png) · 768 × 1024
- [journal-1440](history/journal-1440.png) · 1440 × 900
- [journal-360](history/journal-360.png) · 360 × 800
- [journal-390](history/journal-390.png) · 390 × 844
- [journal-768](history/journal-768.png) · 768 × 1024
- [scale-1440](history/scale-1440.png) · 1440 × 900
- [scale-360](history/scale-360.png) · 360 × 800
- [scale-390](history/scale-390.png) · 390 × 844
- [scale-768](history/scale-768.png) · 768 × 1024

### Приёмка

- [curator-1440](result/curator-1440.png) · 1440 × 900
- [curator-390](result/curator-390.png) · 390 × 844
- [image-390](result/image-390.png) · 390 × 844
- [manual-390](result/manual-390.png) · 390 × 844
- [pause-768](result/pause-768.png) · 768 × 1024
- [question-360](result/question-360.png) · 360 × 800
- [remarks-1440](result/remarks-1440.png) · 1440 × 900
- [remarks-390](result/remarks-390.png) · 390 × 844
- [result-1440](result/result-1440.png) · 1440 × 900
- [result-360](result/result-360.png) · 360 × 800
- [result-390](result/result-390.png) · 390 × 844
- [result-720](result/result-720.png) · 1440 × 900
- [result-768](result/result-768.png) · 768 × 1024
- [saved-360](result/saved-360.png) · 360 × 800
- [saved-720](result/saved-720.png) · 1440 × 900

### Решения

- [auto-390](plan/auto-390.png) · 390 × 844
- [check-1440](plan/check-1440.png) · 1440 × 900
- [check-360](plan/check-360.png) · 360 × 800
- [check-390](plan/check-390.png) · 390 × 844
- [choice-390](plan/choice-390.png) · 390 × 844
- [discussion-390](plan/discussion-390.png) · 390 × 844
- [empty-1440](plan/empty-1440.png) · 1440 × 900
- [empty-360](plan/empty-360.png) · 360 × 800
- [empty-390](plan/empty-390.png) · 390 × 844
- [external-360](plan/external-360.png) · 360 × 800
- [keyboard-overview-360](plan/keyboard-overview-360.png) · 360 × 360
- [keyboard-plan-360](plan/keyboard-plan-360.png) · 360 × 360
- [long-1440](plan/long-1440.png) · 1440 × 900
- [long-360](plan/long-360.png) · 360 × 800
- [long-390](plan/long-390.png) · 390 × 844
- [manual-390](plan/manual-390.png) · 390 × 844
- [network-360](plan/network-360.png) · 360 × 800
- [overview-1440](plan/overview-1440.png) · 1440 × 900
- [overview-360](plan/overview-360.png) · 360 × 800
- [overview-390](plan/overview-390.png) · 390 × 844
- [picker-1440](plan/picker-1440.png) · 1440 × 900
- [picker-360](plan/picker-360.png) · 360 × 800
- [picker-390](plan/picker-390.png) · 390 × 844
- [stale-1440](plan/stale-1440.png) · 1440 × 900

### Ночной режим

- [1440-error](night/1440-error.png) · 1440 × 900
- [1440-plan](night/1440-plan.png) · 1440 × 900
- [1440-report](night/1440-report.png) · 1440 × 900
- [1440-return](night/1440-return.png) · 1440 × 900
- [1440-waiting](night/1440-waiting.png) · 1440 × 900
- [390-error](night/390-error.png) · 390 × 844
- [390-plan](night/390-plan.png) · 390 × 844
- [390-report](night/390-report.png) · 390 × 844
- [390-return](night/390-return.png) · 390 × 844
- [390-waiting](night/390-waiting.png) · 390 × 844
